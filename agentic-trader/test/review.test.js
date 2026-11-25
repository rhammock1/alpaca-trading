const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {collectIds, lookupNames} = require('../src/review');
const {runWeeklyReview} = require('./swing-fixture');
const {FixtureBroker} = require('../src/fixture-broker');
const {StubDecisionEngine} = require('../decision-engine');
const {EdgarClient} = require('../data-sources/edgar');
const {readJournal} = require('../src/journal');
const {acquireLock} = require('../src/lock');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const EDGAR_NOW = new Date('2026-11-19T15:00:00Z');
const fx = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));

const TEST_CONFIG = Object.freeze({
  llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 50},
  web: {reviewSearchMaxUses: 8, reviewFetchMaxUses: 3, checkInSearchMaxUses: 3},
  universe: {maxCandidates: 40, edgarTopCandidates: 15},
  notify: {paths: []},
});

/**
 * @description Fake fetch that records calls and serves bodies by URL substring.
 * @param {Object} routes Map of URL substring to body.
 * @returns {Function} fetchImpl with .calls
 */
function fakeFetch(routes) {
  const f = async (url, opts = {}) => {
    f.calls.push({url, opts});
    const key = Object.keys(routes).find(k => url.includes(k));
    if(!key) {
      return {ok: false, status: 404, text: async () => 'nf', json: async () => ({})};
    }
    return {ok: true, status: 200, text: async () => routes[key], json: async () => JSON.parse(routes[key])};
  };
  f.calls = [];
  return f;
}

/**
 * @description Fixture EDGAR client (no network, no throttle, fixed clock).
 * @param {string} cacheDir Cache directory.
 * @returns {EdgarClient} client
 */
function fixtureEdgar(cacheDir) {
  const fetchImpl = fakeFetch({
    'company_tickers.json': fx('edgar', 'company_tickers.json'),
    'submissions/': fx('edgar', 'submissions.json'),
    'form4': fx('edgar', 'form4-a.xml'),
    'companyfacts/': fx('edgar', 'companyfacts.json'),
  });
  return new EdgarClient({userAgent: 'Test Agent test@example.com', fetchImpl, cacheDir, now: () => EDGAR_NOW, minIntervalMs: 0});
}

/**
 * @description Fixture FRED fetch.
 * @returns {Function} fetchImpl
 */
function fixtureFredFetch() {
  return fakeFetch({
    'series_id=DFF': fx('fred', 'dff.json'),
    'series_id=DGS10': fx('fred', 'dff.json'),
    'series_id=UNRATE': fx('fred', 'dff.json'),
    'series_id=CPIAUCSL': fx('fred', 'cpiaucsl.json'),
  });
}

/**
 * @description Temp dirs plus default injected dependencies (no Keychain, no .env, no network, no phone).
 * @param {Object} [over] Dependency overrides.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function setup(over = {}) {
  const dirs = {stateDir: tmp(), logDir: tmp(), reportDir: tmp()};
  const notes = [];
  const deps = {
    broker: new FixtureBroker(),
    engine: new StubDecisionEngine(),
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'limits-test-sha'},
    sources: {domains: ['sec.gov', 'reuters.com'], sha256: 'sources-test-sha'},
    config: TEST_CONFIG,
    notify: (message, opts) => notes.push({message, ...opts}),
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    ...over,
  };
  return {dirs, deps, notes};
}

/**
 * @description Journal events of today in a log dir.
 * @param {string} logDir Directory.
 * @returns {Object[]} records
 */
const events = logDir => readJournal(etDate(), logDir);

