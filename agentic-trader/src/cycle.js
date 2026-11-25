/*
 * Shared trading-run plumbing for the monitor (src/monitor.js) and the weekly review (src/review.js):
 * the code-built broker snapshot the risk gate evaluates, and the one-at-a-time submission of gate-approved orders.
 * The legacy single "cycle" (LLM proposals every run) was replaced by the monitor in Task 12.
 */

const fs = require('fs');
const path = require('path');
const {checkAccount, estimateSettledCash, isPaperMode} = require('./account-guard');
const {readWindows} = require('./agent-view');
const {BrokerError} = require('./broker');
const {formatQty, parseQty} = require('./lots');
const {readConflictCancels} = require('./conflict-log');
const {loadCooldowns, loadSleeve, lossFillTimes} = require('./ledger');
const {computeSleeve} = require('./sleeve');
const {sleeveDayPnl} = require('./sleeve-close');
const {featuresForSymbol} = require('./features');
const {readJournal, redactClip} = require('./journal');
const {startAll} = require('./start-all');
const {etDate, etMidnight} = require('./time');
const {getAgent, activeKillSwitch} = require('./agents');
const {assertLimitsOf} = require('./limits');
const {STATE_DIR, LOG_DIR, AGENT_CONFIG_PATH} = require('./paths');

const DAY_MS = 24 * 60 * 60 * 1000;
// A run lasting longer than this submits nothing. Monitor runs are 30 minutes apart; a normal run (including a
// check-in) takes a few minutes, so this only trips on a hung or wedged run.
const CYCLE_DEADLINE_MS = 12 * 60 * 1000;
// Calendar days of bars fetched for the 20-trading-day average dollar volume (45 days always holds >= 20 sessions).
const ADV_BARS_DAYS = 45;

/**
 * @description Loads the (non-safety) agent config.
 * @returns {Object}
 */
function loadAgentConfig() {
  return JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'));
}

/**
 * @param {string} day
 * @returns {string}
 */
const haltFile = (day, stateDir = STATE_DIR) => path.join(stateDir, `halt-${day}.json`);

/**
 * @description Marks today as halted (daily loss limit). Sticky for the rest of the ET day.
 * @param {string} reason
 */
function writeDailyHalt(reason, stateDir = STATE_DIR) {
  fs.mkdirSync(stateDir, {recursive: true});
  fs.writeFileSync(haltFile(etDate(), stateDir), JSON.stringify({reason, at: new Date().toISOString()}));
}

/**
 * @description Monday 00:00 ET of the ET week containing `now`.
 * @param {Date} now Clock reading.
 * @returns {Date} instant
 */
function etWeekStart(now) {
  const day = etDate(now);
  const noon = new Date(`${day}T12:00:00.000Z`);
  const back = (noon.getUTCDay() + 6) % 7; // Monday -> 0 ... Sunday -> 6
  noon.setUTCDate(noon.getUTCDate() - back);
  return etMidnight(noon);
}

/**
 * @description Sleeve figures for a snapshot, from the ledger state and the snapshot's own positions and open orders.
 *   Unreadable ledger state makes the sleeve unknown (buys then fail closed in the gate).
 * @param {string} stateDir State directory.
 * @param {Object[]} positions The agent's positions.
 * @param {Object[]} openOrders The agent's open orders.
 * @param {Object|null} [disputed] snapshot.disputed (see computeSleeve).
 * @param {string[]|null} [lagging] Symbols with fills that are not in the ledger yet; null: unknown. Their cost and proceeds
 *   are in no figure, so the sleeve is unknown.
 * @returns {{known: boolean, reasons: string[], cashUsd: (number|null), equityUsd: (number|null)}} sleeve
 */
function snapshotSleeve(stateDir, positions, openOrders, disputed = {}, lagging = []) {
  if(lagging === null || lagging.length) {
    const what = lagging ? lagging.join(', ') : 'unknown symbols';
    return {known: false, reasons: [`fills not in the ledger yet: ${what}`], cashUsd: null, equityUsd: null};
  }
  let loaded;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    return {known: false, reasons: ['sleeve state unreadable'], cashUsd: null, equityUsd: null};
  }
  const {known, reasons, cashUsd, equityUsd} = computeSleeve({
    sleeve: loaded ? loaded.sleeve : null,
    book: loaded ? loaded.book : {},
    positions,
    openOrders,
    disputed,
  });
  return {known, reasons, cashUsd, equityUsd};
}

