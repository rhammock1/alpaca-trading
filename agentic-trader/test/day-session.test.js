/*
 * The day agent's planning sessions: when one is due, what stops it, what Claude is shown, and what becomes of its
 * answer. A fixture broker and fake engines: no network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {DecisionEngine, StubDecisionEngine} = require('../decision-engine');
const {contextFor, dayConfig, dueSession, pacedUsd, runDaySession, sessionsFor} = require('../src/day-session');
const {createAlertQueue} = require('../src/alert-queue');
const {FixtureBroker} = require('../src/fixture-broker');
const {getAgent} = require('../src/agents');
const {acquireLock} = require('../src/lock');
const {acquireReviewLock} = require('../src/review-lock');
const {appendFill} = require('../src/lots');
const {dayIntents} = require('../src/day-executor');
const {loadPlan, saveDayPlan} = require('../src/plan');
const {SpendTracker, worstCaseCost} = require('../src/spend');
const {etMonth} = require('../src/time');
const {rowsFor} = require('./market-days');
const {makeDayLimits, makeSnapshot} = require('./helpers');

const limits = makeDayLimits();
const calendar = rowsFor('2026-10-01', '2026-12-18');
const MINUTE = 60e3;
const MON = '2026-11-23';
const AT_946 = '2026-11-23T14:46:00.000Z';
const at = iso => new Date(iso);
const plus = (iso, minutes) => new Date(Date.parse(iso) + (minutes * MINUTE)).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'day-session-'));
const ids = list => list.map(s => s.id);
const sessionsOf = date => sessionsFor(rowsFor(date, date)[0]);

// ---------------------------------------------------------------- when

test('five sessions on a full day, in summer and winter; on a half day as long before its close, none before 9:45', () => {
  const five = ['09:45', '11:00', '12:15', '13:30', '14:45'];
  assert.deepEqual(ids(sessionsOf(MON)), five);
  assert.equal(sessionsOf(MON)[0].at.toISOString(), '2026-11-23T14:45:00.000Z');
  assert.equal(sessionsFor({date: '2026-07-01', open: '09:30', close: '16:00'})[0].at.toISOString(), '2026-07-01T13:45:00.000Z');
  assert.deepEqual(ids(sessionsOf('2026-11-27')), ['10:30', '11:45'], 'a close at 13:00');
  for(const bad of [null, undefined, {}, {date: MON}, {date: MON, open: '9', close: 'x'}]) {
    assert.deepEqual(sessionsFor(bad), []);
  }
});

const due = (iso, marks = {}, o = {}) => dueSession({now: at(iso), calendar, marks, ...o});
const dueId = (...args) => (due(...args).session || {}).id || null;

test('a session is due from its start for 20 minutes, unless it has run', () => {
  const start = '2026-11-23T16:00:00.000Z'; // 11:00
  assert.equal(dueId('2026-11-23T14:44:59.999Z'), null);
  assert.equal(dueId(start), '11:00');
  assert.equal(dueId(plus(start, 20)), '11:00');
  assert.equal(dueId(plus(start, 20.001)), null);
  assert.equal(due(plus(start, 21)).reason, 'missed');
  const ran = {date: MON, sessions: {'11:00': {startedAt: start, outcome: 'failed'}}};
  assert.deepEqual([dueId(plus(start, 5), ran), due(plus(start, 5), ran).reason], [null, 'done']);
  assert.deepEqual(due(plus(start, 5), {}).missed, ['09:45']);
  assert.deepEqual(due(plus(start, 30), {date: MON, sessions: {'09:45': {startedAt: AT_946}}}).missed, ['11:00']);
  // Yesterday's marks say nothing about today.
  assert.equal(dueId(start, {...ran, date: '2026-11-20'}), '11:00');
  assert.equal(dueId('2026-11-27T15:31:00.000Z'), '10:30');
});

test('no session on a holiday or weekend; none without a calendar for today', () => {
  for(const iso of ['2026-11-26T16:00:00.000Z', '2026-11-22T16:00:00.000Z']) {
    assert.deepEqual([due(iso).session, due(iso).reason], [null, 'no_session']);
  }
  for(const cal of [null, undefined, [], [{date: 'x'}], rowsFor('2026-11-24', '2026-12-01'), rowsFor('2026-11-01', '2026-11-20')]) {
    assert.deepEqual([due(AT_946, {}, {calendar: cal}).session, due(AT_946, {}, {calendar: cal}).reason], [null, 'no_calendar']);
  }
});

test('at most 5 calls a day, failures included, and never more than 5 whatever is asked for', () => {
  const ran = (n, outcome) => Object.fromEntries(Array.from({length: n}, (_, i) => [`0${i}:00`, {startedAt: AT_946, outcome}]));
  const of = (sessions, o) => due(AT_946, {date: MON, sessions}, o).reason;
  assert.equal(of(ran(5, 'failed')), 'call_limit');
  assert.equal(of(ran(4, 'failed')), 'due');
  assert.equal(of(ran(5, 'failed'), {maxCalls: 50}), 'call_limit');
  assert.equal(of(ran(2, 'saved'), {maxCalls: 2}), 'call_limit');
  assert.equal(of({}, {maxCalls: 0}), 'call_limit');
  assert.equal(of(ran(5, 'skipped_cost')), 'due', 'nothing was sent');
});

test('config: the cap is at most 30 and the calls at most 5; what is not a number allows none', () => {
  const of = llm => dayConfig({llm}).llm;
  assert.deepEqual([of({}).monthlySpendCapUsd, of({}).maxCallsPerDay, of({}).model, of({}).planningEffort], [30, 5, 'claude-opus-5-5', 'medium']);
  const both = v => [of({monthlySpendCapUsd: v}).monthlySpendCapUsd, of({maxCallsPerDay: v}).maxCallsPerDay];
  assert.deepEqual(both(300), [30, 5]);
  assert.deepEqual([of({monthlySpendCapUsd: 12}).monthlySpendCapUsd, of({maxCallsPerDay: 2}).maxCallsPerDay], [12, 2]);
  for(const bad of ['30', NaN, Infinity, -1, null, {}]) {
    assert.deepEqual(both(bad), [0, 0], String(bad));
  }
  for(const raw of [undefined, null, 5, {llm: null}]) {
    assert.equal(dayConfig(raw).llm.monthlySpendCapUsd, 30);
  }
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'agents', 'day', 'config.example.json'), 'utf8'));
  assert.deepEqual(dayConfig(example).universe.pinnedSymbols, ['ANT']);
  // What is shown: hard maximums, and nothing that is not a count.
  const universe = {maxUnheldCandidates: 99, newsPerSymbol: 9, maxNewsItems: 999};
  const wild = {llm: {planningMaxTokens: 1e6}, web: {planningSearchMaxUses: 9}, universe};
  for(const raw of [wild, example, {}, {universe: {maxUnheldCandidates: 'x', newsPerSymbol: -1, maxNewsItems: null}}]) {
    const {llm, web, universe: u} = dayConfig(raw);
    const shownAtMost = [u.maxUnheldCandidates, u.newsPerSymbol, u.maxNewsItems];
    const all = [llm.planningMaxTokens, web.planningSearchMaxUses, ...shownAtMost];
    assert.deepEqual(all, [10000, 2, 25, 2, 20]);
  }
  const few = dayConfig({universe: {maxUnheldCandidates: 5, newsPerSymbol: 1, maxNewsItems: 3}}).universe;
  assert.deepEqual([few.maxUnheldCandidates, few.newsPerSymbol, few.maxNewsItems], [5, 1, 3]);
});

// ---------------------------------------------------------------- a run

/**
 * @description An order-plan record and the ledger line of a filled buy.
 * @param {string} stateDir State directory.
 * @param {Object} [o] {symbol, time, horizon, qty, price}.
 */
function own(stateDir, {symbol = 'MSFT', time = '2026-11-20T15:00:00Z', horizon = 'two_day', qty = '0.2', price = '400'} = {}) {
  const clientOrderId = `day-x-entry-${symbol}`;
  const line = {v: 1, type: 'fill', fillId: `f-${symbol}`, orderId: `o-${symbol}`, clientOrderId, agent: 'day', symbol, side: 'buy', qty, price};
  appendFill(stateDir, {...line, time, planEntryId: `p-${symbol}`, kind: 'entry'});
  const file = path.join(stateDir, 'order-plan.json');
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  all[clientOrderId] = {planEntryId: `p-${symbol}`, kind: 'entry', at: time, horizon, stop: 380, target: 450};
  fs.writeFileSync(file, JSON.stringify(all));
}

