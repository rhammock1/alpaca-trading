const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {validatePlanOutput, savePlan, mergeCheckIn, loadPlan, markEntry, unprotectedHeldSymbols} = require('../src/plan');
const {makeLimits} = require('./helpers');

const ID = 'edgar:0000320193-26-000105';
const TODAY = '2026-11-19';

/**
 * @description Validation context.
 * @param {Object} [over]
 * @returns {Object}
 */
function ctx(over = {}) {
  return {
    contextIds: new Set([ID]),
    retrievedUrls: new Set(),
    domains: ['sec.gov'],
    limits: makeLimits(),
    today: TODAY,
    heldSymbols: new Set(['MSFT']),
    reviewId: 'r1',
    origin: 'review',
    now: '2026-11-19T12:00:00.000Z',
    ...over,
  };
}

/**
 * @description A valid buy action.
 * @param {Object} [over]
 * @returns {Object}
 */
function buy(over = {}) {
  return {
    symbol: 'NVDA',
    action: 'buy',
    target_usd: 200,
    entry: {limit_price_max: 180, valid_until: '2026-11-26'},
    exit_plan: {stop_price: 160, target_price: 220, review_by: '2026-12-20'},
    thesis: 'AI demand',
    confidence: 0.8,
    sources: [{type: 'id', value: ID}],
    ...over,
  };
}

/**
 * @description A valid exit/trim/hold action.
 * @param {string} action
 * @param {Object} [over]
 * @returns {Object}
 */
function simple(action, over = {}) {
  return {
    symbol: 'MSFT',
    action,
    target_usd: action === 'trim' ? 100 : null,
    entry: null,
    exit_plan: null,
    thesis: 't',
    confidence: 0.5,
    sources: [],
    ...over,
  };
}

/**
 * @description Wraps actions in a full output.
 * @param {Object[]} actions
 * @param {Object} [over]
 * @returns {Object}
 */
function out(actions, over = {}) {
  return {market_view: 'mv', actions, research_next: [], notes_for_next_review: 'n', ...over};
}

/**
 * @description Temp dir.
 * @returns {string}
 */
function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
}

test('grounded confident buy accepted', () => {
  const r = validatePlanOutput(out([buy()]), ctx());
  assert.equal(r.rejected.length, 0);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.accepted[0].id, 'r1-1');
  assert.equal(r.accepted[0].status, 'active');
  assert.equal(r.accepted[0].exitPlan.stopPrice, 160);
  assert.equal(r.marketView, 'mv');
});

test('ungrounded buy rejected with grounding reasons', () => {
  const r = validatePlanOutput(out([buy({sources: [{type: 'id', value: 'nope'}]})]), ctx());
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0].reasons.join(' '), /not in the provided context/);
});

test('low confidence buy rejected', () => {
  const r = validatePlanOutput(out([buy({confidence: 0.4})]), ctx());
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0].reasons.join(' '), /confidence/);
});

test('stop above entry rejected', () => {
  const ep = {stop_price: 190, target_price: 220, review_by: '2026-12-20'};
  const r = validatePlanOutput(out([buy({exit_plan: ep})]), ctx());
  assert.equal(r.accepted.length, 0);
});

test('target below entry rejected', () => {
  const ep = {stop_price: 160, target_price: 170, review_by: '2026-12-20'};
  const r = validatePlanOutput(out([buy({exit_plan: ep})]), ctx());
  assert.equal(r.accepted.length, 0);
});

test('valid_until too far rejected', () => {
  const r = validatePlanOutput(out([buy({entry: {limit_price_max: 180, valid_until: '2026-12-04'}})]), ctx());
  assert.equal(r.accepted.length, 0);
  const ok = validatePlanOutput(out([buy({entry: {limit_price_max: 180, valid_until: '2026-12-03'}})]), ctx());
  assert.equal(ok.accepted.length, 1);
});

test('past or impossible dates rejected', () => {
  assert.equal(validatePlanOutput(out([buy({entry: {limit_price_max: 180, valid_until: '2026-11-18'}})]), ctx())
    .accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({entry: {limit_price_max: 180, valid_until: '2026-02-30'}})]), ctx())
    .accepted.length, 0);
  assert.equal(validatePlanOutput(
    out([buy({exit_plan: {stop_price: 160, target_price: 220, review_by: '2027-03-01'}})]),
    ctx(),
  ).accepted.length, 0);
});