/**
 * @description Whether an order certainly filled nothing. One whose filled quantity cannot be read may have.
 * @param {Object} o Order.
 * @returns {boolean} whether it filled nothing
 */
const isUnfilled = o => o.filled_qty !== null && o.filled_qty !== undefined && o.filled_qty !== '' && Number(o.filled_qty) === 0;

/**
 * @description Buy orders that one of the agents set out to cancel for a sell (conflict-log.js) and that were cancelled
 *   without filling anything. They count toward no limit. Any other cancelled order does, and so does one whose filled
 *   quantity cannot be read.
 * @param {Object[]} orders The agent's orders.
 * @param {Object} session Account session.
 * @param {string} stateDir The agent's state directory.
 * @param {Object} journal Journal.
 * @returns {Set<string>} order ids
 */
function conflictCancelledBuys(orders, {otherStateDir}, stateDir, journal) {
  const dirs = [stateDir, otherStateDir].filter(Boolean);
  const recorded = new Set(dirs.flatMap(dir => readConflictCancels(dir, journal).cancels.map(c => c.orderId)));
  const isCancelled = o => o.side === 'buy' && o.status === 'canceled' && isUnfilled(o) && recorded.has(o.id);
  return new Set(orders.filter(isCancelled).map(o => o.id));
}

/**
 * @description How many of today's orders count toward maxOrdersPerDay, conflict-cancelled buys left out.
 *   Swing: all of them, buys and sells in any state, or as many as its journal has as submitted if those are more.
 *   An agent of which only buys count (agents.js capCountsBuysOnly): each of today's orders, by id, that Alpaca lists or the
 *   journal has as submitted, but not a sell (one that does not say what it is counts as a buy), not one that Alpaca lists as
 *   rejected, nor one it lists as cancelled with nothing filled. An order that Alpaca refused has no id and is in neither. Nor
 *   are cancels: those are requests about an order, not orders.
 * @param {Object} p {agent, orders (this week's, listed), today (today's of those), submitted (today's order_submitted records),
 *   cancelled (ids of conflict-cancelled buys)}.
 * @returns {number} orders
 */
function ordersCountedToday({agent, orders, today, submitted, cancelled}) {
  const isCounted = id => !cancelled.has(id);
  const todays = today.filter(o => isCounted(o.id));
  const records = submitted.filter(r => isCounted(r.orderId));
  if(!agent.capCountsBuysOnly) {
    return Math.max(todays.length, records.length);
  }
  const listed = new Set(orders.map(o => o.id));
  const isVoid = o => (o.status === 'rejected' && !(Number(o.filled_qty) > 0)) || (o.status === 'canceled' && isUnfilled(o));
  const buys = todays.filter(o => o.side !== 'sell' && !isVoid(o));
  const unlisted = records.filter(r => r.side !== 'sell' && !listed.has(r.orderId));
  return buys.length + unlisted.length;
}

/**
 * @description When this agent last took a loss in each symbol, for rebuyCooldownMinutes. When that cannot be worked out it is
 *   unknown, which halts buys in the gate.
 * @param {Object} view View.
 * @param {Object} limits Frozen limits.
 * @param {Object} journal Journal.
 * @returns {Object|null} {[symbol]: time}; null when unknown, or when there is no such cooldown
 */
function lossTimes(view, {rebuyCooldownMinutes}, journal) {
  try {
    return rebuyCooldownMinutes === null ? null : lossFillTimes(view.ledgerFills());
  } catch(err) {
    journal.write('context_error', {source: 'losses', error: redactClip(err.message, 200)});
    return null;
  }
}

/**
 * @description How much of each position this agent bought today. From the ledger alone, as the positions are: shares that are
 *   not in the ledger yet are in no position either.
 * @param {Object} view View.
 * @param {string} today ET date.
 * @returns {Object} {[symbol]: exact quantity string}; a symbol not listed has none
 */
function boughtTodayQuantities(view, today) {
  const units = new Map();
  for(const f of view.ledgerFills().filter(x => x.side === 'buy' && etDate(new Date(x.transaction_time)) === today)) {
    units.set(f.symbol, (units.get(f.symbol) || 0n) + parseQty(f.qty));
  }
  return Object.fromEntries([...units].map(([symbol, n]) => [symbol, formatQty(n)]));
}

