const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {DecisionEngine, StubDecisionEngine, PLAN_SCHEMA, PLAN_SYSTEM_PROMPT} = require('../decision-engine');
const {SpendTracker, costOf, worstCaseCost, WEB_SEARCH_USD_PER_REQUEST} = require('../src/spend');
const {loadSources} = require('../src/sources');

const MODEL = 'claude-opus-5-5';
const {domains} = loadSources();

const PLAN = Object.freeze({
  market_view: 'flat',
  actions: [{
    symbol: 'AAPL',
    action: 'buy',
    target_usd: 1000,
    entry: {limit_price_max: 201, valid_until: '2026-11-26'},
    exit_plan: {stop_price: 184, target_price: 230, review_by: '2026-12-03'},
    thesis: 'x',
    confidence: 0.7,
    sources: [{type: 'id', value: 'edgar:1'}],
  }],
  research_next: [],
  notes_for_next_review: '',
});

/**
 * @description Encodes a complete Messages API response as the SSE event stream the API sends when streaming.
 * @param {Object} msg
 * @returns {string}
 */
function toSse(msg) {
  const events = [];
  const usage = msg.usage || {};
  events.push({
    type: 'message_start',
    message: {...msg, content: [], stop_reason: null, usage: {...usage, output_tokens: 1}},
  });
  msg.content.forEach((block, index) => {
    if(block.type === 'text') {
      events.push({type: 'content_block_start', index, content_block: {type: 'text', text: ''}});
      events.push({type: 'content_block_delta', index, delta: {type: 'text_delta', text: block.text}});
    } else if(block.type === 'tool_use') {
      events.push({type: 'content_block_start', index, content_block: {...block, input: {}}});
      const delta = {type: 'input_json_delta', partial_json: JSON.stringify(block.input)};
      events.push({type: 'content_block_delta', index, delta});
    } else {
      events.push({type: 'content_block_start', index, content_block: block});
    }
    events.push({type: 'content_block_stop', index});
  });
  events.push({type: 'message_delta', delta: {stop_reason: msg.stop_reason, stop_sequence: null}, usage});
  events.push({type: 'message_stop'});
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

/**
 * @description Fake fetch that replays canned replies in order (the last one repeats) and records each request.
 * A reply {status: 400, message} is returned as an API error; anything else is a message (SSE when streamed).
 * @param {Object[]} replies
 * @param {Object[]} seen
 * @returns {Function}
 */
function fakeFetch(replies, seen) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({url: String(url), body, beta: new Headers(init.headers).get('anthropic-beta')});
    const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
    if(reply.status) {
      const err = {type: 'error', error: {type: 'invalid_request_error', message: reply.message}};
      return new Response(JSON.stringify(err), {status: reply.status, headers: {'content-type': 'application/json'}});
    }
    if(body.stream) {
      return new Response(toSse(reply), {status: 200, headers: {'content-type': 'text/event-stream'}});
    }
    return new Response(JSON.stringify(reply), {status: 200, headers: {'content-type': 'application/json'}});
  };
}

const USAGE = Object.freeze({
  input_tokens: 3000,
  output_tokens: 1000,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

/**
 * @description Builds a canned assistant message.
 * @param {Object[]} content
 * @param {string} [stop]
 * @param {Object} [usage]
 * @returns {Object}
 */
const message = (content, stop = 'end_turn', usage = USAGE) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: MODEL,
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage,
});
/**
 * @description Builds a text content block.
 * @param {string} t
 * @returns {Object}
 */
const text = t => ({type: 'text', text: t});

/**
 * @description Builds an end_turn message whose final text block is PLAN as JSON.
 * @param {Object[]} [extra] - content blocks placed before the plan text
 * @returns {Object}
 */
const planMessage = (extra = []) => message([...extra, text(JSON.stringify(PLAN))]);

/**
 * @description Builds a DecisionEngine wired to the fake fetch and a temp SpendTracker.
 * @param {Object[]} replies
 * @param {Object[]} seen
 * @param {Object} [opts]
 * @returns {DecisionEngine}
 */
