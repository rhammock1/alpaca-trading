/*
 * Trading days, closes, holding deadlines and planning-session times, from Alpaca's calendar rows ({date, open, close}
 * in New York time; a day without a session has no row). Pure: callers read the calendar (broker.getCalendar) and pass
 * the rows.
 *
 * Rows say nothing about days before the first or after the last of them. What a calendar cannot say is assumed at its
 * earliest: every weekday is a trading day, and it closes at 13:00. So a deadline is never later than it would be with
 * the calendar.
 */

const {ET_TZ, etDate} = require('./time');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MINUTE_MS = 60000;
const ET_FORMAT = {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};
const ET_TIME = new Intl.DateTimeFormat('en-GB', ET_FORMAT);
// The earliest close there is.
const EARLIEST_CLOSE = '13:00';
// A holding is sold from this long before the close of its last day.
const EXIT_MINUTES = 30;
// Horizon -> trading days after the purchase day.
const HORIZON_DAYS = new Map([['same_day', 0], ['two_day', 2]]);
// Planning sessions, in minutes before the close (9:45, 11:00, 12:15, 13:30 and 14:45 on a full day), and the earliest.
const SESSION_MINUTES = [375, 300, 225, 150, 75];
const FIRST_SESSION = '09:45';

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
 * @description Sessions by day, or null when the calendar is missing, empty or not readable throughout.
 * @param {*} calendar Rows, untrusted.
 * @returns {Map<string, {open: string, close: string}>|null} sessions, in order
 */
function readSessions(calendar) {
  const {rows, isReadable} = calendarRows(calendar);
  const isTime = v => typeof v === 'string' && TIME_RE.test(v);
  const isTimed = r => isTime(r.open) && isTime(r.close) && r.open < r.close;
  const days = new Set(rows.map(r => r.date));
  if(!isReadable || !rows.length || !rows.every(isTimed) || days.size !== rows.length) {
    return null;
  }
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : 1));
  return new Map(sorted.map(({date, open, close}) => [date, {open, close}]));
}

/**
 * @description The days with a session.
 * @param {*} calendar Rows, untrusted.
 * @returns {string[]|null} ET dates in order; null when the calendar cannot be read
 */
function tradingDays(calendar) {
  const sessions = readSessions(calendar);
  return sessions && [...sessions.keys()];
}

/**
 * @description Whether a calendar says if a day has a session.
 * @param {string} day ET date.
 * @param {*} calendar Rows, untrusted.
 * @returns {boolean} whether it is within the rows
 */
function coversDay(day, calendar) {
  const days = tradingDays(calendar);
  return !!days && days[0] <= day && day <= days[days.length - 1];
}

/**
 * @description The instant of a New York wall-clock time.
 * @param {string} day ET date.
 * @param {string} time HH:MM.
 * @returns {Date} instant
 */
function etInstant(day, time) {
  // EDT is UTC-4, EST UTC-5: the one that reads back as the same time.
  const [first, second] = ['-04:00', '-05:00'].map(offset => new Date(`${day}T${time}:00${offset}`));
  return ET_TIME.format(first) === time ? first : second;
}

/**
 * @description An instant of a day's session.
 * @param {string} day ET date.
 * @param {*} calendar Rows, untrusted.
 * @param {string} which 'open' or 'close'.
 * @returns {Date|null} instant; null when the day has no session, or that is not known (coversDay)
 */
function sessionInstant(day, calendar, which) {
  const session = (readSessions(calendar) || new Map()).get(day);
  return session ? etInstant(day, session[which]) : null;
}

/**
 * @description When a day's session closes.
 * @param {string} day ET date.
 * @param {*} calendar Rows, untrusted.
 * @returns {Date|null} instant; null when the day has no session, or that is not known (coversDay)
 */
const closeOf = (day, calendar) => sessionInstant(day, calendar, 'close');

/**
 * @description When a day's session opens.
 * @param {string} day ET date.
 * @param {*} calendar Rows, untrusted.
 * @returns {Date|null} instant; null when the day has no session, or that is not known (coversDay)
 */
const openOf = (day, calendar) => sessionInstant(day, calendar, 'open');

/**
 * @description True for a horizon there is.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is same_day or two_day
 */
const isHorizon = v => HORIZON_DAYS.has(v);