test('offline review writes plan with only grounded confident entries', async () => {
  const {dirs, deps, notes} = setup();
  deps.edgar = fixtureEdgar(path.join(dirs.stateDir, 'cache'));
  deps.fetchImpl = fixtureFredFetch();
  deps.dataSourceConfig = {secUserAgent: 'Test Agent test@example.com', fredApiKey: 'fredtestkey000000000000000000001'};
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, undefined);
  assert.match(res.reviewId, /^rv\d{14}[0-9a-f]{4}$/);
  assert.equal(res.accepted, 2);
  assert.equal(res.rejected, 2);
  assert.equal(res.costUsd, 0);

  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.reviewId, res.reviewId);
  const buys = plan.entries.filter(e => e.action === 'buy');
  const holds = plan.entries.filter(e => e.action === 'hold');
  assert.equal(buys.length, 1);
  assert.ok(buys[0].confidence >= 0.6);
  assert.equal(buys[0].sources.length, 1);
  assert.deepEqual(holds.map(e => e.symbol), ['MSFT']);

  const ev = events(dirs.logDir);
  assert.equal(ev.filter(e => e.event === 'plan_accepted').length, 2);
  const rejected = ev.filter(e => e.event === 'plan_rejected');
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every(r => Array.isArray(r.reasons) && r.reasons.length));
  const start = ev.find(e => e.event === 'review_start');
  assert.equal(start.limitsSha256, 'limits-test-sha');
  assert.equal(start.sourcesSha256, 'sources-test-sha');
  assert.ok(ev.some(e => e.event === 'plan_saved'));
  assert.ok(!ev.some(e => e.event === 'order_submitted'));

  const day = etDate();
  const report = fs.readFileSync(path.join(dirs.reportDir, `review-${day}.md`), 'utf8');
  assert.match(report, /Market view/);
  assert.match(report, new RegExp(buys[0].symbol));
  assert.match(report, /Rejected/);
  assert.equal(notes.length, 1);
  assert.equal(
    notes[0].message,
    `Weekly review: 1 buys, 0 exits/trims, 2 rejected.\n$0.00 spent.\nSee reports/review-${day}.md`,
  );
});

test('dry-run review does not write plan.json', async () => {
  const {dirs, deps} = setup();
  const res = await runWeeklyReview({dryRun: true, offline: true, dirs, deps});
  assert.equal(res.halted, undefined);
  assert.equal(res.accepted, 2);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'plan.json')));
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'plan_dry_run'));
  assert.ok(ev.some(e => e.event === 'edgar_skipped' && /offline/.test(e.reason)));
  assert.ok(ev.some(e => e.event === 'fred_skipped' && /offline/.test(e.reason)));
});

test('review without an Anthropic key degrades to dry run', async () => {
  const {dirs, deps} = setup({anthropicKey: null});
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.mode, 'dry-run');
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'plan.json')));
  assert.ok(events(dirs.logDir).some(e => e.event === 'degrade_to_dry_run'));
});

test('review skips EDGAR gracefully without SEC_USER_AGENT', async () => {
  const {dirs, deps} = setup();
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, undefined);
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'edgar_skipped' && /SEC_USER_AGENT/.test(e.reason)));
  assert.ok(ev.some(e => e.event === 'review_end'));
  assert.ok(fs.existsSync(path.join(dirs.stateDir, 'plan.json')));
});

test('review respects lock', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 0}});
  const lock = acquireLock(path.join(dirs.stateDir, 'cycle.lock'));
  try {
    const res = await runWeeklyReview({dryRun: false, dirs, deps});
    assert.equal(res.halted, 'locked');
    assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'plan.json')));
  } finally {
    lock.release();
  }
});

test('kill switch stops review before network', async () => {
  const calls = [];
  const broker = new Proxy({}, {
    get: (t, prop) => (...args) => {
      calls.push({prop, args});
      throw new Error('network');
    },
  });
  const fetchImpl = async (url) => {
    calls.push({url});
    throw new Error('network');
  };
  const {dirs, deps, notes} = setup({broker, fetchImpl});
  fs.writeFileSync(deps.killSwitchPath, 'stop');
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, 'kill switch');
  assert.deepEqual(calls, []);
  assert.equal(notes.length, 0);
  assert.ok(events(dirs.logDir).some(e => e.event === 'halt'));
});

