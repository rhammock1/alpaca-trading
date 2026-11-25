/*
 * What the day agent still holds after the session by whose end it was to be sold (a sleep over the deadline, no network, a
 * halt, a kill switch). The first run after the close says so, or the report: each holding once per session, whichever comes
 * first, as a durable alert. From the books: those of this run where it could sync, else those on disk, which may lack the last
 * fills; then it says that.
 */

const path = require('path');
const {activeKillSwitch} = require('./agents');
const {MIN_HOLDING_USD, defaultFacts} = require('./day-executor');
const {sellByOf} = require('./day-session');
const {tellGroup, untold} = require('./group-alerts');
const {DUST_UNITS, holdingsOf} = require('./holdings');
const {redactClip} = require('./journal');
const {formatQty, parseQty, readLedger} = require('./lots');
const {closeOf, coversDay, etInstant, isHorizon, openOf, tradingDays} = require('./market-calendar');
const {loadOrderPlans} = require('./order-plan');
const {readDayCalendar} = require('./schedule-window');
const {etDate} = require('./time');

const HIGH = Object.freeze({title: 'Trader alert', thread: 'ops', priority: 'high'});
// Of a day the calendar does not cover. Later than a half day's: nothing is said too early.
const LATEST = {open: '09:30', close: '16:00'};

/**
 * @description When the session by whose end a holding was to be sold ends.
 * @param {Object} h Holding.
 * @param {{calendar: *, maxHoldTradingDays: number, now: Date}} o maxHoldTradingDays: of the limits.
 * @returns {number} ms
 */
function sessionEndOf(h, {calendar, maxHoldTradingDays, now}) {
  // As the executor has it: without a record it is a same-day one, unless the records could not be read at all.
  const {horizon} = isHorizon(h.horizon) ? h : defaultFacts(h, {}, etDate(now));
  const sellBy = new Date(sellByOf({...h, horizon}, calendar, {maxHoldTradingDays}));
  const day = etDate(sellBy);
  const close = closeOf(day, calendar);
  if(close) {
    return close.getTime();
  }
  return (coversDay(day, calendar) ? sellBy : etInstant(day, LATEST.close)).getTime();
}

/**
 * @description What is held after its deadline session.
 * @param {{holdings: Object[], lines: Object[], lagging: (Object|null)}} books lines: the ledger's; lagging: a view's.
 * @param {{calendar: *, maxHoldTradingDays: number, now: Date}} o See sessionEndOf.
 * @returns {string[]} symbols, without dust (by the last price in the ledger) and what has been sold by a fill still to come
 */
function heldPastDeadline({holdings, lines, lagging}, o) {
  const prices = new Map(lines.map(l => [l.symbol, Number(l.price)]));
  const unitsOf = ({symbol, qty}) => {
    const late = lagging && lagging[symbol];
    return parseQty(qty) - (late ? parseQty(late.sell) : 0n);
  };
  const isHeld = (h) => {
    const units = unitsOf(h);
    return units > DUST_UNITS && Number(formatQty(units)) * prices.get(h.symbol) >= MIN_HOLDING_USD - 1e-9;
  };
  return holdings.filter(h => isHeld(h) && sessionEndOf(h, o) <= o.now.getTime()).map(h => h.symbol).sort();
}

/**
 * @description The books a run has: its own, synced, or those on disk.
 * @param {Object} run Run state {session, stateDir}.
 * @returns {{holdings: Object[], lines: Object[], lagging: (Object|null), isSynced: boolean}} books. Throws when they cannot
 *   be read.
 */
function booksOf({session, stateDir}) {
  if(session && !session.failed) {
    const {view} = session;
    return {holdings: view.holdings(), lines: view.ledgerLines(), lagging: view.lagging(), isSynced: true};
  }
  const lines = readLedger(stateDir);
  const {records, isUnread} = loadOrderPlans(stateDir, {write: () => {}});
  const holdings = holdingsOf(lines, records).map(h => ({...h, isUnread}));
  return {holdings, lines, lagging: {}, isSynced: false};
}

/**
 * @description The session that ended last, unless one goes on.
 * @param {*} calendar Calendar rows.
 * @param {Date} now Clock reading.
 * @returns {string|null} ET date; null during a session
 */
function lastEnded(calendar, now) {
  const today = etDate(now);
  const isKnown = coversDay(today, calendar);
  const [open, close] = isKnown ? [openOf(today, calendar), closeOf(today, calendar)]
    : [etInstant(today, LATEST.open), etInstant(today, LATEST.close)];
  if(close && now >= close) {
    return today;
  }
  if(open && now >= open) {
    return null;
  }
  const before = isKnown ? tradingDays(calendar).filter(d => d < today).pop() : undefined;
  return before === undefined ? etDate(new Date(now.getTime() - 86400e3)) : before;
}

/**
 * @description What is held past its deadline now, whether or not it was said.
 * @param {Object} run Run state {session, stateDir, clockNow}.
 * @returns {{symbols: string[], isSynced: boolean}} symbols. Throws when the books cannot be read.
 */
function overdueNow({session, stateDir, clockNow}) {
  const {rows: calendar} = readDayCalendar(stateDir);
  const books = booksOf({session, stateDir});
  const o = {calendar, maxHoldTradingDays: 2, now: new Date(clockNow())};
  return {symbols: heldPastDeadline(books, o), isSynced: books.isSynced};
}

/**
 * @description Says what is held past its deadline, after the close (see the top of this file). Never throws.
 * @param {Object} run Run state {session, stateDir, journal, notify, clockNow, isDry, killSwitchPath}.
 */
function tellPastDeadline(run) {
  const {stateDir, journal, isDry, clockNow, killSwitchPath} = run;
  if(isDry) {
    return;
  }
  try {
    const {rows} = readDayCalendar(stateDir);
    const session = lastEnded(rows, new Date(clockNow()));
    const {symbols, isSynced} = session === null ? {symbols: [], isSynced: true} : overdueNow(run);
    const file = `alerts-${session}.json`;
    const keyOf = symbol => `past_deadline:${symbol}`;
    const keys = untold(stateDir, file, symbols.map(keyOf));
    const fresh = symbols.filter(s => keys.includes(keyOf(s)));
    if(!fresh.length) {
      return;
    }
    const killSwitch = activeKillSwitch(killSwitchPath);
    const why = killSwitch ? `Nothing is sold while ${path.basename(killSwitch)} is on.` : 'Sold from the next open on.';
    const asOf = isSynced ? '' : ' (as of the last sync: fills since then are not known)';
    journal.write('held_past_deadline', {symbols: fresh, isSynced});
    const message = `Trader: the session of ${session} is over, and held past ${fresh.length === 1 ? 'its' : 'their'} deadline: `
      + `${fresh.join(', ')}${asOf}. ${why}`;
    tellGroup(run, {file, keys, message, opts: HIGH});
  } catch(err) {
    journal.write('at_risk_unknown', {error: `holdings past their deadline: ${redactClip(err.message, 150)}`});
  }
}

module.exports = {overdueNow, tellPastDeadline};
