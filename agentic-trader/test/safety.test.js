const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {validateLimits, loadLimits} = require('../src/limits');
const {PaperBroker, PAPER_TRADING_BASE_URL} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {enforceAccountConfig, checkAccount, estimateSettledCash} = require('../src/account-guard');
const {SpendTracker} = require('../src/spend');
const {redact, registerSecret} = require('../src/journal');
const {evaluate} = require('../src/risk-gate');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');
const {sessionFor} = require('./swing-fixture');

const rawLimits = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'limit-presets', 'standard.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-'));

// ---------------------------------------------------------------- limits file

test('shipped risk-limits.json validates', () => assert.ok(Object.isFrozen(makeLimits())));

test('limits: hard caps, live flag, mode, unknown keys, types', () => {
  const bad = [
    {maxNotionalPerOrderUsd: 1e6},
    {maxOrdersPerDay: 500},
    {maxPositionPctOfBudget: 1},
    {liveTrading: {enabled: true}},
    {mode: 'live'},
    {maxNotionalPerOrdersUsd: 5},
    {dailyLossLimitUsd: '100'},
    {maxNotionalPerOrderUsd: 2000},
    {symbolDenylist: ['BTC/USD']},
    {symbolAllowlist: ['SPY']},
    {unsettledLookbackDays: 0},
    {maxOrdersPerDay: 2.5},
  ];
  for(const o of bad) {
    assert.throws(() => validateLimits({...rawLimits(), ...o}), /invalid risk limits/, JSON.stringify(o));
  }
  const missing = rawLimits();
  delete missing.dailyLossLimitUsd;
  assert.throws(() => validateLimits(missing), /missing key "dailyLossLimitUsd"/);
});

test('limits file must not be writable', () => {
  const dir = tmp();
  const f = path.join(dir, 'risk-limits.json');
  fs.writeFileSync(f, JSON.stringify(rawLimits()));
  fs.chmodSync(f, 0o644);
  assert.throws(() => loadLimits({filePath: f}), /writable/);
  fs.chmodSync(f, 0o444);
  const {limits, sha256} = loadLimits({filePath: f});
  assert.ok(Object.isFrozen(limits) && Object.isFrozen(limits.symbolDenylist));
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.equal(Reflect.set(limits, 'maxNotionalPerOrderUsd', 1e9), false);
  assert.equal(Reflect.set(limits.symbolDenylist, 0, 'BTCUSD'), false);
  assert.notEqual(limits.maxNotionalPerOrderUsd, 1e9);
});

test('shipped risk-limits.json is read-only on disk', () => {
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(path.join(__dirname, '..', 'risk-limits.json')).mode & 0o222, 0, 'run: chmod 444 agentic-trader/risk-limits.json');
});

// ---------------------------------------------------------------- broker

test('broker refuses live-looking keys', () => {
  assert.throws(() => new PaperBroker({keyId: 'AKXXXXXXXXXXXX', secretKey: 'x'}), /LIVE key/);
});