test('context lists every source id it contains', async () => {
  const {dirs, deps} = setup();
  deps.edgar = fixtureEdgar(path.join(dirs.stateDir, 'cache'));
  deps.fetchImpl = fixtureFredFetch();
  deps.dataSourceConfig = {secUserAgent: 'Test Agent test@example.com', fredApiKey: 'fredtestkey000000000000000000001'};
  let seen = null;
  const stub = new StubDecisionEngine();
  deps.engine = {
    kind: 'capture',
    review: async (ctx) => {
      seen = ctx;
      return stub.review(ctx);
    },
  };
  await runWeeklyReview({dryRun: true, dirs, deps});
  assert.ok(seen);
  const found = [];
  const walk = (v) => {
    if(Array.isArray(v)) {
      v.forEach(walk);
    } else if(v && typeof v === 'object') {
      for(const [k, x] of Object.entries(v)) {
        if(k === 'id') {
          found.push(x);
        }
        walk(x);
      }
    }
  };
  walk(seen);
  assert.ok(found.length > 0);
  for(const id of found) {
    assert.ok(seen.sourceIds.includes(id), `missing ${id}`);
  }
  assert.ok(seen.sourceIds.some(id => id.startsWith('news:')));
  assert.ok(seen.sourceIds.some(id => id.startsWith('edgar:')));
  assert.ok(seen.sourceIds.some(id => id.startsWith('fred:')));
  assert.equal(seen.today, etDate());
  assert.ok(seen.positions.some(p => p.symbol === 'MSFT' && p.qty === 3 && p.currentPrice === 420));
});

test('collectIds finds nested string ids once each', () => {
  const ctx = {a: {id: 'x:1', list: [{id: 'x:2'}, {nested: {id: 'x:1'}}]}, id: 'x:3', other: {id: 5}};
  assert.deepEqual(collectIds(ctx).sort(), ['x:1', 'x:2', 'x:3']);
});

test('corrupt plan.json is reported and replaced by the review', async () => {
  const {dirs, deps, notes} = setup();
  fs.writeFileSync(path.join(dirs.stateDir, 'plan.json'), '{not json');
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, undefined);
  assert.ok(events(dirs.logDir).some(e => e.event === 'plan_unreadable'));
  assert.ok(notes.some(n => n.message === 'Trader: plan.json unreadable; weekly review is replacing it'));
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.reviewId, res.reviewId);
});

/**
 * @description Runs a normal review so plan.json exists, then clears notifications.
 * @param {Object} dirs Dirs.
 * @param {Object} deps Deps.
 * @param {Object[]} notes Notification sink.
 * @returns {Promise<Buffer>} plan.json bytes
 */
async function seedPlan(dirs, deps, notes) {
  await runWeeklyReview({dryRun: false, dirs, deps});
  notes.length = 0;
  return fs.readFileSync(path.join(dirs.stateDir, 'plan.json'));
}

test('engine failure keeps the previous plan', async () => {
  const {dirs, deps, notes} = setup();
  const before = await seedPlan(dirs, deps, notes);
  deps.engine = {kind: 'broken', review: async () => ({output: null, error: 'boom', meta: {costUsd: 0.5}})};
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.costUsd, 0.5);
  assert.match(res.error, /boom/);
  assert.ok(fs.readFileSync(path.join(dirs.stateDir, 'plan.json')).equals(before));
  assert.ok(events(dirs.logDir).some(e => e.event === 'review_no_output'));
  assert.ok(notes.length === 1 && /failed/i.test(notes[0].message));
});

test('malformed model output keeps the previous plan byte for byte', async () => {
  const {dirs, deps, notes} = setup();
  const before = await seedPlan(dirs, deps, notes);
  deps.engine = {kind: 'bad', review: async () => ({output: {proposals: []}, retrievedUrls: [], meta: {costUsd: 0.25}})};
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.match(res.error, /malformed/);
  assert.ok(fs.readFileSync(path.join(dirs.stateDir, 'plan.json')).equals(before));
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'review_malformed_output'));
  assert.ok(!ev.some(e => e.event === 'plan_saved' && e.cycleId === res.reviewId));
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /^Weekly review failed: malformed model output/);
});

test('a failed plan save is reported, not summarised as success', async () => {
  const {dirs, deps, notes} = setup();
  // A non-empty directory where plan.json should be: the atomic rename onto it fails.
  fs.mkdirSync(path.join(dirs.stateDir, 'plan.json', 'blocker'), {recursive: true});
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.match(res.error, /^plan not saved: /);
  assert.ok(events(dirs.logDir).some(e => e.event === 'plan_save_failed'));
  const last = notes[notes.length - 1];
  assert.match(last.message, /^Weekly review: plan NOT saved: .+/);
  assert.ok(last.message.length <= 'Weekly review: plan NOT saved: '.length + 150);
  assert.ok(!notes.some(n => /buys, .* exits\/trims/.test(n.message)));
});