const HOLDING = {
  symbol: 'MSFT',
  qty: '0.2',
  firstFillTime: '2026-11-20T15:00:00Z',
  horizon: 'two_day',
  stop: 380,
  target: 450,
  shortenedAt: null,
  planEntryId: 'p-MSFT',
  clientOrderIds: ['day-x-entry-MSFT'],
};
const POSITION = {
  symbol: 'MSFT',
  qty: '0.2',
  qty_available: '0.2',
  side: 'long',
  asset_class: 'us_equity',
  avg_entry_price: '400',
  current_price: '420',
  market_value: '84',
  unrealized_plpc: '0.05',
};

/**
 * @description The day agent's snapshot.
 * @param {Object} [over] Overrides.
 * @returns {Object} snapshot
 */
const daySnapshot = (over = {}) => makeSnapshot({
  agentId: 'day',
  takenAt: AT_946,
  clock: {is_open: true, timestamp: AT_946, next_close: '2026-11-23T21:00:00.000Z'},
  todayEtDate: MON,
  positions: [],
  lossFillTimes: {},
  settledCashUsd: 50000,
  sleeve: {known: true, reasons: [], cashUsd: 910, equityUsd: 994},
  ordersSubmittedToday: 3,
  dayPnlUsd: -6,
  ...over,
});

/** Market data for 2026-11-23; everything about the account, and every write, throws. */
class Market extends FixtureBroker {
  /** @param {Object} [o] {news (rows), newsFail, newsHang, lastDailyBar}. */
  constructor(o = {}) {
    super({lastDailyBar: o.lastDailyBar || MON, prices: {HELD: 50}});
    this.o = o;
    this.asked = [];
  }

  /** @inheritdoc */
  async getNews(symbols, limit) {
    this.asked.push(symbols);
    if(this.o.newsHang) {
      return new Promise(() => {});
    }
    if(this.o.newsFail) {
      throw new Error('news down');
    }
    return {news: (this.o.news || []).filter(n => n.symbols.some(s => symbols.includes(s))).slice(0, limit)};
  }
}
for(const name of ['getAccount', 'getPositions', 'getOpenOrders', 'getOrdersSince', 'getOrder', 'getFillActivitiesSince',
  'getAccountConfigurations', 'patchAccountConfigurations', 'submitOrder', 'cancelOrder']) {
  Market.prototype[name] = () => {
    throw new Error(`${name} must not be called`);
  };
}

const item = (id, o = {}) => ({id, headline: `headline ${id}`, summary: 's', created_at: '2026-11-23T13:00:00Z', symbols: ['NVDA'], source: 'x', ...o});

const buy = (symbol, over = {}) => ({
  symbol,
  action: 'buy',
  target_usd: 80,
  entry: {limit_price_max: 180, valid_until: '2020-01-01'},
  exit_plan: {stop_price: 175, target_price: 190, review_by: MON},
  thesis: 'news',
  confidence: 0.8,
  sources: [{type: 'id', value: 'news:1'}],
  horizon: 'same_day',
  ...over,
});
const output = actions => ({market_view: 'mv', actions, research_next: [], notes_for_next_review: ''});

/**
 * @description An engine that answers with a plan, or with what a function says.
 * @param {*} answer Actions, an EngineResult, or a function of (context, opts).
 * @returns {Object} engine with `calls` (the contexts it was given)
 */
function fakeEngine(answer = [buy('NVDA')]) {
  const calls = [];
  return {
    kind: 'claude',
    calls,
    planDay: async (context, opts) => {
      calls.push(context);
      const said = typeof answer === 'function' ? await answer(context, opts) : answer;
      const result = Array.isArray(said) ? {output: output(said)} : said;
      return {retrievedUrls: [], meta: {model: 'claude-opus-5-5', costUsd: 0.2}, ...result};
    },
  };
}

/**
 * @description A run on temp dirs.
 * @param {Object} [o] {stateDir, engine, broker, now, deps, ...runDaySession's arguments}.
 * @returns {Object} {args, dir, events, notes, run, engine, names (journaled events), planText}
 */
function setup({stateDir = tmp(), engine = fakeEngine(), broker, now = AT_946, deps = {}, ...over} = {}) {
  const events = [];
  const notes = [];
  const journal = {write: (event, data) => events.push({event, ...data})};
  const alerts = createAlertQueue((message, opts) => notes.push({message, ...opts}), journal, {stateDir});
  const args = {
    now: () => at(now),
    calendar,
    snapshot: daySnapshot(),
    holdings: [],
    broker: broker || new Market({news: [item(1)]}),
    limits,
    domains: ['sec.gov', 'reuters.com'],
    config: {notify: {paths: []}},
    stateDir,
    journal,
    alerts,
    killSwitchPaths: [path.join(stateDir, 'KILL_SWITCH'), path.join(stateDir, 'KILL_SWITCH_day')],
    ...over,
    deps: {
      engine,
      edgar: {cikFor: async () => null},
      dataSourceConfig: {secUserAgent: null},
      anthropicKey: 'sk-test-not-a-real-key',
      accountLock: {waitMs: 0},
      ...deps,
    },
  };
  const file = path.join(stateDir, 'plan.json');
  return {
    args,
    dir: stateDir,
    events,
    notes,
    engine,
    run: more => runDaySession({...args, ...more}),
    names: () => events.map(e => e.event),
    of: event => events.filter(e => e.event === event),
    planText: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    marks: () => JSON.parse(fs.readFileSync(path.join(stateDir, 'day-sessions.json'), 'utf8')),
  };
}

const held = (stateDir) => {
  own(stateDir);
  return {holdings: [HOLDING], snapshot: daySnapshot({positions: [POSITION]})};
};

test('a session: one call, and its plan is saved with the session\'s ids and validity', async () => {
  const s = setup();
  const res = await s.run();
  assert.deepEqual([res.status, res.session, res.accepted, res.rejected, res.costUsd], ['saved', '09:45', 1, 0, 0.2]);
  assert.equal(s.engine.calls.length, 1);
  const plan = loadPlan(s.dir);
  assert.equal(plan.reviewId, 'dy20261123-0945');
  assert.deepEqual(plan.entries.map(e => [e.id, e.symbol, e.horizon, e.entry.validUntil]), [
    ['dy20261123-0945-1', 'NVDA', 'same_day', '2026-11-23T16:00:00.000Z']]);
  assert.deepEqual(s.notes, [], 'a normal session does not alert');
  assert.deepEqual(s.marks().sessions['09:45'].outcome, 'saved');
  // The executor takes it.
  const quotes = {NVDA: {price: 179, timestamp: AT_946}};
  const snapshot = daySnapshot({quotes, assets: {NVDA: {fractionable: true}}});
  const {intents} = dayIntents({plan, snapshot, limits, openLots: [], calendar, now: at(plus(AT_946, 1))});
  assert.deepEqual(intents.map(i => [i.symbol, i.side, i.plan_entry_id]), [['NVDA', 'buy', 'dy20261123-0945-1']]);
});

test('entries end at the next session, or after 90 minutes', async () => {
  for(const [now, until] of [['2026-11-23T17:30:00.000Z', '2026-11-23T18:30:00.000Z'], ['2026-11-23T19:50:00.000Z', '2026-11-23T21:20:00.000Z'],
    ['2026-11-27T15:40:00.000Z', '2026-11-27T16:45:00.000Z']]) {
    const day = now.slice(0, 10);
    const broker = new Market({news: [item(1, {created_at: now})], lastDailyBar: day});
    const exit_plan = {stop_price: 175, target_price: 190, review_by: day};
    const s = setup({now, broker, engine: fakeEngine([buy('NVDA', {exit_plan})])});
    // eslint-disable-next-line no-await-in-loop
    await s.run({snapshot: daySnapshot({clock: {is_open: true, next_close: plus(now, 200)}})});
    assert.equal(loadPlan(s.dir).entries[0].entry.validUntil, until);
  }
});

test('the mark is on disk before the call; review.lock is held during it, the account lock is not', async () => {
  let seen = null;
  const s = setup({
    engine: fakeEngine(() => {
      seen = {
        mark: s.marks().sessions['09:45'].startedAt,
        account: fs.existsSync(path.join(s.dir, 'cycle.lock')),
        review: acquireReviewLock(s.dir, 'other').acquired,
      };
      return [buy('NVDA')];
    }),
  });
  await s.run();
  assert.deepEqual(seen, {mark: AT_946, account: false, review: false});
  assert.equal(acquireReviewLock(s.dir, 'other').acquired, true, 'released');
});

test('a session runs once a day, also when it failed; the next one runs', async () => {
  for(const answer of [[buy('NVDA')], {output: null, error: 'model refused'}]) {
    const s = setup({engine: fakeEngine(answer)});
    /* eslint-disable no-await-in-loop */
    await s.run();
    assert.deepEqual((await s.run({now: () => at(plus(AT_946, 5))})).status, 'none');
    assert.equal(s.engine.calls.length, 1);
    await s.run({now: () => at('2026-11-23T16:01:00.000Z')});
    assert.equal(s.engine.calls.length, 2);
    /* eslint-enable no-await-in-loop */
  }
});