/**
 * @description The whole account's settled cash. When its fills cannot be read it is 0: no buys, and nothing else fails.
 * @param {Object} p {fills (promise: everyone's, since the lookback began), account, allOpenOrders, journal}.
 * @returns {Promise<{settledCashUsd: number, detail: Object}>} see estimateSettledCash
 */
async function settledCash({fills, account, allOpenOrders, journal}) {
  try {
    return estimateSettledCash(account, await fills, allOpenOrders);
  } catch(err) {
    const error = redactClip(err.message, 200);
    journal.write('settled_cash_unknown', {error});
    return {settledCashUsd: 0, detail: {error}};
  }
}

/**
 * @description Symbols this agent bought today: from its ledger, the fills published since, and its orders. A failed read of
 *   the fills leaves the other two.
 * @param {Object} p {view, orders, since, today, journal}.
 * @returns {Promise<string[]>} symbols
 */
async function boughtToday({view, orders, since, today, journal}) {
  const isBuyToday = f => f.side === 'buy' && etDate(new Date(f.transaction_time)) === today;
  let fills = [];
  try {
    fills = await view.getFillActivitiesSince(since);
  } catch(err) {
    journal.write('context_error', {source: 'own_fills', error: redactClip(err.message, 200)});
  }
  const bought = [...view.ledgerFills().filter(f => f.type === 'fill'), ...fills].filter(isBuyToday);
  const filledOrders = orders.filter(o => o.side === 'buy' && Number(o.filled_qty) > 0);
  return [...new Set([...bought, ...filledOrders].map(x => x.symbol))];
}

/**
 * @description The equity the drawdown halt measures: the sleeve's equity, or NaN when the sleeve is unknown (so an
 *   existing high-water mark fails closed and no new one is seeded from a bad value).
 * @param {*} sleeve snapshot.sleeve.
 * @returns {number} sleeve equity or NaN
 */
function sleeveEquity(sleeve) {
  return sleeve && sleeve.known === true && Number.isFinite(sleeve.equityUsd) ? sleeve.equityUsd : NaN;
}

/**
 * @description Drawdown halt state read from stored files only (never writes, never notifies): active when
 *   state/drawdown-halt.json exists, when the stored high-water mark or the equity is unreadable, or when equity is at or below
 *   hwm x (1 - drawdownHaltPct). Used by dry runs and for the fresh pre-gate snapshot.
 * @param {string} stateDir State directory.
 * @param {*} equity Sleeve equity (see sleeveEquity); NaN, null or garbage counts as unknown.
 * @param {Object} limits Frozen limits.
 * @returns {boolean} whether buys must be halted for drawdown
 */
function readDrawdownState(stateDir, equity, limits) {
  if(fs.existsSync(path.join(stateDir, 'drawdown-halt.json'))) {
    return true;
  }
  const hwmFile = path.join(stateDir, 'equity-hwm.json');
  if(!fs.existsSync(hwmFile)) {
    return false;
  }
  let hwm;
  try {
    ({hwm} = JSON.parse(fs.readFileSync(hwmFile, 'utf8')));
  } catch(err) {
    return true;
  }
  let eq = NaN;
  if(typeof equity === 'number' || (typeof equity === 'string' && equity.trim() !== '')) {
    eq = Number(equity); // null, undefined and booleans stay unknown (Number(null) would be 0)
  }
  if(!Number.isFinite(hwm) || hwm <= 0 || !Number.isFinite(eq)) {
    return true; // unknown high-water mark or equity: fail closed for buys
  }
  return eq <= hwm * (1 - limits.drawdownHaltPct);
}

/**
 * @description Starts the reads of symbols' assets and quotes.
 * @param {Object} raw Session's broker.
 * @param {string[]} symbols Symbols.
 * @returns {{assets: Map<string, Promise>, snapshots: Promise}} reads
 */
function startQuotes(raw, symbols) {
  const readAssets = symbols.map(s => () => raw.getAsset(s));
  const [snapshots, ...assets] = startAll([() => raw.getSnapshots(symbols), ...readAssets]);
  return {assets: new Map(symbols.map((s, i) => [s, assets[i]])), snapshots};
}

/**
 * @description Reads Alpaca's clock, and when it was asked and its answer arrived here: a slow read's time is in its timestamp
 *   already.
 * @param {Object} raw Session's broker.
 * @returns {Promise<{answer: Object, askedAt: string, at: string}>} the clock and the times (ISO)
 */
async function readClock(raw) {
  const askedAt = new Date().toISOString();
  const answer = await raw.getClock();
  return {answer, askedAt, at: new Date().toISOString()};
}