test('unexpected error is journaled, notified and releases the lock', async () => {
  const {dirs, deps, notes} = setup();
  deps.engine = {
    kind: 'throws',
    review: async () => {
      throw new Error('kaboom');
    },
  };
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, 'error');
  assert.equal(res.error, 'kaboom');
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'review_error' && e.error === 'kaboom'));
  assert.ok(ev.some(e => e.event === 'review_end' && e.error === 'kaboom'));
  assert.deepEqual(notes.map(n => n.message), ['Weekly review failed: kaboom']);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')));
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'plan.json')));
});

test('one failed FRED series does not drop the other macro rows', async () => {
  const {dirs, deps} = setup();
  deps.fetchImpl = fakeFetch({
    'series_id=DFF': fx('fred', 'dff.json'),
    'series_id=UNRATE': fx('fred', 'dff.json'),
    'series_id=CPIAUCSL': fx('fred', 'cpiaucsl.json'),
  });
  deps.dataSourceConfig = {secUserAgent: null, fredApiKey: 'fredtestkey000000000000000000001'};
  let seen = null;
  const stub = new StubDecisionEngine();
  deps.engine = {
    kind: 'capture',
    review: async (ctx) => {
      seen = ctx;
      return stub.review(ctx);
    },
  };
  await runWeeklyReview({dryRun: true, dirs, deps});
  assert.deepEqual(seen.macro.map(r => r.series), ['DFF', 'CPIAUCSL', 'UNRATE']);
  const failed = events(dirs.logDir).filter(e => e.event === 'fred_series_failed');
  assert.deepEqual(failed.map(e => e.series), ['DGS10']);
});

test('report warns when the stock screener failed or came back empty', async () => {
  const {dirs, deps} = setup();
  deps.broker.getMostActives = async () => {
    throw new Error('400 invalid by');
  };
  deps.broker.getMovers = async () => ({gainers: [], losers: []});
  await runWeeklyReview({dryRun: true, offline: true, dirs, deps});
  const report = fs.readFileSync(path.join(dirs.reportDir, fs.readdirSync(dirs.reportDir)[0]), 'utf8');
  assert.match(report, /Warning: stock screener unavailable \(most_actives\); candidates are incomplete\./);
  assert.match(report, /Warning: stock screener returned nothing \(movers\); candidates are incomplete\./);
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'screener_failed' && e.source === 'most_actives'));
  assert.ok(ev.some(e => e.event === 'screener_empty' && e.source === 'movers'));
});

test('report has no screener warning when the screeners work', async () => {
  const {dirs, deps} = setup();
  await runWeeklyReview({dryRun: true, offline: true, dirs, deps});
  const report = fs.readFileSync(path.join(dirs.reportDir, fs.readdirSync(dirs.reportDir)[0]), 'utf8');
  assert.ok(!/Warning: stock screener/.test(report));
});

test('a pinned symbol that is not eligible is journaled and listed in the report, not dropped silently', async () => {
  const {dirs, deps} = setup({config: {...TEST_CONFIG, universe: {...TEST_CONFIG.universe, pinnedSymbols: ['ANT', 'TSLA']}}});
  const real = deps.broker.getAsset.bind(deps.broker);
  deps.broker.getAsset = async s => ({...await real('SPY'), symbol: s, name: s});
  deps.broker.getDailyBars = async syms => Object.fromEntries(syms.filter(s => s !== 'ANT').map(s => [s, [
    ...Array.from({length: 30}, (_, i) => ({t: `2026-10-${String(i).padStart(2, '0')}`, o: 100, h: 101, l: 99, c: 100, v: 1e6})),
  ]]));
  await runWeeklyReview({dryRun: true, offline: true, dirs, deps});
  const ev = events(dirs.logDir).filter(e => e.event === 'pinned_ineligible');
  assert.deepEqual(ev.map(e => e.symbol).sort(), ['ANT', 'TSLA']);
  assert.ok(ev.find(e => e.symbol === 'ANT').reasons.includes('average dollar volume unknown'));
  const report = fs.readFileSync(path.join(dirs.reportDir, fs.readdirSync(dirs.reportDir)[0]), 'utf8');
  assert.match(report, /Pinned but not eligible: ANT \([^)]*average dollar volume unknown[^)]*\), /);
  assert.match(report, /TSLA \(symbol is on the denylist; name matches denied term/);
});