test('a run between sessions does nothing; a missed session is skipped and journaled once', async () => {
  const s = setup({now: '2026-11-23T15:06:00.000Z'});
  assert.deepEqual((await s.run()).status, 'none');
  await s.run();
  assert.equal(s.engine.calls.length, 0);
  assert.deepEqual(s.of('day_session_skipped').map(e => [e.session, e.reason]), [['09:45', 'missed']]);
});

// ---------------------------------------------------------------- no call

const broken = {accountGuard: {ok: false, reasons: ['cash negative']}};
const halts = {
  'daily loss': {dailyHaltActive: true},
  'drawdown': {drawdownHaltActive: true},
  'sleeve unknown': {sleeve: {known: false, reasons: ['x'], cashUsd: null, equityUsd: null}},
  'account check': {buyHalts: ['account check: the swing agent\'s books could not be read']},
  'orders unknown': {ordersSubmittedToday: NaN},
  'no buys left': {ordersSubmittedToday: 50},
  'market closed': {clock: {is_open: false, next_close: '2026-11-23T21:00:00.000Z'}},
  'too late': {clock: {is_open: true, next_close: plus(AT_946, 30)}},
  'no snapshot fields': {clock: null},
};

test('no call with a kill switch on: the shared one or the day agent\'s; the session is still due when it is off', async () => {
  for(const name of ['KILL_SWITCH', 'KILL_SWITCH_day']) {
    const s = setup();
    const file = path.join(s.dir, name);
    fs.writeFileSync(file, '');
    /* eslint-disable no-await-in-loop */
    assert.deepEqual([(await s.run()).status, (await s.run()).reason], ['skipped', 'kill_switch']);
    assert.equal(s.of('day_session_skipped').length, 1, 'journaled once');
    assert.deepEqual([s.engine.calls.length, s.notes.length], [0, 0]);
    fs.rmSync(file);
    assert.equal((await s.run({now: () => at(plus(AT_946, 10))})).status, 'saved');
    /* eslint-enable no-await-in-loop */
  }
  assert.ok(getAgent('day').killSwitchPaths.some(p => p.endsWith('KILL_SWITCH_day')));
});

test('no call when the account guard is not ok, whatever is held', async () => {
  const s = setup();
  const res = await s.run({...held(s.dir), snapshot: daySnapshot({positions: [POSITION], ...broken})});
  assert.deepEqual([res.reason, s.engine.calls.length], ['account_guard', 0]);
  const none = await s.run({snapshot: daySnapshot({accountGuard: undefined})});
  assert.equal(none.reason, 'account_guard');
  assert.equal(s.of('day_session_skipped').length, 1);
});

test('no call when buys are halted and nothing is held; with something held there is one', async () => {
  for(const [name, over] of Object.entries(halts)) {
    const s = setup();
    /* eslint-disable no-await-in-loop */
    assert.equal((await s.run({snapshot: daySnapshot(over)})).reason, 'buys_halted', name);
    await s.run({snapshot: daySnapshot(over)});
    assert.deepEqual([s.engine.calls.length, s.of('day_session_skipped').length], [0, 1], name);
    const position = {...held(s.dir), snapshot: daySnapshot({...over, positions: [POSITION]})};
    const res = await s.run(position);
    assert.equal(s.engine.calls.length, 1, `${name}: ${res.reason}`);
    const [{buying}] = s.engine.calls;
    assert.deepEqual([buying.halted, buying.remainingBuysToday], [true, 0]);
    assert.ok(!/swing/.test(JSON.stringify(s.engine.calls[0])), 'why they are halted is not for Claude');
    /* eslint-enable no-await-in-loop */
  }
  const extra = setup();
  assert.equal((await extra.run({buyHalts: ['reconcile failed']})).reason, 'buys_halted');
});

test('no call without an Anthropic key, or a calendar for today; one alert and none', async () => {
  const s = setup({deps: {anthropicKey: null}});
  await s.run();
  assert.equal((await s.run()).reason, 'no_key');
  assert.deepEqual([s.engine.calls.length, s.of('day_session_skipped').length, s.notes.length], [0, 1, 1]);
  const c = setup({calendar: null});
  await c.run();
  assert.equal((await c.run()).reason, 'no_calendar');
  assert.deepEqual([c.engine.calls.length, c.of('day_session_skipped').length, c.notes.length], [0, 1, 0]);
});

test('the Keychain is not read unless a call would be made', async () => {
  let reads = 0;
  const deps = {
    anthropicKey: () => {
      reads += 1;
      return 'sk-test-not-a-real-key';
    },
  };
  const s = setup({deps});
  await s.run({snapshot: daySnapshot(broken)});
  await s.run({now: () => at('2026-11-23T14:00:00.000Z')});
  assert.equal(reads, 0);
  await s.run();
  assert.equal(reads, 1);
});

/**
 * @description What Claude's API answers, as the engine's fetch.
 * @param {Object[]} bodies Receives the requests.
 * @param {*} plan What the answer says.
 * @returns {Function} fetch
 */
const apiFetch = (bodies, plan) => async (url, init) => {
  bodies.push(JSON.parse(init.body));
  const server_tool_use = {web_search_requests: 2, web_fetch_requests: 0};
  const usage = {input_tokens: 20000, output_tokens: 4000, server_tool_use};
  const base = {id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_sequence: null};
  const events = [
    {type: 'message_start', message: {...base, content: [], stop_reason: null, usage}},
    {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}},
    {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: JSON.stringify(plan)}},
    {type: 'content_block_stop', index: 0},
    {type: 'message_delta', delta: {stop_reason: 'end_turn', stop_sequence: null}, usage},
    {type: 'message_stop'},
  ];
  const sse = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(sse, {status: 200, headers: {'content-type': 'text/event-stream'}});
};

test('the spend is the day agent\'s own file, and a call that would go over the cap is not made', async () => {
  const bodies = [];
  const clientOptions = {fetch: apiFetch(bodies, output([buy('NVDA')])), maxRetries: 0};
  const s = setup({engine: undefined, deps: {engine: undefined, clientOptions}});
  const res = await s.run();
  assert.equal(res.status, 'saved', JSON.stringify(s.events.slice(-3)));
  const usage = JSON.parse(fs.readFileSync(path.join(s.dir, `anthropic-usage-${etMonth()}.json`), 'utf8'));
  assert.deepEqual([usage.calls, usage.totalUsd], [1, 0.08 + 0.08 + 0.02]);
  assert.ok(Math.abs(res.costUsd - usage.totalUsd) < 1e-9);
  assert.equal(bodies[0].output_config.effort, 'medium');

  // Over the cap before anything is gathered: not even a data request, and it is alerted once a day.
  const worst = worstCaseCost('claude-opus-5-5', 0, 10000, {searches: 2, searchTokens: 8000});
  // On the month's last trading day, when its pace allows all of the cap.
  const last = '2026-11-30T14:46:00.000Z';
  const clock = {is_open: true, next_close: '2026-11-30T21:00:00.000Z'};
  const real = {engine: undefined, deps: {engine: undefined, clientOptions}};
  const lastDay = {...real, now: last, snapshot: daySnapshot({clock})};
  const over = {llm: {monthlySpendCapUsd: 300}};
  const poor = setup({...lastDay, config: over});
  new SpendTracker({monthlyCapUsd: 30, dir: poor.dir}).recordWorstCase(30 - worst);
  await poor.run();
  const again = await poor.run();
  assert.deepEqual([again.reason, bodies.length, poor.notes.length, poor.args.broker.asked.length], ['monthly_cap', 1, 1, 0]);
  assert.equal(poor.of('day_session_skipped').length, 1);
  assert.match(poor.notes[0].message, /cap/);
  // Over it only with the context: nothing is sent, and it does not count as a call.
  const close = setup({...lastDay, broker: new Market({news: [item(1)], lastDailyBar: '2026-11-30'})});
  let floor = 0;
  const canSpend = (usd) => {
    floor = usd;
    return {allowed: true};
  };
  new DecisionEngine({apiKey: 'sk-test', llmConfig: {model: 'claude-opus-5-5'}, spend: {canSpend}, domains: ['sec.gov']}).budgetFor('day', {});
  new SpendTracker({monthlyCapUsd: 30, dir: close.dir}).recordWorstCase(30 - floor - 0.001);
  const late = await close.run();
  assert.deepEqual([late.reason, bodies.length, close.marks().sessions['09:45'].outcome], ['monthly_cap', 1, 'skipped_cost']);
  assert.equal(close.notes.length, 1);
});

test('a cap that stops a continuation is a call that failed', async () => {
  const answer = {output: null, skipped: true, error: 'cap', meta: {model: 'claude-opus-5-5', costUsd: 0.3, requests: 1}};
  const s = setup({engine: fakeEngine(answer)});
  const res = await s.run();
  assert.deepEqual([res.status, res.costUsd, s.marks().sessions['09:45'].outcome], ['failed', 0.3, 'failed']);
});

