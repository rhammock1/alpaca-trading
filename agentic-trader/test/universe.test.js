const test = require('node:test');
const assert = require('node:assert/strict');
const {computeFeatures, featuresForSymbol} = require('../src/features');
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
  const calls = {bars: [], tops: []};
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
    async getMostActives(top) {
      calls.tops.push(['actives', top]);
      if(opts.rawActives !== undefined) {
        return opts.rawActives;
      }
      if(opts.activesFail) {
        throw new Error(opts.activesFail);
      }
      return {most_actives: (opts.actives || []).map(symbol => ({symbol}))};
    },
    async getMovers(top) {
      calls.tops.push(['movers', top]);
      if(opts.rawMovers !== undefined) {
        return opts.rawMovers;
      }
      if(opts.moversFail) {
        throw new Error(opts.moversFail);
      }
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
  const order = ['HELDA', 'RESA', ...CORE_ETFS, 'ACTA', 'ACTB', 'GAINA', 'LOSEA'];
  assert.deepEqual(r.candidates.map(c => c.symbol), order);
  assert.ok(broker.calls.bars.every(c => c.length <= 50));
  assert.equal(typeof r.avgDollarVolume20d.HELDA, 'number');

  const capped = await buildCandidates({broker, heldSymbols: ['HELDA'], researchNext: ['RESA'], limits: makeLimits(), journal: journal(), maxCandidates: 3});
  assert.deepEqual(capped.candidates.map(c => c.symbol), ['HELDA', 'RESA', CORE_ETFS[0]]);
});

test('screener requests ask for the top 50', async () => {
  const broker = stubBroker();
  await buildCandidates({broker, heldSymbols: [], researchNext: [], limits: makeLimits(), journal: journal()});
  assert.deepEqual(broker.calls.tops, [['actives', 50], ['movers', 50]]);
});

test('individual stocks from actives reach the candidates', async () => {
  const broker = stubBroker({actives: ['NVDA', 'MU'], gainers: ['AMD'], losers: ['INTC']});
  const args = {heldSymbols: [], researchNext: [], limits: makeLimits(), journal: journal()};
  const r = await buildCandidates({broker, ...args});
  const syms = r.candidates.map(c => c.symbol);
  for(const s of ['NVDA', 'MU', 'AMD', 'INTC']) {
    assert.ok(syms.includes(s), s);
  }
});

test('core ETFs survive when actives alone exceed the cap', async () => {
  const actives = Array.from({length: 50}, (_, i) => `ACT${String.fromCharCode(65 + (i % 26))}${i < 26 ? '' : 'X'}`);
  const broker = stubBroker({actives});
  const args = {heldSymbols: [], researchNext: [], limits: makeLimits(), journal: journal()};
  const r = await buildCandidates({broker, ...args});
  assert.equal(r.candidates.length, 40);
  const syms = r.candidates.map(c => c.symbol);
  for(const etf of CORE_ETFS) {
    assert.ok(syms.includes(etf), etf);
  }
  assert.equal(syms.length - CORE_ETFS.length, 24);
});

test('screener rejection is journaled, the list still builds, and the warning is returned', async () => {
  const broker = stubBroker({activesFail: '400 invalid by: key=PKABCDEF12345678', gainers: ['GAINA']});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: [], researchNext: [], limits: makeLimits(), journal: j});
  const failed = j.events.filter(e => e.event === 'screener_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.source, 'most_actives');
  assert.match(failed[0].data.error, /invalid by/);
  assert.ok(failed[0].data.error.length <= 300);
  const syms = r.candidates.map(c => c.symbol);
  assert.ok(syms.includes('SPY') && syms.includes('GAINA'));
  assert.deepEqual(r.screenerIssues, [{source: 'most_actives', kind: 'failed'}]);
});

