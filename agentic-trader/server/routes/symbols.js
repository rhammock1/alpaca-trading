/*
 * GET /v1/symbols/:symbol: the symbol's plan entry and swing's position (either may be null), swing's fills from the journal
 * (chart markers) and its source links. See server/API.md.
 */

const {agentOfClientOrderId} = require('../../src/agents');
const {SYMBOL_RE} = require('../../src/limits');
const {num} = require('../../src/sleeve');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {orderKind} = require('../activity-text');
const {numOrNull, addDays, journalDay, journalDaysSince, readPlan, entryFor} = require('../state-read');
const {readCikMap, headlinesFor, entryView, positionView, namesFor, readSleeveRecord} = require('../state-read');
const {readSwing} = require('../swing-state');
const {LIVE_TTL_MS} = require('../upstream');

const FILL_LOOKBACK_DAYS = 366;

/**
 * @description Swing's fills of the symbol from the journal, oldest first: the last year, but never before the sleeve started
 *   (earlier fills are not the sleeve's). A fill journaled again after a partial fill keeps only its latest record
 *   (same orderId).
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir
 * @param {string} today
 * @param {string} symbol
 * @param {(string|null)} sleeveStart Sleeve start date, or null when unknown.
 * @returns {Object[]}
 */
function fillsFor(journals, logDir, today, symbol, sleeveStart) {
  const yearAgo = addDays(today, -FILL_LOOKBACK_DAYS);
  const from = sleeveStart && sleeveStart > yearAgo ? sleeveStart : yearAgo;
  const byOrder = new Map();
  const loose = [];
  for(const day of journalDaysSince(logDir, from)) {
    for(const r of journalDay(journals, logDir, day)) {
      if(r.event === 'fill' && r.symbol === symbol && agentOfClientOrderId(r.clientOrderId) === 'swing') {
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
 * @param {Object} deps {cache, journals, upstream}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function symbolDetail(ctx, {cache, journals, upstream}) {
  const symbol = String(ctx.params.symbol);
  if(!SYMBOL_RE.test(symbol)) {
    throw clientError(400, 'invalid symbol');
  }
  const {stateDir, logDir, alpaca} = ctx;
  const now = ctx.now();
  const up = upstream.session(ctx.now);
  const today = etDate(now);
  const alpacaPositions = await up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions());
  const swing = readSwing({cache, journals, stateDir, logDir, today, alpacaPositions});
  const pos = swing.positions.find(p => p.symbol === symbol) || null;
  const {plan} = readPlan(cache, stateDir);
  const e = entryFor(plan, symbol);
  const [names, headlines] = await Promise.all([namesFor(up, alpaca, [symbol]), headlinesFor(up, alpaca, e)]);
  const record = readSleeveRecord(cache, stateDir);
  const sleeveStart = record ? record.startDate : null;
  const planView = e ? entryView(e, {cikMap: readCikMap(cache, stateDir), headlines}) : null;
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      stale: up.stale,
      ...up.staleFields(),
      symbol,
      name: names[symbol],
      position: pos ? positionView(pos, names[symbol]) : null,
      plan: planView,
      fills: fillsFor(journals, logDir, today, symbol, sleeveStart),
      sources: planView ? planView.sources : [],
      unknownReason: swing.problem,
    },
  };
}

module.exports = {symbolDetail, fillsFor};