/**
 * @description Starts what a snapshot reads besides the positions and open orders, none of which depends on another: together
 *   with those, as one after the other they make the exits wait for half a minute when Alpaca is slow.
 * @param {Object} raw Session's broker.
 * @param {string[]} symbols Extra symbols to quote.
 * @param {Object} limits Frozen limits.
 * @param {{at: Date, held: string[]}} moment When, and the symbols held then.
 * @returns {Object} {at, since, symbols, clock, account, week, fills, assets, snapshots}: the last six are reads
 */
function startSnapshotReads(raw, symbols, limits, {at, held}) {
  const since = new Date(at.getTime() - (limits.unsettledLookbackDays * DAY_MS));
  const all = [...new Set([...symbols, ...held])];
  const readFills = (after, until) => raw.getFillActivitiesSince(after, until);
  const [clock, account, week, fills] = startAll([
    () => readClock(raw),
    () => raw.getAccount(),
    () => raw.getOrdersAnew(etWeekStart(at)),
    () => readWindows(readFills, since.getTime(), at.getTime()),
  ]);
  return {at, since, symbols: all, clock, account, week, fills, ...startQuotes(raw, all)};
}

/**
 * @description 20-day average dollar volume per symbol from recent daily bars. A failed fetch is journaled and
 *   yields no values (buys of those symbols then fail eligibility: fail closed).
 * @param {Object} broker Broker with getDailyBars.
 * @param {string[]} symbols Symbols.
 * @param {Object} limits Frozen limits (newListingSymbols gets the new-listing exception).
 * @param {Date} now Clock reading.
 * @param {Object} journal Journal.
 * @returns {Promise<Object<string, number>>} symbol -> average dollar volume
 */
async function avgDollarVolumes(broker, symbols, limits, now, journal) {
  const out = {};
  if(!symbols.length) {
    return out;
  }
  try {
    const bars = await broker.getDailyBars(symbols, new Date(now.getTime() - (ADV_BARS_DAYS * DAY_MS)));
    for(const s of symbols) {
      const adv = featuresForSymbol(s, (bars || {})[s] || [], limits).avgDollarVolume20d;
      if(Number.isFinite(adv)) {
        out[s] = adv;
      }
    }
  } catch(err) {
    journal.write('context_error', {source: 'bars_adv', error: err.message});
  }
  return out;
}

/**
 * @description Journals account warnings (the day-trade flags in paper mode), each once per ET day. What was already
 *   journaled today is read from the journal, so dry runs write no state for it. Numbers are ignored when comparing, so
 *   a daytrade_count that grows is still one warning a day.
 * @param {string[]} warnings From checkAccount.
 * @param {string} today ET date.
 * @param {string} logDir Journal directory.
 * @param {Object} journal Journal.
 * @returns {void}
 */
function journalWarningsOnce(warnings, today, logDir, journal) {
  if(!warnings.length) {
    return;
  }
  const key = w => String(w).replace(/[\d.]+/g, '#');
  const seen = new Set(readJournal(today, logDir).filter(r => r.event === 'account_guard_warning').map(r => key(r.warning)));
  for(const warning of warnings.filter(w => !seen.has(key(w)))) {
    journal.write('account_guard_warning', {warning});
  }
}