test('broker only talks to the paper endpoint, and only allows the submit, config and cancel writes', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({url, method: init.method, body: init.body});
    return {ok: true, status: 200, text: async () => '{"id":"o1","client_order_id":"c"}'};
  };
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, fake);
  await b.getAccount();
  assert.ok(calls[0].url.startsWith(`${PAPER_TRADING_BASE_URL}/v2/account`));
  await assert.rejects(b.trading('POST', '/v2/orders', {symbol: 'SPY', qty: '1', side: 'buy', type: 'market'}), /not an allowed write/);
  await assert.rejects(b.trading('DELETE', '/v2/positions'), /not an allowed write/);
  const orderPath = '/v2/orders/61e69015-8549-4bfd-b9c3-01e75843f47d';
  await assert.rejects(b.trading('DELETE', '/v2/orders'), /not an allowed write/);
  await assert.rejects(b.trading('DELETE', orderPath), /not an allowed write/);
  await assert.rejects(b.trading('DELETE', orderPath, undefined, Symbol('cancel-write')), /not an allowed write/);
  await assert.rejects(b.trading('PATCH', '/v2/account/configurations', {no_shorting: true}), /not an allowed write/);
  await assert.rejects(b.cancelOrder({orderId: orderPath.slice(-36)}), /did not come from the risk gate/);
  assert.equal(calls.length, 1, 'refused writes never reach fetch');
  await assert.rejects(b.request('https://api.alpaca.markets', 'GET', '/v2/account'), /non-paper/);
  assert.throws(() => b.patchAccountConfigurations({max_margin_multiplier: '4'}), /only safety-tightening/);
  assert.throws(() => b.patchAccountConfigurations({no_shorting: false}), /only safety-tightening/);
  assert.throws(() => b.submitOrder({symbol: 'SPY', side: 'buy', qty: 1, limitPrice: 600, type: 'limit'}), /did not come from the risk gate/);
  assert.equal(JSON.stringify(b).includes('secretsecret'), false, 'secret must not serialise');

  const intent = {symbol: 'SPY', side: 'buy', qty: 0.5, limit_price: 600, kind: 'entry', plan_entry_id: 'p1', confidence: 0.9, rationale: 'r'};
  const [approved] = evaluate({intents: [intent]}, makeSnapshot(), makeLimits(), {now: NOW, cycleId: 'c1'}).approved;
  assert.ok(approved, 'gate approved the intent');
  await b.submitOrder(approved);
  const body = JSON.parse(calls.at(-1).body);
  assert.equal(calls.at(-1).url, `${PAPER_TRADING_BASE_URL}/v2/orders`);
  assert.deepEqual(body, {
    symbol: 'SPY',
    qty: '0.5',
    side: 'buy',
    type: 'limit',
    time_in_force: 'day',
    limit_price: '600.00',
    extended_hours: false,
    client_order_id: 'swg-c1-entry-0',
  });
});

test('submitOrder still refuses non-gate objects, including clones of approved orders', () => {
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, async () => ({ok: true, text: async () => '{}'}));
  const intent = {symbol: 'SPY', side: 'buy', qty: 1, limit_price: 300, kind: 'entry', plan_entry_id: 'p1', confidence: 0.9, rationale: 'r'};
  const snap = makeSnapshot({quotes: {SPY: {price: 300, timestamp: new Date(NOW.getTime() - 30e3).toISOString()}}});
  const [approved] = evaluate({intents: [intent]}, snap, makeLimits(), {now: NOW}).approved;
  assert.ok(approved);
  for(const bad of [null, undefined, {}, {...approved}, Object.freeze({...approved}), 'order']) {
    assert.throws(() => b.submitOrder(bad), /did not come from the risk gate/);
  }
});

test('broker sends a 9-decimal sell qty as a plain decimal string', async () => {
  const calls = [];
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, async (url, init) => {
    calls.push({url, body: init.body});
    return {ok: true, text: async () => '{}'};
  });
  const positions = [{symbol: 'MSFT', qty: '0.123456789', qty_available: '0.123456789', side: 'long', asset_class: 'us_equity', market_value: '51.85'}];
  const intent = {symbol: 'MSFT', side: 'sell', qty: 0.123456789, limit_price: 420, kind: 'exit', plan_entry_id: 'p1', rationale: 'r'};
  const [approved] = evaluate({intents: [intent]}, makeSnapshot({positions}), makeLimits(), {now: NOW}).approved;
  assert.ok(approved);
  await b.submitOrder(approved);
  assert.equal(JSON.parse(calls.at(-1).body).qty, '0.123456789');
});

test('fixture broker applies the same gate and qty checks, then refuses to submit', async () => {
  const fb = new FixtureBroker();
  await assert.rejects(fb.submitOrder({symbol: 'SPY', side: 'buy', qty: 1, limitPrice: 1}), /did not come from the risk gate/);
  const intent = {symbol: 'SPY', side: 'buy', qty: 0.5, limit_price: 600, kind: 'entry', plan_entry_id: 'p1', confidence: 0.9, rationale: 'r'};
  const [approved] = evaluate({intents: [intent]}, makeSnapshot(), makeLimits(), {now: NOW}).approved;
  await assert.rejects(fb.submitOrder(approved), /fixture broker cannot submit orders/);
});

// ---------------------------------------------------------------- account guard

const goodAccount = () => ({
  status: 'ACTIVE',
  currency: 'USD',
  cash: '1000',
  buying_power: '1000',
  multiplier: '1',
  shorting_enabled: false,
  pattern_day_trader: false,
  trading_blocked: false,
  account_blocked: false,
  daytrade_count: 0,
  short_market_value: '0',
});