test('an unreadable usage file, or a cap that is not a number, stops the calls', async () => {
  const bodies = [];
  const clientOptions = {fetch: apiFetch(bodies, output([])), maxRetries: 0};
  const s = setup({engine: undefined, deps: {engine: undefined, clientOptions}});
  fs.writeFileSync(path.join(s.dir, `anthropic-usage-${etMonth()}.json`), 'x');
  assert.equal((await s.run()).reason, 'monthly_cap');
  const bad = setup({engine: undefined, deps: {engine: undefined, clientOptions}, config: {llm: {monthlySpendCapUsd: 'lots'}}});
  assert.equal((await bad.run()).reason, 'monthly_cap');
  assert.equal(bodies.length, 0);
});

test('while another planning call of the day agent runs there is none; a live swing review does not matter', async () => {
  const s = setup();
  const lock = acquireReviewLock(s.dir, 'other');
  await s.run();
  assert.equal((await s.run()).reason, 'busy');
  assert.deepEqual([s.engine.calls.length, s.of('day_session_skipped').length], [0, 1]);
  lock.release();
  assert.equal((await s.run()).status, 'saved');
});

test('marks that cannot be read stop the calls, with an alert a day', async () => {
  for(const text of ['x', '[]', 'null', '{"date":"2026-11-23"}', '{"date":"2026-11-23","sessions":[]}', '{"date":"2026-11-23","sessions":{"09:45":5}}']) {
    const s = setup();
    fs.writeFileSync(path.join(s.dir, 'day-sessions.json'), text);
    /* eslint-disable no-await-in-loop */
    await s.run();
    assert.equal((await s.run()).reason, 'marks_unreadable', text);
    /* eslint-enable no-await-in-loop */
    assert.deepEqual([s.engine.calls.length, s.notes.length], [0, 1]);
  }
});

test('a mark that cannot be written: no call', async () => {
  const s = setup();
  fs.mkdirSync(path.join(s.dir, 'day-sessions.json'));
  const res = await s.run();
  assert.notEqual(res.status, 'saved');
  assert.equal(s.engine.calls.length, 0);
});

// ---------------------------------------------------------------- answers

/**
 * @description A state directory with a plan of an earlier session in it, holding MSFT.
 * @returns {Object} setup() arguments
 */
function planned() {
  const stateDir = tmp();
  own(stateDir);
  const entry = {
    id: 'dy20261120-1445-1',
    symbol: 'MSFT',
    action: 'hold',
    targetUsd: null,
    entry: null,
    exitPlan: {stopPrice: 390, targetPrice: 440, reviewBy: '2026-11-20'},
    thesis: 't',
    confidence: 0.7,
    sources: [],
    createdAt: '2026-11-20T19:46:00.000Z',
    origin: 'review',
    status: 'active',
    horizon: 'two_day',
  };
  const plan = {reviewId: 'dy20261120-1445', createdAt: '2026-11-20T19:46:00.000Z', entries: [entry], marketView: '', notes: '', researchNext: []};
  saveDayPlan(plan, stateDir, {heldSymbols: new Set()});
  return {stateDir, holdings: [HOLDING], snapshot: daySnapshot({positions: [POSITION]})};
}

test('a holding that Claude does not mention keeps its hold facts; a new plan replaces the rest', async () => {
  const s = setup({...planned(), engine: fakeEngine([buy('NVDA')])});
  assert.equal((await s.run()).status, 'saved');
  assert.deepEqual(loadPlan(s.dir).entries.map(e => [e.symbol, e.action, e.horizon, e.exitPlan.stopPrice]), [
    ['NVDA', 'buy', 'same_day', 175], ['MSFT', 'hold', 'two_day', 390]]);
});

test('an answer that is no plan keeps the old one, is journaled, counts as a call and alerts once a day', async () => {
  const answers = {
    'refused': {output: null, error: 'model refused'},
    'truncated': {output: null, error: 'response truncated at max_tokens'},
    'malformed': {output: {market_view: 5}},
    'a string': {output: 'x'},
    'thrown': () => {
      throw new Error('boom');
    },
    'nothing': () => undefined,
  };
  for(const [name, answer] of Object.entries(answers)) {
    const engine = fakeEngine(answer);
    const s = setup({...planned(), engine});
    const before = s.planText();
    /* eslint-disable no-await-in-loop */
    const res = await s.run();
    assert.deepEqual([res.status, res.session, s.planText()], ['failed', '09:45', before], name);
    assert.equal(s.marks().sessions['09:45'].outcome, 'failed', name);
    assert.equal(s.of('day_session_failed').length, 1, name);
    await s.run({now: () => at('2026-11-23T16:01:00.000Z')});
    assert.deepEqual([engine.calls.length, s.notes.length], [2, 1], `${name}: one alert a day`);
    /* eslint-enable no-await-in-loop */
    assert.match(s.notes[0].message, /planning session/);
  }
});

test('over the deadline: the call is aborted, the old plan stays and it counts', async () => {
  let aborted = false;
  const engine = fakeEngine((context, {signal}) => new Promise((resolve) => {
    signal.addEventListener('abort', () => {
      aborted = true;
      resolve({output: output([buy('NVDA')])});
    });
  }));
  const deadlines = {daySessionMs: 250, daySaveMs: 10, graceMs: 20, dayMinCallMs: 0};
  const s = setup({...planned(), engine, deps: {deadlines}});
  const before = s.planText();
  const res = await s.run();
  assert.deepEqual([res.status, aborted, s.planText()], ['failed', true, before]);
  assert.match(s.of('day_session_failed')[0].reason, /deadline/);
  assert.equal(s.marks().sessions['09:45'].outcome, 'failed');
  // One that never settles is left behind.
  const hung = setup({engine: fakeEngine(() => new Promise(() => {})), deps: {deadlines}});
  assert.equal((await hung.run()).status, 'failed');
});

test('an aborted call is charged at its worst case, as swing\'s are', async () => {
  const clientOptions = {
    maxRetries: 0,
    fetch: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})));
    }),
  };
  const deadlines = {daySessionMs: 400, daySaveMs: 10, graceMs: 100, dayMinCallMs: 0};
  const s = setup({engine: undefined, deps: {engine: undefined, clientOptions, deadlines}});
  const res = await s.run();
  assert.equal(res.status, 'failed');
  assert.ok(new SpendTracker({monthlyCapUsd: 30, dir: s.dir}).read().totalUsd > 0.3);
});

test('the plan is saved only over the one the call started from; marks made meanwhile are no reason', async () => {
  const change = {
    'a newer plan': plan => ({...plan, reviewId: 'other'}),
    'another time': plan => ({...plan, createdAt: '2026-11-23T14:45:30.000Z'}),
    'an entry gone': plan => ({...plan, entries: []}),
    'gone': () => null,
    'damaged': () => 'x',
  };
  for(const [name, fn] of Object.entries(change)) {
    const s = setup({
      ...planned(),
      engine: fakeEngine(() => {
        const file = path.join(s.dir, 'plan.json');
        const next = fn(JSON.parse(fs.readFileSync(file, 'utf8')));
        if(next === null) {
          fs.rmSync(file);
        } else {
          fs.writeFileSync(file, typeof next === 'string' ? next : JSON.stringify(next));
        }
        s.expected = s.planText();
        return [buy('NVDA')];
      }),
    });
    // eslint-disable-next-line no-await-in-loop
    const res = await s.run();
    assert.deepEqual([res.status, s.planText()], ['failed', s.expected], name);
    assert.match(res.reason, /plan changed/, name);
  }
  const marked = setup({
    ...planned(),
    engine: fakeEngine(() => {
      const file = path.join(marked.dir, 'plan.json');
      const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...plan, entries: plan.entries.map(e => ({...e, status: 'filled'}))}));
      return [buy('NVDA')];
    }),
  });
  assert.equal((await marked.run()).status, 'saved');
  assert.deepEqual(loadPlan(marked.dir).entries.map(e => e.symbol), ['NVDA', 'MSFT']);
  // A plan that could not be read when the call began, and has not changed, is replaced.
  const damaged = setup();
  fs.writeFileSync(path.join(damaged.dir, 'plan.json'), '{');
  assert.equal((await damaged.run()).status, 'saved');
  assert.equal(damaged.of('plan_unreadable').length, 1);
});