/**
 * @description Builds the broker snapshot the risk gate evaluates against. Code only, no LLM input.
 *   takenAt is the time BEFORE the first account read: retried reads can take a minute each, and the gate's age check
 *   must see that. What it reads is read together with the positions (startSnapshotReads), but used in the order written here,
 *   so that a read that fails does what it would do if they were made one by one.
 *   Positions, orders and fills are the agent's own (a session's view). Cash, margin, account status and settled cash are
 *   facts of the whole account, so those come from the raw account, all its orders and all its fills; allOpenOrders are
 *   everyone's (for conflicts.js). dayPnlUsd is the sleeve's (sleeve-close.js), NaN when unknown.
 *   disputed, buyBlocks and buyHalts are the account check's (account-session.js status). The check is made first, and the
 *   positions here are the ones it compared; when it cannot be made this throws.
 *   Adds the swing-trader fields: sleeve ({known, reasons, cashUsd, equityUsd}, see snapshotSleeve),
 *   drawdownHaltActive (read-only from stored state against sleeve equity; the monitor replaces it with
 *   updateHighWaterMark's result in paper mode), buySymbolsThisWeek (buy orders created since Monday 00:00 ET),
 *   lossCooldownUntil (loadCooldowns; null passes through so buys fail closed), lossFillTimes (lossTimes), ordersSubmittedToday
 *   (ordersCountedToday), avgDollarVolume20d, assets[s].name,
 *   todayEtDate, and dailyHaltNew (true only when this call wrote today's daily-loss halt file).
 * @param {Object} session From openAccountSession.
 * @param {Object} limits Frozen limits: the session's agent's, or this throws.
 * @param {Object} opts Options.
 * @param {string[]} opts.symbols Extra symbols to quote (plan symbols); held symbols are always included.
 * @param {Object} opts.accountGuard {reasons}.
 * @param {Object} opts.journal Journal.
 * @param {string} [opts.stateDir] State directory.
 * @param {string} [opts.logDir] Journal directory.
 * @param {boolean} [opts.deferBars] Leave avgDollarVolume20d empty ({}): only buys need it, and it takes a read (dollarVolumes).
 * @param {boolean} [opts.persistHalt] Write the sticky daily-loss halt file (false in dry runs).
 * @param {Function} [opts.beforeDailyHalt] Called with the day P&L just before that file is written, to alert.
 * @param {string|string[]} [opts.killSwitchPath] Kill switch path(s); any that exists is on. Default swing's.
 * @returns {Promise<Object>} snapshot
 */