test('add requires held symbol; buy on held accepted', () => {
  assert.equal(validatePlanOutput(out([buy({action: 'add'})]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({symbol: 'MSFT', action: 'add'})]), ctx()).accepted.length, 1);
  assert.equal(validatePlanOutput(out([buy({symbol: 'MSFT'})]), ctx()).accepted.length, 1);
});

test('trim of unheld symbol rejected', () => {
  const r = validatePlanOutput(out([simple('trim', {symbol: 'NVDA'})]), ctx());
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0].reasons.join(' '), /not held/);
});

test('exit needs no sources', () => {
  const r = validatePlanOutput(out([simple('exit')]), ctx());
  assert.equal(r.accepted.length, 1);
  assert.equal(r.accepted[0].action, 'exit');
});

test('hold: unheld rejected, held with exit plan stored, bad exit plan rejected', () => {
  assert.equal(validatePlanOutput(out([simple('hold', {symbol: 'NVDA'})]), ctx()).accepted.length, 0);
  const plan = {stop_price: 380, target_price: 500, review_by: '2027-01-10'};
  const r = validatePlanOutput(out([simple('hold', {exit_plan: plan})]), ctx());
  assert.equal(r.accepted[0].exitPlan.targetPrice, 500);
  assert.equal(validatePlanOutput(out([simple('hold', {exit_plan: {...plan, stop_price: 600}})]), ctx())
    .accepted.length, 0);
  assert.equal(validatePlanOutput(out([simple('hold')]), ctx()).accepted.length, 1);
});

test('duplicate symbol keeps first', () => {
  const r = validatePlanOutput(out([simple('hold'), simple('exit')]), ctx());
  assert.equal(r.accepted.length, 1);
  assert.equal(r.accepted[0].action, 'hold');
  assert.match(r.rejected[0].reasons.join(' '), /duplicate symbol/);
});

test('research_next capped at 5, valid symbols only; notes truncated', () => {
  const rn = ['A', 'B', 'C', 'D', 'E', 'F', 'bad!'].map(s => ({symbol: s, why: 'w'}));
  const r = validatePlanOutput(out([], {research_next: rn, notes_for_next_review: 'x'.repeat(3000)}), ctx());
  assert.deepEqual(r.researchNext, ['A', 'B', 'C', 'D', 'E']);
  assert.equal(r.notes.length, 2500);
});

test('unknown keys and wrong types rejected', () => {
  assert.equal(validatePlanOutput(out([buy({order_type: 'market'})]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({target_usd: '200'})]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({symbol: 'nvda'})]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({entry: {limit_price_max: 180, valid_until: '2026-11-26', x: 1}})]), ctx())
    .accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({confidence: 1.5})]), ctx()).accepted.length, 0);
});

test('malformed top level rejects everything', () => {
  for(const bad of [null, 'x', [], {market_view: 'a'}, out('nope'), out([], {extra: 1})]) {
    const r = validatePlanOutput(bad, ctx());
    assert.equal(r.accepted.length, 0);
    assert.ok(r.rejected.length >= 1);
  }
});

test('save/load round trip; loadPlan null when absent and throws when corrupt', () => {
  const dir = tmp();
  assert.equal(loadPlan(dir), null);
  const v = validatePlanOutput(out([buy()]), ctx());
  savePlan(
    {reviewId: 'r1', createdAt: 'c', entries: v.accepted, marketView: 'mv', notes: 'n', researchNext: ['A']},
    dir,
    {heldSymbols: new Set(), previousPlan: null},
  );
  const p = loadPlan(dir);
  assert.equal(p.version, 1);
  assert.equal(p.entries.length, 1);
  fs.writeFileSync(path.join(dir, 'plan.json'), '{"version":1,"entries":"x"}');
  assert.throws(() => loadPlan(dir));
  fs.writeFileSync(path.join(dir, 'plan.json'), 'not json');
  assert.throws(() => loadPlan(dir));
});

