/*
 * The day agent's executor: turns its plan, its holdings and a code-built snapshot into order intents, cancels and events. Pure: no
 * I/O, no clock reads, no mutation of inputs. The risk gate decides what becomes an order (evaluate) or a cancel (approveCancel).
 *
 * Every holding is sold by its deadline, whatever the plan says. The first of these that holds sells all that is sellable:
 *   1. overdue: the session of its deadline is over (or it was bought after its own deadline);
 *   2. deadline: 30 minutes before the close of its last day (market-calendar.js), until it is gone;
 *   3. stop; 4. target: the holding's own, recorded when it was bought (holdings.js). A later plan only tightens them;
 *   5. Claude's exit.
 * Trims and adds do not exist. Sells go 1% under the last price, 2% in the last 10 minutes; one that rests at another price for more
 * than a check is cancelled, and its successor is sent by the next call. There is never a second sell beside an open one.
 *
 * Entries are the last planning session's: they end when the next one starts, after 90 minutes, or at the buy cutoff, and what is
 * still open of them then is cancelled. Nothing is bought that is held or has an open order, or while the calendar is unknown.
 */

const {agentOfClientOrderId, getAgent} = require('./agents');
const {ceilCents, entrySize, isSuspectedSplit, makeIntent, num} = require('./executor');
const {DUST_UNITS, isPrice, readFacts, tightenFacts} = require('./holdings');
const {assertLimitsOf} = require('./limits');
const {closeOf, coversDay, deadlineOf, isHorizon, nextSessionStart} = require('./market-calendar');
const {maxPositionUsdFor} = require('./risk-gate');
const {etDate} = require('./time');

const MINUTE_MS = 60000;
const DUST = Number(DUST_UNITS) / 1e9;
// How far under the last price a sell goes, and in the last minutes before the close.
const EXIT_PCT = 0.01;
const LATE_EXIT_PCT = 0.02;
const LATE_MINUTES = 10;
// An exit older than this has had its check.
const REPRICE_AFTER_MS = 4 * MINUTE_MS;
const ENTRY_MAX_AGE_MS = 90 * MINUTE_MS;
// An order's time is Alpaca's, its entry's this Mac's.
const CLOCK_SKEW_MS = MINUTE_MS;
const FUTURE_MS = 5000;
// Without a readable record: the stop, under average cost.
const DEFAULT_STOP_PCT = 0.05;
const MAX_ID_LENGTH = 100;
// A position that no holding says anything about.
const NO_FACTS = {horizon: null, stop: null, target: null};
const UNKNOWN_HOLDING = Object.freeze({firstFillTime: null, planEntryId: null, ...NO_FACTS});
const CLASSES = ['overdue', 'deadline', 'stop', 'target', 'exit'];
const KIND_RE = /-(exit|stop|target)-\d+$/;

/**
 * @description The limit price of a sell: 1% under a price, 2% in the last 10 minutes, never past maxSellDeviationPct, in whole cents
 *   (rounded up, as the gate does).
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
 * @description The state one call shares.
 * @param {Object} args See dayIntents.
 * @returns {Object} context
 */