async function buildSnapshot(session, limits, {
  symbols, accountGuard, journal, stateDir = STATE_DIR, logDir = LOG_DIR, persistHalt = true,
  killSwitchPath = getAgent('swing').killSwitchPaths, beforeDailyHalt = null, deferBars = false,
}) {
  assertLimitsOf(session.agent, limits);
  const {raw: broker} = session;
  const startReads = moment => startSnapshotReads(broker, symbols, limits, moment);
  const reads = await session.check(startReads) || startReads({at: new Date(), held: Object.keys(session.view.book())});
  const {view} = session;
  const {at: now, since} = reads;
  const today = etDate(now);
  const [clockRead, account, positions, openOrders, ordersThisWeek, allOpenOrders] = await Promise.all([
    reads.clock,
    reads.account,
    view.getPositions(),
    view.getOpenOrders(),
    view.getOrdersSince(etWeekStart(now), reads.week),
    broker.getOpenOrders(),
  ]);

  const acct = checkAccount(account, {blockSameDaySells: limits.blockSameDaySells, paper: isPaperMode(limits)});
  journalWarningsOnce(acct.warnings, today, logDir, journal);
  const guardReasons = [...accountGuard.reasons, ...acct.reasons];
  const settling = {fills: reads.fills, account, allOpenOrders, journal};
  const {settledCashUsd, detail: cashDetail} = await settledCash(settling);

  const heldSymbols = positions.map(p => p.symbol);
  const allSymbols = [...new Set([...symbols, ...heldSymbols])];
  // When the second look failed after its sync, the reads are the first one's, and the sync may have brought in a position.
  const unread = allSymbols.filter(s => !reads.symbols.includes(s));
  const more = unread.length ? startQuotes(broker, unread) : {assets: new Map(), snapshots: {}};
  const assets = {};
  await Promise.all(allSymbols.map(async (s) => {
    try {
      const a = await (reads.assets.get(s) || more.assets.get(s));
      assets[s] = {
        class: a.class,
        status: a.status,
        tradable: a.tradable,
        exchange: a.exchange,
        fractionable: a.fractionable,
        name: a.name,
      };
    } catch(err) {
      journal.write('asset_lookup_failed', {symbol: s, error: err.message});
    }
  }));

  const snapshots = {...await reads.snapshots, ...await more.snapshots};
  // ... or have shown that one is gone.
  reads.symbols.filter(s => !allSymbols.includes(s)).forEach(s => delete snapshots[s]);
  const quotes = {};
  for(const [s, snap] of Object.entries(snapshots)) {
    if(snap && snap.latestTrade && Number.isFinite(snap.latestTrade.p)) {
      quotes[s] = {price: snap.latestTrade.p, timestamp: snap.latestTrade.t};
    }
  }
  const avgDollarVolume20d = deferBars ? {} : await avgDollarVolumes(broker, Object.keys(quotes), limits, now, journal);

  const cancelled = conflictCancelledBuys(ordersThisWeek, session, stateDir, journal);
  const countedOrders = ordersThisWeek.filter(o => !cancelled.has(o.id));
  const todays = readJournal(today, logDir);
  const todayOrders = countedOrders.filter(o => etDate(new Date(o.created_at)) === today);
  const submitted = todays.filter(r => r.event === 'order_submitted');
  const counting = {agent: session.agent, orders: ordersThisWeek, today: todayOrders, submitted, cancelled};
  const symbolsBoughtToday = await boughtToday({view, orders: todayOrders, since, today, journal});
  const boughtTodayQty = boughtTodayQuantities(view, today);
  const {disputed, buyBlocks, buyHalts, lagging} = session.status();
  const sleeve = snapshotSleeve(stateDir, positions, openOrders, disputed, lagging);
  const {pnlUsd: dayPnlUsd, reason: dayPnlReason} = sleeveDayPnl(stateDir, sleeve, today);
  const dayPnlUnknown = sleeve.known ? dayPnlReason : null; // an unknown sleeve says why itself
  if(dayPnlUnknown && !todays.some(r => r.event === 'day_pnl_unknown')) {
    journal.write('day_pnl_unknown', {reason: dayPnlUnknown});
  }

  let dailyHaltActive = fs.existsSync(haltFile(today, stateDir));
  let dailyHaltNew = false;
  if(!dailyHaltActive && Number.isFinite(dayPnlUsd) && dayPnlUsd <= -limits.dailyLossLimitUsd) {
    if(persistHalt) {
      if(beforeDailyHalt) {
        beforeDailyHalt(dayPnlUsd);
      }
      writeDailyHalt(`day P&L ${dayPnlUsd.toFixed(2)} <= -${limits.dailyLossLimitUsd}`, stateDir);
      journal.write('daily_halt', {dayPnlUsd});
      dailyHaltNew = true;
    }
    dailyHaltActive = true;
  }

  return {
    agentId: session.agent.id, // whose snapshot it is: the gate takes no other
    takenAt: session.takenAt.toISOString(),
    killSwitchActive: activeKillSwitch(killSwitchPath) !== null,
    dailyHaltActive,
    dailyHaltNew,
    sleeve,
    drawdownHaltActive: readDrawdownState(stateDir, sleeveEquity(sleeve), limits),
    accountGuard: {ok: guardReasons.length === 0, reasons: guardReasons, warnings: acct.warnings},
    clock: clockRead.answer,
    clockAskedAt: clockRead.askedAt,
    clockReadAt: clockRead.at,
    account,
    positions,
    openOrders,
    allOpenOrders,
    disputed,
    buyBlocks,
    buyHalts,
    // Every order of this agent that Alpaca listed (created this week in any state, or open), by id.
    orderStates: Object.fromEntries([...ordersThisWeek, ...openOrders]
      .map(o => [o.id, {status: o.status, filledQty: Number(o.filled_qty) || 0}])),
    ordersSubmittedToday: ordersCountedToday(counting),
    symbolsBoughtToday,
    boughtTodayQty,
    buySymbolsThisWeek: [...new Set(countedOrders.filter(o => o.side === 'buy').map(o => o.symbol))],
    lossCooldownUntil: loadCooldowns(stateDir),
    lossFillTimes: lossTimes(view, limits, journal),
    avgDollarVolume20d,
    todayEtDate: today,
    settledCashUsd,
    cashDetail,
    assets,
    quotes,
    snapshots,
    dayPnlUsd,
    dayPnlUnknown,
  };
}

/**
 * @description The average dollar volumes of a snapshot taken with deferBars, for the symbols that are to be bought.
 * @param {Object} session From openAccountSession.
 * @param {Object} snapshot From buildSnapshot.
 * @param {string[]} symbols Symbols.
 * @param {Object} limits Frozen limits.
 * @param {Object} journal Journal.
 * @returns {Promise<Object<string, number>>} symbol -> average dollar volume (one that cannot be read has none)
 */
function dollarVolumes(session, snapshot, symbols, limits, journal) {
  const quoted = [...new Set(symbols)].filter(s => Object.prototype.hasOwnProperty.call(snapshot.quotes, s));
  return avgDollarVolumes(session.raw, quoted, limits, new Date(snapshot.takenAt), journal);
}

/**
 * @description Whether a failed submit may have reached Alpaca all the same: a timeout, a network failure, an answer whose
 *   body could not be read, a 408, a server error, or a resent order that Alpaca already has. Any other refusal (here, or a 4xx)
 *   did not.
 * @param {*} err Error.
 * @returns {boolean} may be at Alpaca
 */
