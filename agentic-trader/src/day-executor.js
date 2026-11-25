/*
 * The day agent's executor: turns its plan, its holdings and a code-built snapshot into order intents, cancels and
 * events. Pure: no I/O, no clock reads, no mutation of inputs. The risk gate decides what becomes an order (evaluate)
 * or a cancel (approveCancel).
 *
 * Every holding is sold by its deadline, whatever the plan says. The first of these that holds sells all that is
 * sellable:
 *   1. overdue: the session of its deadline is over (or it was bought after its own deadline);
 *   2. deadline: 30 minutes before the close of its last day (market-calendar.js), until it is gone;
 *   3. shortened: a plan of a later day than its purchase made it same_day, so it is sold at once;
 *   4. stop; 5. target: the holding's own, recorded when it was bought (holdings.js). A later plan only tightens them;
 *   6. Claude's exit.
 * Trims and adds do not exist, and a holding worth under $1.05 (Alpaca's smallest order is $1) is left alone: dust. Its
 * symbol cannot be bought again while it is held, as a rebuy would take over the dust's purchase time and deadline. Sells go
 * 1% under the last price, 2% in the last 10 minutes; one that rests above that for more than a check is cancelled,
 * when its successor is sure to be taken, and that is sent by the next call. There is never a second sell beside an
 * open one.
 *
 * Entries are the last planning session's: they end when the next one starts, after 90 minutes, or at the buy cutoff,
 * and what is still open of them then is cancelled. Nothing is bought that is held, has an open order or is blocked,
 * or while the calendar is unknown.
 */

const {agentOfClientOrderId, getAgent} = require('./agents');
const {ceilCents, entrySize, isSuspectedSplit, makeIntent, num} = require('./executor');
const {DUST_UNITS, isPrice, readFacts, tightenFacts} = require('./holdings');
const {assertLimitsOf} = require('./limits');
const {closeOf, coversDay, deadlineOf, isHorizon, nextSessionStart} = require('./market-calendar');
const {cooldownReasons, maxPositionUsdFor} = require('./risk-gate');
const {etDate} = require('./time');

const MINUTE_MS = 60000;
const DUST = Number(DUST_UNITS) / 1e9;
// Alpaca refuses an order worth less than $1, and a sell goes up to 2% under the last price.
const MIN_HOLDING_USD = 1.05;
// How far under the last price a sell goes, and in the last minutes before the close.
const EXIT_PCT = 0.01;
const LATE_EXIT_PCT = 0.02;
const LATE_MINUTES = 10;
// An exit older than this has had its check.
const REPRICE_AFTER_MS = 4 * MINUTE_MS;
// A cancel and its successor's approval take up to this long.
const REPRICE_MINUTES = 3;
const REPRICE_MS = MINUTE_MS;
const ENTRY_MAX_AGE_MS = 90 * MINUTE_MS;
// An order's time is Alpaca's, its entry's this Mac's.
const CLOCK_SKEW_MS = MINUTE_MS;
const FUTURE_MS = 5000;
// Without a readable record: the stop, under average cost.
const DEFAULT_STOP_PCT = 0.05;
const MAX_ID_LENGTH = 100;
// A position that no holding says anything about.
const NO_FACTS = {horizon: null, stop: null, target: null};
const UNKNOWN_HOLDING = Object.freeze({firstFillTime: null, planEntryId: null, clientOrderIds: [], ...NO_FACTS});
// Classes in order of priority, and what each is called in the ledger (lots.js EXIT_REASONS).
const REASON_OF = new Map([
  ['overdue', 'overdue'], ['deadline', 'deadline'], ['shortened', 'horizon_shortened'], ['stop', 'stop'],
  ['target', 'target'], ['exit', 'plan_exit'],
]);
const CLASSES = [...REASON_OF.keys()];
const KINDS = ['stop', 'target', 'exit'];
const KIND_RE = /-(exit|stop|target)-\d+$/;

/**
 * @description The limit price of a sell: 1% under a price, 2% in the last 10 minutes, never past maxSellDeviationPct,
 *   in whole cents (rounded up, as the gate does).
 * @param {number} price Last price.
 * @param {{left: (number|null), limits: Object}} o Minutes to the close (null: unknown) and limits.
 * @returns {number} limit price
 */
function exitLimit(price, {left, limits}) {
  const pct = left !== null && left <= LATE_MINUTES ? LATE_EXIT_PCT : EXIT_PCT;
  return ceilCents(price * (1 - Math.min(pct, limits.maxSellDeviationPct)));
}