test('account checks', () => {
  assert.deepEqual(checkAccount(goodAccount()), {ok: true, reasons: [], warnings: []});
  const noPdtField = goodAccount();
  delete noPdtField.pattern_day_trader;
  assert.equal(checkAccount(noPdtField, {blockSameDaySells: false}).ok, false, 'absent PDT field needs blockSameDaySells');
  const r = checkAccount(noPdtField, {blockSameDaySells: true});
  assert.equal(r.ok, true);
  assert.match(r.warnings[0], /pattern_day_trader/);
  const cases = [
    [{multiplier: '2'}, /multiplier/],
    [{multiplier: '4'}, /multiplier/],
    [{shorting_enabled: true}, /shorting is enabled/],
    [{cash: '-0.01', buying_power: '0'}, /negative/],
    [{pattern_day_trader: true}, /pattern day trader/],
    [{pattern_day_trader: 'true'}, /pattern day trader/],
    [{pattern_day_trader: null}, /pattern day trader/],
    [{buying_power: '4000'}, /margin is available/],
    [{trading_blocked: true}, /blocked/],
    [{status: 'ACCOUNT_CLOSED'}, /status/],
    [{daytrade_count: 3}, /daytrade_count/],
    [{short_market_value: '-50'}, /short market value/],
  ];
  for(const [o, re] of cases) {
    const r = checkAccount({...goodAccount(), ...o});
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.ok(r.reasons.some(x => re.test(x)), `${JSON.stringify(o)} -> ${r.reasons}`);
  }
});

test('enforceAccountConfig tightens margin/shorting (and not in read-only mode)', async () => {
  const ro = new FixtureBroker({config: {max_margin_multiplier: '4', no_shorting: false}});
  const r1 = await enforceAccountConfig(ro, {readOnly: true});
  assert.equal(r1.ok, false);
  assert.equal(ro.state.config.max_margin_multiplier, '4');

  const rw = new FixtureBroker({config: {max_margin_multiplier: '4', no_shorting: false, max_options_trading_level: 2}});
  const r2 = await enforceAccountConfig(rw, {readOnly: false});
  assert.equal(r2.ok, true, r2.reasons.join());
  assert.deepEqual(r2.changed, {max_margin_multiplier: '1', no_shorting: true, max_options_trading_level: 0});
});

test('settled cash estimate is conservative', () => {
  const acct = {cash: '10000', buying_power: '9000', non_marginable_buying_power: '9500', pending_transfer_out: '100'};
  const fills = [{side: 'sell', qty: '10', price: '50'}, {side: 'buy', qty: '1', price: '1'}];
  const open = [{side: 'buy', qty: '2', filled_qty: '0', limit_price: '600'}];
  // min(10000-1200, 9000, 9500) - 500 unsettled - 100 pending = 8200
  assert.equal(estimateSettledCash(acct, fills, open).settledCashUsd, 8200);
  assert.equal(estimateSettledCash({cash: '-5', buying_power: '0'}, [], []).settledCashUsd, 0);
  assert.ok(Number.isNaN(estimateSettledCash({}, [], []).settledCashUsd));
  assert.equal(estimateSettledCash(acct, [{side: 'sell', qty: 'x', price: '1'}], []).settledCashUsd, 0);
});

// ---------------------------------------------------------------- spend and logs

test('spend tracker enforces the monthly cap', () => {
  const s = new SpendTracker({monthlyCapUsd: 1, dir: tmp()});
  assert.equal(s.canSpend(0.5).allowed, true);
  const cost = s.record({input_tokens: 100000, output_tokens: 20000}, ['claude-opus-5-5']); // 0.4 + 0.4
  assert.ok(Math.abs(cost - 0.8) < 1e-9);
  assert.equal(s.canSpend(0.5).allowed, false);
  assert.ok(s.record({input_tokens: 1e6, output_tokens: 0}, ['some-unknown-model']) >= 10, 'unknown models priced conservatively');
});

