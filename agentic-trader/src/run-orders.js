/*
 * From intents to orders, for a run of either agent, under the account lock: what may go to the gate, the second look at the
 * prices of stops and targets, the gate, wash-trade conflicts and the submit. Shared by the monitor's stages (swing) and the
 * day runner; everything about the agent comes from the run and its session.
 */

const {redactClip, readJournal} = require('./journal');
const {notifyOnce} = require('./notify');
const {dollarVolumes, stopNearClose, submitApproved} = require('./cycle');
const {resolveConflicts, blockingBuys, cancelOwnBuys} = require('./conflicts');
const {recordRejection, clearRejections} = require('./conflict-log');
const {SAME_DAY_REASON} = require('./same-day');
const {updateEntries} = require('./plan');
const {evaluate} = require('./risk-gate');
const {withDeadline} = require('./deadline');
const {activeKillSwitch} = require('./agents');
const {readPlan} = require('./check-in');
const {recordOrderFills} = require('./run-account');
const {inTimeOf} = require('./alpaca-clock');

const EXIT_KINDS = new Set(['stop', 'target', 'exit', 'trim']);
// Sells that one price triggers. The others (a plan's exit or trim) need no second look.
const PRICE_KINDS = new Set(['stop', 'target']);
// Widest live quote, as a share of its mid, that can stand in for a second trade.
const MAX_QUOTE_SPREAD = 0.02;
// Another run of this agent may have submitted an order moments ago that Alpaca's lists don't show yet.
const RECENT_ORDER_MS = 60e3;
// Cancelling an order can take 47 s. After this long no further one is started, so the watchdog leaves the run alone.
const CONFLICT_BUDGET_MS = 60e3;

/**
 * @description Leaves out intents for a symbol that another run of this agent submitted an order for moments ago: a run
 *   that waited for the lock reads the account right after that submission, when Alpaca may not show the order, its fill or
 *   the changed position yet, and would repeat it. A buy is always held back; a sell after an order Alpaca does not list,
 *   or after a sell that (partly) filled, whose position may lag. The next run picks the symbol up again.
 * @param {Object} run Run state.
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot (orderStates).
 * @returns {Object[]} intents to gate
 */
function dropRecentlyOrdered(run, intents, snapshot) {
  const {journal, logDir, summary, today} = run;
  const now = Date.now();
  const listed = snapshot.orderStates || {};
  const blocksSell = (r) => {
    const order = Object.prototype.hasOwnProperty.call(listed, r.orderId) ? listed[r.orderId] : null;
    return !order || (r.side !== 'buy' && (order.status === 'filled' || order.filledQty > 0));
  };
  const recent = new Map(); // symbol -> whether a sell is held back too
  for(const r of readJournal(today, logDir)) {
    const age = now - Date.parse(r.ts);
    if(r.event === 'order_submitted' && r.cycleId !== summary.runId && age >= 0 && age < RECENT_ORDER_MS) {
      recent.set(r.symbol, blocksSell(r) || recent.get(r.symbol) === true);
    }
  }
  return intents.filter((i) => {
    const skip = recent.has(i.symbol) && (i.side !== 'sell' || recent.get(i.symbol));
    if(skip) {
      journal.write('order_skipped_recent', {symbol: i.symbol, side: i.side, kind: i.kind, reason: 'another run just ordered it'});
    }
    return !skip;
  });
}

/**
 * @description What may go to the gate: not a symbol this run already sent an order for (a sell is never repeated, and a
 *   symbol is never bought and sold in one run), no buys when something halted them, beyond the run's cap on buy intents, or whose
 *   news could not be read.
 * @param {Object} run Run state (ordered: symbols sent so far; gatedBuys: buy intents gated so far; newsKnown: null when
 *   no buy depends on it).
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot.
 * @returns {Object[]} intents
 */