/**
 * @description The facts an entry's holding is to have.
 * @param {Object} e Plan entry.
 * @returns {{horizon: string, stop: number, target: number}|null} null when one is missing or not usable
 */
function entryFacts(e) {
  const {stopPrice, targetPrice} = e.exitPlan || {};
  const facts = readFacts({horizon: e.horizon, stop: stopPrice, target: targetPrice});
  return facts && facts.target !== null ? facts : null;
}

/**
 * @description What a plan's buys are recorded with when they are submitted (agent-view.js setExitFacts).
 * @param {Object|null} plan Plan.
 * @returns {Map<string, Object>} plan entry id -> {horizon, stop, target}
 */
const exitFactsOf = plan => new Map(((plan && plan.entries) || [])
  .filter(e => e.status === 'active' && e.action === 'buy' && entryFacts(e))
  .map(e => [e.id, entryFacts(e)]));

/**
 * @description The close of today's session, the earlier one when the calendar and Alpaca's clock differ.
 * @param {Object} snapshot Snapshot (clock).
 * @param {*} calendar Rows, untrusted.
 * @param {string} today ET date.
 * @returns {{calendarMs: (number|null), clockMs: (number|null), closeMs: (number|null)}} null: unknown
 */
function todaysClose(snapshot, calendar, today) {
  const fromCalendar = closeOf(today, calendar);
  const next = new Date(Date.parse((snapshot.clock || {}).next_close));
  const clockMs = !Number.isNaN(next.getTime()) && etDate(next) === today ? next.getTime() : null;
  const calendarMs = fromCalendar ? fromCalendar.getTime() : null;
  const known = [calendarMs, clockMs].filter(ms => ms !== null);
  return {calendarMs, clockMs, closeMs: known.length ? Math.min(...known) : null};
}

/**
 * @description Minutes to the close of today's session, as dayIntents counts them.
 * @param {Object} o {snapshot, calendar, now (Date)}.
 * @returns {number|null} minutes, null when it is not known
 */
function minutesToClose({snapshot, calendar, now}) {
  const {closeMs} = todaysClose(snapshot, calendar, etDate(now));
  return closeMs === null ? null : (closeMs - now.getTime()) / MINUTE_MS;
}

/**
 * @description The state one call shares.
 * @param {Object} args See dayIntents.
 * @returns {Object} context
 */
function makeContext({plan, snapshot, limits, openLots, calendar, now, lastRun = null, mayReprice = true}) {
  const today = etDate(now);
  const nowMs = now.getTime();
  const close = todaysClose(snapshot, calendar, today);
  const orders = snapshot.openOrders || [];
  const events = [];
  const held = new Map(openLots.map(h => [h.symbol, h]));
  const ofHeld = list => (Array.isArray(list) ? list : [])
    .filter(x => x && held.has(x.symbol) && typeof x.firstFillTime === 'string'
      && held.get(x.symbol).firstFillTime === x.firstFillTime);
  const {pendingExits, tightened} = lastRun || {};
  const wasPending = ofHeld(pendingExits).filter(p => KINDS.includes(p.kind));
  return {
    snapshot,
    limits,
    calendar,
    now,
    nowMs,
    today,
    close,
    left: close.closeMs === null ? null : (close.closeMs - nowMs) / MINUTE_MS,
    mayReprice,
    entries: (plan && plan.entries) || [],
    orders,
    // Whatever is not certainly a buy is in a sell's way.
    openSells: new Map(orders.filter(o => o.side !== 'buy').map(o => [o.symbol, o])),
    held,
    pending: new Map(wasPending.map(({symbol, firstFillTime, kind}) => [symbol, {symbol, firstFillTime, kind}])),
    usedIds: new Set(),
    triggers: [],
    // What tightened the holdings earlier, and what does in this call (by symbol).
    keptTight: new Map(ofHeld(tightened).map(t => [t.symbol, t])),
    tightened: new Map(),
    events,
    event: (type, symbol, detail = {}, alertKey = null) => {
      events.push({type, symbol, detail, ...alertKey ? {alertKey} : {}});
    },
  };
}

/**
 * @description The last price of a symbol, if it is recent enough.
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @param {number} maxAgeSeconds Oldest.
 * @param {number} [aheadMs] Whether it still will be after this long.
 * @returns {number|null} price, null when there is none
 */
function priceOf({snapshot, nowMs}, symbol, maxAgeSeconds, aheadMs = 0) {
  const quote = (snapshot.quotes || {})[symbol] || {};
  const price = num(quote.price);
  const age = nowMs - Date.parse(quote.timestamp);
  return isPrice(price) && age + aheadMs <= maxAgeSeconds * 1000 && age >= -FUTURE_MS ? price : null;
}