function makeContext({plan, snapshot, limits, openLots, calendar, now, lastRun = null}) {
  const today = etDate(now);
  const nowMs = now.getTime();
  const close = todaysClose(snapshot, calendar, today);
  const orders = snapshot.openOrders || [];
  const events = [];
  const held = new Map(openLots.map(h => [h.symbol, h]));
  const wasPending = (lastRun && Array.isArray(lastRun.pendingExits) ? lastRun.pendingExits : [])
    .filter(p => p && held.has(p.symbol) && typeof p.firstFillTime === 'string' && CLASSES.includes(p.kind)
      && held.get(p.symbol).firstFillTime === p.firstFillTime);
  return {
    snapshot,
    limits,
    calendar,
    now,
    nowMs,
    today,
    close,
    left: close.closeMs === null ? null : (close.closeMs - nowMs) / MINUTE_MS,
    entries: (plan && plan.entries) || [],
    orders,
    // Whatever is not certainly a buy is in a sell's way.
    openSells: new Map(orders.filter(o => o.side !== 'buy').map(o => [o.symbol, o])),
    held,
    pending: new Map(wasPending.map(({symbol, firstFillTime, kind}) => [symbol, {symbol, firstFillTime, kind}])),
    usedIds: new Set(),
    triggers: [],
    tightened: [],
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
 * @returns {number|null} price, null when there is none
 */
function priceOf({snapshot, nowMs}, symbol, maxAgeSeconds) {
  const quote = (snapshot.quotes || {})[symbol] || {};
  const price = num(quote.price);
  const age = nowMs - Date.parse(quote.timestamp);
  return isPrice(price) && age <= maxAgeSeconds * 1000 && age >= -FUTURE_MS ? price : null;
}

/**
 * @description The facts of a holding now: those on record (without a readable one: same_day, a stop 5% under average cost, no
 *   target), tightened by the plan's holds that were made after it was bought.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {Object} pos Position.
 * @returns {{horizon: string, stop: (number|null), target: (number|null)}} facts
 */
function factsNow(c, h, pos) {
  const {symbol, stop, target} = h;
  let facts = {horizon: h.horizon, stop, target};
  const isRecorded = isHorizon(h.horizon);
  if(!isRecorded) {
    const base = num(pos.avg_entry_price) * (1 - DEFAULT_STOP_PCT);
    const stops = [base, stop].filter(isPrice);
    facts = {horizon: 'same_day', stop: stops.length ? Math.max(...stops) : null, target: isPrice(target) ? target : null};
    c.event('no_exit_record', symbol, {...facts, firstFillTime: h.firstFillTime}, `no_exit_record:${symbol}:${h.firstFillTime}`);
  }
  const boughtMs = Date.parse(h.firstFillTime);
  const isLater = e => e.symbol === symbol && (e.status === 'active' || e.status === 'filled')
    && (e.action === 'hold' || e.action === 'trim') && Date.parse(e.createdAt) > boughtMs;
  const recorded = facts;
  for(const e of c.entries.filter(isLater)) {
    const {stopPrice, targetPrice} = e.exitPlan || {};
    const res = tightenFacts(facts, {horizon: e.horizon, stop: stopPrice, target: targetPrice});
    ({facts} = res);
    if(res.changes.length) {
      c.event('holding_tightened', symbol, {entryId: e.id, changes: res.changes});
    }
    if(res.ignored.length) {
      c.event('looser_ignored', symbol, {entryId: e.id, ignored: res.ignored});
    }
  }
  if(facts !== recorded && isRecorded && h.planEntryId
    && ['horizon', 'stop', 'target'].some(key => facts[key] !== recorded[key])) {
    c.tightened.push({symbol, planEntryId: h.planEntryId, ...facts});
  }
  return facts;
}

/**
 * @description Whether a holding is past its deadline, and how far.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {string} horizon Its horizon now.
 * @returns {{cls: (string|null), deadline: Date}} cls: 'overdue', 'deadline' or null
 */
function dueOf(c, h, horizon) {
  const {calendar, limits, close, nowMs, today} = c;
  const due = deadlineOf(h.firstFillTime, horizon, calendar, {maxTradingDays: limits.maxHoldTradingDays});
  let [atMs, closeMs] = [due.at.getTime(), due.closeAt.getTime()];
  if(close.closeMs !== null && close.closeMs < closeMs && etDate(due.closeAt) === today) {
    atMs -= closeMs - close.closeMs;
    ({closeMs} = close);
  }
  const deadline = new Date(atMs);
  if(nowMs >= closeMs || !(Date.parse(h.firstFillTime) <= atMs)) {
    return {cls: 'overdue', deadline};
  }
  return {cls: nowMs >= atMs ? 'deadline' : null, deadline};
}

/**
 * @description Why a holding is to be sold now, if it is: the first reason in order of priority.
 * @param {Object} c Context.
 * @param {Object} h Holding.
 * @param {Object} facts From factsNow.
 * @param {number|null} price Last price.
 * @returns {{cls: string, kind: string, rationale: string, entryId: (string|undefined)}|null} reason; kind is the intent's
 */
function exitReason(c, h, facts, price) {
  const {symbol} = h;
  const {cls, deadline} = dueOf(c, h, facts.horizon);
  if(cls) {
    const detail = {deadline: deadline.toISOString(), firstFillTime: h.firstFillTime, horizon: facts.horizon};
    const key = cls === 'overdue' ? `overdue:${symbol}:${c.today}` : null;
    c.event(cls === 'overdue' ? 'holding_overdue' : 'deadline_reached', symbol, detail, key);
    return {cls, kind: 'exit', rationale: `${cls}: to be sold by ${detail.deadline} (${facts.horizon})`};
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
 * @description The cancels of a symbol's resting sells that have had their check and are not at the price they would go at now.
 * @param {Object} c Context.
 * @param {string} symbol Symbol.
 * @param {{price: (number|null), reason: (Object|null), h: (Object|undefined)}} o Last price, why it is to be sold, its holding.
 * @returns {Object[]} {order, reason}
 */
function repriceCancels(c, symbol, {price, reason, h}) {
  if(price === null || (!reason && isSuspectedSplit(c.snapshot, symbol, price).isSuspected)) {
    return [];
  }
  const to = exitLimit(price, c);
  const isOld = o => !(c.nowMs - Date.parse(o.submitted_at || o.created_at) <= REPRICE_AFTER_MS);
  const isOwn = o => o.symbol === symbol && o.side === 'sell' && agentOfClientOrderId(o.client_order_id) === 'day';
  const isElsewhere = o => !(Math.abs(num(o.limit_price) - to) < 1e-9);
  return c.orders.filter(o => isOwn(o) && o.status !== 'pending_cancel' && isOld(o) && isElsewhere(o)).map((order) => {
    const [, kind = 'exit'] = KIND_RE.exec(order.client_order_id) || [];
    c.event('exit_repriced', symbol, {from: num(order.limit_price), to, kind});
    if(h && typeof h.firstFillTime === 'string') {
      c.pending.set(symbol, {symbol, firstFillTime: h.firstFillTime, kind});
    }
    return {order, reason: 'reprice_exit'};
  });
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
  const facts = factsNow(c, h, pos);
  const price = priceOf(c, symbol, c.limits.maxSellQuoteAgeSeconds);
  const reason = exitReason(c, h, facts, price);
  const id = idFor(c, symbol, h.planEntryId);
  c.triggers.push({id, symbol, exitPlan: {stopPrice: facts.stop, targetPrice: facts.target}});
  const cancels = c.openSells.has(symbol) ? repriceCancels(c, symbol, {price, reason, h}) : [];
  if(!reason) {
    return {cancels};
  }
  const {cls, kind, rationale, entryId} = reason;
  const isResting = c.openSells.has(symbol);
  const blocked = why =>
    c.event('exit_blocked', symbol, {reason: why, cls, isResting}, `exit_blocked:${symbol}:${c.today}`);
  if(price === null) {
    blocked('no recent price');
    return {cancels};
  }
  if(isResting) {
    if(!cancels.length) {
      c.event('exit_resting', symbol, {cls, kind});
    }
    return {cancels};
  }
  const qty = Math.min(num(pos.qty_available), num(pos.qty));
  if(!(qty > 0)) {
    // Mostly a sell whose fill is not in the books yet.
    if(cls === 'overdue' || (c.left !== null && c.left <= LATE_MINUTES)) {
      blocked('nothing available to sell');
    } else {
      c.event('exit_waiting', symbol, {cls, qty: pos.qty_available === undefined ? null : pos.qty_available});
    }
    return {cancels};
  }
  const entry = {id: entryId === undefined ? id : idFor(c, symbol, entryId), thesis: rationale};
  const intent = makeIntent({symbol, side: 'sell', qty, limit: exitLimit(price, c), kind, entry});
  return {cls, intent, cancels};
}

/**
 * @description Whether what was made at a time (an entry, or the order of one) is over: the next session has started, 90 minutes have
 *   passed, or the buy cutoff has. An unreadable or future time is over.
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
 * @description Why a symbol cannot be bought, if it cannot.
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
  return c.orders.some(o => o.symbol === symbol) ? 'open order' : null;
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
 * @param {Object|null} args.plan Plan (its buys have a `horizon`; an entry of action hold may tighten a holding with `horizon` and
 *   `exitPlan`). Null: exits only.
 * @param {Object} args.snapshot The day agent's snapshot (cycle.js buildSnapshot).
 * @param {Object} args.limits Its limits.
 * @param {Object[]} args.openLots Its holdings (agent-view.js holdings()): {symbol, qty, firstFillTime, horizon, stop, target,
 *   planEntryId}.
 * @param {*} args.calendar Alpaca's calendar rows, from 10 days before today to 10 after it (broker.getCalendar); null when they
 *   could not be read.
 * @param {Date} args.now Clock reading.
 * @param {{pendingExits: Object[]}} [args.lastRun] What an earlier call returned as pendingExits: exits that were decided and whose
 *   order was cancelled to be priced again. They go on until the holding is gone, whatever its price does.
 * @returns {{intents: Object[], cancels: Object[], events: Object[], triggers: Object, tightened: Object[], pendingExits: Object[]}}
 *   intents: for the gate, in order of priority (a batch in which every symbol occurs at most once);
 *   cancels: {order, reason} for approveCancel: 'entry_expired' (an own buy) or 'reprice_exit' (an own sell; nothing is sold in its
 *     place until a call with a snapshot taken after the cancel is confirmed);
 *   triggers: {entries: [{id, symbol, exitPlan: {stopPrice, targetPrice}}]}, the stops and targets that hold now, by the
 *     plan_entry_id of the sells: the second look's `plan`;
 *   tightened: {symbol, planEntryId, horizon, stop, target}, for order-plan.js tightenOrderPlan, so a later plan cannot undo it;
 *   pendingExits: for the next call's lastRun: {symbol, firstFillTime, kind};
 *   events: {type, symbol (null for the account's), detail, alertKey?}. One with an alertKey is to be alerted, once per key:
 *     calendar_unreadable (a day), no_exit_record (a holding), holding_overdue and exit_blocked {reason, cls, isResting} (a symbol and
 *     session). Without one, for the journal (repeated by every call while it lasts): market_closed; deadline_reached; stop_hit,
 *     target_hit {ref, stopPrice or targetPrice, isContinued}; suspected_split_or_bad_tick; no_quote; exit_stale (an exit from before
 *     the holding); exit_resting (its sell is open); exit_waiting (nothing available); exit_repriced {from, to, kind};
 *     holding_tightened {changes}; looser_ignored {ignored}; trim_ignored; add_ignored; entry_invalid; entry_blocked {reason};
 *     entry_expired; entry_not_reached; below_min_order; entry_order_expired (an open buy to be cancelled).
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
  const cancels = entryCancels(c);
  const sells = [];
  if(isOpen) {
    c.entries.filter(e => e.status === 'active' && e.action === 'trim').forEach(e => c.event('trim_ignored', e.symbol, {id: e.id}));
    const positions = (c.snapshot.positions || []).filter(p => p && num(p.qty) > DUST);
    const results = [...positions].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)).map(p => exitOf(c, p));
    cancels.push(...results.flatMap(x => x.cancels));
    const isOf = cls => x => x.intent && x.cls === cls;
    sells.push(...CLASSES.flatMap(cls => results.filter(isOf(cls))).map(x => x.intent));
  } else {
    c.event('market_closed', null);
  }
  const buys = isOpen ? entryBuys(c) : [];
  return {
    intents: [...sells, ...buys],
    cancels,
    events: c.events,
    triggers: {entries: c.triggers},
    tightened: c.tightened,
    pendingExits: [...c.pending.values()],
  };
}

module.exports = {dayIntents, exitFactsOf, exitLimit};
