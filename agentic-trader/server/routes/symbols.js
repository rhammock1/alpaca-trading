/*
 * GET /v1/symbols/:symbol: the symbol's plan entry and position (either may be null), its fills from the journal
 * (chart markers) and its source links. See server/API.md.
 */

const {SYMBOL_RE} = require('../../src/limits');
const {num} = require('../../src/sleeve');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {orderKind} = require('../activity-text');
const {numOrNull, addDays, journalDay, journalDaysSince, readPlan, entryFor} = require('../state-read');
const {readCikMap, headlinesFor, entryView, positionView, namesFor} = require('../state-read');

const FILL_LOOKBACK_DAYS = 366;

/**
 * @description The symbol's fills from the journal over the last year, oldest first. A fill journaled again after a
 *   partial fill keeps only its latest record (same orderId).
 * @param {Object} cache
 * @param {string} logDir
 * @param {string} today
 * @param {string} symbol
 * @returns {Object[]}
 */
function fillsFor(cache, logDir, today, symbol) {
  const byOrder = new Map();
  const loose = [];
  for(const day of journalDaysSince(logDir, addDays(today, -FILL_LOOKBACK_DAYS))) {
    for(const r of journalDay(cache, logDir, day)) {
      if(r.event === 'fill' && r.symbol === symbol) {
        const fill = {
          time: typeof r.filledAt === 'string' && r.filledAt ? r.filledAt : String(r.ts),
          side: r.side === 'sell' ? 'sell' : 'buy',
          qty: numOrNull(r.filledQty),
          price: numOrNull(r.filledAvgPrice),
          kind: orderKind(r.clientOrderId) || null,
          orderId: typeof r.orderId === 'string' ? r.orderId : null,
        };
        if(fill.orderId) {
          byOrder.set(fill.orderId, fill);
        } else {
          loose.push(fill);
        }
      }
    }
  }
  return [...byOrder.values(), ...loose].filter(f => num(f.qty) > 0).sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (params.symbol).
 * @param {Object} deps {cache, upstream}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function symbolDetail(ctx, {cache, upstream}) {
  const symbol = String(ctx.params.symbol);
  if(!SYMBOL_RE.test(symbol)) {
    throw clientError(400, 'invalid symbol');
  }
  const {stateDir, logDir, alpaca} = ctx;
  const now = ctx.now();
  const up = upstream.session(ctx.now);
  const positions = await up.get('positions', 0, () => alpaca.getPositions());
  const pos = (Array.isArray(positions) ? positions : []).find(p => p && p.symbol === symbol) || null;
  const {plan} = readPlan(cache, stateDir);
  const e = entryFor(plan, symbol);
  const [names, headlines] = await Promise.all([namesFor(up, alpaca, [symbol]), headlinesFor(up, alpaca, e)]);
  const planView = e ? entryView(e, {cikMap: readCikMap(cache, stateDir), headlines}) : null;
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      stale: up.stale,
      symbol,
      name: names[symbol],
      position: pos ? positionView(pos, names[symbol]) : null,
      plan: planView,
      fills: fillsFor(cache, logDir, etDate(now), symbol),
      sources: planView ? planView.sources : [],
    },
  };
}

module.exports = {symbolDetail, fillsFor};