/**
 * @description ET date of an instant.
 * @param {number} ms Instant.
 * @returns {string} YYYY-MM-DD, '' when it is not one
 */
const etDayOf = ms => (Number.isNaN(ms) ? '' : etDate(new Date(ms)));

/**
 * @description The facts of a holding without a readable record: same_day, a stop 5% under average cost (or a higher
 *   one on record), no target (or the one on record). When the records could not be read at all, one bought before
 *   today is two_day: a failed read is no reason to sell what may well be.
 * @param {Object} h Holding.
 * @param {Object} pos Position.
 * @param {string} today ET date.
 * @returns {{horizon: string, stop: (number|null), target: (number|null)}} facts
 */
function defaultFacts({stop, target, isUnread, firstFillTime}, pos, today) {
  const stops = [num(pos.avg_entry_price) * (1 - DEFAULT_STOP_PCT), stop].filter(isPrice);
  const isOlder = etDayOf(Date.parse(firstFillTime)) < today;
  return {
    horizon: isUnread && isOlder ? 'two_day' : 'same_day',
    stop: stops.length ? Math.max(...stops) : null,
    target: isPrice(target) ? target : null,
  };
}

/**
 * @description What plans said of a holding while its records cannot be read, as it was said: nothing is compared with
 *   what is assumed meanwhile, which says nothing about the record.
 * @param {Object|undefined} kept What earlier calls kept of it, untrusted.
 * @returns {{facts: Object, shortenedAt: (string|null|undefined)}} facts {horizon, stop, target}: null where nothing was
 *   said; shortenedAt undefined: nothing was said of it
 */
function saidOf(kept) {
  const {facts} = tightenFacts({horizon: null, stop: null, target: null}, kept || {});
  return {facts, shortenedAt: facts.horizon === null ? undefined : (kept || {}).shortenedAt};
}

/**
 * @description The facts of a holding now: those on record (or the defaults), tightened by what earlier calls returned
 *   and by the plan's holds that were made after it was bought. What tightens them is kept in the context. While the
 *   records cannot be read, what is kept is all that plans have said.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {Object} pos Position.
 * @returns {{horizon: string, stop: (number|null), target: (number|null), shortenedAt: (string|null)}} facts;
 *   shortenedAt: when a plan made it same_day, null when none did
 */
function factsNow(c, h, pos) {
  const {symbol, firstFillTime} = h;
  const isRecorded = isHorizon(h.horizon);
  const recorded = isRecorded ? {horizon: h.horizon, stop: h.stop, target: h.target} : defaultFacts(h, pos, c.today);
  if(!isRecorded && !h.isUnread) {
    c.event('no_exit_record', symbol, {...recorded, firstFillTime}, `no_exit_record:${symbol}:${firstFillTime}`);
  }
  let facts = recorded;
  let shortenedAt = h.shortenedAt || null;
  const tighten = (next, at) => {
    const res = tightenFacts(facts, next);
    ({facts} = res);
    if(res.changes.some(x => x.field === 'horizon')) {
      shortenedAt = at;
    }
    return res;
  };
  const kept = c.keptTight.get(symbol);
  if(kept) {
    tighten(kept, kept.shortenedAt);
  }
  const said = saidOf(kept);
  const saidNow = [];
  const boughtMs = Date.parse(firstFillTime);
  const isLater = e => e.symbol === symbol && (e.status === 'active' || e.status === 'filled')
    && (e.action === 'hold' || e.action === 'trim') && Date.parse(e.createdAt) > boughtMs;
  for(const e of c.entries.filter(isLater)) {
    const {stopPrice, targetPrice} = e.exitPlan || {};
    const next = {horizon: e.horizon, stop: stopPrice, target: targetPrice};
    const toFacts = tighten(next, e.createdAt);
    const toSaid = tightenFacts(said.facts, next);
    const {changes, ignored} = h.isUnread ? toSaid : toFacts;
    said.facts = toSaid.facts;
    saidNow.push(...toSaid.changes);
    if(toSaid.changes.some(x => x.field === 'horizon' && x.to === 'same_day')) {
      said.shortenedAt = e.createdAt;
    }
    if(changes.length) {
      c.event('holding_tightened', symbol, {entryId: e.id, changes});
    }
    if(ignored.length) {
      c.event('looser_ignored', symbol, {entryId: e.id, ignored});
    }
  }
  const clientOrderIds = h.clientOrderIds || [];
  if(h.isUnread) {
    if(saidNow.length) {
      const ids = kept && Array.isArray(kept.clientOrderIds) ? kept.clientOrderIds : clientOrderIds;
      const values = Object.fromEntries(Object.entries(said.facts).filter(([, v]) => v !== null));
      const at = said.shortenedAt === undefined ? {} : {shortenedAt: said.shortenedAt};
      c.tightened.set(symbol, {symbol, firstFillTime, clientOrderIds: ids, ...values, ...at});
    }
  } else if(['horizon', 'stop', 'target'].some(key => facts[key] !== recorded[key])) {
    c.tightened.set(symbol, {symbol, firstFillTime, clientOrderIds, ...facts, shortenedAt});
  }
  return {...facts, shortenedAt};
}

