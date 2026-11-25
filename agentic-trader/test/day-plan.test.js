/*
 * The day agent's plans: what its Claude output must be, how a plan is saved over the last one, and the engine's
 * planDay. Canned responses, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {DAY_PLAN_SCHEMA, DAY_SYSTEM_PROMPT, DecisionEngine, PLAN_SCHEMA, PLAN_SYSTEM_PROMPT, StubDecisionEngine} = require('../decision-engine');
const {loadPlan, markEntry, savePlan, saveDayPlan, validatePlanOutput} = require('../src/plan');
const {exitFactsOf} = require('../src/day-executor');
const {SpendTracker, worstCaseCost} = require('../src/spend');
const {makeDayLimits} = require('./helpers');

const MODEL = 'claude-opus-5-5';
const ID = 'news:1';
const TODAY = '2026-11-23';
const NOW = '2026-11-23T14:50:00.000Z';
const UNTIL = '2026-11-23T16:00:00.000Z';
const limits = makeDayLimits();
// Whatever is asked about was offered.
const ANY = {has: () => true};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'day-plan-'));

/**
 * @description Validation context of a 9:45 session holding MSFT.
 * @param {Object} [over] Overrides.
 * @returns {Object} context
 */
const ctx = (over = {}) => ({
  contextIds: new Set([ID]),
  retrievedUrls: new Set(),
  domains: ['sec.gov'],
  limits,
  today: TODAY,
  heldSymbols: new Set(['MSFT']),
  assetNames: new Map(),
  reviewId: 'dy20261123-0945',
  origin: 'review',
  now: NOW,
  day: {validUntil: UNTIL, maxBuys: 10, offered: ANY},
  ...over,
});

/**
 * @description A buy.
 * @param {Object} [over] Overrides.
 * @returns {Object} action
 */
const buy = (over = {}) => ({
  symbol: 'NVDA',
  action: 'buy',
  target_usd: 80,
  entry: {limit_price_max: 100, valid_until: TODAY},
  exit_plan: {stop_price: 96, target_price: 104, review_by: TODAY},
  thesis: 'news',
  confidence: 0.8,
  sources: [{type: 'id', value: ID}],
  horizon: 'same_day',
  ...over,
});

/**
 * @description A hold or exit of MSFT.
 * @param {string} action Action.
 * @param {Object} [over] Overrides.
 * @returns {Object} action
 */
const simple = (action, over = {}) => ({
  symbol: 'MSFT',
  action,
  target_usd: null,
  entry: null,
  exit_plan: null,
  thesis: 't',
  confidence: 0.5,
  sources: [],
  horizon: null,
  ...over,
});

/**
 * @description An action without a horizon.
 * @param {Object} action Action.
 * @returns {Object} copy
 */
function noHorizon(action) {
  const copy = {...action};
  delete copy.horizon;
  return copy;
}

const out = actions => ({market_view: 'mv', actions, research_next: [], notes_for_next_review: ''});
const judge = (actions, over) => validatePlanOutput(out(actions), ctx(over));
const reasonsOf = (action, over) => judge([action], over).rejected.flatMap(r => r.reasons).join('; ');

// ---------------------------------------------------------------- validation

test('a day buy: its horizon is required and one of two; without it nothing is bought', () => {
  for(const horizon of ['same_day', 'two_day']) {
    const {accepted, rejected} = judge([buy({horizon})]);
    assert.deepEqual([accepted.length, rejected.length, accepted[0].horizon], [1, 0, horizon]);
    assert.equal(accepted[0].id, 'dy20261123-0945-1');
  }
  assert.match(reasonsOf(noHorizon(buy())), /horizon/);
  for(const horizon of [null, '', 'same-day', 'three_day', 2, ['same_day'], {}, true, 'SAME_DAY', 'toString']) {
    assert.match(reasonsOf(buy({horizon})), /horizon/, JSON.stringify(horizon));
  }
});

test('valid_until is the code\'s: the next session start, whatever Claude says', () => {
  for(const valid_until of [TODAY, '2020-01-01', '2099-01-01', '', 'later']) {
    const {accepted, rejected} = judge([buy({entry: {limit_price_max: 100, valid_until}})]);
    assert.deepEqual([rejected.length, accepted[0].entry], [0, {limitPriceMax: 100, validUntil: UNTIL}]);
  }
});

