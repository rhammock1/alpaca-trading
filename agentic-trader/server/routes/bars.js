/*
 * GET /v1/bars/:symbol?range=1D|1W|1M|3M|1Y: price bars for the holding-detail chart. See server/API.md.
 *
 *   1D  5Min bars of the last session in the window (today in ET, or the last session when closed)
 *   1W  30Min bars over 7 calendar days
 *   1M, 3M, 1Y  1Day bars over 31, 92 or 366 calendar days
 *
 * Cached 2 min (intraday) or 1 h (daily); on an Alpaca failure the cached copy is served with `stale: true`, and with
 * nothing cached the answer is 503 {error: "market data unavailable"}.
 */

const {SYMBOL_RE} = require('../../src/limits');
const {etDate, etMidnight} = require('../../src/time');
const {clientError} = require('../app');
const {numOrNull, addDays} = require('../state-read');
const {dataEnd, chooseFeed, withFeed, unavailable} = require('../market-feed');

const INTRADAY_TTL_MS = 120e3;
const DAILY_TTL_MS = 3600e3;
const DAY_MS = 864e5;
const RANGES = Object.freeze(['1D', '1W', '1M', '3M', '1Y']);
const DAILY_LOOKBACK_DAYS = Object.freeze({'1M': 31, '3M': 92, '1Y': 366});
// 1D asks for this many calendar days and keeps the newest session, so weekends and holidays need no calendar.
const ONE_DAY_LOOKBACK_DAYS = 6;

/**
 * @description ET midnight of a YYYY-MM-DD date, as ISO.
 * @param {string} day
 * @returns {string}
 */
const etMidnightIso = day => etMidnight(new Date(`${day}T12:00:00Z`)).toISOString();

/**
 * @description The Alpaca request for a range.
 * @param {string} range One of RANGES.
 * @param {Date} now
 * @returns {{timeframe: string, start: string, end: string, ttlMs: number, lastSessionOnly: boolean}}
 */
function barsWindow(range, now) {
  const end = dataEnd(now);
  const base = {end: end.toISOString(), ttlMs: INTRADAY_TTL_MS, lastSessionOnly: false};
  if(range === '1D') {
    const start = etMidnightIso(addDays(etDate(end), -ONE_DAY_LOOKBACK_DAYS));
    return {timeframe: '5Min', start, ...base, lastSessionOnly: true};
  }
  if(range === '1W') {
    return {timeframe: '30Min', start: new Date(end.getTime() - (7 * DAY_MS)).toISOString(), ...base};
  }
  const back = DAILY_LOOKBACK_DAYS[range];
  if(!back) {
    throw new Error(`unknown range ${range}`);
  }
  return {timeframe: '1Day', start: etMidnightIso(addDays(etDate(end), -back)), ...base, ttlMs: DAILY_TTL_MS};
}

/**
 * @description One Alpaca bar as {t, o, h, l, c, v}, or null when malformed.
 * @param {Object} b
 * @returns {(Object|null)}
 */
function barView(b) {
  const ms = b && typeof b.t === 'string' ? Date.parse(b.t) : NaN;
  if(!Number.isFinite(ms)) {
    return null;
  }
  const out = {t: new Date(ms).toISOString()};
  for(const k of ['o', 'h', 'l', 'c', 'v']) {
    out[k] = b[k] === null || b[k] === undefined ? null : numOrNull(b[k]);
  }
  return out.c === null ? null : out;
}

/**
 * @description Clean bars, oldest first; for 1D only the newest ET session.
 * @param {Object[]} raw
 * @param {boolean} lastSessionOnly
 * @returns {Object[]}
 */
function barsView(raw, lastSessionOnly) {
  const out = (Array.isArray(raw) ? raw : []).map(barView).filter(Boolean).sort((a, b) => a.t.localeCompare(b.t));
  if(!lastSessionOnly || !out.length) {
    return out;
  }
  const last = etDate(new Date(out[out.length - 1].t));
  return out.filter(b => etDate(new Date(b.t)) === last);
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (params.symbol, query.range).
 * @param {{upstream: Object}} deps
 * @returns {Promise<{status: number, body: Object}>}
 */
async function bars(ctx, {upstream}) {
  const symbol = String(ctx.params.symbol);
  if(!SYMBOL_RE.test(symbol)) {
    throw clientError(400, 'invalid symbol');
  }
  const range = ctx.query.get('range') || '1D';
  if(!RANGES.includes(range)) {
    throw clientError(400, 'invalid range');
  }
  const now = ctx.now();
  const w = barsWindow(range, now);
  const up = upstream.session(ctx.now);
  let got;
  try {
    got = await up.get(`bars:${symbol}:${range}`, w.ttlMs, async (extra) => {
      const {timeframe, start, end} = w;
      const fetchBars = feed => ctx.alpaca.getBars([symbol], {timeframe, start, end, feed, onExtraPage: extra});
      const r = await withFeed(chooseFeed(now), fetchBars, extra);
      return {...r, value: barsView((r.value || {})[symbol], w.lastSessionOnly)};
    });
  } catch(err) {
    return unavailable(err);
  }
  const {feed, feedFallback, value} = got;
  const {timeframe} = w;
  const body = {symbol, range, timeframe, feed, feedFallback, stale: up.stale, ...up.staleFields(), bars: value};
  return {status: 200, body};
}

module.exports = {bars, barsWindow, barsView, RANGES};