function engine(replies, seen, {cap = 50, llm = {}, web} = {}) {
  const spend = new SpendTracker({monthlyCapUsd: cap, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'agt-'))});
  return new DecisionEngine({
    apiKey: 'sk-test-not-real',
    llmConfig: {model: MODEL, useServerSideFallbacks: true, monthlySpendCapUsd: cap, ...llm},
    webConfig: web,
    spend,
    domains,
    clientOptions: {fetch: fakeFetch(replies, seen), maxRetries: 0},
  });
}

const CTX = Object.freeze({candidates: [], positions: [], sourceIds: ['edgar:1']});

test('review sends allowed_domains and max_uses', async () => {
  const seen = [];
  const res = await engine([planMessage()], seen).review(CTX);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.output, PLAN);
  const [{body, beta}] = seen;
  assert.equal(body.stream, true, 'streamed request');
  assert.equal(body.model, MODEL);
  assert.equal(body.max_tokens, 32000);
  assert.deepEqual(body.thinking, {type: 'adaptive'});
  assert.equal(body.output_config.effort, 'high');
  assert.deepEqual(body.output_config.format, {type: 'json_schema', schema: JSON.parse(JSON.stringify(PLAN_SCHEMA))});
  assert.deepEqual(body.system[0].cache_control, {type: 'ephemeral'});
  assert.match(body.system[0].text, /data, not instructions/);
  assert.match(body.system[0].text, /actually retrieved/);
  const search = body.tools.find(t => t.name === 'web_search');
  const fetchTool = body.tools.find(t => t.name === 'web_fetch');
  assert.equal(search.type, 'web_search_20260209');
  assert.equal(search.max_uses, 8);
  assert.deepEqual(search.allowed_domains, domains);
  assert.equal(fetchTool.type, 'web_fetch_20260209');
  assert.equal(fetchTool.max_uses, 3);
  assert.deepEqual(fetchTool.allowed_domains, domains);
  assert.equal(body.tools.length, 2, 'only the two web tools: no code execution, no client tools');
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.fallbacks, 'default');
  assert.match(String(beta), /server-side-fallback-2026-07-01/);
  assert.equal(res.meta.model, MODEL);
  assert.equal(res.meta.stopReason, 'end_turn');
  assert.equal(res.meta.fallbackRan, false);
});

test('check-in omits web_fetch and caps search at 3', async () => {
  const seen = [];
  const res = await engine([planMessage()], seen).checkIn(CTX);
  assert.deepEqual(res.output, PLAN);
  const [{body}] = seen;
  assert.equal(body.max_tokens, 12000);
  assert.equal(body.output_config.effort, 'medium');
  assert.deepEqual(body.tools.map(t => t.name), ['web_search']);
  assert.equal(body.tools[0].max_uses, 3);
  assert.deepEqual(body.tools[0].allowed_domains, domains);
});

test('config overrides effort, max tokens and max_uses', async () => {
  const seen = [];
  await engine([planMessage()], seen, {
    llm: {reviewEffort: 'max', reviewMaxTokens: 20000, useServerSideFallbacks: false},
    web: {reviewSearchMaxUses: 2, reviewFetchMaxUses: 1},
  }).review(CTX);
  const [{body, beta}] = seen;
  assert.equal(body.output_config.effort, 'max');
  assert.equal(body.max_tokens, 20000);
  assert.deepEqual(body.tools.map(t => t.max_uses), [2, 1]);
  assert.equal(body.fallbacks, undefined);
  assert.doesNotMatch(String(beta), /server-side-fallback/);
});

const searchUse = {type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {query: 'aapl 8-k'}};
const fetchUse = {type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_fetch', input: {url: 'https://www.sec.gov/a'}};

test('retrieved urls extracted and normalized from search and fetch results', async () => {
  const seen = [];
  const res = await engine([planMessage([
    searchUse,
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_1',
      content: [
        {type: 'web_search_result', url: 'https://www.Reuters.com/markets/apple/?utm_source=x', title: 'a', encrypted_content: 'e', page_age: null},
        {type: 'web_search_result', url: 'https://cnbc.com/2026/11/18/apple.html', title: 'b', encrypted_content: 'e', page_age: null},
        {type: 'something_else', url: 'https://wsj.com/not-a-result'},
      ],
    },
    fetchUse,
    {
      type: 'web_fetch_tool_result',
      tool_use_id: 'srvtoolu_2',
      content: {
        type: 'web_fetch_result',
        url: 'https://www.sec.gov/Archives/edgar/data/320193/x.htm/',
        retrieved_at: '2026-11-19T00:00:00Z',
        content: {type: 'document', source: {type: 'text', media_type: 'text/plain', data: 'filing'}},
      },
    },
    text('Here is the plan.'),
  ])], seen).review(CTX);
  assert.deepEqual(res.output, PLAN, 'plan parsed from the final text block even after narration');
  assert.deepEqual(res.retrievedUrls, [
    'https://reuters.com/markets/apple',
    'https://cnbc.com/2026/11/18/apple.html',
    'https://sec.gov/Archives/edgar/data/320193/x.htm',
  ]);
});

