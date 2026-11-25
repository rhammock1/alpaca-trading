/*
 * Alpaca's time, for both agents. How old a price is, how long there is to the close and (day) what is due are all about
 * Alpaca's clock; the Mac's may be off, and then a price looks as if it were from the future, or stale, and nothing would be sold.
 * How old they may be is the limits' business, and does not change.
 *
 * A snapshot says when Alpaca's clock was asked, when its answer arrived, and what it said. The difference is known only
 * within the time the answer took, so the smallest that fits is taken: a slow answer is not a clock that is off.
 *
 * There are these two clocks and no third: no trade ever moves the time. Trades only say when Alpaca's answer is old: those of two
 * symbols (or of the only one there is) that are more than 5 s in the future of that answer and not of the Mac's clock. Then the
 * Mac's is used for the run, and that is said. A trade in the future of both says nothing, and the gate refuses its price, and
 * only that.
 *
 * A run has one offset (run.time), taken from its snapshot (adoptTime); the prices of its second look may still show that Alpaca's
 * answer is old (inTimeOf).
 */

const {alertDaily} = require('./notify');

// Differences smaller than this are not journaled.
const JOURNAL_MS = 1000;
// What the gate, too, takes for a difference between two clocks.
const TOLERANCE_MS = 5000;

/**
 * @description How far Alpaca's clock is ahead of the Mac's, as far as it says.
 * @param {Object} snapshot Snapshot (clock, clockAskedAt, clockReadAt).
 * @returns {number} ms; 0 when it cannot be told
 */
function saidOffsetMs({clock, clockAskedAt, clockReadAt}) {
  const [said, asked, read] = [(clock || {}).timestamp, clockAskedAt, clockReadAt].map(t => Date.parse(t));
  if([said, asked, read].some(Number.isNaN)) {
    return 0;
  }
  const [least, most] = [said - read, said - asked];
  if(least > 0) {
    return least;
  }
  return most < 0 ? most : 0;
}

/**
 * @description A snapshot whose own times, which are the Mac's, are Alpaca's.
 * @param {Object} snapshot Snapshot; clockOffsetMs: the offset its times have already.
 * @param {number} offsetMs From timeOf.
 * @returns {Object} snapshot
 */
function atAlpacaTime(snapshot, offsetMs) {
  const {takenAt, clockAskedAt, clockReadAt, clockOffsetMs: had = 0} = snapshot;
  if(offsetMs === had) {
    return snapshot;
  }
  const shift = t => (Number.isNaN(Date.parse(t)) ? t : new Date(Date.parse(t) + offsetMs - had).toISOString());
  const times = {takenAt: shift(takenAt), clockAskedAt: shift(clockAskedAt), clockReadAt: shift(clockReadAt)};
  return {...snapshot, ...times, clockOffsetMs: offsetMs};
}

/**
 * @description The trades that are in the future of a clock of Alpaca's but not of the Mac's, if they show that clock to be old: one
 *   of several symbols may be a bad stamp.
 * @param {*} quotes Snapshot's quotes.
 * @param {number} saidMs How far that clock is ahead of the Mac's.
 * @param {number} nowMs The Mac's clock.
 * @returns {{symbols: number, newestTrade: string}|null} how many, and the newest's time; null: they do not show that
 */
function contradiction(quotes, saidMs, nowMs) {
  const all = Object.values(quotes || {});
  const times = all.map(q => Date.parse(q && q.timestamp));
  const found = times.filter(ms => ms > nowMs + saidMs + TOLERANCE_MS && ms <= nowMs + TOLERANCE_MS);
  const isEnough = found.length >= 2 || (all.length === 1 && found.length === 1);
  return isEnough ? {symbols: found.length, newestTrade: new Date(Math.max(...found)).toISOString()} : null;
}

/**
 * @description What time it is.
 * @param {Object} snapshot Snapshot.
 * @param {number} nowMs The Mac's clock, once the snapshot is there.
 * @returns {{offsetMs: number, saidMs: number, trades: (Object|null), isContradicted: boolean}} offsetMs: to be added to the
 *   Mac's clock; saidMs: what Alpaca's clock said it is; isContradicted: trades (see contradiction) show that answer to be old
 */
function timeOf(snapshot, nowMs) {
  const saidMs = saidOffsetMs(snapshot);
  const trades = contradiction(snapshot.quotes, saidMs, nowMs);
  const isContradicted = trades !== null;
  return {offsetMs: isContradicted ? 0 : saidMs, saidMs, trades, isContradicted};
}

/**
 * @description Journals by how much the clocks differ and, once a day, says which is off.
 * @param {Object} run Run state {journal, stateDir, isDry, notify, today}.
 * @param {Object} time From timeOf.
 */
function noteTime(run, {offsetMs, saidMs, trades, isContradicted}) {
  const {journal} = run;
  const seconds = ms => Math.round(Math.abs(ms) / 1000);
  const high = {thread: 'ops', priority: 'high'};
  if(Math.abs(offsetMs) >= JOURNAL_MS) {
    journal.write('clock_offset', {offsetMs, saidMs});
  }
  if(isContradicted) {
    journal.write('alpaca_clock_contradicted', {saidMs, ...trades});
    const of = `${trades.symbols} symbol${trades.symbols === 1 ? '' : 's'}`;
    const message = `Trader: Alpaca's clock answer looked old: it is ${seconds(saidMs)} s behind the Mac's, and trades of ${of} are newer `
      + 'than it says. Exits go by the Mac\'s clock in such a run. If this repeats, check the Mac\'s time.';
    alertDaily(run, 'alpaca_clock_contradicted', message, high);
  } else if(Math.abs(offsetMs) > TOLERANCE_MS) {
    const than = `${seconds(offsetMs)} s ${offsetMs > 0 ? 'behind' : 'ahead of'} Alpaca's`;
    alertDaily(run, 'mac_clock_off', `Trader: the Mac's clock is ${than}. Exits go by Alpaca's, but none is sent `
      + 'once the Mac\'s says that the session is over. Set the Mac\'s time.', high);
  }
}

/**
 * @description Makes the time of a run what a snapshot of it says, and says so when a clock is off. Once a run goes by the Mac's
 *   clock it does to its end.
 * @param {Object} run Run state {time: {offsetMs, isMac} (changed), journal, ...}.
 * @param {Object} snapshot Snapshot, just taken.
 * @returns {Object} the snapshot, its times by that clock
 */
function adoptTime(run, snapshot) {
  if(!run.time.isMac) {
    const time = timeOf(snapshot, Date.now());
    noteTime(run, time);
    Object.assign(run.time, {offsetMs: time.offsetMs, isMac: time.isContradicted});
  }
  return atAlpacaTime(snapshot, run.time.offsetMs);
}

/**
 * @description A snapshot by the time of the run it is gated in. Its prices may have been read again since it was taken: should they
 *   show that Alpaca's answer is old, the run goes by the Mac's clock.
 * @param {Object} run Run state {time (changed), journal, ...}.
 * @param {Object} snapshot Snapshot.
 * @returns {Object} snapshot
 */
function inTimeOf(run, snapshot) {
  const {time} = run;
  const trades = time.isMac ? null : contradiction(snapshot.quotes, time.offsetMs, Date.now());
  if(trades !== null) {
    noteTime(run, {offsetMs: 0, saidMs: time.offsetMs, trades, isContradicted: true});
    Object.assign(time, {offsetMs: 0, isMac: true});
  }
  return atAlpacaTime(snapshot, time.offsetMs);
}

module.exports = {adoptTime, inTimeOf, noteTime, timeOf};