test('journal redaction', () => {
  registerSecret('PKSUPERSECRET123');
  const out = redact({msg: 'auth failed for PKSUPERSECRET123', apiKey: 'abc', nested: {'APCA-API-SECRET-KEY': 'x', 'ok': 1}});
  assert.equal(out.msg, 'auth failed for [REDACTED]');
  assert.equal(out.apiKey, '[REDACTED]');
  assert.equal(out.nested['APCA-API-SECRET-KEY'], '[REDACTED]');
  assert.equal(out.nested.ok, 1);
});

// ---------------------------------------------------------------- review follow-ups

test('settled cash: open order with missing side is counted as a buy', () => {
  const acct = {cash: '1000', buying_power: '1000', non_marginable_buying_power: '1000'};
  assert.equal(estimateSettledCash(acct, [], [{qty: '1', limit_price: '600'}]).settledCashUsd, 400);
  assert.equal(estimateSettledCash(acct, [], [null]).settledCashUsd, 0);
});

test('broker keeps fetch and credentials off the instance', () => {
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async () => ({ok: true, text: async () => '{}'}));
  assert.equal(b.fetch, undefined);
  assert.equal(b.headers, undefined);
  assert.equal(Object.getOwnPropertyNames(b).some(k => /fetch|header|secret|key/i.test(k)), false);
  assert.equal(JSON.stringify(b).includes('secretsecret'), false);
});

test('broker rejects paths that do not start with /v<N>/', async () => {
  const calls = [];
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, async (u) => {
    calls.push(u);
    return {ok: true, text: async () => '{}'};
  });
  await assert.rejects(b.request(PAPER_TRADING_BASE_URL, 'GET', '@evil.com/v2/account'), /path must start/);
  await assert.rejects(b.request(PAPER_TRADING_BASE_URL, 'GET', '/v2/../../x'), /path must start/);
  assert.equal(calls.length, 0);
});

test('fill activities are paginated, and an unbounded list halts instead of truncating', async () => {
  const pages = [100, 100, 30];
  let i = 0;
  const urls = [];
  const fetch2 = async (u) => {
    urls.push(u);
    const n = pages[i] || 0;
    const rows = Array.from({length: n}, (_, k) => ({id: `a${i}-${k}`, side: 'sell', qty: '1', price: '1'}));
    i += 1;
    return {ok: true, text: async () => JSON.stringify(rows)};
  };
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, fetch2);
  const rows = await b.getFillActivitiesSince(new Date());
  assert.equal(rows.length, 230);
  assert.match(urls[1], /page_token=a0-99/);

  const always = async () => ({ok: true, text: async () => JSON.stringify(Array.from({length: 100}, (_, k) => ({id: `x${k}`})))});
  await assert.rejects(new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, always).getFillActivitiesSince(new Date()), /refusing/);
});

test('symbolsBoughtToday comes from today\'s buy fill activities', async () => {
  const {buildSnapshot} = require('../src/cycle');
  const fill = (id, symbol, price, at) => ({id, order_id: `o-${id}`, side: 'buy', symbol, qty: '1', price, transaction_time: at.toISOString()});
  const fills = [fill('f1', 'MSFT', '420', new Date()), fill('f2', 'NVDA', '180', new Date(Date.now() - (3 * 86400e3)))];
  const b = new FixtureBroker({fills});
  const journal = {write: () => {}};
  const dirs = {stateDir: tmp(), logDir: tmp()};
  const snap = await buildSnapshot(await sessionFor(b, dirs), makeLimits(), {symbols: ['SPY'], accountGuard: {reasons: []}, journal, ...dirs});
  assert.deepEqual(snap.symbolsBoughtToday, ['MSFT']);
});

// ---------------------------------------------------------------- retired legacy programs

test('root index.js refuses retired programs 1-4', () => {
  const {spawnSync} = require('child_process');
  const root = path.join(__dirname, '..', '..');
  for(const n of ['1', '2', '3', '4']) {
    const r = spawnSync(process.execPath, ['index.js', n], {
      cwd: root,
      env: {...process.env, APCA_API_KEY_ID: 'PKTEST', APCA_API_SECRET_KEY: 'x'},
      encoding: 'utf8',
      timeout: 15000,
      input: '',
    });
    assert.notEqual(r.status, 0, `program ${n} should exit non-zero`);
    assert.match(`${r.stdout}${r.stderr}`, /retired/, `program ${n}`);
  }
});