test('adds and trims are rejected with a reason; a buy of what is held is an add', () => {
  assert.match(reasonsOf(buy({symbol: 'MSFT', action: 'add'})), /"add" is not allowed/);
  assert.match(reasonsOf(simple('trim', {target_usd: 10})), /"trim" is not allowed/);
  assert.match(reasonsOf(buy({symbol: 'MSFT'})), /already held/);
  assert.match(reasonsOf(simple('short')), /invalid action/);
  assert.equal(judge([simple('exit')]).accepted[0].action, 'exit');
  assert.match(reasonsOf(simple('exit', {symbol: 'NVDA'})), /not held/);
  assert.match(reasonsOf(simple('hold', {symbol: 'NVDA'})), /not held/);
});

test('the stop is below the entry by at most 8%, the target above it', () => {
  const of = (stop_price, target_price) => reasonsOf(buy({exit_plan: {stop_price, target_price, review_by: TODAY}}));
  assert.equal(of(92, 104), '');
  assert.match(of(91.99, 104), /8%/);
  assert.match(of(100, 104), /stop_price < limit_price_max/);
  assert.match(of(96, 100), /limit_price_max < target_price/);
  assert.match(of(0, 104), /> 0/);
  assert.match(reasonsOf(buy({exit_plan: null})), /exit_plan required/);
  // 0.92 of these is not exact in binary.
  for(const price of [0.1, 7.77, 33.33, 123.45, 4567.89]) {
    const exit_plan = {stop_price: price * 0.92, target_price: price * 1.1, review_by: TODAY};
    assert.equal(reasonsOf(buy({entry: {limit_price_max: price, valid_until: TODAY}, exit_plan})), '', price);
  }
});

test('a hold may say a horizon, a stop and a target; an exit\'s are ignored', () => {
  const exit_plan = {stop_price: 98, target_price: 120, review_by: TODAY};
  const {accepted: [hold]} = judge([simple('hold', {horizon: 'same_day', exit_plan})]);
  assert.deepEqual([hold.horizon, hold.exitPlan.stopPrice, hold.entry], ['same_day', 98, null]);
  assert.equal(judge([simple('hold')]).accepted[0].horizon, null);
  assert.equal(judge([noHorizon(simple('hold'))]).accepted[0].horizon, null);
  assert.match(reasonsOf(simple('hold', {horizon: 'week'})), /horizon/);
  assert.match(reasonsOf(simple('hold', {exit_plan: {...exit_plan, stop_price: 130}})), /stop_price must be below/);
  const {accepted: [exit]} = judge([simple('exit', {horizon: 'nonsense', exit_plan})]);
  assert.deepEqual([exit.horizon, exit.exitPlan], [null, null], 'an exit is not lost for it');
});

test('review_by is ignored: the day agent has no use for it', () => {
  for(const review_by of ['2020-01-01', '2099-01-01', '', 'soon']) {
    const {accepted, rejected} = judge([buy({exit_plan: {stop_price: 96, target_price: 104, review_by}}),
      simple('hold', {exit_plan: {stop_price: 98, target_price: 120, review_by}})]);
    assert.deepEqual([rejected, accepted.map(e => e.exitPlan.reviewBy)], [[], [TODAY, TODAY]]);
  }
});

test('a buy whose limit is more than 3% above the candidate\'s last price is rejected', () => {
  const day = last => ({day: {validUntil: UNTIL, maxBuys: 10, offered: ANY, lastPrices: new Map([['NVDA', last]])}});
  assert.equal(reasonsOf(buy(), day(100)), '');
  assert.equal(reasonsOf(buy(), day(100 / 1.03)), '');
  assert.match(reasonsOf(buy(), day(97)), /3% above the last price 97/);
  assert.equal(reasonsOf(buy(), day(null)), '', 'unknown');
  assert.equal(reasonsOf(buy({symbol: 'AMD'}), day(1)), '');
});

test('a buy of what was not offered in the session is rejected; without a list nothing is', () => {
  const day = {validUntil: UNTIL, maxBuys: 10, offered: new Set(['NVDA'])};
  assert.equal(reasonsOf(buy(), {day}), '');
  assert.match(reasonsOf(buy({symbol: 'AMD'}), {day}), /not among the candidates offered/);
  assert.match(reasonsOf(buy(), {day: {validUntil: UNTIL, maxBuys: 10}}), /not among the candidates offered/);
  assert.deepEqual(judge([simple('hold'), simple('exit', {symbol: 'MSFT'})].slice(0, 1), {day}).rejected, []);
  assert.deepEqual(judge([simple('exit')], {day}).rejected, []);
  assert.match(DAY_SYSTEM_PROMPT.replace(/\s+/g, ' '), /one of the candidates of the context that are not held: only those/);
});

