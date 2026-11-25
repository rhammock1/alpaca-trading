/*
 * `day-session --rehearse`: a real session up to its answer, which counts and costs as one, and saves nothing else. On a market with
 * a clock the test moves, with a fake engine. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {runRehearsal} = require('../src/day-rehearsal');
const {runDayReport} = require('../src/day-report');
const {acquireLock} = require('../src/lock');
const {main} = require('../cli');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {tmp} = require('./exchange');

const MON = '2026-11-23';
const SAT = '2026-11-21';
const COUNT = 'day-rehearsals.json';

/**
 * @description The day agent at a time, with an engine that answers with one good and one bad buy.
 * @param {Object} t Test context.
 * @param {Object} [o] {day, time, ...dependency overrides}.
 * @returns {Object} see dayOn; asked (contexts), rehearse(opts), files()
 */
function at(t, {day = MON, time = '10:00', ...over} = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(day, time)});
  const root = tmp();
  const dirs = {stateDir: path.join(root, 'state'), logDir: path.join(root, 'logs')};
  const d = dayOn(new DayMarket(), {t, dirs, ...over});
  d.asked = [];
  d.answer = [buyOf(d.ex, 'NVDA'), {...buyOf(d.ex, 'MSFT'), confidence: 0.1}];
  d.result = {};
  const planDay = async (context) => {
    d.asked.push(context);
    t.mock.timers.setTime(Date.now() + 42e3);
    const output = {market_view: 'm', actions: d.answer, research_next: [], notes_for_next_review: ''};
    const usage = {input_tokens: 12000, output_tokens: 3000};
    return {output, retrievedUrls: [], meta: {model: 'claude-opus-5-5', costUsd: 0.23, usage, requests: 1}, ...d.result};
  };
  d.deps.engine = {kind: 'claude', planDay};
  d.rehearse = (opts = {}) => runRehearsal({dirs, deps: d.deps, ...opts});
  const isFile = f => !fs.statSync(path.join(root, f)).isDirectory();
  d.files = () => fs.readdirSync(root, {recursive: true}).map(String).filter(isFile).sort();
  d.count = () => d.state(COUNT);
  return d;
}

test('it asks Claude with the real data and prints what came of it; of all it saves only that it was a call', async (t) => {
  const d = at(t);
  const out = await d.rehearse();
  assert.equal(out.status, 'rehearsed', JSON.stringify(out));
  assert.equal(d.asked.length, 1);
  const [context] = d.asked;
  assert.ok(context.candidates.length > 3);
  assert.deepEqual([context.buying.halted, context.buying.cashUsd, context.session], [false, 990, 'rehearsal']);
  assert.deepEqual(out.accepted.map(e => [e.symbol, e.action, e.horizon]), [['NVDA', 'buy', 'same_day']]);
  assert.deepEqual(out.rejected.map(r => [r.symbol, r.reasons.length > 0]), [['MSFT', true]]);
  assert.equal(out.context.characters, JSON.stringify(context).length);
  assert.equal(out.context.candidates, context.candidates.length);
  assert.deepEqual([out.usage.input, out.usage.output, out.costUsd], [12000, 3000, 0.23]);
  assert.ok(out.callMs >= 42e3 && out.totalMs >= out.callMs);
  assert.match(out.assumed, /sleeve has not started: \$1,000/);
  assert.ok(out.halts.some(r => /sleeve/.test(r)), 'what would halt the buys is said');
  assert.deepEqual(d.files(), [path.join('state', COUNT)]);
  assert.deepEqual(d.count(), {date: MON, calls: 1, costUsd: 0.23});
  assert.deepEqual([d.notes, d.ex.submitted, d.ex.cancelled, d.spawned], [[], [], [], []]);
});

test('beside a running day agent it changes nothing: plan, marks, journal, orders and alerts are as they were', async (t) => {
  const d = at(t, {time: '09:40'});
  await d.run();
  d.at(MON, '09:46');
  const output = {market_view: 'm', actions: [buyOf(d.ex, 'XOM')], research_next: [], notes_for_next_review: ''};
  const planDay = async () => ({output, retrievedUrls: [], meta: {model: 'x', costUsd: 0.1}});
  await d.session({deps: {...d.deps, engine: {kind: 'claude', planDay}}});
  d.at(MON, '10:00');
  await d.run();
  const all = () => Object.fromEntries(d.files().map(f => [f, fs.readFileSync(path.join(d.dirs.stateDir, '..', f), 'utf8')]));
  const before = all();
  const sent = d.ex.submitted.length;
  d.ex.state.prices.XOM = 90; // something to sell, too
  const out = await d.rehearse();
  assert.equal(out.status, 'rehearsed');
  assert.equal(d.asked[0].holdings.length, 1);
  const {[path.join('state', COUNT)]: counted, ...after} = all();
  assert.deepEqual(JSON.parse(counted).calls, 1);
  assert.deepEqual(after, before);
  assert.equal(d.ex.submitted.length, sent);
});

