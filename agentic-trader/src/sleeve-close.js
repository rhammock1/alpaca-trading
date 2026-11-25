/*
 * The sleeve's equity at the last close (state/sleeve-close.json, written by the daily report), and the day P&L measured
 * from it. Both agents trade one account, so the account's own day change says nothing about one of them.
 *
 * The file is {date, equityUsd, previous}: the last close, and the one before it, so a run in the evening still has the
 * close its day is measured from. A close is recorded once per day, and only after that day's session has ended.
 */

const fs = require('fs');
const path = require('path');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {etDate} = require('./time');

const CLOSE_FILE = 'sleeve-close.json';
const MAX_AGE_DAYS = 5;
const DAY_MS = 86400e3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @description True for a usable entry.
 * @param {*} e Candidate.
 * @returns {boolean} whether it is one
 */
const isEntry = e => !!e && typeof e === 'object' && typeof e.date === 'string' && DATE_RE.test(e.date)
  && typeof e.equityUsd === 'number' && Number.isFinite(e.equityUsd);

/**
 * @description The stored entries, newest first.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {date, equityUsd}; [] when there is no file. Throws when it cannot be read.
 */
function readCloses(stateDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, CLOSE_FILE), 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const raw = JSON.parse(text);
  if(!isEntry(raw)) {
    throw new Error(`${CLOSE_FILE} is malformed`);
  }
  const rest = isEntry(raw.previous) ? [raw.previous] : [];
  return [raw, ...rest].map(({date, equityUsd}) => ({date, equityUsd}));
}

/**
 * @description Whether a close is on record for a day.
 * @param {string} stateDir State directory.
 * @param {string} day ET date.
 * @returns {boolean} whether it is
 */
function hasClose(stateDir, day) {
  try {
    return readCloses(stateDir)[0].date === day;
  } catch(err) {
    return false;
  }
}

/**
 * @description ET date of an instant, '' when it cannot be read.
 * @param {*} t Instant.
 * @returns {string} YYYY-MM-DD or ''
 */
const dayOf = t => (Number.isNaN(Date.parse(t)) ? '' : etDate(new Date(t)));

/**
 * @description Alpaca's calendar rows, when every one of them has a date.
 * @param {*} calendar Rows, untrusted ([] is a range without sessions).
 * @returns {{rows: Object[], isReadable: boolean}} the rows with a date, and whether that is all of them
 */
function calendarRows(calendar) {
  const all = Array.isArray(calendar) ? calendar : [];
  const isDated = r => !!r && typeof r.date === 'string' && DATE_RE.test(r.date) && !Number.isNaN(Date.parse(r.date));
  const rows = all.filter(isDated);
  return {rows, isReadable: Array.isArray(calendar) && rows.length === all.length};
}

/**
 * @description Whether a day had a session. Alpaca's calendar or a bar of SPY's of that day says so; the calendar without
 *   the day says not; the day of SPY's last bar says not only when the calendar cannot be read.
 * @param {{calendar: (Object[]|null), spy: Object}} market Alpaca's calendar rows around the day (null: unreadable), and SPY's
 *   snapshot.
 * @param {string} day ET date.
 * @returns {boolean|null} null when it cannot be known
 */
function hadSession({calendar, spy}, day) {
  const {rows, isReadable} = calendarRows(calendar);
  const last = spy && spy.dailyBar ? dayOf(spy.dailyBar.t) : '';
  if(last === day || rows.some(r => r.date === day)) {
    return true;
  }
  return isReadable || last !== '' ? false : null;
}

/**
 * @description Whether the market is closed until a later day: after the day's close (half days included), not before its
 *   open.
 * @param {Object|null} clock Alpaca's clock.
 * @param {string} day ET date.
 * @returns {boolean} whether it certainly is
 */
const isOver = (clock, day) => !!clock && clock.is_open === false && dayOf(clock.timestamp) === day
  && dayOf(clock.next_open) > day;

/**
 * @description Whether a day's session took place and has ended, so its close can be recorded.
 * @param {Object} market {calendar, spy, clock}.
 * @param {string} day ET date.
 * @returns {boolean} whether it certainly has
 */
const sessionEnded = (market, day) => isOver(market.clock, day) && hadSession(market, day) === true;

/**
 * @description Whether a day certainly has no session. Without the calendar the clock has to agree.
 * @param {Object} market {calendar, spy, clock}.
 * @param {string} day ET date.
 * @returns {boolean} whether it is a holiday (or a weekend)
 */
const isHoliday = (market, day) => hadSession(market, day) === false
  && (calendarRows(market.calendar).isReadable || isOver(market.clock, day));

/**
 * @description Stores today's close, atomically.
 * @param {string} stateDir State directory.
 * @param {{date: string, equityUsd: number}} entry ET date and sleeve equity.
 */
function writeSleeveClose(stateDir, {date, equityUsd}) {
  let closes = [];
  try {
    closes = readCloses(stateDir);
  } catch(err) {
    // replaced
  }
  const previous = closes.find(c => c.date < date);
  fs.mkdirSync(stateDir, {recursive: true});
  const entry = {date, equityUsd, ...previous ? {previous} : {}};
  writeFileAtomic(path.join(stateDir, CLOSE_FILE), `${JSON.stringify(entry)}\n`);
}

/**
 * @description The sleeve's equity at the previous close: the last entry from before today, at most 5 calendar days old; on
 *   the sleeve's first day, its starting capital.
 * @param {string} stateDir State directory.
 * @param {{startDate: string, startingCapitalUsd: number}} record The sleeve's record.
 * @param {string} today ET date.
 * @returns {{equityUsd: number}|{reason: string}} equity, or why it is unknown
 */
function previousClose(stateDir, record, today) {
  let closes;
  try {
    closes = readCloses(stateDir);
  } catch(err) {
    return {reason: `${CLOSE_FILE} is unreadable`};
  }
  const last = closes.find(c => c.date < today && c.date >= record.startDate);
  if(!last) {
    return record.startDate === today ? {equityUsd: record.startingCapitalUsd}
      : {reason: 'no close from before today (the daily report writes it)'};
  }
  const oldest = new Date(Date.parse(`${today}T12:00:00Z`) - (MAX_AGE_DAYS * DAY_MS)).toISOString().slice(0, 10);
  return last.date >= oldest ? {equityUsd: last.equityUsd} : {reason: `the last close is from ${last.date}`};
}

/**
 * @description The sleeve's P&L today: its equity now less its equity at the previous close.
 * @param {string} stateDir State directory.
 * @param {{known: boolean, equityUsd: (number|null)}} sleeve Sleeve figures now.
 * @param {string} today ET date.
 * @returns {{pnlUsd: number, reason: (string|null)}} pnlUsd is NaN, and reason says why, when it is unknown
 */
function sleeveDayPnl(stateDir, sleeve, today) {
  const unknown = reason => ({pnlUsd: NaN, reason});
  if(!sleeve || sleeve.known !== true || !Number.isFinite(sleeve.equityUsd)) {
    return unknown('the sleeve is unknown');
  }
  let loaded;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    loaded = null;
  }
  if(!loaded || !loaded.sleeve) {
    return unknown('the sleeve has not started');
  }
  const close = previousClose(stateDir, loaded.sleeve, today);
  return close.reason ? unknown(close.reason)
    : {pnlUsd: Math.round((sleeve.equityUsd - close.equityUsd) * 100) / 100, reason: null};
}

module.exports = {
  CLOSE_FILE,
  MAX_AGE_DAYS,
  readCloses,
  hasClose,
  isHoliday,
  sessionEnded,
  sleeveDayPnl,
  writeSleeveClose,
};