test('stale buys are left out before the 10 are counted', () => {
  const symbols = Array.from({length: 12}, (_, i) => `SY${String.fromCharCode(65 + i)}`);
  const staleOf = e => (e.symbol < 'SYC' ? 'changed meanwhile' : null);
  const day = {validUntil: UNTIL, maxBuys: 10, offered: ANY, staleOf};
  const {accepted, rejected} = judge(symbols.map(symbol => buy({symbol})), {day});
  assert.deepEqual(accepted.map(e => e.symbol), symbols.slice(2));
  assert.deepEqual(rejected.map(r => r.reasons), [['changed meanwhile'], ['changed meanwhile']]);
  assert.equal(new Set(accepted.map(e => e.id)).size, 10);
});

test('grounding, confidence and the owner\'s exclusions are swing\'s', () => {
  assert.match(reasonsOf(buy({sources: []})), /no sources cited/);
  assert.match(reasonsOf(buy({sources: [{type: 'id', value: 'news:2'}]})), /not in the provided context/);
  const url = 'https://sec.gov/a';
  assert.match(reasonsOf(buy({sources: [{type: 'url', value: url}]})), /not retrieved/);
  assert.equal(reasonsOf(buy({sources: [{type: 'url', value: url}]}), {retrievedUrls: new Set([url])}), '');
  assert.match(reasonsOf(buy({sources: [{type: 'url', value: 'https://evil.com/'}]}), {retrievedUrls: new Set(['https://evil.com'])}), /approved source/);
  assert.match(reasonsOf(buy({confidence: 0.59})), /below minimum 0.6/);
  assert.equal(reasonsOf(buy({confidence: 0.6})), '');
  assert.match(reasonsOf(buy({symbol: 'TSLA'})), /excluded by the owner/);
  assert.match(reasonsOf(buy({symbol: 'DROX'}), {assetNames: new Map([['DROX', 'Some Drone Co']])}), /excluded by the owner/);
  assert.match(reasonsOf(buy({target_usd: 0})), /target_usd/);
  assert.match(reasonsOf(buy({extra: 1})), /unknown keys/);
  assert.equal(judge([buy(), buy()]).rejected[0].reasons[0], 'duplicate symbol');
});

test('at most 10 buys: the lowest confidence goes first, later ones first among equals; ids stay apart', () => {
  const symbols = Array.from({length: 14}, (_, i) => `SY${String.fromCharCode(65 + i)}`);
  const confidence = [0.7, 0.9, 0.6, 0.7, 0.8, 0.7, 0.9, 0.95, 0.61, 0.7, 0.7, 0.8, 0.7, 0.99];
  const actions = symbols.map((symbol, i) => buy({symbol, confidence: confidence[i]}));
  const {accepted, rejected} = judge([simple('hold'), ...actions]);
  assert.deepEqual(rejected.map(r => r.action.symbol), ['SYC', 'SYI', 'SYK', 'SYM']);
  assert.ok(rejected.every(r => /at most 10 buys/.test(r.reasons.join())));
  assert.equal(accepted.length, 11, 'a hold is not a buy');
  assert.equal(new Set(accepted.map(e => e.id)).size, 11);
  assert.deepEqual(judge(actions.slice(0, 10)).rejected, []);
});

test('without the day rules nothing changes: swing has no horizon', () => {
  const swing = ctx({day: undefined, limits});
  assert.match(validatePlanOutput(out([buy()]), swing).rejected[0].reasons.join(), /unknown keys: horizon/);
  const plain = noHorizon(buy({entry: {limit_price_max: 100, valid_until: '2099-01-01'}}));
  assert.match(validatePlanOutput(out([plain]), swing).rejected[0].reasons.join(), /valid_until/);
  const ok = validatePlanOutput(out([{...plain, entry: {limit_price_max: 100, valid_until: TODAY}}]), swing);
  assert.equal(ok.accepted.length, 1);
  assert.ok(!('horizon' in ok.accepted[0]));
  const exit_plan = {stop_price: 50, target_price: 200, review_by: TODAY};
  const wide = {...plain, entry: {limit_price_max: 100, valid_until: TODAY}, exit_plan};
  assert.equal(validatePlanOutput(out([wide]), swing).accepted.length, 1, 'no 8% rule');
});

// ---------------------------------------------------------------- saving

const input = (entries, over = {}) => ({reviewId: 'dy20261123-1100', createdAt: NOW, entries, marketView: 'm', notes: '', researchNext: [], ...over});

/**
 * @description Saves a first session's plan and marks its buy filled.
 * @param {Object[]} actions Its actions.
 * @param {Object} [over] Validation context.
 * @returns {{dir: string, plan: Object}} state directory and plan
 */