test('a symbol bought during the call is not bought again; one sold during it is not held', async () => {
  const s = setup({
    engine: fakeEngine(() => {
      own(s.dir, {symbol: 'NVDA', time: '2026-11-23T14:46:30Z', price: '179'});
      return [buy('NVDA'), buy('QQQ', {entry: {limit_price_max: 520, valid_until: MON}, exit_plan: {stop_price: 515, target_price: 530, review_by: MON}})];
    }),
  });
  const res = await s.run();
  assert.deepEqual([res.accepted, res.rejected], [1, 1]);
  assert.match(s.of('plan_rejected')[0].reasons.join(), /already held/);
  assert.deepEqual(loadPlan(s.dir).entries.map(e => e.symbol), ['QQQ']);
  const sold = setup({
    ...planned(),
    engine: fakeEngine(() => {
      const line = {v: 1, type: 'fill', fillId: 'g', orderId: 'q', clientOrderId: 'day-x-exit-0', agent: 'day', symbol: 'MSFT', side: 'sell'};
      appendFill(sold.dir, {...line, qty: '0.2', price: '420', time: '2026-11-23T14:46:30Z', planEntryId: null, kind: 'exit'});
      return [{...buy('MSFT'), action: 'exit'}];
    }),
  });
  assert.deepEqual([(await sold.run()).accepted, loadPlan(sold.dir).entries], [0, []]);
});

test('a symbol whose own entry changed during the call is not bought', async () => {
  const s = setup({
    engine: fakeEngine(() => {
      const file = path.join(s.dir, 'plan.json');
      const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...plan, entries: plan.entries.map(e => ({...e, status: 'filled'}))}));
      return [buy('NVDA')];
    }),
    now: '2026-11-23T16:01:00.000Z',
  });
  const first = setup({stateDir: s.dir});
  await first.run();
  const res = await s.run();
  assert.deepEqual([res.status, res.accepted, res.rejected], ['saved', 0, 1]);
  assert.match(s.of('plan_rejected')[0].reasons.join(), /changed during/);
});

test('a kill switch that appears during the call: nothing is saved', async () => {
  const s = setup({
    ...planned(),
    engine: fakeEngine(() => {
      fs.writeFileSync(path.join(s.dir, 'KILL_SWITCH_day'), '');
      return [buy('NVDA')];
    }),
  });
  const before = s.planText();
  assert.deepEqual([(await s.run()).reason, s.planText(), s.notes.length], ['kill_switch', before, 0]);
});

test('a kill switch that appears while the data is gathered: Claude is not asked', async () => {
  const broker = new Market();
  const s = setup({broker});
  broker.getMovers = async () => {
    fs.writeFileSync(path.join(s.dir, 'KILL_SWITCH'), '');
    return {gainers: [], losers: []};
  };
  const res = await s.run();
  assert.deepEqual([res.status, res.reason, s.engine.calls.length], ['skipped', 'kill_switch', 0]);
  assert.equal(s.marks().sessions['09:45'].outcome, 'skipped');
});

test('saving waits for the account lock, and gives up at the deadline', async () => {
  let lock;
  const s = setup({
    ...planned(),
    deps: {accountLock: {waitMs: 5}},
    engine: fakeEngine(() => {
      lock = acquireLock(path.join(s.dir, 'cycle.lock'), {label: 'swing monitor'});
      return [buy('NVDA')];
    }),
  });
  const before = s.planText();
  const res = await s.run();
  assert.deepEqual([res.status, s.planText(), s.notes.length], ['failed', before, 1]);
  assert.match(res.reason, /lock/);
  lock.release();
});

test('only what was offered in the session is bought: not other symbols, nor what is held', async () => {
  const broker = new Market({news: [item(1)]});
  let lookups = null;
  const read = broker.getAsset.bind(broker);
  broker.getAsset = async (symbol) => {
    assert.ok(lookups === null, 'nothing is looked up after the call');
    return read(symbol);
  };
  const engine = fakeEngine(() => {
    lookups = 0;
    return [buy('ZZZQ'), buy('NVDA'), buy('TSLA'), buy('MSFT')];
  });
  const s = setup({...planned(), broker, engine});
  const res = await s.run();
  assert.deepEqual([res.accepted, res.rejected], [1, 3]);
  assert.deepEqual(loadPlan(s.dir).entries.map(e => e.symbol), ['NVDA', 'MSFT']);
  const reasons = s.of('plan_rejected').map(e => e.reasons.join());
  assert.ok(reasons.every(r => /not among the candidates offered/.test(r)), reasons.join('\n'));
  // Without candidates nothing is.
  const hung = new Market({news: [item(1)]});
  hung.getMostActives = () => new Promise(() => {});
  const none = setup({...planned(), broker: hung, deps: {deadlines: {dayCandidatesMs: 50}}});
  assert.equal((await none.run()).accepted, 0);
});

test('ungrounded and adding actions are rejected on the way, with reasons in the journal', async () => {
  const s = setup({...planned(), engine: fakeEngine([buy('NVDA', {sources: [{type: 'id', value: 'news:99'}]}), buy('MSFT', {action: 'add'})])});
  await s.run();
  const reasons = s.of('plan_rejected').map(e => e.reasons.join());
  assert.match(reasons[0], /not in the provided context/);
  assert.match(reasons[1], /"add" is not allowed/);
  assert.deepEqual(loadPlan(s.dir).entries.map(e => [e.symbol, e.action]), [['MSFT', 'hold']]);
});

// ---------------------------------------------------------------- stub and dry runs

test('a dry run asks the stub and writes nothing', async () => {
  const s = setup({...planned(), engine: undefined, isDry: true, deps: {engine: undefined, anthropicKey: undefined}});
  const listing = () => fs.readdirSync(s.dir).sort().map(f => [f, fs.readFileSync(path.join(s.dir, f), 'utf8')]);
  const before = listing();
  const res = await s.run();
  assert.equal(res.status, 'dry_run', JSON.stringify(s.events.slice(-2)));
  assert.deepEqual(listing(), before);
  assert.ok(s.names().includes('plan_dry_run'));
  assert.ok(s.of('plan_rejected').length >= 2, 'the stub\'s bad ideas');
  assert.deepEqual(s.notes, []);
  // Failing ones do not alert either.
  const bad = setup({isDry: true, engine: fakeEngine({output: null, error: 'x'})});
  assert.equal((await bad.run()).status, 'failed');
  assert.deepEqual([bad.notes, fs.readdirSync(bad.dir)], [[], []]);
  const blocked = setup({isDry: true, snapshot: daySnapshot(broken)});
  await blocked.run();
  assert.deepEqual([blocked.of('day_session_skipped').length, fs.readdirSync(blocked.dir)], [1, []]);
});

test('stub output never becomes a paper plan', async () => {
  const s = setup({...planned(), engine: new StubDecisionEngine()});
  const before = s.planText();
  const res = await s.run();
  assert.deepEqual([res.status, res.reason, s.planText()], ['skipped', 'stub_engine', before]);
  const sneaky = setup({engine: fakeEngine({output: output([buy('NVDA')]), meta: {model: 'stub', costUsd: 0}})});
  assert.deepEqual([(await sneaky.run()).status, sneaky.planText()], ['failed', null]);
});

// ---------------------------------------------------------------- context

const shown = async (o) => {
  const s = setup(o);
  await s.run();
  const [context] = s.engine.calls;
  return {context, ...s};
};