function allowedIntents(run, intents, snapshot) {
  const {journal, limits, ordered, buyHalts, summary} = run;
  const left = dropRecentlyOrdered(run, intents.filter(i => !ordered.has(i.symbol)), snapshot);
  const reject = (intent, reasons) => {
    journal.write('gate_rejected', {intent, reasons});
    summary.rejected += 1;
    return false;
  };
  let room = limits.maxProposalsPerCycle - run.gatedBuys;
  return left.filter((i) => {
    if(i.side !== 'buy') {
      return true;
    }
    if(buyHalts.length) {
      return reject(i, ['buys halted', ...buyHalts]);
    }
    if(run.newsKnown && !run.newsKnown.has(i.symbol)) {
      journal.write('buy_held_no_news', {symbol: i.symbol, kind: i.kind});
      return false;
    }
    if(run.gatedBuys > 0 && room <= 0) {
      return reject(i, [`more than maxProposalsPerCycle (${limits.maxProposalsPerCycle}) intents`]);
    }
    room -= 1;
    return true;
  });
}

/**
 * @description Says that an exit could not be sent: once per key and day, or as the run collects them (run.exitFailed).
 * @param {Object} run Run state (exitFailed: called with the symbol and why, instead of an alert).
 * @param {Object} p {symbol, key, message, why}.
 * @returns {void}
 */
function alertExit(run, {symbol, key, message, why}) {
  if(run.exitFailed) {
    run.exitFailed(symbol, why);
    return;
  }
  const high = {thread: 'ops', priority: 'high'};
  notifyOnce(run, `exit-alerts-${run.today}.json`, key, message, 'Trader alert', high, true);
}

/**
 * @description Journals a refused intent and, for an exit, alerts once per symbol and day.
 * @param {Object} run Run state.
 * @param {Object} intent Intent.
 * @param {string[]} reasons Reasons.
 * @param {string} [alertKey] Daily key of the alert (default: the symbol, for "Couldn't sell X").
 * @returns {void}
 */
function refuse(run, intent, reasons, alertKey) {
  run.journal.write('gate_rejected', {intent, reasons});
  run.summary.rejected += 1;
  const i = intent || {};
  if(i.side === 'sell' && EXIT_KINDS.has(i.kind)) {
    const reason = reasons.find(x => x !== 'batch halted') || reasons[0] || 'unknown';
    const message = `Couldn't sell ${i.symbol}: ${reason}`;
    alertExit(run, {symbol: i.symbol, key: alertKey || i.symbol, message, why: reason});
  }
}

/**
 * @description Reads quotes again, quickly, each attempt bounded.
 * @param {Object} run Run state.
 * @param {string[]} symbols Symbols.
 * @param {number} attempts Attempts.
 * @param {number} until Time (ms) by which to be done; no attempt lasts longer.
 * @returns {Promise<{quotes: Object, error: (string|null)}>} quotes as the broker returns them ({} when every attempt failed)
 */
async function readQuotesAgain({broker, deadlines}, symbols, attempts, until) {
  const read = () => broker.getSnapshots(symbols, {quick: true});
  let error = null;
  for(let i = 0; i < attempts; i += 1) {
    const ms = Math.max(1, Math.min(deadlines.secondLookMs, until - Date.now()));
    try {
      // eslint-disable-next-line no-await-in-loop
      const {expired, value} = await withDeadline(ms, 0, read);
      if(!expired) {
        return {quotes: value || {}, error: null};
      }
      error = 'timed out';
    } catch(err) {
      error = redactClip(err.message, 200);
    }
  }
  return {quotes: {}, error};
}

/**
 * @description The middle of a live quote, when it can be trusted: both sides above 0, not crossed, and at most 2% apart.
 * @param {*} quote latestQuote.
 * @returns {number} mid, or NaN
 */
function quoteMid(quote) {
  const {bp, ap} = quote || {};
  const isTwoSided = Number.isFinite(bp) && Number.isFinite(ap) && bp > 0 && ap >= bp;
  const mid = isTwoSided ? (bp + ap) / 2 : NaN;
  return ap - bp <= MAX_QUOTE_SPREAD * mid ? mid : NaN;
}