function mayHaveReached(err) {
  return !!err && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.status >= 500 || err.status === 408
    || err.mayHaveArrived === true
    || (err instanceof TypeError && /fetch failed|terminated/.test(err.message)));
}

/**
 * @description Whether Alpaca refused the order itself: a 4xx that is not about the request (401 the keys, 408 the time it took,
 *   429 how many were made). An order refused here, before it was sent, is not one.
 * @param {*} err Error.
 * @returns {boolean} whether the order was refused
 */
function isOrderRefusal(err) {
  return err instanceof BrokerError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);
}

/**
 * @description Why an order may not be sent any more: too little of the session is left (limits.noSellsMinutesBeforeClose,
 *   noNewBuysMinutesBeforeClose). The gate has checked that, but the orders and cancels before this one took their time. The
 *   time is Alpaca's clock as the snapshot read it plus what has passed here since its answer arrived (since the
 *   snapshot began, when that is not known), or this Mac's own when that is later. The snapshot's own times may be Alpaca's
 *   (clockOffsetMs, alpaca-clock.js). Unknown is too late.
 * @param {string} side Order side; anything but 'sell' is a buy.
 * @param {*} closing {snapshot (clock, clockReadAt, takenAt, clockOffsetMs), limits}.
 * @param {number} nowMs This Mac's clock.
 * @returns {string|null} reason; null when it may be sent
 */
function nearCloseReason(side, closing, nowMs) {
  const {snapshot, limits} = closing || {};
  const {clock, clockReadAt, takenAt, clockOffsetMs = 0} = snapshot || {};
  const closeMs = Date.parse(clock && clock.next_close);
  if(!limits || !clock || clock.is_open !== true || Number.isNaN(closeMs)) {
    return 'market closed, or its close unknown';
  }
  const readMs = Date.parse(clockReadAt);
  const sinceMs = (Number.isNaN(readMs) ? Date.parse(takenAt) : readMs) - clockOffsetMs;
  const alpacaMs = Date.parse(clock.timestamp) + (nowMs - sinceMs);
  const left = (closeMs - (alpacaMs > nowMs ? alpacaMs : nowMs)) / 60000;
  const least = side === 'sell' ? limits.noSellsMinutesBeforeClose : limits.noNewBuysMinutesBeforeClose;
  if(!(left > 0)) {
    return 'the market has closed';
  }
  return left >= least ? null : `within ${least} minutes of market close`;
}

/**
 * @description Whether an order comes too late in the session (nearCloseReason): journals it and, for a sell, alerts (its position
 *   is unprotected). A buy's alert is the caller's.
 * @param {Object} order Gate-approved order.
 * @param {Object} p {closing, nowMs, journal, notify (or null), onNotSent}.
 * @returns {string|null} reason; null when it may be sent
 */
function stopNearClose(order, {closing, nowMs, journal, notify, onNotSent}) {
  const {clientOrderId, symbol, side, kind} = order;
  const reason = nearCloseReason(side, closing, nowMs);
  if(reason === null) {
    return null;
  }
  journal.write('order_not_sent_near_close', {clientOrderId, symbol, side, kind, reason});
  onNotSent(order);
  if(side === 'sell' && notify) {
    try {
      notify(
        `Trader: ${kind} sell of ${symbol} not sent: ${reason}. It is tried again in the next session.`,
        {title: 'Trader alert', thread: 'ops', priority: 'high'},
        {id: `near_close:${clientOrderId}`, durable: true, exit: {symbol, why: reason}},
      );
    } catch(e) {
      journal.write('notify_failed', {symbol, error: redactClip(e.message, 200)});
    }
  }
  return reason;
}

/**
 * @description Submits gate-approved orders, one at a time. Stops (submitting nothing further) when the
 *   kill switch appears or the cycle has run longer than the deadline. The deadline stops a cycle that
 *   stalled (e.g. on a slow network call) from submitting stale decisions when it resumes. It does NOT free
 *   a lock held by a hung or pid-reused holder: such a lock blocks later cycles (journaled as skip_locked and
 *   surfaced in the end-of-day report) until a person deletes state/cycle.lock. Each order is left out, journaled and alerted, once
 *   too little of the session is left for its side (nearCloseReason): nothing is ever submitted after the close.
 * @param {Object} p
 * @param {Object[]} p.approved
 * @param {Object} p.broker
 * @param {Object} p.journal
 * @param {number} p.cycleStartedAt - ms epoch
 * @param {string[]} [p.errors]
 * @param {number} [p.deadlineMs]
 * @param {Function} [p.now]
 * @param {string|string[]} [p.killSwitchPath] Kill switch path(s); any that exists is on. Default swing's.
 * @param {Function} [p.notify] - (message, {title}, meta); called for every sell order that failed, or whose answer was lost
 *   (meta.exit: {symbol, why})
 * @param {Function} [p.onSent] - (approved); called for every order that was, or may have been, submitted
 * @param {Function} [p.onRejected] - (approved); called for every order that Alpaca refused
 * @param {Function} [p.onNotSent] - (approved); called for every order left out because of the close
 * @param {Object} p.closing {snapshot, limits} the orders were approved with. Without it nothing is sent.
 * @returns {Promise<Object[]>} submitted orders
 */