/**
 * @description Whether a holding is past its deadline, and how far. One that a later day's plan made same_day is due
 *   since then, or since its two-day deadline if that was earlier.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {Object} facts From factsNow.
 * @returns {{cls: (string|null), deadline: Date}} cls: 'overdue', 'deadline', 'shortened' or null
 */
function dueOf(c, h, {horizon, shortenedAt}) {
  const {calendar, limits, close, nowMs, today} = c;
  const of = (time, name) => {
    const due = deadlineOf(time, name, calendar, {maxTradingDays: limits.maxHoldTradingDays});
    let [atMs, closeMs] = [due.at.getTime(), due.closeAt.getTime()];
    if(close.closeMs !== null && close.closeMs < closeMs && etDate(due.closeAt) === today) {
      atMs -= closeMs - close.closeMs;
      ({closeMs} = close);
    }
    return {atMs, closeMs};
  };
  const boughtMs = Date.parse(h.firstFillTime);
  const shortenedMs = horizon === 'same_day' ? Date.parse(shortenedAt) : NaN;
  const isShortened = etDayOf(shortenedMs) > etDayOf(boughtMs);
  const {atMs, closeMs} = of(h.firstFillTime, isShortened ? 'two_day' : horizon);
  const endMs = isShortened ? Math.min(closeMs, of(shortenedAt, 'same_day').closeMs) : closeMs;
  const deadline = new Date(isShortened ? Math.min(atMs, shortenedMs) : atMs);
  if(nowMs >= endMs || !(boughtMs <= atMs)) {
    return {cls: 'overdue', deadline};
  }
  if(nowMs >= atMs) {
    return {cls: 'deadline', deadline};
  }
  return {cls: isShortened ? 'shortened' : null, deadline};
}

/**
 * @description Why a holding is to be sold now, if it is: the first reason in order of priority.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {{facts: Object, due: Object, price: (number|null)}} o From factsNow and dueOf, and the last price.
 * @returns {{cls: string, kind: string, rationale: string, entryId: (string|undefined)}|null} reason; kind is the
 *   intent's
 */
function exitReason(c, h, {facts, due, price}) {
  const {symbol, firstFillTime} = h;
  const {cls, deadline} = due;
  if(cls) {
    const {horizon, shortenedAt} = facts;
    const detail = {deadline: deadline.toISOString(), firstFillTime, horizon, shortenedAt};
    const type = {overdue: 'holding_overdue', deadline: 'deadline_reached', shortened: 'horizon_shortened'}[cls];
    c.event(type, symbol, detail, cls === 'overdue' ? `overdue:${symbol}:${c.today}` : null);
    const name = cls === 'shortened' ? 'horizon_shortened' : cls;
    return {cls, kind: 'exit', rationale: `${name}: to be sold by ${detail.deadline} (${horizon})`};
  }
  const exits = c.entries.filter(e => e.symbol === symbol && e.status === 'active' && e.action === 'exit');
  const isStale = e => Date.parse(e.createdAt) < Date.parse(h.firstFillTime);
  exits.filter(isStale).forEach(e => c.event('exit_stale', symbol, {entryId: e.id}));
  if(price === null) {
    c.event('no_quote', symbol);
    return null;
  }
  const {kind: pending} = c.pending.get(symbol) || {};
  const isStop = facts.stop !== null && price <= facts.stop;
  const isTarget = facts.target !== null && price >= facts.target;
  if(isStop || isTarget || pending === 'stop' || pending === 'target') {
    const {isSuspected, prevClose} = isSuspectedSplit(c.snapshot, symbol, price);
    const kind = isStop || (pending === 'stop' && !isTarget) ? 'stop' : 'target';
    if(isSuspected) {
      c.event('suspected_split_or_bad_tick', symbol, {ref: price, prevClose});
    } else {
      const trigger = kind === 'stop' ? facts.stop : facts.target;
      c.event(`${kind}_hit`, symbol, {ref: price, [`${kind}Price`]: trigger, isContinued: !isStop && !isTarget});
      return {cls: kind, kind, rationale: `${kind} ${trigger}: last price ${price}`};
    }
  }
  const claude = exits.find(e => !isStale(e));
  if(claude) {
    return {cls: 'exit', kind: 'exit', rationale: claude.thesis, entryId: claude.id};
  }
  return pending === 'exit' ? {cls: 'exit', kind: 'exit', rationale: 'exit goes on after its cancel'} : null;
}

