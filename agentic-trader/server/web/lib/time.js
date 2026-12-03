/*
 * Times for the web app, always in New York time (ET). Pure, no imports (unit-tested in Node by test/web-lib.test.js).
 */

export const TZ = 'America/New_York';
const DASH = '—';
const MINUTE = 60e3;
const DAY = 86400e3;
// Older data than this is marked stale.
export const STALE_AFTER_MS = 3 * MINUTE;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/**
 * @description Whether a string is a real calendar date, YYYY-MM-DD ("2026-02-30" is not).
 * @param {*} date Value.
 * @returns {boolean} whether it is
 */
function isDate(date) {
  if(typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

// The furthest instant a Date can hold; past it (or NaN, Infinity) a time is unknown.
const MAX_MS = 8.64e15;

/**
 * @description An instant in milliseconds, or NaN when missing, unparseable or out of a Date's range (every time
 *   helper then says a dash or null: a bad time in the data never breaks a screen).
 * @param {*} t ISO string, Date or milliseconds.
 * @returns {number} ms
 */
export function msOf(t) {
  let ms = Number.NaN;
  if(typeof t === 'number') {
    ms = t;
  } else if(t instanceof Date) {
    ms = t.getTime();
  } else if(typeof t === 'string') {
    // Some engines roll an impossible day over ("2026-02-30" is March 2); that is not a time.
    ms = isDate(t.slice(0, 10)) || !/^\d{4}-\d{2}-\d{2}/.test(t) ? Date.parse(t) : Number.NaN;
  }
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_MS ? ms : Number.NaN;
}

/**
 * @description The ET wall clock of an instant; null when the instant is unknown.
 * @param {number} ms Instant.
 * @returns { {year: number, month: number, day: number, hour: number, minute: number, second: number}|null } parts
 */
export function etParts(ms) {
  if(Number.isNaN(msOf(ms))) {
    return null;
  }
  const out = {};
  for(const p of PARTS.formatToParts(new Date(ms))) {
    if(p.type !== 'literal') {
      out[p.type] = Number(p.value);
    }
  }
  return out;
}

const pad2 = n => String(n).padStart(2, '0');

/**
 * @description The ET date of an instant, YYYY-MM-DD; null when the instant is unknown.
 * @param {*} t Instant.
 * @returns {string|null} date
 */
export function etDate(t) {
  const p = etParts(msOf(t));
  return p ? `${p.year}-${pad2(p.month)}-${pad2(p.day)}` : null;
}

/**
 * @description ET clock time, "9:52", "15:30"; a dash when unknown.
 * @param {*} t Instant.
 * @returns {string} text
 */
export function clock(t) {
  const ms = msOf(t);
  if(Number.isNaN(ms)) {
    return DASH;
  }
  const p = etParts(ms);
  return `${p.hour}:${pad2(p.minute)}`;
}

/**
 * @description A calendar date (YYYY-MM-DD, or an instant's ET date) as {y, m, d} and its weekday; NaN parts when
 *   unknown.
 * @param {*} dateOrInstant "2026-11-27" or an instant.
 * @returns { {y: number, m: number, d: number, weekday: number} } date
 */
function calendarOf(dateOrInstant) {
  const date = typeof dateOrInstant === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrInstant)
    ? dateOrInstant
    : etDate(dateOrInstant);
  if(!isDate(date)) {
    return {y: Number.NaN, m: Number.NaN, d: Number.NaN, weekday: Number.NaN};
  }
  const [y, m, d] = date.split('-').map(Number);
  return {y, m, d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay()};
}

/**
 * @description "Nov 22".
 * @param {*} dateOrInstant Date or instant.
 * @returns {string} text
 */
export function shortDate(dateOrInstant) {
  const c = calendarOf(dateOrInstant);
  return Number.isNaN(c.m) ? DASH : `${MONTHS[c.m - 1]} ${c.d}`;
}

/**
 * @description "Fri Nov 27".
 * @param {*} dateOrInstant Date or instant.
 * @returns {string} text
 */
export function weekdayDate(dateOrInstant) {
  const c = calendarOf(dateOrInstant);
  return Number.isNaN(c.m) ? DASH : `${WEEKDAYS[c.weekday]} ${MONTHS[c.m - 1]} ${c.d}`;
}

/**
 * @description The month of "2026-11": "Nov".
 * @param {string} month YYYY-MM.
 * @returns {string} name
 */
export const monthName = month => MONTHS[Number(String(month).slice(5, 7)) - 1] || DASH;

/**
 * @description "Updated 12:02 ET".
 * @param {*} asOf Instant.
 * @returns {string} text
 */
export const updatedLabel = asOf => `Updated ${clock(asOf)} ET`;

/**
 * @description Days between two ET dates (b - a); NaN when either is not a date.
 * @param {string} a YYYY-MM-DD.
 * @param {string} b YYYY-MM-DD.
 * @returns {number} days
 */
function daysBetween(a, b) {
  if(!isDate(a) || !isDate(b)) {
    return Number.NaN;
  }
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
}

/**
 * @description When an instant is, said from now: "today 15:30", "tomorrow 15:30", "Wed 15:30", "Fri 10:20" (this
 * week, either way), else "Dec 20 10:20".
 * @param {*} t Instant.
 * @param {number} nowMs Now.
 * @returns {string} text
 */
export function when(t, nowMs) {
  const ms = msOf(t);
  if(Number.isNaN(ms)) {
    return DASH;
  }
  const days = daysBetween(etDate(nowMs), etDate(ms));
  if(days === 0) {
    return `today ${clock(ms)}`;
  }
  if(days === 1) {
    return `tomorrow ${clock(ms)}`;
  }
  if(Math.abs(days) < 7) {
    return `${WEEKDAYS[calendarOf(ms).weekday]} ${clock(ms)}`;
  }
  return `${shortDate(ms)} ${clock(ms)}`;
}

/**
 * @description When something ran: its ET time today ("10:46"), else with its date ("Fri Nov 27 15:56").
 * @param {*} t Instant.
 * @param {number} nowMs Now.
 * @returns {string} text
 */
export function ranAt(t, nowMs) {
  const ms = msOf(t);
  if(Number.isNaN(ms)) {
    return DASH;
  }
  return etDate(ms) === etDate(nowMs) ? clock(ms) : `${weekdayDate(ms)} ${clock(ms)}`;
}

/**
 * @description When something comes: its ET time today ("15:30"), else as when() says it ("tomorrow 9:30").
 * @param {*} t Instant.
 * @param {number} nowMs Now.
 * @returns {string} text
 */
export function clockOrWhen(t, nowMs) {
  const ms = msOf(t);
  if(Number.isNaN(ms)) {
    return DASH;
  }
  return etDate(ms) === etDate(nowMs) ? clock(ms) : when(ms, nowMs);
}

/**
 * @description The note while an agent's new fills are being booked by its next run (the server's `booking`): "Recording
 * new trades: MU (normal; the next run books them by ~9:51)", with the day when that is not today ("by ~tomorrow 9:41");
 * once that time has passed, "(overdue since ~9:51)".
 * @param {Object|null} b Booking {symbols, since, expectedBy}.
 * @param {number} nowMs Now.
 * @returns {Object|null} note {text, overdue}; null without a booking
 */
export function bookingText(b, nowMs) {
  if(!b || !Array.isArray(b.symbols) || !b.symbols.length) {
    return null;
  }
  const head = `Recording new trades: ${b.symbols.join(', ')}`;
  const ms = msOf(b.expectedBy);
  if(Number.isNaN(ms)) {
    return {text: `${head} (normal; the next run books them)`, overdue: false};
  }
  if(nowMs > ms) {
    return {text: `${head} (overdue since ~${clockOrWhen(ms, nowMs)})`, overdue: true};
  }
  return {text: `${head} (normal; the next run books them by ~${clockOrWhen(ms, nowMs).replace(/^today /, '')})`, overdue: false};
}

/**
 * @description Why a request failed, in words: no answer, too many requests (with when it can try again, to the next whole
 *   minute, from the response's Retry-After), or what the server answered.
 * @param { {network: boolean, status: number, error: (string|null), retryAfterS?: (number|null)} } result api.get() result.
 * @param {number} nowMs Now.
 * @returns {string} text
 */
export function failureReason(result, nowMs) {
  if(result.network) {
    return 'the server did not answer';
  }
  if(result.error === 'rate_limited' || result.status === 429) {
    const after = Number(result.retryAfterS);
    if(!Number.isFinite(after) || after <= 0) {
      return 'too many requests this minute; it can try again in a minute';
    }
    const at = Math.ceil((nowMs + (after * 1000)) / MINUTE) * MINUTE;
    return `too many requests this minute; it can try again at ${clock(at)} ET`;
  }
  if(result.error === 'busy') {
    return 'the server is sparing Alpaca for the traders this minute; it tries again on the next refresh';
  }
  return `the server answered ${result.error || result.status}`;
}

/**
 * @description The heading of a day in a feed: "Today · Mon Nov 30", "Yesterday · Sun Nov 29", "Fri Nov 27".
 * @param {string} date YYYY-MM-DD.
 * @param {number} nowMs Now.
 * @returns {string} text
 */
export function dayHeading(date, nowMs) {
  const days = daysBetween(date, etDate(nowMs));
  if(days === 0) {
    return `Today · ${weekdayDate(date)}`;
  }
  if(days === 1) {
    return `Yesterday · ${weekdayDate(date)}`;
  }
  return weekdayDate(date);
}

/**
 * @description A span of minutes: "3 h 28 m", "13 m", "2 d 3 h".
 * @param {number} minutes Minutes (>= 1).
 * @returns {string} text
 */
function span(minutes) {
  if(minutes < 60) {
    return `${minutes} m`;
  }
  if(minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    return minutes % 60 ? `${h} h ${minutes % 60} m` : `${h} h`;
  }
  const d = Math.floor(minutes / (24 * 60));
  const h = Math.floor((minutes % (24 * 60)) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/**
 * @description How far away an instant is: "in 3 h 28 m", "in under a minute", "2 m ago"; null when unknown.
 * @param {*} t Instant.
 * @param {number} nowMs Now.
 * @returns {string|null} text
 */
export function countdown(t, nowMs) {
  const ms = msOf(t);
  if(Number.isNaN(ms) || Number.isNaN(msOf(nowMs))) {
    return null;
  }
  const minutes = Math.floor(Math.abs(ms - nowMs) / MINUTE);
  if(ms >= nowMs) {
    return minutes < 1 ? 'in under a minute' : `in ${span(minutes)}`;
  }
  return minutes < 1 ? 'just now' : `${span(minutes)} ago`;
}

/**
 * @description Whether data is stale: the server says so, or it is over 3 minutes old (or has no time).
 * @param {*} asOf When the server built it.
 * @param {*} stale The response's stale flag.
 * @param {number} nowMs Now.
 * @returns {boolean} whether it is
 */
export function isStale(asOf, stale, nowMs) {
  const ms = msOf(asOf);
  return stale === true || Number.isNaN(ms) || nowMs - ms > STALE_AFTER_MS;
}

/**
 * @description The instant of an ET wall-clock time on an ET date (DST-aware); NaN when either is not one.
 * @param {string} date YYYY-MM-DD.
 * @param {string} hhmm "09:30".
 * @returns {number} ms
 */
export function etWallToMs(date, hhmm) {
  if(!isDate(date) || typeof hhmm !== 'string' || !/^\d{1,2}:\d{2}$/.test(hhmm)) {
    return Number.NaN;
  }
  const [h, m] = hhmm.split(':').map(Number);
  const [y, mo, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, m);
  // Guess with the offset at the wall time read as UTC, then correct once with the offset at the guess.
  let guess = wall;
  for(let i = 0; i < 2; i++) {
    const p = etParts(guess);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += wall - asUtc;
  }
  return guess;
}

/**
 * @description A trading day's regular session: 9:30 ET to its close (16:00 ET when not given).
 * @param { {date: string, close: string|null} } day Day.
 * @returns { {open: number, close: number} } instants
 */
export function sessionWindow({date, close}) {
  const closeMs = msOf(close);
  return {open: etWallToMs(date, '09:30'), close: Number.isNaN(closeMs) ? etWallToMs(date, '16:00') : closeMs};
}

/**
 * @description A trading day's label: "Fri Nov 27 · half day", "Tue Dec 1".
 * @param { {date: string, halfDay: boolean|null} } day Day.
 * @returns {string} text
 */
export const tradingDayLabel = ({date, halfDay}) => (halfDay ? `${weekdayDate(date)} · half day` : weekdayDate(date));

/**
 * @description When a day closes: "closes early at 13:00", "closes at 16:00", or null when unknown.
 * @param { {halfDay: boolean|null, close: string|null} } day Day.
 * @returns {string|null} text
 */
export function closeLabel({halfDay, close}) {
  if(Number.isNaN(msOf(close))) {
    return null;
  }
  return halfDay ? `closes early at ${clock(close)}` : `closes at ${clock(close)}`;
}

const SESSION_REASONS = Object.freeze({
  monthly_cap: 'The monthly Claude cap is reached',
  daily_cap: 'Today\'s Claude calls are used up',
  pacing: 'Paced to stay under the monthly cap',
  kill_switch: 'A kill switch is on',
  no_key: 'No Anthropic key',
  busy: 'Another run was busy',
  not_trading_day: 'No trading that day',
});

/**
 * @description Why a planning session was skipped or failed, in words. "no_time" names the close on a half day.
 * @param {string|null} reason The day agent's reason.
 * @param { {halfDay: boolean|null, close: string|null} } day Its day.
 * @returns {string|null} text
 */
export function sessionReason(reason, day) {
  if(!reason) {
    return null;
  }
  if(reason === 'no_time') {
    return day.halfDay && !Number.isNaN(msOf(day.close))
      ? `No time before the ${clock(day.close)} close`
      : 'Too little time left before the next session';
  }
  return SESSION_REASONS[reason] || String(reason).replace(/_/g, ' ');
}

/**
 * @description What the refresh timer does now: load when the page is visible and the interval since the last load
 * started has passed; wait for the rest of it when visible but not yet due (a timer can fire a little early, and
 * stopping there would end the refresh); nothing while hidden (becoming visible checks again).
 * @param { {visible: boolean, now: number, lastLoadAt: number, interval: number} } o Page visibility, the time now,
 *   when the last load started and the refresh interval (ms).
 * @returns { {load?: true, waitMs?: number} } step
 */
export function refreshStep({visible, now, lastLoadAt, interval}) {
  if(!visible) {
    return {};
  }
  const left = lastLoadAt + interval - now;
  return left <= 0 ? {load: true} : {waitMs: left};
}

/**
 * @description Whether the regular session is open now: 9:30 ET to the close. With today's /v1/day/sessions (the day
 * trader's calendar) a day without trading is closed and a half day closes early; without it (another day's, or none),
 * a weekday from 9:30 to 16:00 ET (holidays then count as open, which only means the prices are polled for nothing).
 * @param {number} nowMs Now.
 * @param { {date: string, tradingDay: boolean|null, close: string|null}|null } day Today's sessions response, or null.
 * @returns {boolean} whether it is
 */
export function marketOpen(nowMs, day) {
  const date = etDate(nowMs);
  const known = day && day.date === date ? day : null;
  if(known && known.tradingDay === false) {
    return false;
  }
  const {weekday} = calendarOf(date);
  if(!(known && known.tradingDay === true) && (weekday === 0 || weekday === 6)) {
    return false;
  }
  const win = sessionWindow({date, close: known ? known.close : null});
  return nowMs >= win.open && nowMs < win.close;
}

/**
 * @description The chart's axis labels for a range: times for 1D (the open, 12:00 and 14:00 when they fit, the close)
 * and 1W (weekday and time: "Wed 9:30"), dates for 1M and 3M ("Nov 17") and month and year for 1Y ("Dec 2025"). 1D
 * labels the session window; the others the first, middle and last bar.
 * @param {string} range 1D, 1W, 1M, 3M or 1Y.
 * @param { {times?: number[], open?: number, close?: number} } o Bar times (ms, oldest first), or the 1D session window.
 * @returns {Array<{t: number, label: string}>} ticks
 */
export function axisTicks(range, {times = [], open, close} = {}) {
  if(range === '1D') {
    if(Number.isNaN(msOf(open)) || Number.isNaN(msOf(close))) {
      return [];
    }
    const date = etDate(open);
    const inner = [etWallToMs(date, '12:00'), etWallToMs(date, '14:00')]
      .filter(t => t >= open + (30 * MINUTE) && t <= close - (30 * MINUTE));
    return [open, ...inner, close].map(t => ({t, label: clock(t)}));
  }
  if(!times.length) {
    return [];
  }
  const picks = [...new Set([times[0], times[Math.floor(times.length / 2)], times[times.length - 1]])];
  const label = (t) => {
    const c = calendarOf(t);
    if(Number.isNaN(c.m)) {
      return DASH;
    }
    if(range === '1W') {
      return `${WEEKDAYS[c.weekday]} ${clock(t)}`;
    }
    if(range === '1Y') {
      return `${MONTHS[c.m - 1]} ${c.y}`;
    }
    return shortDate(t);
  };
  return picks.map(t => ({t, label: label(t)}));
}

/**
 * @description What the live-price line says: "Prices unavailable" (no quotes), "Stale · prices as of 11:58" (the
 * server fell back to cached quotes: its time; or the last polls failed or are late: the time of the last good one),
 * "Stale · last trade 10:46" (open, but every quote's trade is over 15 minutes old), "Live" (polling while the session is
 * open and quotes arrive), "Quiet · last trade 10:40" (regular hours on a weekday by the clock, but without today's
 * calendar and no holding traded for 15 minutes: maybe a holiday), else "Closed · last price 16:00" (the newest trade among
 * the quotes; "Open · last price ..." while the session is open but the screen does not poll).
 * @param { {quotes: Object|null, open: boolean, polling: boolean, liveStale?: {asOf: string}|null} } o The last
 *   /v1/quotes body (null when none came), whether the session is open, whether the screen polls, whether (since
 *   when) the polls stopped bringing quotes, quiet (marketOpen() by the clock but not liveOpen()), and now.
 * @returns { {kind: 'live'|'paused'|'quiet'|'closed'|'stale'|'none', text: string} } status
 */
export function liveStatus({quotes, open, polling, liveStale = null, quiet = false, now = Date.now()}) {
  if(!quotes) {
    return {kind: 'none', text: 'Prices unavailable'};
  }
  if(quotes.stale) {
    return {kind: 'stale', text: `Stale · prices as of ${clock(quotes.staleAsOf)}`};
  }
  if(liveStale) {
    return {kind: 'stale', text: `Stale · prices as of ${clock(liveStale.asOf)}`};
  }
  const times = quotes.quotes.map(q => msOf(q.t)).filter(t => !Number.isNaN(t));
  if(open && times.length && times.every(t => now - t > 15 * MINUTE)) {
    return {kind: 'stale', text: `Stale · last trade ${clock(Math.max(...times))}`};
  }
  if(open && polling) {
    return {kind: 'live', text: 'Live'};
  }
  if(quiet && times.length) {
    return {kind: 'quiet', text: `Quiet · last trade ${clock(Math.max(...times))}`};
  }
  const word = open ? 'Open' : 'Closed';
  return {kind: open ? 'paused' : 'closed', text: times.length ? `${word} · last price ${clock(Math.max(...times))}` : word};
}

// A trade older than this, for every holding, means the session is not trading (a holiday the app has no calendar of).
const QUIET_MS = 15 * MINUTE;

/**
 * @description Whether the session counts as open for live prices: marketOpen(); and without the day trader's calendar
 * for today, not when every quote's last trade is over 15 minutes old (a holiday: the app neither polls nor says Live
 * then; the 60 s refresh brings the first new trade).
 * @param {number} nowMs Now.
 * @param { {date: string, tradingDay: boolean|null, close: string|null}|null } day Today's sessions response, or null.
 * @param { {quotes: Array<{t: string|null}>}|null } quotes The last /v1/quotes body, or null.
 * @returns {boolean} whether it is
 */
export function liveOpen(nowMs, day, quotes) {
  if(!marketOpen(nowMs, day)) {
    return false;
  }
  const known = day && day.date === etDate(nowMs) && day.tradingDay === true;
  const times = quotes ? quotes.quotes.map(q => msOf(q.t)).filter(t => !Number.isNaN(t)) : [];
  return known || !times.length || times.some(t => nowMs - t <= QUIET_MS);
}