async function submitApproved({
  approved, broker, journal, cycleStartedAt, errors = [], deadlineMs = CYCLE_DEADLINE_MS, now = Date.now,
  killSwitchPath = getAgent('swing').killSwitchPaths, notify = null, onSent = () => {}, onRejected = () => {}, onNotSent = () => {},
  closing = null,
}) {
  const submitted = [];
  const lateBuys = []; // [symbol, reason]
  const isLate = (a) => {
    const reason = stopNearClose(a, {closing, nowMs: now(), journal, notify, onNotSent});
    if(reason !== null && a.side !== 'sell') {
      lateBuys.push([a.symbol, reason]);
    }
    return reason !== null;
  };
  for(const a of approved) {
    const elapsed = now() - cycleStartedAt;
    if(!Number.isFinite(elapsed) || elapsed > deadlineMs) {
      journal.write('deadline_exceeded', {elapsedMs: elapsed, deadlineMs, skipped: approved.length - submitted.length});
      break;
    }
    if(activeKillSwitch(killSwitchPath)) {
      journal.write('halt', {reason: 'kill switch appeared mid-cycle; remaining orders not submitted'});
      break;
    }
    if(!isLate(a)) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const order = await broker.submitOrder(a);
        submitted.push(order);
        onSent(a);
        journal.write('order_submitted', {
          orderId: order.id,
          clientOrderId: order.client_order_id,
          symbol: order.symbol,
          side: order.side,
          qty: order.qty,
          limitPrice: order.limit_price,
          type: order.type,
          status: order.status,
        });
      } catch(err) {
        errors.push(err.message);
        const maybeSent = mayHaveReached(err);
        if(maybeSent) {
          onSent(a);
        } else if(isOrderRefusal(err)) {
          onRejected(a);
        }
        const {clientOrderId, symbol, side, kind} = a;
        journal.write('order_error', {clientOrderId, symbol, side, kind, error: err.message, ...maybeSent ? {maybeSent} : {}});
        if(a.side === 'sell' && notify) {
          // Every failed sell (stop, target, exit, trim) is surfaced, not once per day: the position is unprotected. One that may
          // have arrived is not called a failure: the next run sees whether it did (monitor-stages.js alertAboutExits).
          const why = redactClip(err.message, 150);
          try {
            notify(
              maybeSent ? `Trader: ${kind} sell of ${symbol} was sent but Alpaca's answer was lost (${why}); checking next run.`
                : `Trader: ${kind} sell of ${symbol} failed: ${why}`,
              {title: 'Trader alert', thread: 'ops', priority: 'high'},
              {
                id: `sell_failed:${a.clientOrderId}`,
                durable: true,
                exit: {symbol, why: maybeSent ? `its answer was lost: ${why}` : why},
              },
            );
          } catch(e) {
            journal.write('notify_failed', {symbol: a.symbol, error: redactClip(e.message, 200)});
          }
        }
      }
    }
  }
  if(lateBuys.length && notify) {
    const list = lateBuys.map(([symbol]) => symbol).join(', ');
    try {
      notify(`Trader: ${list} buy${lateBuys.length === 1 ? '' : 's'} not sent: ${lateBuys[0][1]}.`, {title: 'Trader', thread: 'ops'});
    } catch(e) {
      journal.write('notify_failed', {symbols: list, error: redactClip(e.message, 200)});
    }
  }
  return submitted;
}

module.exports = {
  buildSnapshot,
  dollarVolumes,
  readDrawdownState,
  snapshotSleeve,
  sleeveEquity,
  loadAgentConfig,
  nearCloseReason,
  stopNearClose,
  submitApproved,
  CYCLE_DEADLINE_MS,
};