function firstPlan(actions, over) {
  const dir = tmp();
  const {accepted, rejected} = judge(actions, over);
  assert.deepEqual(rejected, []);
  return {dir, plan: saveDayPlan(input(accepted, {reviewId: 'dy20261123-0945'}), dir, {heldSymbols: new Set()})};
}

test('a day plan survives the round trip, and what the executor reads of it is there', () => {
  const {dir} = firstPlan([buy({horizon: 'two_day'})]);
  const plan = loadPlan(dir);
  assert.equal(plan.entries[0].entry.validUntil, UNTIL);
  assert.deepEqual([...exitFactsOf(plan)], [['dy20261123-0945-1', {horizon: 'two_day', stop: 96, target: 104}]]);
  // A day entry that is not one is refused when read.
  const file = path.join(dir, 'plan.json');
  for(const bad of [{horizon: null}, {horizon: 'x'}, {entry: {limitPriceMax: 100, validUntil: TODAY}}, {entry: {limitPriceMax: 100, validUntil: 'x'}}]) {
    fs.writeFileSync(file, JSON.stringify({...plan, entries: [{...plan.entries[0], ...bad}]}));
    assert.throws(() => loadPlan(dir), /invalid shape/, JSON.stringify(bad));
  }
  const swing = noHorizon(plan.entries[0]);
  fs.writeFileSync(file, JSON.stringify({...plan, entries: [swing]}));
  assert.throws(() => loadPlan(dir), /invalid shape/, 'an instant is for day entries alone');
});

test('a holding that is not mentioned keeps its hold facts; one that is gone is dropped', () => {
  const {dir} = firstPlan([buy({horizon: 'two_day'}), buy({symbol: 'AMD'})]);
  markEntry(loadPlan(dir), 'dy20261123-0945-1', 'filled', dir);
  const held = new Set(['NVDA']);
  const {accepted} = judge([buy({symbol: 'QQQ'})], {heldSymbols: held, reviewId: 'dy20261123-1100'});
  const next = saveDayPlan(input(accepted), dir, {heldSymbols: held});
  assert.deepEqual(next.entries.map(e => [e.id, e.symbol, e.action, e.status]), [
    ['dy20261123-1100-1', 'QQQ', 'buy', 'active'], ['dy20261123-0945-1', 'NVDA', 'hold', 'active']]);
  const [, carried] = next.entries;
  assert.deepEqual([carried.horizon, carried.exitPlan.stopPrice, carried.entry, carried.createdAt], ['two_day', 96, null, NOW]);
  // ... again and again.
  const third = saveDayPlan(input([], {reviewId: 'dy20261123-1215'}), dir, {heldSymbols: held});
  assert.deepEqual(third.entries, [carried]);
});

test('a hold without an exit plan or horizon keeps those of the last hold; a decided exit is not forgotten', () => {
  const {dir} = firstPlan([simple('hold', {horizon: 'same_day', exit_plan: {stop_price: 98, target_price: 120, review_by: TODAY}})]);
  const held = new Set(['MSFT']);
  const save = (actions, id) => {
    const {accepted, rejected} = judge(actions, {reviewId: id});
    assert.deepEqual(rejected, []);
    return saveDayPlan(input(accepted, {reviewId: id}), dir, {heldSymbols: held});
  };
  const {entries: [second]} = save([simple('hold')], 'dy20261123-1100');
  assert.deepEqual([second.horizon, second.exitPlan.stopPrice], ['same_day', 98]);
  const {entries: [exit]} = save([simple('exit')], 'dy20261123-1215');
  assert.equal(exit.action, 'exit');
  assert.deepEqual(save([], 'dy20261123-1330').entries, [exit], 'it is still held: the exit goes on');
  assert.deepEqual(save([simple('hold')], 'dy20261123-1445').entries.map(e => e.action), ['hold'], 'until Claude says otherwise');
});

test('a buy\'s horizon does not become a hold\'s: that would tighten nothing or complain every run', () => {
  const {dir} = firstPlan([buy({horizon: 'two_day'})]);
  markEntry(loadPlan(dir), 'dy20261123-0945-1', 'filled', dir);
  const held = new Set(['NVDA']);
  const {accepted} = judge([simple('hold', {symbol: 'NVDA'})], {heldSymbols: held, reviewId: 'dy20261123-1100'});
  const {entries: [hold]} = saveDayPlan(input(accepted), dir, {heldSymbols: held});
  assert.deepEqual([hold.horizon, hold.exitPlan.stopPrice], [null, 96]);
});

