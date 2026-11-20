const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {DecisionEngine, StubDecisionEngine} = require('../decision-engine');
const {SpendTracker} = require('../src/spend');

const llmConfig = {model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000, useServerSideFallbacks: true, monthlySpendCapUsd: 30};

/**
 * @description Fake fetch returning a canned Messages API response and recording the request.
 */
function fakeFetch(reply, seen) {
  return async (url, init) => {
    seen.push({url: String(url), body: JSON.parse(init.body), beta: new Headers(init.headers).get('anthropic-beta')});
    return new Response(JSON.stringify(reply), {status: 200, headers: {'content-type': 'application/json'}});
  };
}

const message = (text, stop = 'end_turn') => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{type: 'text', text}],
  stop_reason: stop,
  usage: {input_tokens: 3000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
});

const engine = (reply, seen, cap = 30) => new DecisionEngine({
  apiKey: 'sk-test-not-real',
  llmConfig: {...llmConfig, monthlySpendCapUsd: cap},
  spend: new SpendTracker({monthlyCapUsd: cap, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'agt-'))}),
  clientOptions: {fetch: fakeFetch(reply, seen), maxRetries: 0},
});

test('Claude request uses structured outputs, effort, fallbacks; no tools, no sampling params', async () => {
  const seen = [];
  const out = {market_view: 'flat', proposals: [{symbol: 'SPY', side: 'buy', qty: 1, limit_price: 600, rationale: 'x', confidence: 0.6}]};
  const res = await engine(message(JSON.stringify(out)), seen).propose({watchlist: []});
  assert.deepEqual(res.output, out);
  assert.ok(res.meta.costUsd > 0);
  const {body, beta} = seen[0];
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.output_config.effort, 'high');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.tools, undefined, 'the model gets no tools: it cannot touch the broker');
  assert.equal(body.temperature, undefined);
  assert.equal(body.thinking, undefined);
  assert.match(String(beta), /server-side-fallback-2026-07-01/);
  assert.match(seen[0].url, /api\.anthropic\.com\/v1\/messages/);
});

test('refusal, truncation and non-JSON yield no proposals', async () => {
  for(const [reply, re] of [[message('{}', 'refusal'), /refused/], [message('{"pro', 'max_tokens'), /truncated/], [message('not json'), /not valid JSON/]]) {
    const res = await engine(reply, []).propose({});
    assert.equal(res.output, null);
    assert.match(res.error, re);
  }
});

test('spend cap blocks the call before any request is sent', async () => {
  const seen = [];
  const res = await engine(message('{}'), seen, 0.01).propose({});
  assert.equal(seen.length, 0);
  assert.equal(res.skipped, true);
  assert.match(res.error, /monthly Anthropic cap/);
});

test('stub engine always includes one invalid proposal for the gate to reject', async () => {
  const res = await new StubDecisionEngine().propose({watchlist: [{symbol: 'SPY', lastPrice: 600}], positions: [], limits: {maxNotionalPerOrderUsd: 1000}});
  assert.ok(res.output.proposals.some(p => p.symbol === 'ZZZZ'));
});