test('it counts toward the 5 calls, for sessions and for itself, and in the report; tomorrow anew', async (t) => {
  const d = at(t, {time: '09:40'});
  await d.run();
  d.at(MON, '09:46');
  for(let i = 1; i <= 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await d.rehearse()).status, 'rehearsed', `${i}`);
  }
  assert.deepEqual([d.count().calls, d.count().costUsd], [5, 1.15]);
  const sixth = await d.rehearse();
  assert.deepEqual([sixth.status, sixth.reason], ['refused', 'call_limit']);
  d.at(MON, '09:55');
  const session = await d.session();
  assert.equal(session.session, null, 'no session is left');
  assert.equal((await d.run()).planning, null);
  assert.equal(d.asked.length, 5);
  const {md} = await runDayReport({dirs: {...d.dirs, reportDir: tmp()}, deps: d.deps});
  assert.match(md, /Claude calls: 5 of 5 \(5 of them rehearsals\)/);
  assert.match(md, /Today: Claude \$1\.15/);
  d.at('2026-11-24', '10:00');
  assert.equal((await d.rehearse()).status, 'rehearsed');
});

test('refused outside market hours, unless off-hours is asked for; with a kill switch always', async (t) => {
  for(const [day, time] of [[MON, '08:00'], [MON, '16:30'], [SAT, '12:00']]) {
    /* eslint-disable no-await-in-loop */
    const d = at(t, {day, time});
    const out = await d.rehearse();
    assert.deepEqual([out.status, out.reason, d.asked.length, d.files()], ['refused', 'market_closed', 0, []], `${day} ${time}`);
    const off = await d.rehearse({offHours: true});
    assert.deepEqual([off.status, d.asked.length, off.accepted.length], ['rehearsed', 1, 1], JSON.stringify(off));
    assert.equal(d.asked[0].buying.halted, false);
    /* eslint-enable no-await-in-loop */
  }
  for(const n of [0, 1]) {
    const d = at(t);
    fs.writeFileSync(d.deps.killSwitchPath[n], '');
    for(const offHours of [false, true]) {
      // eslint-disable-next-line no-await-in-loop
      const out = await d.rehearse({offHours});
      assert.deepEqual([out.status, out.reason, d.asked.length, d.files()], ['refused', 'kill switch', 0, []]);
    }
    fs.unlinkSync(d.deps.killSwitchPath[n]);
  }
});

test('refused without keys, an engine, money, a pace, or a readable config and count; nothing is asked or written', async (t) => {
  const cases = [
    ['no_key', (d) => {
      d.deps.engine = undefined;
      d.deps.anthropicKey = null;
    }],
    ['stub_engine', (d) => {
      d.deps.engine.kind = 'stub';
    }],
    ['monthly_cap', (d) => {
      d.deps.engine.budgetFor = () => ({allowed: false, error: 'cap'});
    }],
    ['pacing', (d) => {
      const usage = JSON.stringify({month: '2026-11', totalUsd: 29, calls: 1});
      fs.mkdirSync(d.dirs.stateDir, {recursive: true});
      fs.writeFileSync(path.join(d.dirs.stateDir, 'anthropic-usage-2026-11.json'), usage);
    }],
    ['account_guard', (d) => {
      d.ex.state.account.trading_blocked = true;
    }],
    ['marks_unreadable', (d) => {
      fs.mkdirSync(d.dirs.stateDir, {recursive: true});
      fs.writeFileSync(path.join(d.dirs.stateDir, COUNT), '{');
    }],
    ['busy', (d) => {
      fs.mkdirSync(d.dirs.stateDir, {recursive: true});
      acquireLock(path.join(d.dirs.stateDir, 'review.lock'), {label: 'day planning session'});
    }],
    ['call_limit', (d) => {
      d.deps.config = {...d.deps.config, llm: {maxCallsPerDay: 0}};
    }],
  ];
  for(const [reason, change] of cases) {
    const d = at(t);
    change(d);
    const before = d.files();
    // eslint-disable-next-line no-await-in-loop
    const out = await d.rehearse();
    assert.deepEqual([out.status, out.reason, d.asked.length], ['refused', reason, 0], JSON.stringify(out));
    assert.deepEqual(d.files(), before, reason);
    assert.deepEqual(d.notes, []);
  }
  // Without Alpaca's keys there is no real data, and no fixture stands in for it.
  const none = at(t, {broker: undefined, alpacaCredentials: null});
  const out = await none.rehearse();
  assert.deepEqual([out.status, out.reason, none.asked.length], ['refused', 'no alpaca credentials', 0]);
});