/**
 * @description The plan entry id for a symbol's sells, unique in this call (the second look finds a stop by it).
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @param {*} id The wanted one.
 * @returns {string} id
 */
function idFor(c, symbol, id) {
  const isUsable = typeof id === 'string' && id !== '' && id.length <= MAX_ID_LENGTH && !c.usedIds.has(id);
  const out = isUsable ? id : `holding-${symbol}`;
  c.usedIds.add(out);
  return out;
}

/**
 * @description Whether a sell sent within the next minute or so would be taken, so that the one resting may be
 *   cancelled for it: enough of the session is left, nothing halts sells, and the price will still be recent.
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @returns {boolean} whether it would, as far as is known
 */
function canResell(c, symbol) {
  const {snapshot, limits, close, left} = c;
  const {killSwitchActive, accountGuard, disputed, settledCashUsd, assets} = snapshot;
  const isInTime = close.clockMs !== null && left >= limits.noSellsMinutesBeforeClose + REPRICE_MINUTES;
  const isGuarded = !!accountGuard && accountGuard.ok === true;
  const isHalted = killSwitchActive !== false || !isGuarded || !(num(settledCashUsd) >= 0);
  const isRefused = (disputed || {})[symbol] === 'short' || ((assets || {})[symbol] || {}).tradable === false;
  const mayResell = c.mayReprice && isInTime && !isHalted && !isRefused;
  return mayResell && priceOf(c, symbol, limits.maxSellQuoteAgeSeconds, REPRICE_MS) !== null;
}

/**
 * @description The cancels of a symbol's resting sells that have had their check and are above the price they would go
 *   at now.
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @param {{price: (number|null), reason: (Object|null), h: Object}} o Last price, why it is to be sold, its holding.
 * @returns {Object[]} {order, reason}
 */
function repriceCancels(c, symbol, {price, reason, h}) {
  if(price === null || (!reason && isSuspectedSplit(c.snapshot, symbol, price).isSuspected) || !canResell(c, symbol)) {
    return [];
  }
  const to = exitLimit(price, c);
  const isOld = o => !(c.nowMs - Date.parse(o.submitted_at || o.created_at) <= REPRICE_AFTER_MS);
  const isOwn = o => o.symbol === symbol && o.side === 'sell' && agentOfClientOrderId(o.client_order_id) === 'day';
  const isAbove = o => num(o.limit_price) - to > 1e-9;
  return c.orders.filter(o => isOwn(o) && o.status !== 'pending_cancel' && isOld(o) && isAbove(o)).map((order) => {
    const [, kind = 'exit'] = KIND_RE.exec(order.client_order_id) || [];
    c.event('exit_repriced', symbol, {from: num(order.limit_price), to, kind});
    if(typeof h.firstFillTime === 'string') {
      c.pending.set(symbol, {symbol, firstFillTime: h.firstFillTime, kind});
    }
    return {order, reason: 'reprice_exit'};
  });
}

/**
 * @description Whether a holding is dust: worth less than Alpaca's smallest order at a recent price that the previous
 *   close says is no bad tick. Without either it is not known to be, and is a holding like any other.
 * @param {{snapshot: Object, limits: Object, nowMs: number}} c Context (or that much of one).
 * @param {Object} pos Position.
 * @returns {boolean} whether it is
 */
function isTooSmall(c, pos) {
  const {symbol, qty} = pos;
  const price = priceOf(c, symbol, c.limits.maxSellQuoteAgeSeconds);
  if(price === null || !(num(qty) * price < MIN_HOLDING_USD - 1e-9)) {
    return false;
  }
  const {isSuspected, prevClose} = isSuspectedSplit(c.snapshot, symbol, price);
  return isPrice(prevClose) && !isSuspected;
}

/**
 * @description What is done about one position: a sell, a cancel of its resting one, or nothing.
 * @param {Object} c Context.
 * @param {Object} pos Position.
 * @returns {{cls: (string|undefined), intent: (Object|undefined), cancels: Object[]}} result
 */