test('movers rejection is journaled with its own source', async () => {
  const broker = stubBroker({moversFail: 'boom', actives: ['ACTA']});
  const j = journal();
  const r = await buildCandidates({broker, heldSymbols: [], researchNext: [], limits: makeLimits(), journal: j});
  assert.deepEqual(j.events.filter(e => e.event === 'screener_failed').map(e => e.data.source), ['movers']);
  assert.ok(r.candidates.some(c => c.symbol === 'ACTA'));
  assert.deepEqual(r.screenerIssues, [{source: 'movers', kind: 'failed'}]);
});

test('a screener that succeeds with zero symbols is journaled as empty', async () => {
  const j = journal();
  const args = {broker: stubBroker(), heldSymbols: [], researchNext: [], limits: makeLimits()};
  const r = await buildCandidates({...args, journal: j});
  assert.deepEqual(j.events.filter(e => e.event === 'screener_empty').map(e => e.data.source), ['most_actives', 'movers']);
  assert.ok(!j.events.some(e => e.event === 'screener_failed'));
  assert.deepEqual(r.screenerIssues, [{source: 'most_actives', kind: 'empty'}, {source: 'movers', kind: 'empty'}]);
  const ok = journal();
  const r2 = await buildCandidates({broker: stubBroker({actives: ['A'], gainers: ['B']}), heldSymbols: [], researchNext: [], limits: makeLimits(), journal: ok});
  assert.ok(!ok.events.some(e => e.event.startsWith('screener_')));
  assert.deepEqual(r2.screenerIssues, []);
});

const buildArgs = broker => ({broker, heldSymbols: [], researchNext: [], limits: makeLimits(), journal: journal()});

test('most_actives returning zero rows is journaled as empty', async () => {
  const args = buildArgs(stubBroker({rawActives: {most_actives: []}, gainers: ['GAINA']}));
  const r = await buildCandidates(args);
  assert.deepEqual(
    args.journal.events.filter(e => e.event === 'screener_empty').map(e => e.data.source),
    ['most_actives'],
  );
  assert.deepEqual(r.screenerIssues, [{source: 'most_actives', kind: 'empty'}]);
});

test('a non-array screener key is a malformed payload, journaled as failed, and nothing throws', async () => {
  const cases = [
    ['most_actives', {rawActives: {most_actives: 'NVDA'}}],
    ['most_actives', {rawActives: {most_actives: {symbol: 'NVDA'}}}],
    ['movers', {rawMovers: {gainers: 5, losers: []}}],
    ['movers', {rawMovers: {gainers: [], losers: 'x'}}],
    ['movers', {rawMovers: 'garbage'}],
  ];
  for(const [source, opts] of cases) {
    const args = buildArgs(stubBroker(opts));
    // eslint-disable-next-line no-await-in-loop
    const r = await buildCandidates(args);
    const failed = args.journal.events.filter(e => e.event === 'screener_failed');
    assert.deepEqual(failed.map(e => e.data), [{source, error: 'malformed payload'}]);
    assert.ok(r.candidates.some(c => c.symbol === 'SPY'));
  }
});

test('null rows, rows without a string symbol and [null]/[{}] count as empty', async () => {
  const bad = [null, {}, {symbol: 5}, {symbol: null}, 'NVDA', {symbol: 'bad!'}];
  for(const rows of [[null], [{}], bad]) {
    const args = buildArgs(stubBroker({rawActives: {most_actives: rows}, rawMovers: {gainers: rows, losers: rows}}));
    // eslint-disable-next-line no-await-in-loop
    const r = await buildCandidates(args);
    assert.deepEqual(
      args.journal.events.map(e => [e.event, e.data.source]),
      [['screener_empty', 'most_actives'], ['screener_empty', 'movers']],
    );
    assert.equal(r.candidates.length, CORE_ETFS.length);
  }
});