test('review replaces plan but keeps exit plan for unmentioned held symbol', () => {
  const dir = tmp();
  const first = validatePlanOutput(out([buy({symbol: 'MSFT'}), buy()]), ctx());
  savePlan(
    {reviewId: 'r1', createdAt: 'c', entries: first.accepted, marketView: 'a', notes: '', researchNext: []},
    dir,
    {heldSymbols: new Set(), previousPlan: null},
  );
  const second = validatePlanOutput(out([simple('hold', {symbol: 'AAPL'})], {}), ctx({
    reviewId: 'r2',
    heldSymbols: new Set(['MSFT', 'AAPL']),
  }));
  const plan = savePlan({
    reviewId: 'r2',
    createdAt: 'c2',
    entries: second.accepted,
    marketView: 'b',
    notes: '',
    researchNext: [],
  }, dir, {heldSymbols: new Set(['MSFT', 'AAPL'])});
  const syms = plan.entries.map(e => e.symbol).sort();
  assert.deepEqual(syms, ['AAPL', 'MSFT']); // NVDA not held: dropped; AAPL has no previous: nothing carried
  const msft = plan.entries.find(e => e.symbol === 'MSFT');
  assert.equal(msft.id, 'r1-1');
  assert.equal(msft.exitPlan.stopPrice, 160);
  assert.equal(loadPlan(dir).marketView, 'b');
});

test('check-in merge replaces only its symbols', () => {
  const dir = tmp();
  const first = validatePlanOutput(out([buy({symbol: 'MSFT'}), buy()]), ctx());
  const plan = savePlan({
    reviewId: 'r1',
    createdAt: 'c',
    entries: first.accepted,
    marketView: 'a',
    notes: '',
    researchNext: [],
  }, dir, {heldSymbols: new Set()});
  const ci = validatePlanOutput(out([buy({thesis: 'new'})]), ctx({reviewId: 'c1', origin: 'checkin'}));
  const merged = mergeCheckIn(plan, ci.accepted, dir);
  assert.equal(merged.entries.length, 2);
  assert.equal(merged.entries.find(e => e.symbol === 'NVDA').thesis, 'new');
  assert.equal(merged.entries.find(e => e.symbol === 'NVDA').origin, 'checkin');
  assert.equal(merged.entries.find(e => e.symbol === 'MSFT').id, 'r1-1');
  assert.equal(loadPlan(dir).entries.length, 2);
});

test('markEntry persists and returns updated plan', () => {
  const dir = tmp();
  const first = validatePlanOutput(out([buy()]), ctx());
  const plan = savePlan({
    reviewId: 'r1',
    createdAt: 'c',
    entries: first.accepted,
    marketView: 'a',
    notes: '',
    researchNext: [],
  }, dir, {heldSymbols: new Set()});
  const upd = markEntry(plan, 'r1-1', 'filled', dir);
  assert.equal(upd.entries[0].status, 'filled');
  assert.equal(loadPlan(dir).entries[0].status, 'filled');
  assert.throws(() => markEntry(plan, 'nope', 'filled', dir));
  assert.throws(() => markEntry(plan, 'r1-1', 'bogus', dir));
});

test('carry-forward: filled buy becomes a hold with exitPlan and no entry; stale entries dropped', () => {
  const dir = tmp();
  const v = validatePlanOutput(out([buy({symbol: 'MSFT'}), buy({symbol: 'AAPL'}), buy()]), ctx());
  let plan = savePlan({
    reviewId: 'r1',
    createdAt: 'c',
    entries: v.accepted,
    marketView: 'a',
    notes: '',
    researchNext: [],
  }, dir, {});
  plan = markEntry(plan, 'r1-1', 'filled', dir); // MSFT
  // AAPL stays active but has its exitPlan removed
  plan.entries[1].exitPlan = null;
  plan = markEntry({...plan}, 'r1-3', 'expired', dir); // NVDA, held but expired
  const held = new Set(['MSFT', 'AAPL', 'NVDA']);
  const next = savePlan(
    {reviewId: 'r2', createdAt: 'c2', entries: [], marketView: 'b', notes: '', researchNext: []},
    dir,
    {heldSymbols: held, previousPlan: plan},
  );
  assert.deepEqual(next.entries.map(e => e.symbol), ['MSFT']);
  const [e] = next.entries;
  assert.equal(e.action, 'hold');
  assert.equal(e.entry, null);
  assert.equal(e.targetUsd, null);
  assert.equal(e.exitPlan.stopPrice, 160);
  assert.equal(e.id, 'r1-1');
  assert.equal(e.status, 'active');
});

