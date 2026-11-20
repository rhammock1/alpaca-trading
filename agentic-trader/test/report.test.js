const test = require('node:test');
const assert = require('node:assert/strict');
const {buildDailyReport} = require('../src/report');

const DATE = '2026-11-18';

/**
 * @description A held position row shaped like Alpaca's /v2/positions.
 * @param {string} symbol
 * @param {number} avg
 * @param {number} price
 * @param {number} [qty]
 * @returns {Object}
 */
function pos(symbol, avg, price, qty = 2) {
  const pl = (price - avg) * qty;
  return {
    symbol,
    qty: String(qty),
    avg_entry_price: String(avg),
    current_price: String(price),
    unrealized_pl: String(pl),
    unrealized_plpc: String((price - avg) / avg),
  };
}

/**
 * @description A plan entry with exit levels.
 * @param {string} symbol
 * @param {Object} [over]
 * @returns {Object}
 */
function entry(symbol, over = {}) {
  return {
    id: `rv-${symbol}`,
    symbol,
    action: 'buy',
    targetUsd: 200,
    entry: {limitPriceMax: 100, validUntil: '2026-11-25'},
    exitPlan: {stopPrice: 90, targetPrice: 130, reviewBy: '2026-12-10'},
    thesis: `Thesis for ${symbol}`,
    confidence: 0.7,
    sources: [],
    status: 'active',
    ...over,
  };
}

const book = {AAA: {qty: 2, avgCost: 100}, BBB: {qty: 2, avgCost: 100}, CCC: {qty: 2, avgCost: 100}};
const base = {
  records: [],
  plan: {entries: [entry('AAA'), entry('BBB'), entry('CCC')]},
  positions: [pos('AAA', 100, 110), pos('BBB', 100, 80), pos('CCC', 100, 95)],
  costBasis: {book},
  spend: {totalUsd: 1.5, calls: 3},
  date: DATE,
};

test('losers listed first', () => {
  const {md} = buildDailyReport(base);
  const section = md.slice(md.indexOf('## Positions'), md.indexOf('## Realized today'));
  assert.ok(section.indexOf('BBB') < section.indexOf('CCC'));
  assert.ok(section.indexOf('CCC') < section.indexOf('AAA'));
  assert.match(section, /stop 90/);
  assert.match(section, /target 130/);
  assert.match(section, /review by 2026-12-10/);
});

test('realized losses appear in report and phone summary', () => {
  const records = [
    {event: 'realized_pnl', symbol: 'BBB', qty: 1, pnlUsd: -12.5, pnlPct: -12.5, avgCost: 100, price: 87.5, kind: 'stop'},
    {event: 'realized_loss', symbol: 'BBB', qty: 1, pnlUsd: -12.5, pnlPct: -12.5, avgCost: 100, price: 87.5, kind: 'stop'},
    {event: 'realized_pnl', symbol: 'AAA', qty: 1, pnlUsd: 5, pnlPct: 5, avgCost: 100, price: 105},
  ];
  const {md, phoneSummary} = buildDailyReport({...base, records});
  const realized = md.slice(md.indexOf('## Realized today'), md.indexOf('## Orders'));
  assert.match(realized, /LOSS.*BBB/);
  assert.match(realized, /12\.50/);
  assert.match(realized, /AAA/);
  assert.match(phoneSummary, /BBB/);
  assert.match(phoneSummary, /loss/i);
  assert.match(phoneSummary.split('\n')[0], /-\$7\.50/);
});

test('unknown cost basis flagged', () => {
  const records = [{event: 'cost_basis_unknown', symbol: 'ZZZ', qty: 1, price: 10}];
  const positions = [...base.positions, pos('ZZZ', 10, 10)];
  const {md} = buildDailyReport({...base, records, positions});
  assert.match(md, /ZZZ.*UNKNOWN COST BASIS/);
  assert.match(md, /Unknown cost basis: ZZZ/);
  assert.doesNotMatch(md, /AAA.*UNKNOWN COST BASIS/);
});

test('phone summary is at most 3 lines', () => {
  const records = [];
  for(let i = 0; i < 8; i += 1) {
    records.push({event: 'realized_pnl', symbol: `S${i}`, qty: 1, pnlUsd: -1, pnlPct: -1, avgCost: 10, price: 9});
    records.push({event: 'gate_rejected', intent: {symbol: `S${i}`}, reasons: ['too big']});
  }
  records.push({event: 'daily_halt', dayPnlUsd: -80});
  const {phoneSummary} = buildDailyReport({...base, records});
  assert.ok(phoneSummary.split('\n').length <= 3);
  assert.ok(phoneSummary.length > 0);
});

test('empty day still renders every section', () => {
  const {md} = buildDailyReport({records: [], plan: null, positions: [], costBasis: null, spend: null, date: DATE});
  for(const h of ['Positions', 'Realized today', 'Orders', 'Plan status', 'Check-ins', 'Halts and alerts', 'Spend']) {
    assert.match(md, new RegExp(`## ${h}`));
  }
});

test('orders, plan status, check-ins, halts and spend', () => {
  const records = [
    {event: 'order_submitted', symbol: 'AAA', side: 'buy', qty: '1', limitPrice: '100'},
    {event: 'order_error', symbol: 'BBB', error: 'rejected by broker'},
    {event: 'fill', symbol: 'AAA', side: 'buy', filledQty: '1', filledAvgPrice: '99.9', status: 'filled'},
    {event: 'gate_rejected', intent: {symbol: 'CCC'}, reasons: ['over weekly cap 10', 'over weekly cap 11']},
    {event: 'plan_event', type: 'entry_not_reached', symbol: 'CCC', detail: {}},
    {event: 'plan_event', type: 'entry_expired', symbol: 'DDD', detail: {}},
    {event: 'llm_decision', kind: 'check_in', meta: {costUsd: 0.25}},
    {event: 'checkin_deferred', reason: 'daily cap', symbols: ['BBB']},
    {event: 'drawdown_halt', hwm: 1000, equity: 840, drawdownPct: 0.16},
    {event: 'trigger_suppressed', type: 'drop', symbols: ['BBB'], reason: 'already checked in today'},
  ];
  const plan = {entries: [entry('AAA'), entry('CCC', {status: 'filled'}), entry('DDD', {status: 'expired'})]};
  const {md} = buildDailyReport({...base, records, plan, spendCapUsd: 50});
  assert.match(md, /Submitted: 1/);
  assert.match(md, /Filled: 1/);
  assert.match(md, /2x over weekly cap #/);
  assert.match(md, /Check-ins run: 1, deferred: 1/);
  assert.match(md, /drawdown_halt/);
  assert.match(md, /\$1\.5000 of \$50/);
  assert.match(md, /Not reached.*CCC/);
  assert.match(md, /Expired.*DDD/);
});