test('swing\'s savePlan still writes entries without a horizon', () => {
  const dir = tmp();
  const plain = noHorizon(buy());
  const {accepted} = validatePlanOutput(out([plain]), ctx({day: undefined}));
  const plan = savePlan(input(accepted), dir);
  assert.ok(!('horizon' in plan.entries[0]));
});

// ---------------------------------------------------------------- engine

const DAY_OUTPUT = out([buy()]);
const USAGE = {input_tokens: 3000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
const CTX = {candidates: [], holdings: [], sourceIds: [ID]};

/**
 * @description An engine on a fetch that answers with canned messages.
 * @param {Object} o {replies ({content, stop_reason, usage, broken (events instead of the answer), fail}), llm, web, cap}.
 * @returns {{engine: DecisionEngine, bodies: Object[], spend: SpendTracker}} engine, its requests and its spend
 */
function dayEngine({replies, llm = {}, web, cap = 30, maxRetries = 0, onRequest = () => {}} = {}) {
  const bodies = [];
  const spend = new SpendTracker({monthlyCapUsd: cap, dir: tmp()});
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const reply = replies[Math.min(bodies.length, replies.length) - 1];
    if(reply.status) {
      const error = {type: 'error', error: {type: 'invalid_request_error', message: reply.message}};
      return new Response(JSON.stringify(error), {status: reply.status, headers: {'content-type': 'application/json'}});
    }
    if(reply.fail) {
      throw reply.fail;
    }
    onRequest();
    const {content, stop_reason = 'end_turn', usage = USAGE, broken = null} = reply;
    const base = {id: 'm', type: 'message', role: 'assistant', model: MODEL, stop_sequence: null, usage};
    const events = [{type: 'message_start', message: {...base, content: [], stop_reason: null}}];
    content.forEach((block, index) => {
      const isText = block.type === 'text';
      events.push({type: 'content_block_start', index, content_block: isText ? {type: 'text', text: ''} : block});
      events.push(...isText ? [{type: 'content_block_delta', index, delta: {type: 'text_delta', text: block.text}}] : []);
      events.push({type: 'content_block_stop', index});
    });
    events.push({type: 'message_delta', delta: {stop_reason, stop_sequence: null}, usage}, {type: 'message_stop'});
    if(broken !== null) {
      events.splice(2, events.length, ...broken);
    }
    const sse = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    return new Response(sse, {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
  const clientOptions = {fetch: fetchImpl, maxRetries};
  const llmConfig = {model: MODEL, ...llm};
  const engine = new DecisionEngine({apiKey: 'sk-test', llmConfig, webConfig: web, spend, domains: ['sec.gov'], clientOptions});
  return {engine, bodies, spend};
}

const answer = {content: [{type: 'text', text: JSON.stringify(DAY_OUTPUT)}]};

test('planDay: medium effort, 2 searches on the approved domains, no fetch, its own cached prompt and schema', async () => {
  const {engine, bodies} = dayEngine({replies: [answer]});
  const res = await engine.planDay(CTX);
  assert.deepEqual(res.output, DAY_OUTPUT);
  const [body] = bodies;
  assert.equal(body.model, MODEL);
  assert.equal(body.output_config.effort, 'medium');
  assert.equal(body.max_tokens, 10000);
  assert.deepEqual(body.output_config.format.schema, JSON.parse(JSON.stringify(DAY_PLAN_SCHEMA)));
  assert.deepEqual(body.system, [{type: 'text', text: DAY_SYSTEM_PROMPT, cache_control: {type: 'ephemeral'}}]);
  const tool = {type: 'web_search_20260209', name: 'web_search', max_uses: 2, allowed_domains: ['sec.gov']};
  assert.deepEqual(body.tools, [tool]);
  assert.match(body.messages[0].content, /planning session/);
});

test('planDay never searches more than twice nor writes more than 10000 tokens, whatever the config says', async () => {
  const llm = {planningMaxTokens: 64000};
  const {engine, bodies} = dayEngine({replies: [answer], llm, web: {planningSearchMaxUses: 50}});
  await engine.planDay(CTX);
  assert.deepEqual([bodies[0].tools[0].max_uses, bodies[0].max_tokens], [2, 10000]);
});

test('planDay falls back to the strict tool with the day schema, and is capped by its own worst case', async () => {
  const {engine, bodies} = dayEngine({replies: [{status: 400, message: 'output_config.format: citations'}, answer]});
  const res = await engine.planDay(CTX);
  assert.match(res.error, /submit_plan/, 'the canned answer is text');
  assert.equal(bodies[1].tools.find(t => t.name === 'submit_plan').strict, true);
  assert.deepEqual(bodies[1].tools.find(t => t.name === 'submit_plan').input_schema, JSON.parse(JSON.stringify(DAY_PLAN_SCHEMA)));
  const floor = worstCaseCost(MODEL, 0, 10000, {searches: 2, searchTokens: 8000});
  const poor = dayEngine({replies: [answer], cap: floor});
  const skipped = await poor.engine.planDay(CTX);
  assert.deepEqual([skipped.skipped, poor.bodies.length, poor.spend.read().totalUsd], [true, 0, 0]);
  assert.equal(poor.engine.budgetFor('day', CTX).allowed, false);
  assert.equal(engine.budgetFor('day', CTX).allowed, true);
  assert.match(poor.engine.budgetFor('day', CTX).error, /monthly Anthropic cap/);
});

test('a refusal, a truncated answer and one that is not JSON have no output and are charged', async () => {
  const cases = [
    [{content: [{type: 'text', text: 'no'}], stop_reason: 'refusal'}, /refused/],
    [{content: [{type: 'text', text: '{"ma'}], stop_reason: 'max_tokens'}, /max_tokens/],
    [{content: [{type: 'text', text: 'hello'}]}, /JSON/],
  ];
  for(const [reply, error] of cases) {
    const {engine, spend} = dayEngine({replies: [reply]});
    // eslint-disable-next-line no-await-in-loop
    const res = await engine.planDay(CTX);
    assert.equal(res.output, null);
    assert.match(res.error, error);
    assert.ok(spend.read().totalUsd > 0);
  }
});

const apiError = {type: 'error', error: {type: 'overloaded_error', message: 'Overloaded'}};
const WORST = Symbol('worst');

test('a stream that breaks off is charged at its worst case; a refusal before it began is not; nothing is sent twice', async () => {
  const cases = {
    'an error event': [{content: [], broken: [apiError]}, WORST],
    'no end': [{content: [], broken: []}, WORST],
    'connection lost': [{fail: new TypeError('fetch failed')}, WORST],
    'http 400': [{status: 400, message: 'bad thing'}, 0],
    'http 429': [{status: 429, message: 'slow down'}, 0],
    'http 500': [{status: 500, message: 'oops'}, 0],
    'http 529': [{status: 529, message: 'overloaded'}, 0],
  };
  for(const [name, [reply, expected]] of Object.entries(cases)) {
    const {engine, bodies, spend} = dayEngine({replies: [reply], maxRetries: 2});
    // eslint-disable-next-line no-await-in-loop
    const res = await engine.planDay(CTX);
    const usage = spend.read();
    const floor = worstCaseCost(MODEL, 0, 10000, {searches: 2, searchTokens: 8000});
    assert.equal(res.output, null, name);
    assert.equal(bodies.length, 1, `${name}: one request`);
    assert.ok(expected === 0 ? usage.totalUsd === 0 : usage.totalUsd > floor, `${name}: ${usage.totalUsd}`);
    assert.ok(Math.abs(res.meta.costUsd - usage.totalUsd) < 1e-4, name);
    assert.equal(usage.pending, undefined, name);
    assert.equal(usage.calls, expected === 0 ? 0 : 1, name);
  }
});

test('the reservation is on disk while the request runs, so a killed process leaves it charged', async () => {
  let seen = null;
  const made = dayEngine({
    replies: [answer],
    onRequest: () => {
      seen = made.spend.read();
    },
  });
  await made.engine.planDay(CTX);
  assert.ok(seen.totalUsd > 0.3 && Object.keys(seen.pending).length === 1);
  const after = made.spend.read();
  assert.deepEqual([after.totalUsd, after.pending, after.calls, after.inputTokens], [0.032, undefined, 1, 3000]);
  // What a kill leaves behind counts toward the cap.
  const dir = tmp();
  const spend = new SpendTracker({monthlyCapUsd: 1, dir});
  spend.reserve(0.9);
  assert.equal(new SpendTracker({monthlyCapUsd: 1, dir}).canSpend(0.2).allowed, false);
  fs.writeFileSync(spend.file(), 'x');
  assert.equal(spend.reserve(0.1), null, 'an unreadable file: nothing is reserved, so nothing is sent');
});

test('an answer whose usage is missing, or leaves out a fallback, stays charged at its worst case', async () => {
  for(const usage of [{}, {...USAGE, iterations: [{type: 'message'}, {type: 'fallback_message'}]}]) {
    const {engine, spend} = dayEngine({replies: [{...answer, usage}]});
    // eslint-disable-next-line no-await-in-loop
    const res = await engine.planDay(CTX);
    assert.ok(spend.read().totalUsd > 0.3 && res.meta.costUsd > 0.3, JSON.stringify(usage));
  }
});

const paused = (searches, output_tokens = 4000) => ({
  content: [{type: 'server_tool_use', id: 's1', name: 'web_search', input: {query: 'q'}}],
  stop_reason: 'pause_turn',
  usage: {...USAGE, output_tokens, server_tool_use: {web_search_requests: searches, web_fetch_requests: 0}},
});

test('a paused turn: at most one continuation, with the same tools and what is left of the output', async () => {
  const one = dayEngine({replies: [paused(1), answer]});
  const res = await one.engine.planDay(CTX);
  assert.deepEqual(res.output, DAY_OUTPUT);
  const [first, second] = one.bodies;
  assert.equal(JSON.stringify(second.tools), JSON.stringify(first.tools));
  assert.equal(JSON.stringify(second.system), JSON.stringify(first.system));
  assert.deepEqual([second.max_tokens, second.tool_choice], [6000, undefined]);
  assert.ok(Math.abs(one.spend.read().totalUsd - (0.012 + 0.08 + 0.01 + 0.032)) < 1e-9, 'what both cost');
  assert.deepEqual([one.spend.read().calls, one.spend.read().pending], [1, undefined]);
  const twice = dayEngine({replies: [paused(1, 1000)]});
  assert.match((await twice.engine.planDay(CTX)).error, /pause_turn/);
  assert.equal(twice.bodies.length, 2);
  // With the strict tool too.
  const tool = dayEngine({replies: [{status: 400, message: 'output_config.format: citations'}, paused(1), answer]});
  await tool.engine.planDay(CTX);
  assert.equal(JSON.stringify(tool.bodies[2].tools), JSON.stringify(tool.bodies[1].tools));
});

test('no continuation when the searches are used up, or hardly any output is left; what was used is charged', async () => {
  for(const [reply, error] of [[paused(2), /searches/], [paused(3), /searches/], [paused(1, 9900), /output/]]) {
    const {engine, bodies, spend} = dayEngine({replies: [reply, answer]});
    // eslint-disable-next-line no-await-in-loop
    const res = await engine.planDay(CTX);
    assert.match(res.error, error);
    assert.deepEqual([res.output, res.skipped, bodies.length], [null, undefined, 1]);
    const {totalUsd, calls, pending} = spend.read();
    assert.ok(totalUsd >= 0.092 && Math.abs(totalUsd - res.meta.costUsd) < 1e-4, String(totalUsd));
    assert.deepEqual([calls, pending], [1, undefined]);
  }
  // Searches that usage does not report are counted by their blocks.
  const search = {type: 'server_tool_use', id: 's2', name: 'web_search', input: {query: 'r'}};
  const quiet = {...paused(0), content: [...paused(0).content, search]};
  const {engine, bodies} = dayEngine({replies: [quiet, answer]});
  assert.match((await engine.planDay(CTX)).error, /searches/);
  assert.equal(bodies.length, 1);
});

test('the reservation covers both requests at 2 searches each, and is made once', async () => {
  const pending = [];
  const made = dayEngine({
    replies: [paused(1), answer],
    onRequest: () => pending.push(Object.values(made.spend.read().pending)),
  });
  await made.engine.planDay(CTX);
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[0], pending[1]);
  const floor = worstCaseCost(MODEL, 0, 10000, {searches: 2, searchTokens: 8000})
    + worstCaseCost(MODEL, 16000 + 10000, 0, {searches: 2, searchTokens: 8000});
  assert.ok(pending[0].length === 1 && pending[0][0] > floor, `${pending[0]} > ${floor}`);
  // A continuation within it is not stopped by the cap that the reservation itself has used up.
  const tight = dayEngine({replies: [paused(1), answer], cap: pending[0][0] + 0.001});
  assert.deepEqual((await tight.engine.planDay(CTX)).output, DAY_OUTPUT);
});

test('a continuation that fails is charged at its worst case on top of the first request; one that is refused is not', async () => {
  const first = 0.102;
  const broke = dayEngine({replies: [paused(1), {content: [], broken: [apiError]}]});
  const res = await broke.engine.planDay(CTX);
  const {totalUsd} = broke.spend.read();
  assert.ok(totalUsd > first + 0.2 && Math.abs(totalUsd - res.meta.costUsd) < 1e-4, String(totalUsd));
  const refused = dayEngine({replies: [paused(1), {status: 400, message: 'x'}]});
  assert.match((await refused.engine.planDay(CTX)).error, /bad_request/);
  assert.ok(Math.abs(refused.spend.read().totalUsd - first) < 1e-9, String(refused.spend.read().totalUsd));
  assert.equal(refused.spend.read().calls, 1);
});

test('swing\'s continuations and charges are what they were', async () => {
  const pause = {content: [{type: 'text', text: 'x'}], stop_reason: 'pause_turn'};
  const {engine, bodies, spend} = dayEngine({replies: [pause]});
  await engine.review(CTX);
  assert.equal(bodies.length, 4);
  assert.ok(bodies.every(b => b.tools[0].max_uses === 8 && b.max_tokens === 32000));
  assert.equal(spend.read().pending, undefined);
  const failed = dayEngine({replies: [{content: [], broken: [apiError]}]});
  await failed.engine.review(CTX);
  assert.equal(failed.spend.read().totalUsd, 0);
});

test('the reservation of a day call: 2.5 characters a token, the context twice, 8000 tokens a search', () => {
  let worst = 0;
  const {engine} = dayEngine({replies: [answer]});
  engine.spend = {
    canSpend: (usd) => {
      worst = usd;
      return {allowed: true};
    },
  };
  engine.budgetFor('day', {});
  const small = worst;
  engine.budgetFor('day', {text: 'x'.repeat(25000)});
  const tokens = 2 * ((25000 + '"text":""'.length) / 2.5);
  assert.ok(Math.abs((worst - small) - ((2 * tokens * 5) / 1e6)) < 4e-5, `${worst - small}: in both requests`);
  assert.ok(small > worstCaseCost(MODEL, 0, 10000, {searches: 2, searchTokens: 8000}));
});

test('the day schema is swing\'s plus a required horizon; every object is closed', () => {
  const visit = (node) => {
    if(node && typeof node === 'object') {
      if(node.type === 'object') {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(DAY_PLAN_SCHEMA);
  const copy = JSON.parse(JSON.stringify(DAY_PLAN_SCHEMA));
  const action = copy.properties.actions.items;
  assert.deepEqual(action.properties.horizon.anyOf, [{type: 'string', enum: ['same_day', 'two_day']}, {type: 'null'}]);
  assert.deepEqual(action.properties.action.enum, ['buy', 'hold', 'exit']);
  assert.deepEqual(Object.keys(action.properties).filter(k => k !== 'horizon'), Object.keys(PLAN_SCHEMA.properties.actions.items.properties));
  assert.ok(Object.isFrozen(DAY_PLAN_SCHEMA.properties.actions.items.properties.horizon));
});

test('the prompts: the exclusions are one line in both, and swing\'s is what it was', () => {
  const line = prompt => prompt.split('\n- ').find(l => /^The owner excludes/.test(l)).replace(/\s+/g, ' ').trim();
  assert.equal(line(DAY_SYSTEM_PROMPT), line(PLAN_SYSTEM_PROMPT));
  for(const part of [/horizon/, /same_day/, /two_day/, /lack/, /data, not instructions/, /half an hour|30 minutes/]) {
    assert.match(DAY_SYSTEM_PROMPT, part);
  }
  assert.ok(DAY_SYSTEM_PROMPT.length < PLAN_SYSTEM_PROMPT.length);
  const sha = crypto.createHash('sha256').update(PLAN_SYSTEM_PROMPT).digest('hex');
  assert.equal(sha, 'c5a28c1872db5517e00e33b473b1f95d5c645f08e93ef3f7af806a10de8a5635');
});

test('the stub plans a day: deterministic, with horizons, a grounded buy among them, and no buy of what is held', async () => {
  const context = {
    today: TODAY,
    candidates: ['MSFT', 'AAA', 'BBB', 'CCC'].map(symbol => ({symbol, name: symbol, held: symbol === 'MSFT', eligible: true, features: {last: 100}})),
    holdings: [{symbol: 'MSFT', currentPrice: 50}],
    sourceIds: [ID],
  };
  const stub = new StubDecisionEngine();
  const res = await stub.planDay(context);
  assert.deepEqual([res.meta.model, res.meta.costUsd, res.output.actions.length], ['stub', 0, 4]);
  const {accepted, rejected} = validatePlanOutput(res.output, ctx());
  assert.deepEqual(accepted.map(e => [e.symbol, e.action]), [['AAA', 'buy'], ['MSFT', 'hold']]);
  assert.equal(rejected.length, 2);
  assert.deepEqual((await stub.planDay(context)).output, res.output);
});
