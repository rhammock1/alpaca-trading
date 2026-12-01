/*
 * Market-data feed choice for bars and quotes.
 *
 * - A request's window ends at dataEnd(now): `now` on a weekday between 04:00 and 20:00 ET (Alpaca's extended-hours
 *   span), otherwise the last weekday 20:00 ET. Exchange holidays are not modelled: on a holiday the window simply
 *   counts as live and IEX is used, which is always allowed.
 * - SIP when that end is more than 15 minutes ago (the free plan allows SIP data older than 15 min), IEX otherwise.
 * - If Alpaca refuses SIP with 403, the request is repeated on IEX (one more request of the budget) and the response says
 *   `feedFallback: true`.
 */

const {etMidnight, ET_TZ} = require('../src/time');

const SIP_DELAY_MS = 15 * 60e3;
const SESSION_OPEN_MIN = 4 * 60; // 04:00 ET, pre-market start
const SESSION_CLOSE_MIN = 20 * 60; // 20:00 ET, after-hours end
const DAY_MS = 864e5;
const WEEKDAYS = Object.freeze(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

/**
 * @description ET date, weekday and minute of day for an instant.
 * @param {Date} date
 * @returns {{day: string, weekday: string, minute: number}}
 */
function etClock(date) {
  const fmt = {timeZone: ET_TZ, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short'};
  const parts = new Intl.DateTimeFormat('en-US', {...fmt, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(date);
  const get = t => parts.find(p => p.type === t).value;
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    minute: (Number(get('hour')) * 60) + Number(get('minute')),
  };
}

/**
 * @description 20:00 ET on an ET calendar date.
 * @param {string} day YYYY-MM-DD
 * @returns {Date}
 */
function sessionEnd(day) {
  return new Date(etMidnight(new Date(`${day}T12:00:00Z`)).getTime() + (SESSION_CLOSE_MIN * 60e3));
}

/**
 * @description The latest instant market data can exist for: `now` during weekday 04:00-20:00 ET, else the last
 *   weekday 20:00 ET before `now`.
 * @param {Date} now
 * @returns {Date}
 */
function dataEnd(now) {
  const c = etClock(now);
  if(WEEKDAYS.includes(c.weekday)) {
    if(c.minute >= SESSION_OPEN_MIN && c.minute < SESSION_CLOSE_MIN) {
      return now;
    }
    if(c.minute >= SESSION_CLOSE_MIN) {
      return sessionEnd(c.day);
    }
  }
  for(let back = 1; back <= 7; back++) {
    const probe = new Date(Date.parse(`${c.day}T12:00:00Z`) - (back * DAY_MS));
    if(WEEKDAYS.includes(new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', weekday: 'short'}).format(probe))) {
      return sessionEnd(probe.toISOString().slice(0, 10));
    }
  }
  return now; // unreachable: a week always has a weekday
}

/**
 * @description 'sip' when the data window ended more than 15 min before `now`, else 'iex'.
 * @param {Date} now
 * @returns {('sip'|'iex')}
 */
function chooseFeed(now) {
  return now.getTime() - dataEnd(now).getTime() > SIP_DELAY_MS ? 'sip' : 'iex';
}

/**
 * @description Runs fn(feed); a SIP 403 is retried once on IEX, after extra() (the budget's slot for that request).
 * @param {('sip'|'iex')} feed
 * @param {Function} fn async (feed) => value
 * @param {Function} [extra] Takes a budget slot for the retry (throws when none is left).
 * @returns {Promise<{value: *, feed: string, feedFallback: boolean}>}
 */
async function withFeed(feed, fn, extra = () => {}) {
  try {
    return {value: await fn(feed), feed, feedFallback: false};
  } catch(err) {
    if(feed !== 'sip' || !err || err.upstreamStatus !== 403) {
      throw err;
    }
    extra();
    return {value: await fn('iex'), feed: 'iex', feedFallback: true};
  }
}

/**
 * @description Response for an upstream failure with nothing cached, or rethrows a non-upstream error (or a spent budget, which the app answers busy).
 * @param {Error} err
 * @returns {{status: number, body: Object}}
 */
function unavailable(err) {
  if(err && err.upstreamStatus !== undefined && err.budgetSpent !== true) {
    return {status: 503, body: {error: 'market data unavailable'}};
  }
  throw err;
}

module.exports = {dataEnd, chooseFeed, withFeed, unavailable, etClock, SIP_DELAY_MS};