test('report has no pinned line when nothing pinned is ineligible', async () => {
  const {dirs, deps} = setup();
  await runWeeklyReview({dryRun: true, offline: true, dirs, deps});
  const report = fs.readFileSync(path.join(dirs.reportDir, fs.readdirSync(dirs.reportDir)[0]), 'utf8');
  assert.ok(!/Pinned but not eligible/.test(report));
});

test('offline non-dry review is refused against the real state directory', async () => {
  const {deps} = setup();
  await assert.rejects(runWeeklyReview({dryRun: false, offline: true, deps}), /offline/);
});

test('after a save, a held symbol left without a stop/target alerts once per day', async () => {
  const {dirs, deps, notes} = setup();
  const output = {
    market_view: 'm',
    actions: [{symbol: 'MSFT', action: 'hold', target_usd: null, entry: null, exit_plan: null, thesis: 'keep', confidence: 0.6, sources: []}],
    research_next: [],
    notes_for_next_review: '',
  };
  deps.engine = {kind: 'nulls', review: async () => ({output, retrievedUrls: [], meta: {}})};
  await runWeeklyReview({dryRun: false, dirs, deps});
  await runWeeklyReview({dryRun: false, dirs, deps});
  const alerts = notes.filter(n => /no stop\/target/.test(n.message));
  assert.deepEqual(alerts.map(a => a.message), ['Trader: MSFT has no stop/target in the plan'], JSON.stringify(notes));
});

test('review aborts (account config check failed) alert once per day', async () => {
  const bad = () => {
    const b = new FixtureBroker();
    b.getAccountConfigurations = async () => {
      throw new Error('config endpoint down');
    };
    return b;
  };
  const {dirs, deps, notes} = setup({broker: bad()});
  const r1 = await runWeeklyReview({dryRun: false, dirs, deps});
  deps.broker = bad();
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(r1.halted, 'account config check failed');
  const alerts = notes.filter(n => /^Trader: weekly review stopped/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
  assert.match(alerts[0].message, /account configuration check failed/);
});

test('a writable limits file stops the review with a journaled abort and an alert', async () => {
  const file = path.join(tmp(), 'risk-limits.json');
  fs.copyFileSync(path.join(__dirname, '..', 'limit-presets', 'standard.json'), file);
  fs.chmodSync(file, 0o644);
  const {dirs, deps, notes} = setup({limitsPath: file});
  delete deps.limits;
  const res = await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(res.halted, 'limits or sources unreadable');
  assert.ok(events(dirs.logDir).some(e => e.event === 'abort' && /limits/.test(e.reason)));
  assert.equal(notes.filter(n => /^Trader: weekly review stopped/.test(n.message)).length, 1, JSON.stringify(notes));
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')));
});

test('review skip_locked alerts once per day', async () => {
  const {dirs, deps, notes} = setup({accountLock: {waitMs: 0}});
  const lock = acquireLock(path.join(dirs.stateDir, 'cycle.lock'));
  try {
    await runWeeklyReview({dryRun: false, dirs, deps});
    await runWeeklyReview({dryRun: false, dirs, deps});
  } finally {
    lock.release();
  }
  const alerts = notes.filter(n => /^Trader: weekly review skipped/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
});

/**
 * @description A fixture broker that is not `instanceof FixtureBroker` (so the review reconciles fills against it).
 * @returns {Object} broker
 */
function nonFixtureBroker() {
  const b = new FixtureBroker();
  const methods = Object.getOwnPropertyNames(FixtureBroker.prototype).filter(k => k !== 'constructor');
  Object.setPrototypeOf(b, Object.prototype);
  for(const k of methods) {
    b[k] = FixtureBroker.prototype[k].bind(b);
  }
  return b;
}

test('review reconcile_error alerts once per day', async () => {
  const {dirs, deps, notes} = setup({broker: nonFixtureBroker()});
  fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '[1, 2]'); // corrupt ledger: reconcile throws
  await runWeeklyReview({dryRun: false, dirs, deps});
  deps.broker = nonFixtureBroker();
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(events(dirs.logDir).filter(e => e.event === 'reconcile_error').length, 2);
  assert.equal(notes.filter(n => /reconcile failed/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('dry review never reconciles the ledger (no sleeve or cost-basis state is created)', async () => {
  const {dirs, deps} = setup({broker: nonFixtureBroker()});
  await runWeeklyReview({dryRun: true, dirs, deps});
  assert.equal(fs.existsSync(path.join(dirs.stateDir, 'cost-basis.json')), false);
  assert.ok(events(dirs.logDir).some(e => e.event === 'reconcile_skipped'));
  deps.broker = nonFixtureBroker();
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'cost-basis.json'), 'utf8')).sleeve.startingCapitalUsd, 1000);
});

/**
 * @description Runs a dry weekly review on a $418k account and returns the context Claude was sent.
 * @param {Object} [ledger] cost-basis.json contents to seed, if any.
 * @returns {Promise<Object>} context
 */
async function reviewContext(ledger = null) {
  const {dirs, deps} = setup({broker: new FixtureBroker({account: {equity: '418205.31', cash: '400000'}})});
  if(ledger) {
    fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), JSON.stringify(ledger));
  }
  let seen = null;
  const stub = new StubDecisionEngine();
  deps.engine = {
    kind: 'capture',
    review: async (ctx) => {
      seen = ctx;
      return stub.review(ctx);
    },
  };
  await runWeeklyReview({dryRun: true, dirs, deps});
  assert.ok(seen);
  return seen;
}