test('carry-forward: only active entries; filled one needs status active to carry', () => {
  const dir = tmp();
  const v = validatePlanOutput(out([buy({symbol: 'MSFT'})]), ctx());
  const plan = savePlan({
    reviewId: 'r1',
    createdAt: 'c',
    entries: v.accepted,
    marketView: 'a',
    notes: '',
    researchNext: [],
  }, dir, {});
  const filled = markEntry(plan, 'r1-1', 'superseded', dir);
  const next = savePlan(
    {reviewId: 'r2', entries: [], marketView: '', notes: '', researchNext: []}, 
    dir,
    {heldSymbols: new Set(['MSFT'])},
  ); // previousPlan defaults to loadPlan
  assert.equal(next.entries.length, 0);
  assert.equal(filled.entries[0].status, 'superseded');
});

test('length caps and source value cap', () => {
  const long = 'x'.repeat(600);
  const r = validatePlanOutput(out([buy({thesis: 't'.repeat(1500)})], {market_view: 'm'.repeat(3000)}), ctx());
  assert.equal(r.accepted[0].thesis.length, 1000);
  assert.equal(r.marketView.length, 2000);
  const ctxLong = ctx({contextIds: new Set([ID, long])});
  assert.equal(validatePlanOutput(out([buy({sources: [{type: 'id', value: long}]})]), ctxLong).accepted.length, 0);
  const many = Array.from({length: 15}, () => ({type: 'id', value: ID}));
  assert.equal(validatePlanOutput(out([buy({sources: many})]), ctx()).accepted[0].sources.length, 10);
});

test('ignored fields are warned about, not rejected', () => {
  const ent = {limit_price_max: 400, valid_until: '2026-11-26'};
  const ep = {stop_price: 1, target_price: 2, review_by: '2026-12-20'};
  const r = validatePlanOutput(out([simple('exit', {entry: ent, target_usd: 5, exit_plan: ep})]), ctx());
  assert.equal(r.accepted.length, 1);
  assert.equal(r.accepted[0].entry, null);
  assert.equal(r.accepted[0].targetUsd, null);
  assert.equal(r.accepted[0].exitPlan, null);
  assert.deepEqual(r.accepted[0].warnings, ['ignored field entry', 'ignored field target_usd',
    'ignored field exit_plan']);
});

test('research_next deduped before cap', () => {
  const rn = ['A', 'A', 'B', 'B', 'C', 'D', 'E', 'F'].map(s => ({symbol: s, why: 'w'}));
  const r = validatePlanOutput(out([], {research_next: rn}), ctx());
  assert.deepEqual(r.researchNext, ['A', 'B', 'C', 'D', 'E']);
});

test('invalid first action does not claim the symbol; review_by 90-day edge; NaN and __proto__', () => {
  const r = validatePlanOutput(out([buy({confidence: 0.1}), buy()]), ctx());
  assert.equal(r.accepted.length, 1);
  const edge = {stop_price: 160, target_price: 220, review_by: '2027-02-17'};
  assert.equal(validatePlanOutput(out([buy({exit_plan: edge})]), ctx()).accepted.length, 1);
  assert.equal(validatePlanOutput(out([buy({exit_plan: {...edge, review_by: '2027-02-18'}})]), ctx())
    .accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({target_usd: NaN})]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(out([buy({confidence: NaN})]), ctx()).accepted.length, 0);
  const evil = JSON.parse('{"__proto__": {"x": 1}, "symbol": "NVDA"}');
  assert.equal(validatePlanOutput(out([evil]), ctx()).accepted.length, 0);
  assert.equal(validatePlanOutput(JSON.parse('{"__proto__": 1}'), ctx()).accepted.length, 0);
});

test('loadPlan rejects bad nested fields and duplicate ids; mergeCheckIn throws on collision', () => {
  const dir = tmp();
  const v = validatePlanOutput(out([buy()]), ctx());
  const plan = savePlan({
    reviewId: 'r1',
    createdAt: 'c',
    entries: v.accepted,
    marketView: 'a',
    notes: '',
    researchNext: [],
  }, dir, {});
  const file = path.join(dir, 'plan.json');
  const bad = JSON.parse(fs.readFileSync(file, 'utf8'));
  bad.entries[0].confidence = 5;
  fs.writeFileSync(file, JSON.stringify(bad));
  assert.throws(() => loadPlan(dir));
  bad.entries[0].confidence = 0.8;
  bad.entries[0].exitPlan.reviewBy = '2026-02-30';
  fs.writeFileSync(file, JSON.stringify(bad));
  assert.throws(() => loadPlan(dir));
  bad.entries[0].exitPlan.reviewBy = '2026-12-20';
  bad.entries.push({...bad.entries[0], symbol: 'AAPL'});
  fs.writeFileSync(file, JSON.stringify(bad));
  assert.throws(() => loadPlan(dir), /duplicate/);
  const ci = validatePlanOutput(out([buy({symbol: 'AAPL'})]), ctx({reviewId: 'r1', origin: 'checkin'}));
  assert.throws(() => mergeCheckIn(plan, ci.accepted, dir), /duplicate/);
  assert.throws(() => mergeCheckIn(plan, [{}], dir));
});

