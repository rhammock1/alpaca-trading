/*
 * GET /v1/sparklines?symbols=A,B (at most 30)&range=1D|1M: small close-price series for the holding rows. See server/API.md.
 *
 *   1D  5-minute closes of the session /v1/bars 1D shows (per symbol), and the previous session's regular close
 *   1M  daily closes over 31 calendar days
 *
 * Every symbol comes from ONE multi-symbol Alpaca bars request, in the window, feed and fallback of /v1/bars. Cached in
 * the shared upstream (so it counts toward the app's Alpaca budget) 2 min (1D) or 1 h (1M) per symbol set; on an Alpaca
 * failure the cached copy is served with `stale: true`, and with nothing cached the answer is 503.
 */

const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {chooseFeed, withFeed, unavailable, etClock} = require('../market-feed');
const {barsWindow, barsView} = require('./bars');
const {parseSymbols} = require('./quotes');

const RANGES = Object.freeze(['1D', '1M']);
// A bar starting before 16:00 ET is part of the regular session (later ones are after hours).
const REGULAR_CLOSE_MIN = 16 * 60;

/**
 * @description One symbol's series from its bars: closes oldest first; for 1D only the newest ET session, its date and
 *   the previous session's regular close (its last bar starting before 16:00 ET, or null).
 * @param {string} symbol
 * @param {Object[]} raw Alpaca bars of the symbol (any order; malformed ones dropped).
 * @param {string} range One of RANGES.
 * @returns {{symbol: string, points: Object[], date?: (string|null), prevClose?: (number|null)}}
 */
function sparklineSeries(symbol, raw, range) {
  const all = barsView(raw, false);
  if(range !== '1D') {
    return {symbol, points: all.map(b => ({t: b.t, c: b.c}))};
  }
  const session = barsView(all, true);
  const date = session.length ? etDate(new Date(session[0].t)) : null;
  const before = all.filter(b => date !== null && etDate(new Date(b.t)) < date);
  const prevDate = before.length ? etDate(new Date(before[before.length - 1].t)) : null;
  const regular = before.filter((b) => {
    const at = new Date(b.t);
    return etDate(at) === prevDate && etClock(at).minute < REGULAR_CLOSE_MIN;
  });
  return {
    symbol,
    date,
    prevClose: regular.length ? regular[regular.length - 1].c : null,
    points: session.map(b => ({t: b.t, c: b.c})),
  };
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
  const w = barsWindow(range, now);
  const up = upstream.session(ctx.now);
  let got;
  try {
    got = await up.get(`spark:${range}:${[...symbols].sort().join(',')}`, w.ttlMs, async () => {
      const {timeframe, start, end} = w;
      const fetchBars = feed => ctx.alpaca.getBars(symbols, {timeframe, start, end, feed});
      return withFeed(chooseFeed(now), fetchBars);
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

module.exports = {sparklines, sparklineSeries, RANGES};