test('what Claude is shown', async () => {
  const stateDir = tmp();
  own(stateDir);
  own(stateDir, {symbol: 'NVDA', time: '2026-11-23T14:40:00Z', price: '170', qty: '0.5'});
  const line = {v: 1, type: 'fill', orderId: 'q', clientOrderId: 'day-x-stop-0', agent: 'day', symbol: 'NVDA', side: 'sell'};
  appendFill(stateDir, {...line, fillId: 'g', qty: '0.5', price: '168', time: '2026-11-23T14:45:00Z', planEntryId: null, kind: 'stop'});
  const news = [item(1), item(2, {created_at: '2026-11-22T13:00:00Z'}), item(3, {symbols: ['MSFT', 'NVDA', 'OTHER']})];
  const edgar = {
    cikFor: async s => (s === 'MSFT' ? '1' : null),
    recentFilings: async () => [
      {id: 'edgar:1', form: '8-K', filedAt: MON, description: 'Other Events', url: 'https://www.sec.gov/x', items: ''},
      {id: 'edgar:0', form: '8-K', filedAt: '2026-11-20', description: 'Old', url: 'https://www.sec.gov/y', items: ''}],
  };
  const snapshot = daySnapshot({positions: [POSITION]});
  const args = {stateDir, holdings: [HOLDING], snapshot, broker: new Market({news})};
  const {context} = await shown({...args, deps: {edgar}});
  assert.deepEqual([context.kind, context.today, context.session, context.closesAt], ['day_session', MON, '09:45', '2026-11-23T21:00:00.000Z']);
  assert.deepEqual(context.sleeve, {
    sleeveKnown: true,
    sleeveEquityUsd: 994,
    sleeveCashAvailableUsd: 900,
    sleeveStartingCapitalUsd: 1000,
  });
  assert.deepEqual(context.holdings, [{
    symbol: 'MSFT',
    qty: 0.2,
    avgEntryPrice: 400,
    currentPrice: 420,
    marketValue: 84,
    unrealizedPlPct: 5,
    unrealizedPlUsd: 4,
    boughtAt: '2026-11-20T15:00:00Z',
    horizon: 'two_day',
    sellBy: '2026-11-24T20:30:00.000Z',
    stop: 380,
    target: 450,
  }]);
  assert.deepEqual(context.tradesToday, {
    buys: [{symbol: 'NVDA', at: '2026-11-23T14:40:00Z', qty: 0.5, price: 170}],
    sales: [{symbol: 'NVDA', boughtAt: '2026-11-23T14:40:00Z', soldAt: '2026-11-23T14:45:00Z', qty: 0.5, buyPrice: 170, sellPrice: 168, pnlUsd: -1, kind: 'stop'}],
    realizedPnlUsd: -1,
    dayPnlUsd: -6,
  });
  assert.deepEqual(context.buying, {halted: false, remainingBuysToday: 47, remainingPositions: 24, cashUsd: 900});
  assert.deepEqual(context.limits, {
    maxPositionUsd: 100,
    minOrderNotionalUsd: 20,
    maxOpenPositions: 25,
    minConfidenceForBuy: 0.6,
    rebuyCooldownMinutes: 30,
  });
  const nvda = context.candidates.find(c => c.symbol === 'NVDA');
  assert.deepEqual(Object.keys(nvda), ['symbol', 'name', 'held', 'eligible', 'features', 'intraday']);
  assert.deepEqual(Object.keys(nvda.intraday), ['gapPct', 'dayChangePct', 'relVolume', 'trend30mPct', 'range10dPct'], 'no nulls');
  assert.equal(context.candidates.find(c => c.symbol === 'MSFT').held, true);
  assert.deepEqual(context.news.map(n => [n.id, n.symbols]), [['news:3', ['MSFT', 'NVDA']], ['news:1', ['NVDA']]], 'today\'s, a holding\'s first');
  assert.deepEqual(context.filings, [{id: 'edgar:1', symbol: 'MSFT', form: '8-K', description: 'Other Events'}]);
  assert.deepEqual([context.newsUnknown, context.filingsUnknown], [[], []]);
  assert.deepEqual(context.sourceIds, ['news:3', 'news:1', 'edgar:1'], 'nothing else can be cited');
});

test('news and filings that could not be read are said to be unknown, and cost their own time only', async () => {
  const symbols = c => c.candidates.map(x => x.symbol).sort();
  const failed = (await shown({broker: new Market({newsFail: true}), deps: {edgar: undefined}})).context;
  assert.deepEqual([[...failed.newsUnknown].sort(), failed.news], [symbols(failed), []]);
  assert.deepEqual([...failed.filingsUnknown].sort(), symbols(failed), 'no SEC contact set');
  const started = Date.now();
  const deps = {deadlines: {dayNewsMs: 60}};
  const hung = (await shown({broker: new Market({newsHang: true}), deps})).context;
  assert.deepEqual([...hung.newsUnknown].sort(), symbols(hung));
  assert.ok(Date.now() - started < 3000);
  // Some read, some not.
  const edgar = {
    cikFor: async (s) => {
      if(s === 'NVDA') {
        throw new Error('sec down');
      }
      return s === 'SPY' ? new Promise(() => {}) : null;
    },
  };
  const some = (await shown({deps: {...deps, edgar}})).context;
  assert.deepEqual([...some.filingsUnknown].sort(), ['NVDA', 'SPY']);
  // A full answer of today's news may have left some out: symbols without any are unknown.
  const many = Array.from({length: 60}, (_, i) => item(i, {symbols: ['NVDA']}));
  const full = (await shown({broker: new Market({news: many})})).context;
  assert.ok(full.newsUnknown.includes('AAPL') && !full.newsUnknown.includes('NVDA'));
  assert.equal(full.news.length, 2);
});

test('candidates that take too long: the session goes on with what is held', async () => {
  const broker = new Market({news: [item(1)]});
  broker.getMostActives = () => new Promise(() => {});
  const s = setup({...planned(), broker, deps: {deadlines: {dayCandidatesMs: 50}}, engine: fakeEngine([])});
  assert.equal((await s.run()).status, 'saved');
  const [context] = s.engine.calls;
  assert.deepEqual([context.candidates, context.holdings.length, context.candidatesUnknown], [[], 1, true]);
});

test('an EDGAR that has no contact is not used, and neither is it offline', async () => {
  const s = setup({deps: {edgar: undefined}});
  await s.run();
  assert.equal(s.of('edgar_skipped').length, 1);
  const off = setup({isOffline: true});
  await off.run();
  assert.match(off.of('edgar_skipped')[0].reason, /offline/);
});

/**
 * @description A random number in a range, from a seeded generator (mulberry32).
 * @param {number} seed Seed.
 * @returns {Function} () => number in [0, 1)
 */
function random(seed) {
  let a = seed;
  return () => {
    a = Math.imul((a + 0x6D2B79F5) | 0, 1); // eslint-disable-line no-bitwise
    let t = Math.imul(a ^ (a >>> 15), 1 | a); // eslint-disable-line no-bitwise
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); // eslint-disable-line no-bitwise
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; // eslint-disable-line no-bitwise
  };
}