function exitOf(c, pos) {
  const {symbol} = pos;
  const h = c.held.get(symbol) || {...UNKNOWN_HOLDING, symbol};
  if(isTooSmall(c, pos)) {
    c.event('dust', symbol, {qty: pos.qty}, `dust:${symbol}:${h.firstFillTime}`);
    return {cancels: []};
  }
  const facts = factsNow(c, h, pos);
  const due = dueOf(c, h, facts);
  const price = priceOf(c, symbol, c.limits.maxSellQuoteAgeSeconds);
  const reason = exitReason(c, h, {facts, due, price});
  const id = idFor(c, symbol, h.planEntryId);
  c.triggers.push({id, symbol, exitPlan: {stopPrice: facts.stop, targetPrice: facts.target}});
  const {cls = null, kind, rationale, entryId} = reason || {};
  const isLate = c.left !== null && c.left <= LATE_MINUTES;
  const isResting = c.openSells.has(symbol);
  const blocked = why =>
    c.event('exit_blocked', symbol, {reason: why, cls, isResting}, `exit_blocked:${symbol}:${c.today}`);
  if(reason && price === null) {
    blocked('no recent price');
    return {cancels: []};
  }
  if(isResting) {
    const cancels = repriceCancels(c, symbol, {price, reason, h});
    if(!cancels.length) {
      const isLastChance = isLate && due.cls !== null && etDate(due.deadline) === c.today;
      c.event('exit_resting', symbol, {cls}, isLastChance ? `exit_resting:${symbol}:${h.firstFillTime}` : null);
    }
    return {cancels};
  }
  if(!reason) {
    return {cancels: []};
  }
  const qty = Math.min(num(pos.qty_available), num(pos.qty));
  if(!(qty > 0)) {
    // Mostly a sell whose fill is not in the books yet.
    if(cls === 'overdue' || isLate) {
      blocked('nothing available to sell');
    } else {
      c.event('exit_waiting', symbol, {cls, qty: pos.qty_available === undefined ? null : pos.qty_available});
    }
    return {cancels: []};
  }
  const entry = {id: entryId === undefined ? id : idFor(c, symbol, entryId), thesis: rationale};
  const intent = makeIntent({symbol, side: 'sell', qty, limit: exitLimit(price, c), kind, entry});
  return {cls, intent, cancels: []};
}

/**
 * @description Whether what was made at a time (an entry, or the order of one) is over: the next session has started,
 *   90 minutes have passed, or the buy cutoff has. An unreadable or future time is over.
 * @param {Object} c Context.
 * @param {number} madeMs When.
 * @param {number} [skewMs] How far in the future its clock may be.
 * @returns {boolean} whether it is
 */
function isOver(c, madeMs, skewMs = FUTURE_MS) {
  const age = c.nowMs - madeMs;
  if(!(age >= -skewMs) || age > ENTRY_MAX_AGE_MS || c.close.calendarMs === null
    || !(c.left >= c.limits.noNewBuysMinutesBeforeClose)) {
    return true;
  }
  const next = nextSessionStart(new Date(madeMs), c.calendar);
  return next !== null && c.nowMs >= next.getTime();
}

/**
 * @description The cancels of the day agent's open buys whose entry is over, or gone from the plan.
 * @param {Object} c Context.
 * @returns {Object[]} {order, reason}
 */
function entryCancels(c) {
  const isOwnBuy = o => o.side === 'buy' && o.status !== 'pending_cancel' && agentOfClientOrderId(o.client_order_id) === 'day';
  const isLive = (o) => {
    const sentMs = Date.parse(o.submitted_at || o.created_at);
    const isItsEntry = e => e.symbol === o.symbol && e.action === 'buy' && (e.status === 'active' || e.status === 'filled')
      && Date.parse(e.createdAt) <= sentMs + CLOCK_SKEW_MS && !isOver(c, Date.parse(e.createdAt));
    return !isOver(c, sentMs, CLOCK_SKEW_MS) && c.entries.some(isItsEntry);
  };
  return c.orders.filter(o => isOwnBuy(o) && !isLive(o)).map((order) => {
    c.event('entry_order_expired', order.symbol, {clientOrderId: order.client_order_id, submittedAt: order.submitted_at});
    return {order, reason: 'entry_expired'};
  });
}

/**
 * @description Why a symbol cannot be bought, if it cannot. Dust is held like anything else: its symbol is not bought.
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @returns {string|null} reason
 */