test('good rows survive next to bad ones', async () => {
  const args = buildArgs(stubBroker({
    rawActives: {most_actives: [null, {symbol: 'NVDA'}, {}, {symbol: 'MU'}]},
    rawMovers: {gainers: [{symbol: 7}, {symbol: 'AMD'}], losers: [null]},
  }));
  const r = await buildCandidates(args);
  const syms = r.candidates.map(c => c.symbol);
  assert.deepEqual(syms.slice(CORE_ETFS.length), ['NVDA', 'MU', 'AMD']);
  assert.deepEqual(args.journal.events, []);
  assert.deepEqual(r.screenerIssues, []);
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

const DENIED = [...makeLimits().symbolDenylist];
const pinArgs = (broker, extra = {}) => ({...buildArgs(broker), ...extra});

test('pinned symbols sit after held and research, before core ETFs, deduped', async () => {
  const broker = stubBroker({actives: ['ACTA'], gainers: ['GAINA']});
  const args = pinArgs(broker, {heldSymbols: ['HELDA'], researchNext: ['RESA', 'ANT'], pinnedSymbols: ['ANT', 'PINB', 'SPY', 'HELDA']});
  const r = await buildCandidates(args);
  assert.deepEqual(
    r.candidates.map(c => c.symbol),
    ['HELDA', 'RESA', 'ANT', 'PINB', ...CORE_ETFS, 'ACTA', 'GAINA'],
  );
});

test('pinnedSymbols that is not an array is ignored; entries failing SYMBOL_RE are dropped', async () => {
  for(const bad of ['ANT', {0: 'ANT'}, 5, null, undefined]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await buildCandidates(pinArgs(stubBroker(), {pinnedSymbols: bad}));
    assert.deepEqual(r.candidates.map(c => c.symbol), [...CORE_ETFS]);
  }
  const args = pinArgs(stubBroker(), {pinnedSymbols: ['ant', 'bad!', 5, null, '', 'ANT', 'BRK.B']});
  const r = await buildCandidates(args);
  assert.deepEqual(r.candidates.map(c => c.symbol).slice(0, 2), ['ANT', 'BRK.B']);
  assert.equal(r.candidates.length, CORE_ETFS.length + 2);
  assert.deepEqual(r.pinnedIneligible, []);
  assert.ok(!args.journal.events.some(e => e.event === 'pinned_ineligible'));
});

test('a pinned symbol gets no eligibility exemption: it is dropped, journaled and returned with reasons', async () => {
  const broker = stubBroker({bars: {ANT: series(2)}});
  const args = pinArgs(broker, {pinnedSymbols: ['ANT']});
  const r = await buildCandidates(args);
  assert.ok(!r.candidates.some(c => c.symbol === 'ANT'));
  assert.deepEqual(r.pinnedIneligible, [{symbol: 'ANT', reasons: ['average dollar volume unknown']}]);
  const ev = args.journal.events.filter(e => e.event === 'pinned_ineligible');
  assert.deepEqual(ev.map(e => e.data), r.pinnedIneligible);

  const noData = pinArgs(stubBroker({missing: ['ANT']}), {pinnedSymbols: ['ANT']});
  const r2 = await buildCandidates(noData);
  assert.equal(r2.pinnedIneligible.length, 1);
  assert.equal(r2.pinnedIneligible[0].symbol, 'ANT');
  assert.ok(r2.pinnedIneligible[0].reasons.includes('no bars'));
  assert.ok(noData.journal.events.some(e => e.event === 'pinned_ineligible'));
});

test('the denylist beats a pin; a denied pin is reported, not a candidate', async () => {
  const args = pinArgs(stubBroker(), {pinnedSymbols: ['TSLA', 'ANT']});
  const r = await buildCandidates({...args, limits: makeLimits({symbolDenylist: ['TSLA'], nameDenylist: ['Tesla']})});
  const syms = r.candidates.map(c => c.symbol);
  assert.ok(syms.includes('ANT') && !syms.includes('TSLA'));
  assert.deepEqual(r.pinnedIneligible, [{symbol: 'TSLA', reasons: ['symbol is on the denylist']}]);
});

test('a held pinned symbol is a normal held candidate, never reported as pinned-ineligible', async () => {
  const args = pinArgs(stubBroker({missing: ['ANT']}), {heldSymbols: ['ANT'], pinnedSymbols: ['ANT']});
  const r = await buildCandidates(args);
  assert.equal(r.candidates[0].symbol, 'ANT');
  assert.deepEqual(r.pinnedIneligible, []);
});

test('shipped denylist symbols never reach Claude from research, actives or movers unless held', async () => {
  const limits = makeLimits();
  assert.ok(DENIED.length === 88 && ['TSLA', 'XAIW', 'META', 'PLTR', 'LMT', 'MOG.A', 'AMMO'].every(s => DENIED.includes(s)));
  const names = Object.fromEntries(DENIED.map(s => [s, `${s.toLowerCase()} plain name`]));
  const broker = stubBroker({names, actives: [...DENIED, 'GOOD'], gainers: DENIED, losers: DENIED});
  const r = await buildCandidates({broker, heldSymbols: [], researchNext: DENIED, limits, journal: journal()});
  const syms = r.candidates.map(c => c.symbol);
  assert.ok(syms.includes('GOOD'));
  for(const s of DENIED) {
    assert.ok(!syms.includes(s), s);
  }
  const held = await buildCandidates({broker, heldSymbols: ['TSLA'], researchNext: [], limits, journal: journal()});
  const tsla = held.candidates.find(c => c.symbol === 'TSLA');
  assert.equal(held.candidates[0].symbol, 'TSLA');
  assert.equal(tsla.eligible, false);
  assert.ok(tsla.ineligibleReasons.some(x => /denylist/.test(x)));
});

test('names matching a denied term never reach Claude unless held', async () => {
  const names = {
    NAMEA: 'YieldMax TSLA Option Income Strategy ETF',
    NAMEB: 'T3 Defense Inc. Common Stock',
    NAMEC: 'Meta Platforms, Inc. Class A Common Stock',
    NAMED: 'Vanguard Consumer Defensive ETF',
    NAMEE: 'State Street SPDR S&P Metals and Mining ETF',
  };
  const broker = stubBroker({names, actives: ['NAMEA', 'NAMED'], gainers: ['NAMEB'], losers: ['NAMEC', 'NAMEE']});
  const args = {broker, researchNext: ['NAMEB'], pinnedSymbols: ['NAMEC'], limits: makeLimits(), journal: journal()};
  const r = await buildCandidates({...args, heldSymbols: []});
  assert.deepEqual(r.candidates.map(c => c.symbol).filter(s => s.startsWith('NAME')), ['NAMED', 'NAMEE']);
  assert.deepEqual(r.pinnedIneligible.map(p => p.symbol), ['NAMEC']);
  const held = await buildCandidates({...args, heldSymbols: ['NAMEB']});
  assert.equal(held.candidates[0].symbol, 'NAMEB');
  assert.equal(held.candidates[0].eligible, false);
  assert.deepEqual(held.candidates[0].ineligibleReasons, ['name matches denied term "defense"']);
});

// 1e6 shares x ~$100: every series here is far above the $20M minimum when the volume is known.
const ADV_CASES = [[2, false], [3, true], [4, true], [19, true], [20, true]];

test('new-listing volume exception: mean of the bars available, at least 3, listed symbols only', async () => {
  const limits = makeLimits();
  for(const [n, known] of ADV_CASES) {
    const bars = series(n, 100, 1e6);
    const expected = known ? bars.reduce((a, b) => a + (b.c * b.v), 0) / n : null;
    assert.equal(featuresForSymbol('ANT', bars, limits).avgDollarVolume20d, expected, `ANT ${n} bars`);
    assert.equal(featuresForSymbol('NEWCO', bars, limits).avgDollarVolume20d, n >= 20 ? expected : null, `NEWCO ${n} bars`);
    const broker = stubBroker({bars: {ANT: bars, NEWCO: bars}, actives: ['NEWCO']});
    // eslint-disable-next-line no-await-in-loop
    const r = await buildCandidates({broker, heldSymbols: [], researchNext: [], pinnedSymbols: ['ANT'], limits, journal: journal()});
    const syms = r.candidates.map(c => c.symbol);
    assert.equal(syms.includes('ANT'), known, `ANT ${n}`);
    assert.equal(syms.includes('NEWCO'), n >= 20, `NEWCO ${n}`);
    assert.equal(r.avgDollarVolume20d.ANT, known ? expected : undefined);
    if(!known) {
      assert.deepEqual(r.pinnedIneligible, [{symbol: 'ANT', reasons: ['average dollar volume unknown']}]);
    }
  }
});

test('new-listing exception still needs enough dollar volume and 20+ bars use only the last 20', async () => {
  const limits = makeLimits();
  const thin = series(4, 100, 1000);
  const broker = stubBroker({bars: {ANT: thin}});
  const r = await buildCandidates({broker, heldSymbols: [], researchNext: [], pinnedSymbols: ['ANT'], limits, journal: journal()});
  assert.match(r.pinnedIneligible[0].reasons.join(), /below minimum/);
  const long = series(30, 100, 1e6);
  assert.equal(featuresForSymbol('ANT', long, limits).avgDollarVolume20d, computeFeatures(long).avgDollarVolume20d);
});

test('new-listing exception: duplicate, non-finite or malformed bars leave the volume unknown', () => {
  const limits = makeLimits();
  const dup = [...series(2), series(2)[1], series(2)[1]];
  assert.equal(featuresForSymbol('ANT', dup, limits).avgDollarVolume20d, null, '4 rows but 2 distinct days');
  for(const bad of [NaN, Infinity, null, undefined, '', 'x', -1, true]) {
    for(const field of ['c', 'v']) {
      const bars = series(4).map((b, i) => (i === 1 ? {...b, [field]: bad} : b));
      assert.equal(featuresForSymbol('ANT', bars, limits).avgDollarVolume20d, null, `${field}=${bad}`);
    }
  }
  assert.equal(featuresForSymbol('ANT', [], limits).avgDollarVolume20d, null);
  const zero = (bars, n, field) => bars.map((b, i) => (i < n ? {...b, [field]: 0} : b));
  for(const field of ['c', 'v']) {
    assert.equal(featuresForSymbol('ANT', zero(series(3), 1, field), limits).avgDollarVolume20d, null, `3 bars, one zero ${field}`);
    assert.equal(featuresForSymbol('ANT', zero(series(19), 17, field), limits).avgDollarVolume20d, null, `2 left, zero ${field}`);
    const four = zero(series(4, 100, 1e6), 1, field);
    const left = four.slice(1).reduce((a, b) => a + (b.c * b.v), 0) / 3;
    assert.equal(featuresForSymbol('ANT', four, limits).avgDollarVolume20d, left, `zero ${field} bar is not averaged in`);
  }
  assert.equal(featuresForSymbol('ANT', undefined, limits).avgDollarVolume20d, null);
});

test('new-listing mean counts zero-volume days from the first traded bar on', () => {
  const limits = makeLimits();
  const adv = vols => featuresForSymbol('ANT', vols.map((v, i) => ({...series(19)[i], c: 100, v})), limits).avgDollarVolume20d;
  const zeros = n => Array(n).fill(0);
  const thin = adv([250000, 250000, 250000, ...zeros(16)]);
  assert.equal(thin, 75e6 / 19);
  assert.ok(thin < limits.minAvgDollarVolumeUsd);
  assert.equal(adv([...zeros(16), 250000, 250000, 250000]), 25e6, 'days before the first trade are not counted');
  assert.equal(adv([250000, 0, 250000, 250000]), 75e6 / 4);
  assert.equal(adv([250000, 250000, ...zeros(17)]), null, 'only 2 traded bars');
  assert.equal(adv([-1, 250000, 250000, 250000]), null);
  assert.equal(adv([NaN, 250000, 250000, 250000]), null);
});