/**
 * @description What a later read says about a symbol's price.
 * @param {Object} firstTrade The first read's latestTrade.
 * @param {*} again The symbol's row of the later read.
 * @returns {{kind: string, price?: number, timestamp?: string}} kind: 'new' (a later trade), 'quote' (the same trade, but a
 *   usable live quote: its mid, with the trade's own time, so the gate still sees how old the trade is), 'same' (the same
 *   trade and no usable quote) or 'none' (nothing usable)
 */
function readAgain(firstTrade, again) {
  const trade = again && again.latestTrade;
  if(!trade || !Number.isFinite(trade.p) || !(trade.p > 0) || !(Date.parse(trade.t) >= Date.parse(firstTrade.t))) {
    return {kind: 'none'};
  }
  if(trade.t !== firstTrade.t) {
    return {kind: 'new', price: trade.p, timestamp: trade.t};
  }
  const mid = quoteMid(again.latestQuote);
  return Number.isFinite(mid) ? {kind: 'quote', price: mid, timestamp: trade.t} : {kind: 'same'};
}

/**
 * @description Second prices for symbols. The same trade seen twice confirms nothing: the live quote decides then, or, with
 *   no usable quote, one extra read after a short wait. Everything stays within deadlines.secondLookTotalMs.
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @param {string[]} symbols Symbols.
 * @returns {Promise<Map<string, {price: number, timestamp: string}|null>>} symbol -> second price, or null: none to be had
 */
async function secondPrices(run, snapshot, symbols) {
  const {journal, deadlines} = run;
  const until = Date.now() + deadlines.secondLookTotalMs;
  const firstTrade = s => snapshot.snapshots[s].latestTrade;
  const read = await readQuotesAgain(run, symbols, 2, until);
  const found = new Map(symbols.map(s => [s, readAgain(firstTrade(s), read.quotes[s])]));
  const unread = symbols.filter(s => found.get(s).kind === 'none');
  if(unread.length) {
    journal.write('second_quote_failed', {symbols: unread, error: read.error || 'no usable price'});
  }
  const note = (symbol, path, price) => journal.write('second_look_same_trade', {symbol, path, price});
  for(const s of symbols.filter(x => found.get(x).kind === 'quote')) {
    note(s, 'quote', found.get(s).price);
  }
  const same = symbols.filter(s => found.get(s).kind === 'same');
  if(same.length && until - Date.now() <= deadlines.secondLookWaitMs) {
    same.forEach(s => note(s, 'no_time_left'));
  } else if(same.length) {
    await new Promise((resolve) => {
      setTimeout(resolve, deadlines.secondLookWaitMs);
    });
    const extra = await readQuotesAgain(run, same, 1, until);
    const paths = {new: 'reread_new_trade', quote: 'reread_quote', same: 'still_same_trade', none: 'reread_failed'};
    for(const s of same) {
      const again = readAgain(firstTrade(s), extra.quotes[s]);
      found.set(s, again);
      note(s, paths[again.kind], again.price);
    }
  }
  return new Map(symbols.map((s) => {
    const {price, timestamp} = found.get(s);
    return [s, price === undefined ? null : {price, timestamp}];
  }));
}

/**
 * @description A second look at the price before a stop or target is sold, so that one bad print cannot do it. The sell is
 *   refused only when the second price is back on the safe side of the trigger AND more than maxSellDeviationPct away from
 *   the first; a price that only hovers around its trigger still sells. A stop is then priced, and gated, on the second price; a target on the lower of the two, so it does not rest
 *   above the market. When there is no second price to be had, the sell goes out on the first.
 * @param {Object} run Run state (sellLimit: (price, limits) => the limit a sell goes at).
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot.
 * @param {Object} plan Plan the intents came from (for the triggers).
 * @returns {Promise<{intents: Object[], snapshot: Object}>} what to gate, with the prices the orders were set from in place
 */