test('review context carries sleeve figures, never the account equity', async () => {
  const ctx = await reviewContext({
    book: {MSFT: {qty: 3, avgCost: 400}},
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: '2026-11-16', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false},
  });
  assert.equal(ctx.sleeve.sleeveKnown, true);
  assert.equal(ctx.sleeve.sleeveEquityUsd, 1060); // cash -200 + MSFT 1260
  assert.equal(ctx.sleeve.sleeveCashAvailableUsd, 0, 'negative sleeve cash is floored at 0');
  assert.equal(ctx.sleeve.sleeveStartingCapitalUsd, 1000);
  assert.equal(ctx.account, undefined);
  assert.doesNotMatch(JSON.stringify(ctx), /418205|400000/);
});

test('review context with no sleeve started says unknown and offers no cash', async () => {
  const ctx = await reviewContext();
  assert.equal(ctx.sleeve.sleeveKnown, false);
  assert.match(ctx.sleeve.reasons.join(' '), /sleeve not started/);
  assert.equal(ctx.sleeve.sleeveCashAvailableUsd, 0);
  assert.doesNotMatch(JSON.stringify(ctx), /418205|400000/);
});

test('paper review recomputes the sleeve after the reconcile that starts it', async () => {
  const {dirs, deps} = setup({broker: nonFixtureBroker()});
  deps.broker.state.positions = [];
  let seen = null;
  const stub = new StubDecisionEngine();
  deps.engine = {
    kind: 'capture',
    review: async (ctx) => {
      seen = ctx;
      return stub.review(ctx);
    },
  };
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.ok(seen);
  assert.equal(seen.sleeve.sleeveKnown, true, JSON.stringify(seen.sleeve));
  assert.equal(seen.sleeve.sleeveCashAvailableUsd, 990); // $1,000 sleeve - $10 reserve; ample settled cash
});

/**
 * @description Runs a dry review with a capturing engine.
 * @param {*} guidance Value of llm.ownerGuidance (undefined leaves the key out).
 * @returns {Promise<{seen: Object, dirs: Object}>} captured context and dirs
 */
async function reviewWithGuidance(guidance) {
  const llm = {...TEST_CONFIG.llm, ...guidance === undefined ? {} : {ownerGuidance: guidance}};
  const {dirs, deps} = setup({config: {...TEST_CONFIG, llm}});
  let seen = null;
  const stub = new StubDecisionEngine();
  deps.engine = {
    kind: 'capture',
    review: async (ctx) => {
      seen = ctx;
      return stub.review(ctx);
    },
  };
  await runWeeklyReview({dryRun: true, dirs, deps});
  return {seen, dirs};
}

