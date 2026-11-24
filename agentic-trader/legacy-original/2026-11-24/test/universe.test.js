const test = require('node:test');
const assert = require('node:assert/strict');
const {computeFeatures} = require('../src/features');
const {buildCandidates, CORE_ETFS} = require('../src/universe');
const {makeLimits} = require('./helpers');

/**
 * @description Linear-growth bars, close = start + i.
 * @param {number} n Bar count.
 * @param {number} [start] First close.
 * @param {number} [vol] Volume per bar.
 * @returns {Object[]} bars oldest to newest
 */
function series(n, start = 100, vol = 1e6) {
  return Array.from({length: n}, (_, i) => {
    const c = start + i;
    return {t: `2025-${String(i).padStart(4, '0')}`, o: c, h: c + 1, l: c - 1, c, v: vol};
  });
}

/**
 * @description Stub broker with bars for every symbol except `missing`.
 * @param {Object} [opts] Overrides.
 * @returns {Object} broker
 */
function stubBroker(opts = {}) {
  const calls = {bars: []};
  return {
    calls,
    async getAsset(symbol) {
      if(opts.assetFail && opts.assetFail.includes(symbol)) {
        throw new Error('404');
      }
      const name = (opts.names || {})[symbol] || symbol;
      return {symbol, name, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ'};
    },
    async getDailyBars(symbols) {
      calls.bars.push(symbols);
      const out = {};
      for(const s of symbols) {
        if(!(opts.missing || []).includes(s)) {
          out[s] = (opts.bars || {})[s] || series(260, 100, 1e6);
        }
      }
      return out;
    },
    async getMostActives() {
      return {most_actives: (opts.actives || []).map(symbol => ({symbol}))};
    },
    async getMovers() {
      const wrap = list => (list || []).map(symbol => ({symbol}));
      return {gainers: wrap(opts.gainers), losers: wrap(opts.losers)};
    },
  };
}

/**
 * @description In-memory journal stub.
 * @returns {Object} journal with events array and write()
 */
const journal = () => {
  const events = [];
  return {events, write: (event, data) => events.push({event, data})};
};

test('features on a synthetic series', () => {
  const f = computeFeatures(series(260));
  assert.equal(f.last, 359);
  assert.equal(f.ret5dPct, Number(((359 / 354 - 1) * 100).toFixed(2)));
  assert.ok(f.vsSma200Pct > 0);
  assert.equal(f.from52wHighPct, Number(((359 / 360 - 1) * 100).toFixed(2)) || 0);
  assert.equal(f.volTrendPct, 0);
  assert.ok(f.atr14Pct > 0);
});

test('from52wHighPct is 0 at a new high', () => {
  const bars = series(260).map(b => ({...b, h: b.c}));
  assert.equal(computeFeatures(bars).from52wHighPct, 0);
});

test('short history yields nulls', () => {
  const f = computeFeatures(series(30));
  assert.equal(f.vsSma200Pct, null);
  assert.equal(f.ret60d, undefined);
  assert.equal(f.ret60dPct, null);
  assert.equal(f.from52wHighPct, null);
  assert.equal(typeof f.ret20dPct, 'number');
});

test('avg dollar volume uses close x volume over last 20 bars', () => {
  const bars = series(30, 10, 1000);
  const last20 = bars.slice(-20);
  const expected = last20.reduce((a, b) => a + (b.c * b.v), 0) / 20;
  assert.equal(computeFeatures(bars).avgDollarVolume20d, expected);
  assert.equal(computeFeatures(series(19)).avgDollarVolume20d, null);
});

test('held ineligible symbol stays in candidates with eligible:false', async () => {
  const broker = stubBroker({bars: {PENNY: series(260, 1, 1e6).map(b => ({...b, c: 2, h: 2, l: 2}))}});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: ['PENNY'], researchNext: [], limits: makeLimits(), journal: j});
  assert.equal(r.candidates[0].symbol, 'PENNY');
  assert.equal(r.candidates[0].eligible, false);
  assert.ok(r.candidates[0].ineligibleReasons.length > 0);
});

test('held symbol with missing data is included ineligible and journaled', async () => {
  const broker = stubBroker({missing: ['HELD']});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: ['HELD'], researchNext: [], limits: makeLimits(), journal: j});
  assert.equal(r.candidates[0].symbol, 'HELD');
  assert.equal(r.candidates[0].eligible, false);
  assert.ok(j.events.some(e => e.event === 'candidate_skipped'));
});

test('leveraged mover is filtered out', async () => {
  const broker = stubBroker({gainers: ['TQQQ', 'GOOD']});
  const args = {broker, heldSymbols: [], researchNext: [], limits: makeLimits(), journal: journal()};
  const r = await buildCandidates(args);
  const syms = r.candidates.map(c => c.symbol);
  assert.ok(syms.includes('GOOD'));
  assert.ok(!syms.includes('TQQQ'));
});

test('cap and ordering', async () => {
  const broker = stubBroker({actives: ['ACTA', 'ACTB'], gainers: ['GAINA'], losers: ['LOSEA']});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: ['HELDA'], researchNext: ['RESA', 'bad!', 'HELDA'], limits: makeLimits(), journal: j});
  assert.deepEqual(r.candidates.slice(0, 6).map(c => c.symbol), ['HELDA', 'RESA', 'ACTA', 'ACTB', 'GAINA', 'LOSEA']);
  assert.equal(r.candidates[6].symbol, CORE_ETFS[0]);
  assert.equal(r.candidates.length, 6 + CORE_ETFS.length);
  assert.ok(broker.calls.bars.every(c => c.length <= 50));
  assert.equal(typeof r.avgDollarVolume20d.HELDA, 'number');

  const capped = await buildCandidates({broker, heldSymbols: ['HELDA'], researchNext: ['RESA'], limits: makeLimits(), journal: journal(), maxCandidates: 3});
  assert.deepEqual(capped.candidates.map(c => c.symbol), ['HELDA', 'RESA', 'ACTA']);
});

test('held symbols are exempt from the cap', async () => {
  const j = journal();
  const r = await buildCandidates({
    broker: stubBroker({actives: ['ACTA']}),
    heldSymbols: ['HELDA', 'HELDB', 'HELDC'],
    researchNext: ['RESA'],
    limits: makeLimits(),
    journal: j,
    maxCandidates: 2,
  });
  assert.deepEqual(r.candidates.map(c => c.symbol), ['HELDA', 'HELDB', 'HELDC']);
  assert.ok(j.events.some(e => e.event === 'candidate_cap_exceeded_by_held'));
});

test('non-finite and unsorted/duplicate bars give null, not NaN', () => {
  const bad = series(30);
  bad[29] = {...bad[29], c: NaN};
  assert.equal(computeFeatures(bad).last, null);
  const shuffled = series(30).reverse();
  shuffled.push({...shuffled[0]});
  assert.equal(computeFeatures(shuffled).last, 129);
  assert.equal(computeFeatures(shuffled).ret20dPct, computeFeatures(series(30)).ret20dPct);
});

test('asset lookup failure skips non-held symbol', async () => {
  const broker = stubBroker({assetFail: ['RESA']});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: [], researchNext: ['RESA'], limits: makeLimits(), journal: j});
  assert.ok(!r.candidates.some(c => c.symbol === 'RESA'));
  assert.ok(j.events.some(e => e.event === 'candidate_skipped' && e.data.symbol === 'RESA'));
});