async function secondLook(run, intents, snapshot, plan) {
  const {limits, simulateOpen} = run;
  const isWatched = i => i.side === 'sell' && PRICE_KINDS.has(i.kind);
  const symbols = [...new Set(intents.filter(isWatched).map(i => i.symbol))];
  if(!symbols.length) {
    return {intents, snapshot};
  }
  const seconds = await secondPrices(run, snapshot, symbols);
  const exitPlans = new Map(plan.entries.map(e => [e.id, e.exitPlan]));
  const quotes = {...snapshot.quotes};
  const out = [];
  for(const i of intents) {
    const second = isWatched(i) ? seconds.get(i.symbol) : null;
    if(second) {
      const first = snapshot.quotes[i.symbol];
      const isStop = i.kind === 'stop';
      const {stopPrice, targetPrice} = exitPlans.get(i.plan_entry_id);
      const isPast = isStop ? second.price <= stopPrice : second.price >= targetPrice;
      // Float noise must not turn a move of exactly the band into a refusal.
      const isNear = Math.abs(second.price - first.price) <= (first.price * limits.maxSellDeviationPct) + 1e-9;
      if(isPast || isNear) {
        const price = isStop ? second.price : Math.min(first.price, second.price);
        quotes[i.symbol] = {price, timestamp: simulateOpen ? first.timestamp : second.timestamp};
        out.push({...i, limit_price: run.sellLimit(price, limits)});
      } else {
        const back = isStop ? `above its stop (${stopPrice})` : `below its target (${targetPrice})`;
        refuse(run, i, [`price is back ${back}: ${first.price}, then ${second.price}`], `second_look:${i.symbol}`);
      }
    } else {
      out.push(i);
    }
  }
  return {intents: out, snapshot: {...snapshot, quotes}};
}

/**
 * @description Closes the plan's buys of symbols whose own resting buy was cancelled for a sell: the position is being sold, so
 *   they must not be sent again. They become holds, which keep the stop and target until the shares are gone.
 * @param {Object} run Run state.
 * @param {Object[]} cancelled From resolveConflicts.
 * @returns {void}
 */
function closeOwnBuys({journal, stateDir, session}, cancelled) {
  const symbols = new Set(cancelled.filter(c => c.agent === session.agent.id).map(c => c.symbol));
  const {plan} = readPlan(stateDir);
  const isBuy = e => e.status === 'active' && (e.action === 'buy' || e.action === 'add') && symbols.has(e.symbol);
  const updates = (plan ? plan.entries : []).filter(isBuy).map(e => ({...e, action: 'hold', entry: null, targetUsd: null}));
  if(!updates.length) {
    return;
  }
  try {
    updateEntries(plan, updates, stateDir);
    updates.forEach(e => journal.write('plan_entry_marked', {id: e.id, symbol: e.symbol, change: 'converted_to_hold'}));
  } catch(err) {
    journal.write('plan_mark_failed', {ids: updates.map(e => e.id), error: redactClip(err.message, 200)});
  }
}

/**
 * @description Submits gate-approved orders. Those without a conflict go first; then, one at a time, sells that an open buy
 *   of either agent stands in the way of, once that buy is cancelled. A sell whose conflict cannot be cleared is withheld
 *   (alerted) until the next run; one whose symbol has had its cancels for today goes out beside the buy (alerted); a buy is
 *   skipped while the other agent sells its symbol. Nothing is cancelled for a sell that comes too late in the session.
 * @param {Object} run Run state (prepareView: called with the view the orders go through, before the first is sent; conflictUntil:
 *   time after which no cancel is started, if it is the run's own; clockNow: the time (ms) the close goes by;
 *   submitDeadlineMs: how long after startedAt orders may be started, if it is the run's own; time: {offsetMs}).
 * @param {Object[]} approved Gate-approved orders.
 * @param {Object} snapshot Snapshot they were approved with (allOpenOrders: everyone's).
 * @param {number} startedAt When this stage began, by the Mac's clock.
 * @returns {Promise<void>}
 */