test('property: whatever swing, the owner and the account have, Claude is shown the same', async () => {
  const reference = (await shown(planned())).context;
  for(let seed = 1; seed <= 40; seed += 1) {
    const next = random(seed);
    const n = () => Number((7e6 + (next() * 1e6)).toFixed(4)); // marks numbers that are nowhere else
    const symbol = `SW${String.fromCharCode(65 + Math.floor(next() * 26))}X`;
    const swing = {
      id: `swing-order-${seed}`,
      client_order_id: `swg-c${seed}-entry-0`,
      symbol,
      side: next() < 0.5 ? 'buy' : 'sell',
      qty: String(n()),
      limit_price: String(n()),
      status: 'new',
    };
    const owner = {...swing, id: `owner-${seed}`, client_order_id: `manual-${seed}`};
    const over = {
      positions: [{...POSITION, symbol, qty: String(n()), market_value: String(n())}, POSITION],
      account: {equity: String(n()), cash: String(n()), buying_power: String(n()), last_equity: String(n()), account_number: `PA${seed}`},
      settledCashUsd: next() < 0.5 ? n() : Number((next() * 100).toFixed(2)), // often less than the sleeve's cash
      cashDetail: {cash: n(), unsettledSales: n()},
      allOpenOrders: [swing, owner],
      openOrders: [swing, owner],
      orderStates: {[swing.id]: {status: 'new', filledQty: n()}},
      disputed: {[symbol]: 'extra'},
      buyBlocks: {[symbol]: `swing ${n()}`},
      buySymbolsThisWeek: [symbol],
      symbolsBoughtToday: [symbol],
      boughtTodayQty: {[symbol]: String(n())},
      lossCooldownUntil: {[symbol]: '2026-12-24'},
      lossFillTimes: {[symbol]: AT_946},
      dayPnlUnknown: `swing ${n()}`,
      quotes: {[symbol]: {price: n(), timestamp: AT_946}},
      snapshots: {[symbol]: {latestTrade: {p: n()}}},
      accountGuard: {ok: true, reasons: [], warnings: [`swing ${n()}`]},
    };
    const swingDir = tmp();
    fs.writeFileSync(path.join(swingDir, 'plan.json'), JSON.stringify({reviewId: 'swing', entries: [{symbol}]}));
    // eslint-disable-next-line no-await-in-loop
    const {context} = await shown({...planned(), snapshot: daySnapshot(over)});
    const text = JSON.stringify(context);
    assert.deepEqual(context, reference, `seed ${seed}`);
    assert.ok(!text.includes(symbol) && !/swg-|swing|owner|manual|account_number|PA\d/i.test(text.replace(/"dataNote":"[^"]*"/, '')), `seed ${seed}`);
    assert.ok(!/\b7\d{6}\.?\d*/.test(text.replace(/"avgDollarVolume20d":[\d.e+]+/g, '')), `seed ${seed}`);
  }
});

test('contextFor takes the day agent\'s snapshot and limits only', () => {
  const args = {
    now: at(AT_946),
    session: {id: '09:45', at: at('2026-11-23T14:45:00Z')},
    calendar,
    holdings: [],
    lines: [],
    candidates: [],
    news: {},
    newsUnknown: [],
    filings: {},
    filingsUnknown: [],
    limits,
  };
  assert.equal(contextFor({...args, snapshot: daySnapshot()}).holdings.length, 0);
  assert.throws(() => contextFor({...args, snapshot: daySnapshot({agentId: 'swing'})}), /day agent/);
  assert.throws(() => contextFor({...args, snapshot: daySnapshot(), limits: {...limits}}));
  // A holding without a record is due the same day; one that was shortened is due at once.
  const of = (h) => {
    const snapshot = daySnapshot({positions: [POSITION]});
    const [row] = contextFor({...args, snapshot, holdings: [{...HOLDING, ...h}]}).holdings;
    return [row.horizon, row.sellBy];
  };
  assert.deepEqual(of({horizon: null}), ['same_day', '2026-11-20T20:30:00.000Z']);
  assert.deepEqual(of({horizon: 'same_day', shortenedAt: '2026-11-23T14:46:00Z'}), ['same_day', '2026-11-23T14:46:00.000Z']);
  // Unpriced and unknown: null, never 0.
  const unpriced = {...POSITION, current_price: null, market_value: null, unrealized_plpc: null};
  const snapshot = daySnapshot({positions: [unpriced], dayPnlUsd: NaN});
  const context = contextFor({...args, snapshot, holdings: [HOLDING]});
  const [{marketValue, unrealizedPlUsd}] = context.holdings;
  assert.deepEqual([marketValue, unrealizedPlUsd, context.tradesToday.dayPnlUsd], [null, null, null]);
});

test('nothing but market data is read, and nothing is ever submitted or cancelled', async () => {
  const s = setup({...planned(), engine: fakeEngine([buy('NVDA'), {...buy('MSFT'), action: 'exit', horizon: null}])});
  assert.equal((await s.run()).status, 'saved'); // the Market throws on anything else
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'day-session.js'), 'utf8');
  assert.ok(!/submitOrder|cancelOrder|approveCancel|evaluate\(|patchAccount/.test(source));
});

// ---------------------------------------------------------------- fix round 1

test('a late answer is not saved: past the deadline, on another day, or when the next session has begun', async () => {
  const cases = {
    'past the deadline': [AT_946, plus(AT_946, 4 + (11 / 60))],
    'the next day': [AT_946, '2026-11-24T14:46:00.000Z'],
    'much later': [AT_946, '2026-11-23T16:00:00.000Z'],
  };
  for(const [name, [start, end]] of Object.entries(cases)) {
    let clock = start;
    const s = setup({
      ...planned(),
      engine: fakeEngine(() => {
        clock = end;
        return [buy('NVDA')];
      }),
    });
    const before = s.planText();
    // eslint-disable-next-line no-await-in-loop
    const res = await s.run({now: () => at(clock)});
    assert.deepEqual([res.status, s.planText(), res.costUsd], ['failed', before, 0.2], name);
    assert.match(res.reason, /too late/, name);
    assert.equal(s.of('day_session_failed').length, 1, name);
    assert.equal(s.marks().sessions['09:45'].outcome, 'failed', name);
  }
  // The same while waiting for the lock: the last look is under it.
  let clock = AT_946;
  const s = setup({
    ...planned(),
    deps: {
      accountLock: {
        waitMs: 5000,
        sleep: async () => {
          clock = plus(AT_946, 10);
          lock.release(); // eslint-disable-line no-use-before-define
        },
      },
    },
    engine: fakeEngine(() => {
      lock = acquireLock(path.join(s.dir, 'cycle.lock'), {label: 'x'}); // eslint-disable-line no-use-before-define
      return [buy('NVDA')];
    }),
  });
  let lock;
  const res = await s.run({now: () => at(clock)});
  assert.match(res.reason, /too late/);
});

test('when the next session has begun, whatever the deadline says', async () => {
  let clock = '2026-11-23T16:00:00.000Z';
  const s = setup({
    deps: {deadlines: {daySessionMs: 3 * 3600e3}},
    engine: fakeEngine(() => {
      clock = '2026-11-23T17:15:00.000Z';
      return [buy('NVDA')];
    }),
  });
  assert.match((await s.run({now: () => at(clock)})).reason, /too late/);
  // After the day's last session there is no next one: another date is enough.
  let evening = '2026-11-23T19:46:00.000Z';
  const last = setup({
    deps: {deadlines: {daySessionMs: 24 * 3600e3}},
    engine: fakeEngine(() => {
      evening = '2026-11-24T13:00:00.000Z';
      return [buy('NVDA')];
    }),
  });
  assert.match((await last.run({now: () => at(evening)})).reason, /too late/);
});

test('an entry\'s time is when the answer arrived, not when it was saved', async () => {
  let clock = AT_946;
  let lock;
  const s = setup({
    deps: {
      accountLock: {
        waitMs: 5000,
        sleep: async () => {
          clock = plus(AT_946, 1);
          lock.release();
        },
      },
    },
    engine: fakeEngine(() => {
      clock = plus(AT_946, 0.5);
      lock = acquireLock(path.join(s.dir, 'cycle.lock'), {label: 'x'});
      return [buy('NVDA')];
    }),
  });
  assert.equal((await s.run({now: () => at(clock)})).status, 'saved');
  assert.equal(loadPlan(s.dir).entries[0].createdAt, plus(AT_946, 0.5));
});

test('a buy more than 3% above the candidate\'s last price is rejected', async () => {
  const entry = {limit_price_max: 186, valid_until: MON};
  const s = setup({engine: fakeEngine([buy('NVDA', {entry})])}); // 180
  assert.equal((await s.run()).accepted, 0);
  assert.match(s.of('plan_rejected')[0].reasons.join(), /3% above/);
});

test('cash is the sleeve\'s alone, whatever the account has settled', async () => {
  for(const settledCashUsd of [0, 12.34, NaN, 50000]) {
    // eslint-disable-next-line no-await-in-loop
    const {context} = await shown({snapshot: daySnapshot({settledCashUsd})});
    assert.deepEqual([context.buying.cashUsd, context.sleeve.sleeveCashAvailableUsd], [900, 900]);
  }
  const sleeve = {known: false, reasons: ['account check: ABC short'], cashUsd: null, equityUsd: null};
  const stateDir = tmp();
  own(stateDir);
  const snapshot = daySnapshot({sleeve, positions: [POSITION]});
  const {context} = await shown({stateDir, holdings: [HOLDING], snapshot});
  const unknown = {sleeveKnown: false, sleeveEquityUsd: null, sleeveCashAvailableUsd: 0};
  assert.deepEqual(context.sleeve, {...unknown, sleeveStartingCapitalUsd: 1000});
});

test('an adjustment is not a trade', () => {
  const line = {v: 1, agent: 'day', symbol: 'MSFT', qty: '1', price: '400'};
  const fill = {type: 'fill', orderId: 'o', clientOrderId: 'c', planEntryId: null, kind: 'entry'};
  const lines = [
    {...line, ...fill, fillId: 'f1', side: 'buy', time: '2026-11-23T14:40:00Z'},
    {...line, type: 'adjustment', id: 'a1', side: 'buy', time: '2026-11-23T14:41:00Z', reason: 'r'},
    {...line, type: 'adjustment', id: 'a2', side: 'sell', price: '1', time: '2026-11-23T14:42:00Z', reason: 'r'},
    {...line, ...fill, fillId: 'f2', side: 'sell', price: '410', time: '2026-11-23T14:43:00Z', kind: 'target'},
  ];
  const context = contextFor({
    now: at(AT_946),
    session: {id: '09:45'},
    calendar,
    snapshot: daySnapshot(),
    holdings: [],
    lines,
    candidates: [],
    news: {},
    newsUnknown: [],
    filings: {},
    filingsUnknown: [],
    limits,
  });
  const {buys, sales, realizedPnlUsd} = context.tradesToday;
  assert.deepEqual([buys.length, sales.map(x => x.pnlUsd), realizedPnlUsd], [1, [10], 10]);
});

test('dust is not a holding: halted with nothing but dust there is no call', async () => {
  const over = {
    dailyHaltActive: true,
    quotes: {MSFT: {price: 420, timestamp: AT_946}},
    snapshots: {MSFT: {prevDailyBar: {c: 418}}},
  };
  const snapshotOf = qty => daySnapshot({...over, positions: [{...POSITION, qty, qty_available: qty}]});
  const dusty = qty => ({holdings: [{...HOLDING, qty}], snapshot: snapshotOf(qty)});
  const of = async (args) => {
    const s = setup();
    own(s.dir);
    const res = await s.run(args);
    return [res.reason, s.engine.calls.length];
  };
  assert.deepEqual(await of(dusty('0.0024')), ['buys_halted', 0]); // $1.008
  assert.equal((await of(dusty('0.2')))[1], 1);
  const unpriced = dusty('0.0024');
  unpriced.snapshot.quotes = {};
  assert.equal((await of(unpriced))[1], 1, 'not known to be dust');
});

test('stale buys do not take the place of others', async () => {
  const symbols = Array.from({length: 12}, (_, i) => `SY${String.fromCharCode(65 + i)}`);
  const stateDir = tmp();
  const broker = new Market({news: [item(1)]});
  Object.assign(broker.state.prices, Object.fromEntries(symbols.map(x => [x, 180])));
  broker.getMostActives = async () => ({most_actives: symbols.map(symbol => ({symbol}))});
  const first = setup({stateDir, broker, engine: fakeEngine(symbols.slice(0, 2).map(x => buy(x)))});
  await first.run();
  const s = setup({
    stateDir,
    broker,
    now: '2026-11-23T16:01:00.000Z',
    engine: fakeEngine(() => {
      const file = path.join(stateDir, 'plan.json');
      const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...plan, entries: plan.entries.map(e => ({...e, status: 'filled'}))}));
      return symbols.map(x => buy(x));
    }),
  });
  assert.equal((await s.run()).accepted, 10);
});