test('owner guidance is in the review context, is not redacted and is not a source id', async () => {
  const {seen, dirs} = await reviewWithGuidance('Prefer large caps. id: fake:1');
  assert.equal(seen.ownerGuidance, 'Prefer large caps. id: fake:1');
  assert.ok(!seen.sourceIds.includes('fake:1'));
  assert.ok(!events(dirs.logDir).some(e => e.event === 'owner_guidance_invalid'));
});

test('empty or missing owner guidance is omitted from the review context', async () => {
  for(const v of [undefined, '', '   ']) {
    // eslint-disable-next-line no-await-in-loop
    const {seen, dirs} = await reviewWithGuidance(v);
    assert.ok(!('ownerGuidance' in seen));
    assert.ok(!events(dirs.logDir).some(e => e.event === 'owner_guidance_invalid'));
  }
});

test('invalid owner guidance is journaled and omitted', async () => {
  for(const v of [42, {a: 1}, 'x'.repeat(1001)]) {
    // eslint-disable-next-line no-await-in-loop
    const {seen, dirs} = await reviewWithGuidance(v);
    assert.ok(seen, 'review still ran');
    assert.ok(!('ownerGuidance' in seen));
    assert.ok(events(dirs.logDir).some(e => e.event === 'owner_guidance_invalid'));
  }
});

test('the review context hides denied symbols and names everywhere unless held', async () => {
  const run = async (positions) => {
    const broker = new FixtureBroker({positions, prices: {TSLA: 250, NEWD: 40}});
    const real = broker.getAsset.bind(broker);
    broker.getAsset = async (s) => {
      if(s === 'GONE') {
        throw new Error('404');
      }
      return {...await real(s), name: s === 'NEWD' ? 'T3 Defense Inc. Common Stock' : `${s.toLowerCase()} co`};
    };
    broker.getOpenOrders = async () => ['TSLA', 'NEWD', 'AAPL'].map(symbol => (
      {id: `o-${symbol}`, client_order_id: 'swg-c1-entry-0', symbol, side: 'buy', qty: '1', filled_qty: '0', limit_price: '10', type: 'limit'}));
    const {dirs, deps} = setup({broker});
    let seen = null;
    const inner = new StubDecisionEngine();
    deps.engine = {
      kind: inner.kind,
      review: async (ctx) => {
        seen = ctx;
        return inner.review(ctx);
      },
    };
    fs.writeFileSync(path.join(dirs.stateDir, 'loss-sales.json'), JSON.stringify({TSLA: '2027-01-01', NEWD: '2027-01-01', AAPL: '2027-01-01', GONE: '2027-01-01'}));
    await runWeeklyReview({dryRun: true, dirs, deps});
    return seen;
  };
  const ctx = await run([]);
  assert.ok(!/TSLA|NEWD|Defense/.test(JSON.stringify(ctx)), JSON.stringify(ctx));
  assert.deepEqual(Object.keys(ctx.lossCooldownUntil), ['AAPL', 'GONE']);
  assert.deepEqual(ctx.openOrders.map(o => o.symbol), ['AAPL']);

  const position = symbol => ({
    symbol,
    qty: '1',
    qty_available: '1',
    side: 'long',
    asset_class: 'us_equity',
    market_value: '40',
    avg_entry_price: '40',
    current_price: '40',
    unrealized_plpc: '0',
  });
  const held = await run([position('TSLA'), position('NEWD')]);
  assert.deepEqual(held.positions.map(p => p.symbol).sort(), ['NEWD', 'TSLA']);
  assert.deepEqual(held.openOrders.map(o => o.symbol), ['TSLA', 'NEWD', 'AAPL']);
  assert.equal(held.candidates.find(c => c.symbol === 'NEWD').eligible, false);
});