function buyBlock(c, symbol) {
  const isHeld = c.held.has(symbol)
    || (c.snapshot.positions || []).some(p => p && p.symbol === symbol && !(num(p.qty) <= DUST));
  if(isHeld) {
    return 'held';
  }
  if(c.orders.some(o => o.symbol === symbol)) {
    return 'open order';
  }
  // The gate refuses these, and a refused buy takes the place of another in its batch.
  const {disputed, buyBlocks} = c.snapshot;
  const own = (o, key) => (o && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
  const why = [
    own(disputed, symbol) === undefined ? null : `account check: ${own(disputed, symbol)}`,
    own(buyBlocks, symbol) === undefined ? null : String(own(buyBlocks, symbol)),
    ...cooldownReasons(symbol, c.snapshot, c.limits, c.now),
  ];
  return why.find(x => x !== null) || null;
}

/**
 * @description The buy of an entry, if it is to be made now.
 * @param {Object} c Context.
 * @param {Object} e Active buy entry.
 * @returns {Object|null} intent
 */
function entryBuy(c, e) {
  const {limits, snapshot, calendar, now, event} = c;
  const {symbol, targetUsd, confidence} = e;
  const max = e.entry ? e.entry.limitPriceMax : null;
  if(!entryFacts(e) || !isPrice(max) || !isPrice(targetUsd) || !Number.isFinite(confidence)) {
    event('entry_invalid', symbol, {id: e.id});
    return null;
  }
  const maxTradingDays = limits.maxHoldTradingDays;
  const isDeadlineKnown = () => !deadlineOf(now, e.horizon, calendar, {maxTradingDays}).isAssumed;
  const why = buyBlock(c, symbol) || (isDeadlineKnown() ? null : 'deadline unknown');
  if(why) {
    event('entry_blocked', symbol, {id: e.id, reason: why});
    return null;
  }
  if(isOver(c, Date.parse(e.createdAt))) {
    event('entry_expired', symbol, {id: e.id, createdAt: e.createdAt === undefined ? null : e.createdAt});
    return null;
  }
  const ref = priceOf(c, symbol, limits.maxQuoteAgeSeconds);
  if(ref === null) {
    event('no_quote', symbol);
    return null;
  }
  if(ref > max) {
    event('entry_not_reached', symbol, {ref, limitPriceMax: max});
    return null;
  }
  const {stop, target} = entryFacts(e);
  if(ref <= stop || ref >= target) {
    // It would be sold at once.
    event('entry_past_exit', symbol, {id: e.id, ref, stop, target});
    return null;
  }
  const want = Math.min(targetUsd, maxPositionUsdFor(confidence, limits));
  if(!(want >= limits.minOrderNotionalUsd)) {
    event('below_min_order', symbol, {want, min: limits.minOrderNotionalUsd});
    return null;
  }
  const {fractionable} = (snapshot.assets || {})[symbol] || {};
  const {limit, qty} = entrySize({want, ref, max, fractionable, limits});
  return qty > 0 ? makeIntent({symbol, side: 'buy', qty, limit, kind: 'entry', entry: e}) : null;
}

/**
 * @description The buys of a plan, at most one per symbol. None while the calendar is unknown.
 * @param {Object} c Context.
 * @returns {Object[]} intents
 */
function entryBuys(c) {
  const active = c.entries.filter(e => e.status === 'active');
  active.filter(e => e.action === 'add').forEach(e => c.event('add_ignored', e.symbol, {id: e.id}));
  if(c.close.calendarMs === null) {
    return [];
  }
  const out = new Map();
  for(const e of active.filter(x => x.action === 'buy')) {
    const intent = out.has(e.symbol) ? null : entryBuy(c, e);
    if(intent) {
      out.set(e.symbol, intent);
    }
  }
  return [...out.values()];
}

/**
 * @description Decides what the day agent does now.
 * @param {Object} args
 * @param {Object|null} args.plan Plan (its buys have a `horizon`; an entry of action hold may tighten a holding with
 *   `horizon` and `exitPlan`). Null: exits only.
 * @param {Object} args.snapshot The day agent's snapshot (cycle.js buildSnapshot).
 * @param {Object} args.limits Its limits.
 * @param {Object[]} args.openLots Its holdings (agent-view.js holdings()).
 * @param {*} args.calendar Alpaca's calendar rows, from 10 days before today to 10 after it (broker.getCalendar); null
 *   when they could not be read.
 * @param {Date} args.now Clock reading.
 * @param {{pendingExits: Object[], tightened: Object[]}} [args.lastRun] What an earlier call returned (stored by the
 *   caller). pendingExits: exits that were decided and whose order was cancelled to be priced again; they go on until
 *   the holding is gone, whatever its price does. tightened: applied before the plan, so a later one cannot undo it.
 * @param {boolean} [args.mayReprice] False in a run's second call, which must not cancel an exit that no call follows
 *   up.
 * @returns {{intents: Object[], cancels: Object[], events: Object[], triggers: Object, tightened: Object[],
 *   pendingExits: Object[], exitReasons: Object}}
 *   intents: for the gate, in order of priority (a batch in which every symbol occurs at most once);
 *   cancels: {order, reason} for approveCancel: 'entry_expired' (an own buy) or 'reprice_exit' (an own sell). Once a
 *     reprice_exit's cancel is confirmed the caller takes a new snapshot and calls again in the same run, with lastRun
 *     and mayReprice false: until then the holding has no exit order;
 *   triggers: {entries: [{id, symbol, exitPlan: {stopPrice, targetPrice}}]}, the stops and targets that hold now, by
 *     the plan_entry_id of the sells: the second look's `plan`;
 *   tightened: {symbol, firstFillTime, clientOrderIds, horizon, stop, target, shortenedAt} of every holding that is
 *     tighter than its record (while the records cannot be read: what plans have said of it, and so maybe not every
 *     field). With clientOrderIds: for order-plan.js tightenOrderPlan. Always for the caller to store,
 *     by symbol and firstFillTime, as the next call's lastRun.tightened: without a record (no clientOrderIds) that is
 *     the only place;
 *   pendingExits: for the next call's lastRun: {symbol, firstFillTime, kind};
 *   exitReasons: {[symbol]: reason} of the sells, for the view's setExitReasons;
 *   events: {type, symbol (null for the account's), detail, alertKey?}. One with an alertKey is to be alerted, once
 *     per key: calendar_unreadable and exit_records_unread ("exit records could not be read"), a day;
 *     no_exit_record and dust (a holding); holding_overdue and exit_blocked {reason, cls, isResting} (a symbol and
 *     session); exit_resting {cls}, its sell is open, in the last 10 minutes of its
 *     deadline's session (a holding). Without one, for the journal (repeated by every call while it lasts):
 *     exit_resting otherwise; market_closed; deadline_reached; horizon_shortened; stop_hit, target_hit {ref, stopPrice
 *     or targetPrice, isContinued}; suspected_split_or_bad_tick; no_quote; exit_stale (an exit from before the
 *     holding); exit_waiting (nothing available); exit_repriced {from, to, kind}; holding_tightened {changes};
 *     looser_ignored {ignored}; trim_ignored; add_ignored; entry_invalid; entry_blocked {reason}; entry_expired;
 *     entry_not_reached; entry_past_exit {ref, stop, target}; below_min_order; entry_order_expired (an open buy to be
 *     cancelled).
 */
function dayIntents(args) {
  assertLimitsOf(getAgent('day'), args.limits);
  if(!Array.isArray(args.openLots)) {
    throw new Error('dayIntents needs openLots (the view\'s holdings)');
  }
  const c = makeContext(args);
  const isOpen = (c.snapshot.clock || {}).is_open === true;
  if(!coversDay(c.today, c.calendar) || (isOpen && c.close.calendarMs === null)) {
    c.event('calendar_unreadable', null, {today: c.today}, `calendar_unreadable:${c.today}`);
  }
  if(args.openLots.some(h => h.isUnread)) {
    c.event('exit_records_unread', null, {today: c.today}, `exit_records_unread:${c.today}`);
  }
  const cancels = entryCancels(c);
  const sells = [];
  const exitReasons = {};
  if(isOpen) {
    c.entries.filter(e => e.status === 'active' && e.action === 'trim').forEach(e => c.event('trim_ignored', e.symbol, {id: e.id}));
    const positions = (c.snapshot.positions || []).filter(p => p && num(p.qty) > DUST);
    const results = [...positions].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)).map(p => exitOf(c, p));
    cancels.push(...results.flatMap(x => x.cancels));
    const isOf = cls => x => x.intent && x.cls === cls;
    const inOrder = CLASSES.flatMap(cls => results.filter(isOf(cls)));
    sells.push(...inOrder.map(x => x.intent));
    inOrder.forEach((x) => {
      exitReasons[x.intent.symbol] = REASON_OF.get(x.cls);
    });
  } else {
    c.event('market_closed', null);
  }
  const buys = isOpen ? entryBuys(c) : [];
  return {
    intents: [...sells, ...buys],
    cancels,
    events: c.events,
    triggers: {entries: c.triggers},
    // What was kept and was not looked at now (no position, a closed market) stays kept.
    tightened: [...new Map([...c.keptTight, ...c.tightened]).values()],
    pendingExits: [...c.pending.values()],
    exitReasons,
  };
}

module.exports = {DUST, MIN_HOLDING_USD, dayIntents, defaultFacts, exitFactsOf, exitLimit, isTooSmall, minutesToClose};