async function submitWithoutConflicts(run, approved, snapshot, startedAt) {
  const {journal, summary, isDry, session, killSwitchPath, notify, stateDir, limits} = run;
  const {allOpenOrders} = snapshot;
  const closing = {snapshot, limits};
  const onNotSent = a => run.unsent.add(a.symbol);
  const isInTime = a => a.side !== 'sell'
    || stopNearClose(a, {closing, nowMs: run.clockNow(), journal, notify: isDry ? null : notify, onNotSent}) === null;
  const {agent, view} = session;
  if(run.prepareView) {
    run.prepareView(view);
  }
  const onSent = a => a.side === 'sell' && run.soldQty.set(a.symbol, a.qty);
  const until = run.conflictUntil || Date.now() + CONFLICT_BUDGET_MS;
  const submit = async (list, onRejected = () => {}) => {
    const {errors} = summary;
    const hooks = {notify, onSent, onRejected, onNotSent, closing, now: run.clockNow};
    if(run.submitDeadlineMs) {
      hooks.deadlineMs = run.submitDeadlineMs;
    }
    const cycleStartedAt = startedAt + run.time.offsetMs;
    const shared = {broker: view, journal, cycleStartedAt, errors, killSwitchPath, ...hooks};
    const submitted = await submitApproved({...shared, approved: list});
    summary.submitted += submitted.length;
    const accepted = new Set(submitted.map(o => o.client_order_id));
    list.filter(a => a.side === 'sell' && accepted.has(a.clientOrderId))
      .forEach(a => clearRejections(stateDir, a.symbol, {now: new Date(), journal}));
  };
  const resolve = async (intents) => {
    const res = await resolveConflicts({intents, allOpenOrders, broker: view, agent, journal, stateDir, isDry, until});
    closeOwnBuys(run, res.cancelled);
    res.skipped.forEach(a => run.unsent.add(a.symbol));
    for(const {intent, reason} of res.withheld) {
      run.unsent.add(intent.symbol);
      const why = `an open buy of it is in the way (${redactClip(reason, 120)})`;
      const message = `Trader: ${intent.symbol} ${intent.kind} not sent: ${why}. The next run tries again.`;
      alertExit(run, {symbol: intent.symbol, key: `conflict:${intent.symbol}`, message, why});
    }
    for(const intent of res.capped) {
      notifyOnce(
        run,
        `exit-alerts-${run.today}.json`,
        `conflict_cap:${intent.symbol}`,
        `Trader: ${intent.symbol} ${intent.kind} sent beside an open buy of it: Alpaca refused its sells after the buys in the `
          + 'way were cancelled, so no more are cancelled today.',
        'Trader alert',
        {thread: 'ops', priority: 'high'},
        true,
      );
    }
    return res.send;
  };
  if(isDry) {
    for(const a of await resolve(approved.filter(isInTime))) {
      onSent(a);
      journal.write('dry_run_not_submitted', {symbol: a.symbol, side: a.side, qty: a.qty, limitPrice: a.limitPrice, kind: a.kind});
    }
    return;
  }
  const isBlocked = a => blockingBuys(a, allOpenOrders).length > 0;
  await submit(await resolve(approved.filter(a => !isBlocked(a) && isInTime(a))));
  for(const a of approved.filter(isBlocked)) {
    if(activeKillSwitch(killSwitchPath)) {
      // eslint-disable-next-line no-await-in-loop
      await submit([a]); // journals the halt, sends nothing
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const ready = await resolve([a].filter(isInTime));
    // eslint-disable-next-line no-await-in-loop
    await submit(ready, x => recordRejection(stateDir, x.symbol, {now: new Date(), journal}));
  }
}

/**
 * @description Cancels the agent's own open buys of symbols whose exit is due but was refused because all of it was bought today:
 *   it must not keep buying a stock at its stop. Their plan entries are closed.
 * @param {Object} run Run state.
 * @param {Object[]} rejected From the gate.
 * @param {Object[]} allOpenOrders Everyone's open orders.
 * @returns {Promise<void>}
 */
async function cancelBuysOfRefusedExits(run, rejected, allOpenOrders) {
  const {journal, isDry, session, stateDir, killSwitchPath} = run;
  const isSameDay = r => r.reasons.length > 0 && r.reasons.every(x => x === SAME_DAY_REASON);
  const intents = rejected.filter(isSameDay).map(r => r.intent);
  if(!intents.length || activeKillSwitch(killSwitchPath)) {
    return;
  }
  const until = Date.now() + CONFLICT_BUDGET_MS;
  const {agent, view} = session;
  const res = await cancelOwnBuys({intents, allOpenOrders, broker: view, agent, journal, stateDir, isDry, until});
  closeOwnBuys(run, res.cancelled);
  for(const {symbol, reason} of res.failed) {
    notifyOnce(
      run,
      `exit-alerts-${run.today}.json`,
      `own_buy:${symbol}`,
      `Trader: ${symbol}'s exit is due but its own open buy was not cancelled (${redactClip(reason, 120)}). `
        + 'The next run tries again.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
}

/**
 * @description Gates the intents (stops and targets after a second look) and submits what was approved (or, dry, journals
 *   it).
 * @param {Object} run Run state.
 * @param {Object[]} wanted Intents.
 * @param {Object} taken Fresh snapshot.
 * @param {{startedAt: number, cycleId: string, plan: Object}} opts When this stage began (the submit deadline counts from
 *   here), the id its client order ids carry (different per stage, so they never repeat), and the plan of the intents. afterGate:
 *   called with the gate's result before anything is sent. isConfirmed: these exits need no second look at the price (they are
 *   only sent again).
 * @returns {Promise<Object>} gate result
 */
async function gateAndSubmit(run, wanted, taken, opts) {
  const {startedAt, cycleId, plan, afterGate = () => {}, isConfirmed = false} = opts;
  const {journal, summary, limits, session: {agent}} = run;
  const looked = isConfirmed ? {intents: wanted, snapshot: taken} : await secondLook(run, wanted, taken, plan);
  const {intents} = looked;
  const snapshot = inTimeOf(run, looked.snapshot);
  const result = evaluate({intents}, snapshot, limits, {now: new Date(run.clockNow()), cycleId, agent});
  for(const r of result.rejected) {
    refuse(run, r.intent, r.reasons);
  }
  for(const a of result.approved) {
    journal.write('gate_approved', {order: a});
    const {tradable, fractionable} = (snapshot.assets || {})[a.symbol] || {};
    if(a.side === 'sell' && (tradable !== true || (!Number.isInteger(a.qty) && typeof fractionable !== 'boolean'))) {
      journal.write('sell_without_asset_data', {symbol: a.symbol, kind: a.kind, qty: a.qty});
    }
  }
  summary.approved += result.approved.length;
  run.gatedBuys += intents.filter(i => i.side === 'buy').length;
  // Counted as sent even if the submit fails: it may have reached Alpaca all the same.
  result.approved.forEach(a => run.ordered.add(a.symbol));
  afterGate(result);
  if(result.approved.length) {
    await submitWithoutConflicts(run, result.approved, snapshot, startedAt);
  }
  await cancelBuysOfRefusedExits(run, result.rejected, snapshot.allOpenOrders);
  return result;
}

/**
 * @description Gates and submits buys, once the sells are out: first reads what only buys need.
 * @param {Object} run Run state.
 * @param {Object[]} intents Intents; those that are not buys are left out.
 * @param {Object} snapshot Snapshot.
 * @param {Object} opts See gateAndSubmit, and sentBefore: how many symbols were sent before the snapshot was taken.
 * @returns {Promise<Object>} gate result
 */
async function gateBuys(run, intents, snapshot, opts) {
  const {session, limits, journal} = run;
  const buys = intents.filter(i => i.side === 'buy');
  const [avgDollarVolume20d] = await Promise.all([
    dollarVolumes(session, snapshot, buys.map(i => i.symbol), limits, journal),
    recordOrderFills(run),
  ]);
  // The sells just sent count toward the day's orders, as they do when the gate sees them in one batch with the buys (or do not,
  // for an agent of which only buys count).
  const sent = session.agent.capCountsBuysOnly ? 0 : run.ordered.size - run.unsent.size - opts.sentBefore;
  const after = {...snapshot, avgDollarVolume20d, ordersSubmittedToday: snapshot.ordersSubmittedToday + sent};
  return gateAndSubmit(run, allowedIntents(run, buys, after), after, opts);
}

module.exports = {allowedIntents, gateAndSubmit, gateBuys};
