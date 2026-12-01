/*
 * GET /v1/sparklines?symbols=A,B (at most 40)&range=1D|1M: small close-price series for the holding rows. See server/API.md.
 *
 *   1D  5-minute closes of the window's last day from 04:00 ET (today, or the last weekday when closed): the session
 *       /v1/bars 1D shows, in one page of bars for 40 symbols (at most 193 bars each)
 *   1M  daily closes over 31 calendar days
 *
 * Every symbol comes from ONE multi-symbol Alpaca bars request (each further page, and the IEX retry, takes one more slot
 * of the budget), with the feed and fallback of /v1/bars. Cached in the shared upstream 2 min (1D) or 1 h (1M) per symbol
 * set; on an Alpaca failure the cached copy is served with `stale: true`, and with nothing cached the answer is 503. The
 * 1D baseline (the previous close) is the quote's: the web app draws it from /v1/quotes.
 */

const {etDate, etMidnight} = require('../../src/time');
const {clientError} = require('../app');
const {chooseFeed, dataEnd, withFeed, unavailable} = require('../market-feed');
const {barsWindow, barsView} = require('./bars');
const {parseSymbols} = require('./quotes');

const RANGES = Object.freeze(['1D', '1M']);
const PRE_MARKET_MS = 4 * 3600e3; // 04:00 ET, Alpaca's first extended-hours bar

/**
 * @description The Alpaca request of a range: 1M as /v1/bars 1M; 1D from 04:00 ET of the window's last day.
 * @param {string} range One of RANGES.
 * @param {Date} now
 * @returns {{timeframe: string, start: string, end: string, ttlMs: number}}
 */
function sparkWindow(range, now) {
  const w = barsWindow(range, now);
  if(range !== '1D') {
    return w;
  }
  const day = etDate(dataEnd(now));
  const start = new Date(etMidnight(new Date(`${day}T12:00:00Z`)).getTime() + PRE_MARKET_MS).toISOString();
  return {...w, start};
}

/**
 * @description One symbol's series from its bars: closes oldest first; for 1D only the newest ET date's, and that date.
 * @param {string} symbol
 * @param {Object[]} raw Alpaca bars of the symbol (any order; malformed ones dropped).
 * @param {string} range One of RANGES.
 * @returns {{symbol: string, points: Object[], date?: (string|null)}}
 */
function sparklineSeries(symbol, raw, range) {
  const bars = barsView(raw, range === '1D');
  const points = bars.map(b => ({t: b.t, c: b.c}));
  if(range !== '1D') {
    return {symbol, points};
  }
  return {symbol, date: bars.length ? etDate(new Date(bars[0].t)) : null, points};
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (query.symbols, query.range).
 * @param {{upstream: Object}} deps
 * @returns {Promise<{status: number, body: Object}>}
 */
async function sparklines(ctx, {upstream}) {
  const symbols = parseSymbols(ctx.query.get('symbols'));
  const range = ctx.query.has('range') ? ctx.query.get('range') : '1D';
  if(!RANGES.includes(range)) {
    throw clientError(400, 'invalid range');
  }
  const now = ctx.now();
  const w = sparkWindow(range, now);
  const up = upstream.session(ctx.now);
  let got;
  try {
    got = await up.get(`spark:${range}:${[...symbols].sort().join(',')}`, w.ttlMs, async (extra) => {
      const {timeframe, start, end} = w;
      const fetchBars = feed => ctx.alpaca.getBars(symbols, {timeframe, start, end, feed, onExtraPage: extra});
      return withFeed(chooseFeed(now), fetchBars, extra);
    });
  } catch(err) {
    return unavailable(err);
  }
  const {feed, feedFallback, value} = got;
  const bySymbol = value || {};
  const series = symbols.map(s => sparklineSeries(s, bySymbol[s], range));
  return {
    status: 200,
    body: {range, timeframe: w.timeframe, feed, feedFallback, stale: up.stale, ...up.staleFields(), series},
  };
}

module.exports = {sparklines, sparklineSeries, sparkWindow, RANGES};