test('the review rejects excluded buys, looking up names of symbols that were not candidates', async () => {
  const {dirs, deps} = setup();
  const real = deps.broker.getAsset.bind(deps.broker);
  const lookups = [];
  deps.broker.getAsset = async (s) => {
    lookups.push(s);
    if(s === 'GONE') {
      throw new Error('404');
    }
    return {...await real(s), name: s === 'NEWD' ? 'T3 Defense Inc. Common Stock' : `${s.toLowerCase()} co`};
  };
  const day = n => new Date(Date.parse(`${etDate()}T12:00:00Z`) + (n * 86400e3)).toISOString().slice(0, 10);
  const buy = (symbol, source) => ({
    symbol,
    action: 'buy',
    target_usd: 100,
    entry: {limit_price_max: 50, valid_until: day(3)},
    exit_plan: {stop_price: 40, target_price: 70, review_by: day(20)},
    thesis: 't',
    confidence: 0.8,
    sources: [{type: 'id', value: source}],
  });
  deps.engine = {
    kind: 'x',
    review: async ctx => ({
      output: {
        market_view: 'm',
        actions: ['TSLA', 'NEWD', 'GONE', 'FINE'].map(s => buy(s, ctx.sourceIds[0])),
        research_next: ['NEWD', 'MOG.B', 'OKAY'].map(symbol => ({symbol, why: 'w'})),
        notes_for_next_review: '',
      },
      retrievedUrls: [],
      meta: {},
    }),
  };
  await runWeeklyReview({dryRun: false, dirs, deps});
  const ev = events(dirs.logDir);
  assert.deepEqual(ev.filter(e => e.event === 'plan_accepted').map(e => e.entry.symbol), ['GONE', 'FINE']);
  const rejected = Object.fromEntries(ev.filter(e => e.event === 'plan_rejected').map(e => [e.action.symbol, e.reasons.join('; ')]));
  assert.deepEqual(Object.keys(rejected), ['TSLA', 'NEWD']);
  assert.match(rejected.TSLA, /excluded by the owner: symbol is on the denylist/);
  assert.match(rejected.NEWD, /excluded by the owner: name matches denied term "defense"/);
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.researchNext, ['OKAY']);
  assert.ok(lookups.includes('OKAY') && !lookups.includes('MOG.B'), 'names are fetched only when the symbol is not already denied');
});

test('name lookups for model-chosen symbols are bounded and skip malformed output', async () => {
  const {dirs, deps} = setup();
  const real = deps.broker.getAsset.bind(deps.broker);
  let lookups = 0;
  deps.engine = {
    kind: 'x',
    review: async () => {
      deps.broker.getAsset = async (s) => {
        lookups += s === 'MSFT' ? 0 : 1; // MSFT is held: the fresh snapshot before the save reads it
        return real(s);
      };
      const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
      const many = letters.flatMap(a => letters.map(b => `Z${a}${b}`));
      const actions = [null, 5, {}, {symbol: 5, action: 'buy'}, ...many.map(symbol => ({symbol, action: 'buy'}))];
      return {output: {market_view: 'm', actions, research_next: [null], notes_for_next_review: ''}, retrievedUrls: [], meta: {}};
    },
  };
  const res = await runWeeklyReview({dryRun: true, dirs, deps});
  assert.equal(res.accepted, 0);
  assert.ok(lookups > 0 && lookups <= 30, String(lookups));
});

test('name lookups run 5 at a time and stop after 3 failures in total', async () => {
  const symbols = Array.from({length: 30}, (_, i) => `Z${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
  const limits = makeLimits();
  let calls = 0;
  const failing = {
    getAsset: async () => {
      calls += 1;
      throw new Error('timeout');
    },
  };
  assert.equal((await lookupNames(failing, symbols, limits)).size, 0);
  assert.equal(calls, 5, 'one batch, then it stops');

  // One failure per batch: the third failure is in batch 3, so 15 lookups.
  calls = 0;
  const flaky = {
    getAsset: async (s) => {
      calls += 1;
      if(calls % 5 === 1) {
        throw new Error('timeout');
      }
      return {name: `${s} co`};
    },
  };
  assert.equal((await lookupNames(flaky, symbols, limits)).size, 12);
  assert.equal(calls, 15);

  let active = 0;
  let peak = 0;
  const slow = {
    getAsset: async (s) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setTimeout(resolve, 2);
      });
      active -= 1;
      return {name: `${s} co`};
    },
  };
  const names = await lookupNames(slow, [...symbols, 'TSLA', symbols[0]], limits);
  assert.equal(names.size, 30);
  assert.equal(names.get('ZAA'), 'ZAA co');
  assert.equal(peak, 5);
});
