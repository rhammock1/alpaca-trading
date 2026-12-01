/*
 * GET /v1/quotes?symbols=A,B (at most 40): latest price and day change from Alpaca snapshots. See server/API.md.
 * Cached 10 s per symbol set (a screen polls every 15 s while the market is open); stale and 503 behaviour as for bars.
 */

const {SYMBOL_RE} = require('../../src/limits');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {cents, pct, numOrNull} = require('../state-read');
const {chooseFeed, withFeed, unavailable} = require('../market-feed');

const QUOTES_TTL_MS = 10e3;
// A full strip (6 swing, 25 day holdings and SPY) is one Alpaca snapshots call.
const MAX_SYMBOLS = 40;

/**
 * @description Finite number or null, treating null/undefined as missing.
 * @param {*} v
 * @returns {(number|null)}
 */
const numOr = v => (v === null || v === undefined ? null : numOrNull(v));

/**
 * @description ET date of an ISO time, or null.
 * @param {*} t
 * @returns {(string|null)}
 */
function dayOf(t) {
  const ms = typeof t === 'string' ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? etDate(new Date(ms)) : null;
}

/**
 * @description One quote from an Alpaca snapshot. The previous close is the prior daily bar's close, or, when the
 *   latest trade is from a newer ET day than the daily bar (pre-market), the daily bar's own close.
 * @param {string} symbol
 * @param {Object} [snap] Alpaca snapshot {latestTrade, dailyBar, prevDailyBar}.
 * @returns {{symbol: string, price: ?number, prevClose: ?number, dayChangeUsd: ?number, dayChangePct: ?number, t: ?string}}
 */
function quoteFor(symbol, snap) {
  const trade = (snap && snap.latestTrade) || {};
  const daily = (snap && snap.dailyBar) || null;
  const prevBar = (snap && snap.prevDailyBar) || null;
  const price = numOr(trade.p);
  const tradeDay = dayOf(trade.t);
  const dailyDay = daily ? dayOf(daily.t) : null;
  const prevClose = daily && tradeDay && dailyDay && tradeDay > dailyDay ? numOr(daily.c) : numOr(prevBar && prevBar.c);
  const both = price !== null && prevClose !== null;
  return {
    symbol,
    price,
    prevClose,
    dayChangeUsd: both ? cents(price - prevClose) : null,
    dayChangePct: both && prevClose > 0 ? pct((price / prevClose) - 1) : null,
    t: tradeDay ? new Date(Date.parse(trade.t)).toISOString() : null,
  };
}

/**
 * @description Parses and validates `symbols`: comma-separated, 1-40 distinct, each matching SYMBOL_RE.
 * @param {(string|null)} raw
 * @returns {string[]} symbols in request order, duplicates removed
 */
function parseSymbols(raw) {
  const parts = typeof raw === 'string' && raw ? raw.split(',') : [];
  if(!parts.length || parts.some(s => !SYMBOL_RE.test(s))) {
    throw clientError(400, 'invalid symbols');
  }
  const symbols = [...new Set(parts)];
  if(symbols.length > MAX_SYMBOLS) {
    throw clientError(400, 'too many symbols');
  }
  return symbols;
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (query.symbols).
 * @param {{upstream: Object}} deps
 * @returns {Promise<{status: number, body: Object}>}
 */
async function quotes(ctx, {upstream}) {
  const symbols = parseSymbols(ctx.query.get('symbols'));
  const up = upstream.session(ctx.now);
  let got;
  try {
    const fetchSnapshots = feed => ctx.alpaca.getSnapshots(symbols, {feed});
    const key = `quotes:${[...symbols].sort().join(',')}`;
    got = await up.get(key, QUOTES_TTL_MS, extra => withFeed(chooseFeed(ctx.now()), fetchSnapshots, extra));
  } catch(err) {
    return unavailable(err);
  }
  const {feed, feedFallback, value} = got;
  const snaps = value || {};
  const rows = symbols.map(s => quoteFor(s, snaps[s]));
  return {status: 200, body: {feed, feedFallback, stale: up.stale, ...up.staleFields(), quotes: rows}};
}

module.exports = {quotes, quoteFor, parseSymbols, MAX_SYMBOLS};
