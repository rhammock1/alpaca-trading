/*
 * GET /v1/holdings: swing's positions (losers first) merged with each symbol's plan entry, plus pending buy entries.
 * See server/API.md.
 */

const {etDate} = require('../../src/time');
const {numOrNull, readPlan, entryFor, readCikMap} = require('../state-read');
const {sourceView, headlinesFor, positionView, namesFor} = require('../state-read');
const {bookingOf} = require('../booking');
const {readCalendar} = require('../day-state');
const {readSwing, withBooking} = require('../swing-state');
const {LIVE_TTL_MS} = require('../upstream');

const QUOTE_TTL_MS = 30e3;

/**
 * @description Where the price sits between stop (0) and target (1), clamped; null without a usable exit plan.
 * @param {(number|null)} price
 * @param {(Object|null)} exitPlan
 * @returns {(Object|null)}
 */
function rangeOf(price, exitPlan) {
  const stop = exitPlan ? numOrNull(exitPlan.stopPrice) : null;
  const target = exitPlan ? numOrNull(exitPlan.targetPrice) : null;
  if(price === null || stop === null || target === null || !(target > stop)) {
    return null;
  }
  const position = Math.min(Math.max((price - stop) / (target - stop), 0), 1);
  return {stop, target, price, position: Math.round(position * 1e4) / 1e4};
}

/**
 * @description The plan fields a holdings row carries.
 * @param {(Object|null)} e Plan entry.
 * @param {Object} srcCtx sourceView context.
 * @returns {(Object|null)}
 */
function rowPlan(e, srcCtx) {
  if(!e) {
    return null;
  }
  const ep = e.exitPlan;
  return {
    entryId: e.id,
    action: e.action,
    origin: e.origin,
    stop: ep ? numOrNull(ep.stopPrice) : null,
    target: ep ? numOrNull(ep.targetPrice) : null,
    reviewBy: ep ? ep.reviewBy : null,
    thesis: e.thesis,
    confidence: numOrNull(e.confidence),
    sources: e.sources.map(s => sourceView(s, {...srcCtx, symbol: e.symbol})),
  };
}

/**
 * @description Handler.
 * @param {Object} ctx Request context.
 * @param {Object} deps {cache, journals, upstream, dayStateDir (its calendar says when swing's runs come)}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function holdings(ctx, {cache, journals, upstream, dayStateDir}) {
  const {stateDir, logDir, alpaca} = ctx;
  const now = ctx.now();
  const today = etDate(now);
  const up = upstream.session(ctx.now);
  const [alpacaPositions, openOrders] = await Promise.all([
    up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
    // Without them a resting buy would look like a fill not booked yet (server/booking.js).
    up.optional('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders(), null),
  ]);
  const open = openOrders || undefined;
  const read = readSwing({cache, journals, stateDir, logDir, today, alpacaPositions, openOrders: open});
  const rows = dayStateDir ? readCalendar(cache, dayStateDir).rows : null;
  const {booking} = bookingOf({agent: 'swing', read, journals, logDir, today, now, rows});
  const {positions: posList, problem} = withBooking(read, booking, alpacaPositions);
  const {plan} = readPlan(cache, stateDir);
  const held = new Set(posList.map(p => p.symbol));
  const pendingEntries = (plan ? plan.entries : []).filter(e => e.status === 'active' && (e.action === 'buy'
    || e.action === 'add') && e.entry && e.entry.validUntil >= today && !held.has(e.symbol))
    .sort((a, b) => a.entry.validUntil.localeCompare(b.entry.validUntil) || a.symbol.localeCompare(b.symbol));
  const pendingSymbols = [...new Set(pendingEntries.map(e => e.symbol))];
  const cikMap = readCikMap(cache, stateDir);
  const entries = posList.map(p => entryFor(plan, p.symbol));
  const [names, trades, headlineMaps] = await Promise.all([
    namesFor(up, alpaca, [...held, ...pendingSymbols]),
    pendingSymbols.length
      ? up.get(`latest:${pendingSymbols.join(',')}`, QUOTE_TTL_MS, () => alpaca.getLatestTrades(pendingSymbols))
      : null,
    Promise.all(entries.map(e => headlinesFor(up, alpaca, e))),
  ]);
  const list = posList.map((p, i) => {
    const view = positionView(p, names[p.symbol]);
    const e = entries[i];
    return {
      ...view,
      plan: rowPlan(e, {cikMap, headlines: headlineMaps[i]}),
      range: rangeOf(view.price, e && e.exitPlan),
    };
  });
  list.sort((a, b) => {
    const x = a.unrealizedPct === null ? Infinity : a.unrealizedPct;
    const y = b.unrealizedPct === null ? Infinity : b.unrealizedPct;
    return x - y || a.symbol.localeCompare(b.symbol);
  });
  const latest = (trades && trades.trades) || {};
  const pending = pendingEntries.map((e) => {
    const price = numOrNull(latest[e.symbol] && latest[e.symbol].p);
    const limit = numOrNull(e.entry.limitPriceMax);
    let status = 'no_price';
    if(price !== null && limit !== null) {
      status = price > limit ? 'waiting' : 'at_limit';
    }
    return {
      entryId: e.id,
      symbol: e.symbol,
      name: names[e.symbol] === undefined ? null : names[e.symbol],
      action: e.action,
      limitPrice: limit,
      validUntil: e.entry.validUntil,
      targetUsd: numOrNull(e.targetUsd),
      price,
      status,
      confidence: numOrNull(e.confidence),
      thesis: e.thesis,
    };
  });
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      stale: up.stale,
      ...up.staleFields(),
      sortedBy: 'unrealizedPct',
      positions: list,
      pending,
      unknownReason: problem,
      booking,
    },
  };
}

module.exports = {holdings, rangeOf};