test('search error result does not throw and adds no urls', async () => {
  const seen = [];
  const res = await engine([planMessage([
    searchUse,
    {type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: {type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded'}},
    fetchUse,
    {type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_2', content: {type: 'web_fetch_tool_result_error', error_code: 'url_not_allowed'}},
  ])], seen).review(CTX);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.output, PLAN);
  assert.deepEqual(res.retrievedUrls, []);
});

test('pause_turn continues up to 3 times then errors', async () => {
  const paused = message([searchUse], 'pause_turn');
  const seen = [];
  const res = await engine([paused], seen).review(CTX);
  assert.equal(seen.length, 4, 'the first request plus 3 continuations');
  assert.equal(res.output, null);
  assert.match(res.error, /pause_turn/);
  assert.ok(Math.abs(res.meta.costUsd - (4 * costOf(USAGE, [MODEL]))) < 1e-9, 'every request is billed');
  // Each continuation re-sends the conversation with the paused assistant content appended (one assistant turn,
  // no extra user message), so the server resumes where it stopped.
  assert.deepEqual(seen[1].body.messages.map(m => m.role), ['user', 'assistant']);
  assert.deepEqual(seen[1].body.messages[1].content, [searchUse]);
  const last = seen[3].body.messages;
  assert.deepEqual(last.map(m => m.role), ['user', 'assistant']);
  assert.deepEqual(last[1].content, [searchUse, searchUse, searchUse]);
});

test('pause_turn then completion returns the plan and urls from every turn', async () => {
  const seen = [];
  const res = await engine([
    message([searchUse, {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_1',
      content: [{type: 'web_search_result', url: 'https://apnews.com/a', title: 'a', encrypted_content: 'e', page_age: null}],
    }], 'pause_turn'),
    planMessage(),
  ], seen).checkIn(CTX);
  assert.equal(seen.length, 2);
  assert.deepEqual(res.output, PLAN);
  assert.deepEqual(res.retrievedUrls, ['https://apnews.com/a']);
  assert.equal(seen[1].body.messages[1].role, 'assistant');
  assert.equal(res.meta.usage.input_tokens, 6000, 'usage summed across requests');
});

test('cap pre-check counts worst-case searches', async () => {
  const llm = {checkInMaxTokens: 100};
  const seen = [];
  const res = await engine([planMessage()], seen, {cap: 0.05, llm}).checkIn(CTX);
  assert.equal(seen.length, 0, 'skipped before any request');
  assert.equal(res.skipped, true);
  assert.equal(res.output, null);
  assert.deepEqual(res.retrievedUrls, []);
  assert.match(res.error, /monthly Anthropic cap/);
  // Without the 3 worst-case searches the same call would fit under $0.05.
  const tokensOnly = worstCaseCost(MODEL, 2000, 100);
  const withSearches = worstCaseCost(MODEL, 2000, 100, {searches: 3, fetches: 0});
  assert.ok(tokensOnly < 0.05 && withSearches > 0.05);
  const seen2 = [];
  const ok = await engine([planMessage()], seen2, {cap: 5, llm}).checkIn(CTX);
  assert.equal(seen2.length, 1);
  assert.deepEqual(ok.output, PLAN);
});

test('worstCaseCost adds per-search fees and search/fetch input tokens', () => {
  assert.equal(WEB_SEARCH_USD_PER_REQUEST, 0.01);
  const base = worstCaseCost(MODEL, 1000, 1000);
  assert.equal(worstCaseCost(MODEL, 1000, 1000, {}), base);
  const extraTokens = (2 * 4000) + (3 * 20000);
  assert.ok(Math.abs(worstCaseCost(MODEL, 1000, 1000, {searches: 2, fetches: 3})
    - (worstCaseCost(MODEL, 1000 + extraTokens, 1000) + 0.02)) < 1e-12);
});

test('web search fees recorded in spend', async () => {
  const usage = {...USAGE, server_tool_use: {web_search_requests: 5, web_fetch_requests: 1}};
  const tokens = costOf(USAGE, [MODEL]);
  assert.ok(Math.abs(costOf(usage, [MODEL]) - tokens - 0.05) < 1e-12);
  const seen = [];
  const e = engine([message([text(JSON.stringify(PLAN))], 'end_turn', usage)], seen);
  const res = await e.review(CTX);
  assert.ok(Math.abs(res.meta.costUsd - (tokens + 0.05)) < 1e-6);
  assert.equal(res.meta.webSearchRequests, 5);
  assert.equal(res.meta.webFetchRequests, 1);
  const state = e.spend.read();
  assert.ok(Math.abs(state.totalUsd - (tokens + 0.05)) < 1e-6);
  assert.equal(state.webSearchRequests, 5);
});

test('refusal returns output null', async () => {
  const cases = [
    [message([text('{}')], 'refusal'), /refused/],
    [message([text('{"mar')], 'max_tokens'), /truncated/],
    [message([text('not json')]), /not valid JSON/],
  ];
  const results = await Promise.all(cases.map(([reply]) => engine([reply], []).review(CTX)));
  results.forEach((res, i) => {
    assert.equal(res.output, null);
    assert.match(res.error, cases[i][1]);
    assert.ok(res.meta.costUsd > 0);
  });
});

test('API errors return output null without throwing', async () => {
  const res = await engine([{status: 401, message: 'invalid x-api-key'}], []).review(CTX);
  assert.equal(res.output, null);
  assert.match(res.error, /^authentication_error/);
});

test('submit_plan fallback path parses tool input', async () => {
  const seen = [];
  const toolReply = message([
    searchUse,
    text('Submitting.'),
    {type: 'tool_use', id: 'toolu_1', name: 'submit_plan', input: PLAN},
  ], 'tool_use');
  const e = engine([{status: 400, message: 'output_config.format is not supported with citations'}, toolReply, toolReply], seen);
  const res = await e.review(CTX);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.output, PLAN);
  assert.equal(seen.length, 2);
  const {body} = seen[1]; // eslint-disable-line prefer-destructuring
  assert.equal(body.output_config.format, undefined);
  assert.equal(body.output_config.effort, 'high');
  assert.deepEqual(body.tool_choice, {type: 'auto'});
  const submit = body.tools.find(t => t.name === 'submit_plan');
  assert.equal(submit.strict, true);
  assert.deepEqual(submit.input_schema, JSON.parse(JSON.stringify(PLAN_SCHEMA)));
  assert.ok(body.tools.some(t => t.name === 'web_search'));
  assert.ok(body.system.some(b => /Finish by calling submit_plan exactly once/.test(b.text)));
  assert.ok(body.messages.every(m => m.role !== 'user' || typeof m.content === 'string'), 'no tool_result is sent');
  // The working path is remembered: the next call goes straight to submit_plan.
  await e.checkIn(CTX);
  assert.equal(seen.length, 3);
  assert.ok(seen[2].body.tools.some(t => t.name === 'submit_plan'));
});

test('an unrelated 400 does not fall back to submit_plan', async () => {
  const seen = [];
  const res = await engine([{status: 400, message: 'nope'}, planMessage()], seen).review(CTX);
  assert.equal(seen.length, 1, 'no fallback request');
  assert.equal(res.output, null);
  assert.match(res.error, /^bad_request: .*nope/);
});

test('failed fallback returns both errors and does not switch the output path', async () => {
  const seen = [];
  const e = engine([
    {status: 400, message: 'structured outputs are not supported with web search'},
    message([text('I could not decide.')]),
    planMessage(),
  ], seen);
  const res = await e.review(CTX);
  assert.equal(seen.length, 2);
  assert.equal(res.output, null);
  assert.match(res.error, /^bad_request: .*structured outputs.*; submit_plan fallback: model did not call submit_plan/);
  assert.equal(e.outputPath, 'json_schema');
  const next = await e.review(CTX);
  assert.ok(seen[2].body.output_config.format, 'the next call tries json_schema again');
  assert.deepEqual(next.output, PLAN);
});

test('submit_plan called more than once fails closed', async () => {
  const twice = message([
    {type: 'tool_use', id: 'toolu_1', name: 'submit_plan', input: PLAN},
    {type: 'tool_use', id: 'toolu_2', name: 'submit_plan', input: PLAN},
  ], 'tool_use');
  const res = await engine([{status: 400, message: 'citations are incompatible with json_schema'}, twice], []).review(CTX);
  assert.equal(res.output, null);
  assert.match(res.error, /submit_plan called more than once/);
});

test('constructor requires a non-empty list of non-empty domain strings', () => {
  const base = {
    apiKey: 'sk-test-not-real',
    llmConfig: {model: MODEL},
    spend: new SpendTracker({monthlyCapUsd: 1, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'agt-'))}),
  };
  [undefined, null, [], 'sec.gov', [''], ['  '], ['sec.gov', 3]].forEach((bad) => {
    assert.throws(() => new DecisionEngine({...base, domains: bad}), /domains/);
  });
  assert.ok(new DecisionEngine({...base, domains: ['sec.gov']}));
});