test('a count that cannot be read stops the sessions, too: what was asked is not known', async (t) => {
  const d = at(t, {time: '09:40'});
  await d.run();
  fs.writeFileSync(path.join(d.dirs.stateDir, COUNT), '{');
  d.at(MON, '09:46');
  assert.equal((await d.run()).planning, null);
  assert.equal(d.asked.length, 0);
});

test('a call that fails is one all the same; one that was never made is none', async (t) => {
  const boom = at(t);
  boom.deps.engine.planDay = async () => {
    throw new Error('overloaded');
  };
  const failed = await boom.rehearse();
  assert.deepEqual([failed.status, failed.reason, boom.count().calls], ['failed', 'overloaded', 1]);
  const empty = at(t);
  empty.result = {output: null, error: 'no model output'};
  const none = await empty.rehearse();
  assert.deepEqual([none.status, none.reason, none.costUsd, empty.count()], ['failed', 'no model output', 0.23,
    {date: MON, calls: 1, costUsd: 0.23}]);
  const capped = at(t);
  capped.result = {output: null, skipped: true, error: 'monthly cap', meta: {}};
  const skipped = await capped.rehearse();
  assert.deepEqual([skipped.status, skipped.reason, capped.count().calls], ['refused', 'monthly_cap', 0]);
});

test('it keeps no EDGAR cache, anywhere; a session that begins meanwhile takes nothing from it, nor it from that one', async (t) => {
  const d = at(t, {time: '10:59', dataSourceConfig: {secUserAgent: 'x y@example.com', fredApiKey: null}});
  t.mock.timers.setTime(et(MON, '10:59') + 30e3);
  let fetched = 0;
  d.deps.fetchImpl = async () => {
    fetched += 1;
    return {ok: true, status: 200, headers: new Map(), json: async () => ({0: {cik_str: 1, ticker: 'NVDA', title: 'x'}}), text: async () => '{}'};
  };
  const caches = () => fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('day-edgar-'));
  const before = caches();
  const out = await d.rehearse();
  assert.equal(out.status, 'rehearsed', JSON.stringify(out));
  assert.ok(fetched > 0);
  assert.deepEqual([d.files(), caches()], [[path.join('state', COUNT)], before]);
  d.deps.dataSourceConfig = {secUserAgent: null, fredApiKey: null};
  d.at(MON, '11:02');
  assert.equal((await d.session()).planned.status, 'saved');
  assert.deepEqual(Object.keys(d.state('day-sessions.json')).sort(), ['date', 'sessions']);
  assert.equal(d.count().calls, 1);
});

test('it is counted before it is asked, so that a process that dies leaves it counted', async (t) => {
  const d = at(t);
  let during = null;
  const {planDay} = d.deps.engine;
  d.deps.engine.planDay = async (...a) => {
    during = [d.count().calls, fs.existsSync(path.join(d.dirs.stateDir, 'review.lock')),
      fs.existsSync(path.join(d.dirs.stateDir, 'cycle.lock'))];
    return planDay(...a);
  };
  await d.rehearse();
  assert.deepEqual(during, [1, true, false]);
  assert.deepEqual(d.files(), [path.join('state', COUNT)], 'the locks are gone');
});

test('the CLI: its flags, and no terminal needed', async () => {
  const id = require.resolve('../src/day-rehearsal');
  const was = require.cache[id];
  const calls = [];
  require.cache[id] = {id, filename: id, loaded: true, exports: {runRehearsal: async o => calls.push(o) && {status: 'rehearsed'}}};
  const {log} = console;
  console.log = () => {};
  try {
    await main(['day-session', '--rehearse']);
    await main(['day-session', '--rehearse', '--off-hours']);
    assert.deepEqual(calls.map(c => c.offHours), [false, true]);
    for(const args of [['day-session', '--off-hours'], ['day-session', '--rehearse', '--dry-run'], ['day-run', '--rehearse'],
      ['day-session', '--rehearse', '--offline'], ['monitor', '--rehearse'], ['review', '--off-hours'], ['report', '--rehearse']]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(main(args), /only for|not supported|requires/, args.join(' '));
    }
    assert.equal(calls.length, 2);
  } finally {
    console.log = log;
    require.cache[id] = was;
  }
});