/**
 * @description Saves a first review with a held MSFT buy (stop 160 / target 220) marked filled.
 * @param {string} dir State directory.
 * @returns {Object} plan
 */
function seedHeldMsft(dir) {
  const v = validatePlanOutput(out([buy({symbol: 'MSFT'})]), ctx());
  const plan = savePlan(
    {reviewId: 'r1', createdAt: 'c', entries: v.accepted, marketView: '', notes: '', researchNext: []},
    dir,
    {heldSymbols: new Set(), previousPlan: null},
  );
  return markEntry(plan, 'r1-1', 'filled', dir);
}

test('trim keeps its own exit_plan (stop < target still validated)', () => {
  const ep = {stop_price: 300, target_price: 500, review_by: '2026-12-20'};
  const r = validatePlanOutput(out([simple('trim', {exit_plan: ep})]), ctx());
  assert.equal(r.accepted.length, 1);
  assert.deepEqual(r.accepted[0].exitPlan, {stopPrice: 300, targetPrice: 500, reviewBy: '2026-12-20'});
  assert.equal(r.accepted[0].warnings, undefined);
  const bad = validatePlanOutput(out([simple('trim', {exit_plan: {...ep, stop_price: 600}})]), ctx());
  assert.equal(bad.accepted.length, 0);
  assert.match(bad.rejected[0].reasons.join(';'), /stop_price must be below target_price/);
});

test('a check-in trim with no exit_plan inherits the stop; a later review that skips the symbol keeps it', () => {
  const dir = tmp();
  const plan = seedHeldMsft(dir);
  const ci = validatePlanOutput(out([simple('trim')]), ctx({reviewId: 'c1', origin: 'checkin'}));
  const merged = mergeCheckIn(plan, ci.accepted, dir);
  const trim = merged.entries.find(e => e.symbol === 'MSFT');
  assert.equal(trim.action, 'trim');
  assert.equal(trim.exitPlan.stopPrice, 160);
  assert.equal(trim.exitPlan.targetPrice, 220);
  const next = savePlan(
    {reviewId: 'r2', createdAt: 'c2', entries: [], marketView: '', notes: '', researchNext: []},
    dir,
    {heldSymbols: new Set(['MSFT'])},
  );
  const msft = next.entries.find(e => e.symbol === 'MSFT');
  assert.ok(msft, 'MSFT carried forward');
  assert.equal(msft.exitPlan.stopPrice, 160);
  assert.deepEqual(unprotectedHeldSymbols(next, ['MSFT']), []);
});

test('a review hold with a null exit_plan inherits the previous stop/target', () => {
  const dir = tmp();
  seedHeldMsft(dir);
  const v = validatePlanOutput(out([simple('hold')]), ctx({reviewId: 'r2'}));
  assert.equal(v.accepted[0].exitPlan, null);
  const next = savePlan(
    {reviewId: 'r2', createdAt: 'c2', entries: v.accepted, marketView: '', notes: '', researchNext: []},
    dir,
    {heldSymbols: new Set(['MSFT'])},
  );
  assert.equal(next.entries.length, 1);
  assert.equal(next.entries[0].id, 'r2-1');
  assert.deepEqual(next.entries[0].exitPlan, {stopPrice: 160, targetPrice: 220, reviewBy: '2026-12-20'});
});