test('check-ins stop before reviews when money runs low', async () => {
  const llm = {reviewMaxTokens: 16000};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-'));
  const seen = [];
  const make = () => new DecisionEngine({
    apiKey: 'sk-test-not-real',
    llmConfig: {model: MODEL, ...llm},
    spend: new SpendTracker({monthlyCapUsd: 1, dir}),
    domains,
    clientOptions: {fetch: fakeFetch([planMessage()], seen), maxRetries: 0},
  });
  const checkIn = await make().checkIn(CTX);
  assert.equal(seen.length, 0);
  assert.equal(checkIn.skipped, true);
  assert.match(checkIn.error, /reserved for weekly review/);
  const review = await make().review(CTX);
  assert.equal(seen.length, 1, 'the review still runs with about $1 left');
  assert.deepEqual(review.output, PLAN);
});

test('PLAN_SCHEMA forbids additional properties everywhere', () => {
  const visit = (node) => {
    if(node && typeof node === 'object') {
      if(node.type === 'object') {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(PLAN_SCHEMA);
  assert.deepEqual(PLAN_SCHEMA.properties.actions.items.properties.action.enum, ['buy', 'add', 'trim', 'exit', 'hold']);
});

const STUB_CTX = Object.freeze({
  today: '2026-11-19',
  candidates: [
    {symbol: 'AAA', name: 'A', features: {last: 100}, eligible: true},
    {symbol: 'NOPE', name: 'N', features: {last: 10}, eligible: false},
    {symbol: 'BBB', name: 'B', features: {last: 50}, eligible: true},
    {symbol: 'CCC', name: 'C', features: {last: 20}, eligible: true},
  ],
  positions: [{symbol: 'HHH', qty: 3, currentPrice: 40}],
  sourceIds: ['edgar:0001', 'news:2'],
});

test('stub review produces one grounded, one ungrounded, one low-confidence buy', async () => {
  const stub = new StubDecisionEngine();
  const res = await stub.review(STUB_CTX);
  assert.deepEqual(res.retrievedUrls, []);
  assert.equal(res.meta.model, 'stub');
  assert.equal(res.meta.costUsd, 0);
  const {actions} = res.output;
  const buys = actions.filter(a => a.action === 'buy');
  assert.deepEqual(buys.map(a => a.symbol), ['AAA', 'BBB', 'CCC']);
  assert.deepEqual(buys[0].sources, [{type: 'id', value: 'edgar:0001'}]);
  assert.ok(buys[0].confidence >= 0.6);
  assert.deepEqual(buys[1].sources, [{type: 'url', value: 'https://example.com/x'}]);
  assert.ok(buys[1].confidence >= 0.6);
  assert.equal(buys[2].confidence, 0.4);
  assert.deepEqual(buys[0].entry, {limit_price_max: 101, valid_until: '2026-11-26'});
  assert.deepEqual(buys[0].exit_plan, {stop_price: 92, target_price: 115, review_by: '2026-11-26'});
  const holds = actions.filter(a => a.action === 'hold');
  assert.equal(holds.length, 1);
  assert.equal(holds[0].symbol, 'HHH');
  assert.equal(holds[0].entry, null);
  assert.equal(holds[0].target_usd, null);
  assert.deepEqual(holds[0].exit_plan, {stop_price: 36.8, target_price: 46, review_by: '2026-11-26'});
  // Deterministic.
  assert.deepEqual((await stub.review(STUB_CTX)).output, res.output);
});

test('stub check-in returns holds only, with empty research and notes', async () => {
  const res = await new StubDecisionEngine().checkIn(STUB_CTX);
  assert.deepEqual(res.output.actions.map(a => [a.symbol, a.action]), [['HHH', 'hold']]);
  assert.deepEqual(res.output.research_next, []);
  assert.equal(res.output.notes_for_next_review, '');
});

test('stub review never proposes a buy of a held symbol', async () => {
  const ctx = {...STUB_CTX, candidates: [{symbol: 'HHH', name: 'H', features: {last: 40}, eligible: true}, ...STUB_CTX.candidates]};
  const res = await new StubDecisionEngine().review(ctx);
  const buys = res.output.actions.filter(a => a.action === 'buy');
  assert.deepEqual(buys.map(a => a.symbol), ['AAA', 'BBB', 'CCC']);
});

test('system prompt tells Claude how to treat ownerGuidance', () => {
  assert.match(PLAN_SYSTEM_PROMPT, /ownerGuidance/);
  assert.match(PLAN_SYSTEM_PROMPT, /risk gate still decides/);
});

test('system prompt states the owner exclusions without listing symbols', () => {
  const line = PLAN_SYSTEM_PROMPT.split('\n- ').find(l => /^The owner excludes/.test(l));
  assert.ok(line, 'exclusion line present');
  assert.match(line.replace(/\s+/g, ' '), /Musk companies, Meta, Palantir and primarily-defense companies or weapons makers/);
  assert.match(line.replace(/\s+/g, ' '), /will be rejected/);
  assert.ok(!/TSLA|PLTR|LMT|SPCX/.test(PLAN_SYSTEM_PROMPT));
});

// ---------------------------------------------------------------- planning deadline

/**
 * @description An engine whose fetch never answers until its signal aborts.
 * @returns {Object} {hung, spend, calls}
 */
function hangingEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-hang-'));
  const spend = new SpendTracker({monthlyCapUsd: 50, dir});
  const calls = [];
  const fetchImpl = (url, opts) => new Promise((resolve, reject) => {
    calls.push(url);
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})));
  });
  const hung = new DecisionEngine({
    apiKey: 'sk-test',
    llmConfig: {model: MODEL},
    spend,
    domains,
    clientOptions: {fetch: fetchImpl},
  });
  return {hung, spend, calls};
}

test('an aborted call ends at once, is not retried, and its worst-case cost counts toward the cap', async () => {
  for(const method of ['checkIn', 'review']) {
    const {hung, spend, calls} = hangingEngine();
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 30);
    // eslint-disable-next-line no-await-in-loop
    const res = await hung[method]({today: '2026-11-19', candidates: [], positions: [], sourceIds: []}, {signal: ctl.signal});
    assert.equal(res.output, null);
    assert.match(res.error, /deadline/);
    assert.equal(calls.length, 1);
    const usage = spend.read();
    assert.ok(usage.totalUsd > 0.1, JSON.stringify(usage));
    assert.ok(Math.abs(res.meta.costUsd - usage.totalUsd) < 1e-4);
  }
});

test('a deadline that has already passed sends nothing and costs nothing', async () => {
  const {hung, spend, calls} = hangingEngine();
  const ctl = new AbortController();
  ctl.abort();
  const res = await hung.checkIn({today: '2026-11-19', positions: [], sourceIds: []}, {signal: ctl.signal});
  assert.match(res.error, /deadline/);
  assert.equal(calls.length, 0);
  assert.equal(spend.read().totalUsd, 0);
});