test('at most 25 unheld candidates, in order, and all held ones; features at 2 decimals, without nulls', async () => {
  const prices = Object.fromEntries(Array.from({length: 60}, (_, i) => [`C${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`, 50 + i]));
  const broker = new Market({news: []});
  Object.assign(broker.state.prices, prices);
  const symbols = Object.keys(prices);
  broker.getMostActives = async () => ({most_actives: symbols.map(symbol => ({symbol}))});
  broker.getMovers = async () => ({gainers: [], losers: []});
  const {context} = await shown({...planned(), broker, engine: fakeEngine([])});
  assert.deepEqual(context.candidates.map(c => c.symbol), ['MSFT', ...symbols.slice(0, 25)]);
  const numbers = context.candidates.flatMap(c => [...Object.values(c.features), ...Object.values(c.intraday)]);
  assert.ok(numbers.every(v => typeof v === 'number' && Math.abs((v * 100) - Math.round(v * 100)) < 1e-4));
  const few = (await shown({broker, engine: fakeEngine([]), config: {universe: {maxUnheldCandidates: 3}}})).context;
  assert.equal(few.candidates.length, 3);
});

test('news: 2 per symbol and 20 in all, held symbols\' first, a headline and 140 characters; what is cut is unknown', () => {
  const base = {
    now: at(AT_946),
    session: {id: '09:45'},
    calendar,
    snapshot: daySnapshot({positions: [POSITION]}),
    holdings: [HOLDING],
    lines: [],
    candidates: [],
    newsUnknown: ['ZZZ'],
    filings: {},
    filingsUnknown: [],
    limits,
  };
  const row = (id, createdAt) => ({id: `news:${id}`, headline: 'h', summary: 'One sentence. Another one.', createdAt, source: null});
  const news = {MSFT: [1, 2, 3].map(i => row(`m${i}`, '2026-11-23T11:00:00Z'))};
  for(let i = 0; i < 30; i += 1) {
    news[`S${String.fromCharCode(65 + (i % 26), 65 + Math.floor(i / 26))}`] = [row(i, '2026-11-23T13:00:00Z')];
  }
  const context = contextFor({...base, news});
  assert.equal(context.news.length, 20);
  assert.deepEqual(context.news.slice(0, 2).map(n => n.id), ['news:m1', 'news:m2']);
  assert.ok(context.news.every(n => n.summary === 'One sentence. Another one.'));
  assert.equal(context.newsUnknown.length, 1 + 12);
  assert.ok(context.newsUnknown.includes('ZZZ') && !context.newsUnknown.includes('MSFT'));
  const summaryOf = summary => contextFor({...base, news: {MSFT: [{...row(1, '2026-11-23T11:00:00Z'), summary}]}}).news[0].summary;
  assert.equal(summaryOf('x'.repeat(400)), 'x'.repeat(140));
  // Not at the first period: a company's name has one, too.
  assert.equal(summaryOf('Apple Inc. beats estimates. Shares rise.'), 'Apple Inc. beats estimates. Shares rise.');
  const cut = summaryOf(`${'x'.repeat(139)}\u{1F600} more`);
  assert.ok(cut.length <= 140 && cut.isWellFormed(), 'half a character is no character');
  assert.equal(contextFor({...base, news, caps: {newsPerSymbol: 1, maxNewsItems: 3}}).news.length, 3);
});

test('nothing held and nothing that may be bought: no call, and it counts as none; with something held there is one', async () => {
  class Dull extends Market {
    /** @inheritdoc */
    async getAsset(symbol) {
      return {...await super.getAsset(symbol), tradable: false};
    }
  }
  const market = () => new Dull({news: [item(1)]});
  const none = setup({broker: market()});
  const res = await none.run();
  assert.deepEqual([res.status, res.reason, none.engine.calls.length], ['skipped', 'nothing_to_decide', 0]);
  assert.deepEqual([none.notes, none.planText(), none.args.broker.asked], [[], null, []], 'no news is read, and nobody is told');
  assert.equal(none.of('day_session_skipped').length, 1);
  const {outcome} = none.marks().sessions['09:45'];
  assert.deepEqual([(await none.run()).reason, none.engine.calls.length], ['done', 0], 'the data is not gathered again');
  const four = Object.fromEntries(['1', '2', '3', '4'].map(id => [id, {startedAt: AT_946, outcome: 'failed'}]));
  const marks = {date: MON, sessions: {...four, 5: {startedAt: AT_946, outcome}}};
  assert.equal(due(AT_946, marks).reason, 'due', 'it was no call');
  // Candidates that cannot be read can not be bought either.
  const hung = new Market();
  hung.getDailyBars = () => new Promise(() => {});
  const unread = setup({broker: hung, deps: {deadlines: {dayCandidatesMs: 20}}});
  assert.equal((await unread.run()).reason, 'nothing_to_decide');
  // A candidate that is held is not bought; what is held is worth a call.
  const holding = setup({...held(tmp()), broker: market()});
  const own2 = setup({...held(holding.dir), stateDir: holding.dir, broker: market()});
  assert.equal((await own2.run()).status, 'saved');
  assert.equal(own2.engine.calls.length, 1);
  assert.equal((await setup().run()).status, 'saved', 'one that may be bought');
});

test('under a minute left for the call: none is made, it counts as none and nobody is told', async () => {
  const of = daySessionMs => setup({deps: {deadlines: {daySessionMs, daySaveMs: 20e3, graceMs: 5e3}}});
  const late = of(84e3);
  const res = await late.run();
  assert.deepEqual([res.status, res.reason, late.engine.calls.length, late.notes], ['skipped', 'no_time', 0, []]);
  assert.equal(late.of('day_session_skipped').length, 1);
  assert.equal(due(AT_946, {date: MON, sessions: {1: {outcome: late.marks().sessions['09:45'].outcome}}}, {maxCalls: 1}).reason, 'due');
  assert.equal((await of(90e3).run()).status, 'saved');
});

test('pacing: month-to-date is at most the cap\'s share of the trading days so far; else skipped, journaled only', async () => {
  assert.equal(pacedUsd({capUsd: 30, today: MON, calendar: rowsFor('2026-10-20', '2026-12-04')}), 30 * (16 / 20));
  assert.equal(pacedUsd({capUsd: 30, today: '2026-11-02', calendar: rowsFor('2026-10-20', '2026-12-04')}), 30 / 20);
  assert.equal(pacedUsd({capUsd: 30, today: '2026-11-30', calendar: rowsFor('2026-10-20', '2026-12-04')}), 30);
  for(const cal of [null, [], rowsFor('2026-11-10', '2026-12-04'), rowsFor('2026-10-20', '2026-11-27')]) {
    assert.equal(pacedUsd({capUsd: 30, today: MON, calendar: cal}), 30 * (23 / 30), 'calendar days');
  }
  const spent = async (usd) => {
    const s = setup();
    // The month of the session.
    fs.writeFileSync(path.join(s.dir, 'anthropic-usage-2026-11.json'), JSON.stringify({month: '2026-11', totalUsd: usd, calls: 1}));
    const first = await s.run();
    return {s, first, second: await s.run()};
  };
  const ok = await spent(24);
  assert.equal(ok.first.status, 'saved');
  const over = await spent(24.01);
  assert.deepEqual([over.first.reason, over.second.reason], ['pacing', 'pacing']);
  assert.deepEqual([over.s.engine.calls.length, over.s.of('day_session_skipped').length, over.s.notes.length], [0, 1, 0]);
  assert.match(over.s.of('day_session_skipped')[0].error, /pace/);
  assert.equal(over.s.args.broker.asked.length, 0);
});

test('the journal has each session\'s duration and token usage', async () => {
  const usage = {input_tokens: 9, output_tokens: 8};
  const s = setup({engine: fakeEngine({output: output([buy('NVDA')]), meta: {model: 'm', costUsd: 0.1, usage}})});
  await s.run();
  const [e] = s.of('llm_decision');
  assert.deepEqual([e.usage, e.session], [usage, '09:45']);
  assert.ok(Number.isFinite(e.callMs) && Number.isFinite(e.sessionMs) && e.sessionMs >= e.callMs);
});