test('no inheritance from expired/superseded entries, or for exits; unprotectedHeldSymbols lists the gaps', () => {
  const dir = tmp();
  const plan = markEntry(seedHeldMsft(dir), 'r1-1', 'superseded', dir);
  const ci = validatePlanOutput(out([simple('hold')]), ctx({reviewId: 'c1', origin: 'checkin'}));
  const merged = mergeCheckIn(plan, ci.accepted, dir);
  assert.equal(merged.entries[0].exitPlan, null);
  assert.deepEqual(unprotectedHeldSymbols(merged, ['MSFT', 'AAPL']), ['MSFT', 'AAPL']);
  const ex = validatePlanOutput(out([simple('exit')]), ctx({reviewId: 'c2', origin: 'checkin'}));
  const exiting = mergeCheckIn(seedHeldMsft(tmp()), ex.accepted, dir);
  assert.equal(exiting.entries[0].exitPlan, null);
  assert.deepEqual(unprotectedHeldSymbols(exiting, ['MSFT']), [], 'an active exit is not reported as unprotected');
});

test('buy and add of an excluded symbol or name are rejected with the reason; others are unaffected', () => {
  const assetNames = new Map([['NEWD', 'T3 Defense Inc.'], ['NVDA', 'NVIDIA Corporation'], ['GDX', 'VanEck Gold Miners ETF']]);
  const c = ctx({assetNames, heldSymbols: new Set(['PLTR', 'NEWD'])});
  const cases = [
    [buy({symbol: 'TSLA'}), /excluded by the owner: symbol is on the denylist/],
    [buy({symbol: 'GD.A'}), /excluded by the owner: symbol is on the denylist \(share class of GD\)/],
    [buy({symbol: 'PLTR', action: 'add'}), /excluded by the owner: symbol is on the denylist/],
    [buy({symbol: 'NEWD', action: 'add'}), /excluded by the owner: name matches denied term "defense"/],
  ];
  for(const [action, re] of cases) {
    const r = validatePlanOutput(out([action]), c);
    assert.equal(r.accepted.length, 0, action.symbol);
    assert.deepEqual(r.rejected.map(x => x.action), [action]);
    assert.match(r.rejected[0].reasons.join('; '), re);
  }
  const ok = validatePlanOutput(out([buy(), buy({symbol: 'GDX'}), buy({symbol: 'NONAME'})]), c);
  assert.deepEqual(ok.rejected.filter(x => x.action.symbol !== 'NONAME'), []);
  // Without a name map only the symbol is checked.
  assert.equal(validatePlanOutput(out([buy({symbol: 'NEWD'})]), ctx()).accepted.length, 1);
  assert.equal(validatePlanOutput(out([buy({symbol: 'TSLA'})]), ctx()).accepted.length, 0);
});

test('hold, trim and exit of a held excluded symbol are untouched', () => {
  const c = ctx({assetNames: new Map([['NEWD', 'T3 Defense Inc.']]), heldSymbols: new Set(['TSLA', 'NEWD'])});
  const ep = {stop_price: 160, target_price: 220, review_by: '2026-12-20'};
  for(const symbol of ['TSLA', 'NEWD']) {
    for(const action of ['hold', 'trim', 'exit']) {
      const r = validatePlanOutput(out([simple(action, {symbol, exit_plan: action === 'exit' ? null : ep})]), c);
      assert.deepEqual(r.rejected, [], `${action} ${symbol}`);
      assert.equal(r.accepted[0].action, action);
    }
  }
});

test('research_next drops excluded symbols and names before the cap', () => {
  const rn = ['TSLA', 'A', 'MOG.B', 'B', 'NEWD', 'C', 'LMT', 'D', 'E', 'F'].map(symbol => ({symbol, why: 'w'}));
  const r = validatePlanOutput(out([], {research_next: rn}), ctx({assetNames: new Map([['NEWD', 'T3 Defense Inc.']])}));
  assert.deepEqual(r.researchNext, ['A', 'B', 'C', 'D', 'E']);
});

test('a plan saved earlier with an excluded symbol still loads', () => {
  const dir = tmp();
  const v = validatePlanOutput(out([buy({symbol: 'NVDA'})]), ctx());
  const entries = [{...v.accepted[0], symbol: 'TSLA'}];
  savePlan({reviewId: 'r1', createdAt: 'c', entries, marketView: 'm', notes: 'n', researchNext: ['TSLA']}, dir);
  const plan = loadPlan(dir);
  assert.equal(plan.entries[0].symbol, 'TSLA');
  assert.equal(markEntry(plan, plan.entries[0].id, 'superseded', dir).entries[0].status, 'superseded');
});