/**
 * @description The earlier of two horizons first: for sorting. Both must be horizons.
 * @param {string} a Horizon.
 * @param {string} b Horizon.
 * @returns {number} negative when a is the earlier
 */
const compareHorizons = (a, b) => HORIZON_DAYS.get(a) - HORIZON_DAYS.get(b);

/**
 * @description A weekday some weekdays after a day.
 * @param {string} day ET date.
 * @param {number} count Weekdays; 0: the day itself.
 * @returns {string} ET date
 */
function weekdayAfter(day, count) {
  let left = count;
  let t = Date.parse(`${day}T12:00:00Z`);
  while(left > 0) {
    t += 86400e3;
    left -= new Date(t).getUTCDay() % 6 === 0 ? 0 : 1;
  }
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * @description The deadline of a holding bought at a time, and the close of that day. Anything that is not a horizon
 *   is same_day. An unreadable time gives a deadline long past. A purchase on a day without a session is due at once
 *   when it is same_day.
 * @param {string|Date} firstFillTime When the holding's first fill was.
 * @param {string} horizon same_day or two_day.
 * @param {*} calendar Rows, untrusted.
 * @param {{maxTradingDays?: number}} [opts] The most trading days after the purchase day (limits.maxHoldTradingDays).
 * @returns {{at: Date, closeAt: Date, isAssumed: boolean}} isAssumed: the calendar does not say, so it is the earliest
 *   it can be
 */
function deadlineOf(firstFillTime, horizon, calendar, {maxTradingDays = 2} = {}) {
  const hasTime = typeof firstFillTime === 'string' || firstFillTime instanceof Date;
  const boughtMs = hasTime ? new Date(firstFillTime).getTime() : NaN;
  if(Number.isNaN(boughtMs)) {
    return {at: new Date(0), closeAt: new Date(0), isAssumed: true};
  }
  const bought = new Date(boughtMs);
  const day = etDate(bought);
  const ahead = Math.min(isHorizon(horizon) ? HORIZON_DAYS.get(horizon) : 0, maxTradingDays);
  const due = (closeAt, isAssumed) => {
    const at = new Date(closeAt.getTime() - (EXIT_MINUTES * MINUTE_MS));
    return {at, closeAt, isAssumed};
  };
  const sessions = readSessions(calendar);
  const later = sessions ? [...sessions.keys()].filter(d => d > day) : [];
  if(!coversDay(day, calendar) || later.length < ahead) {
    return due(etInstant(weekdayAfter(day, ahead), EARLIEST_CLOSE), true);
  }
  const last = ahead === 0 ? day : later[ahead - 1];
  return sessions.has(last) ? due(etInstant(last, sessions.get(last).close), false)
    : {at: bought, closeAt: bought, isAssumed: false};
}

/**
 * @description When a holding must be sold from: 30 minutes before the close of the purchase day (same_day), or of the
 *   second trading day after it (two_day). See deadlineOf.
 * @param {string|Date} firstFillTime When the holding's first fill was.
 * @param {string} horizon same_day or two_day.
 * @param {*} calendar Rows, untrusted.
 * @returns {Date} deadline
 */
const deadlineFor = (firstFillTime, horizon, calendar) => deadlineOf(firstFillTime, horizon, calendar).at;

/**
 * @description The planning sessions of a day: five on a full day; on a half day as long before its close, none before
 *   9:45.
 * @param {string} day ET date.
 * @param {*} calendar Rows, untrusted.
 * @returns {Date[]} their starts, in order; none when the day has no session, or that is not known
 */
function sessionStarts(day, calendar) {
  const close = closeOf(day, calendar);
  const first = etInstant(day, FIRST_SESSION);
  return close ? SESSION_MINUTES.map(m => new Date(close.getTime() - (m * MINUTE_MS))).filter(d => d >= first) : [];
}

/**
 * @description The first planning session after an instant, on the same ET day.
 * @param {Date} after Instant.
 * @param {*} calendar Rows, untrusted.
 * @returns {Date|null} its start; null when there is none that day
 */
const nextSessionStart = (after, calendar) => sessionStarts(etDate(after), calendar).find(d => d > after) || null;

module.exports = {
  EXIT_MINUTES,
  calendarRows,
  closeOf,
  compareHorizons,
  coversDay,
  deadlineFor,
  deadlineOf,
  etInstant,
  isHorizon,
  nextSessionStart,
  openOf,
  sessionStarts,
  tradingDays,
};
