const test = require('node:test');
const assert = require('node:assert/strict');
const {inspect} = require('node:util');
const {PaperBroker, BrokerError, CancelUnknownError, assertCancellable} = require('../src/broker');
const {PAPER_TRADING_BASE_URL, MARKET_DATA_BASE_URL} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {approveCancel, evaluate, isGateApproved, isGateApprovedCancel} = require('../src/risk-gate');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');

const CREDS = {keyId: 'PKTEST000000', secretKey: 'secretsecret'};
const ID = '61e69015-8549-4bfd-b9c3-01e75843f47d';
const ORDER_URL = `${PAPER_TRADING_BASE_URL}/v2/orders/${ID}`;

/**
 * @description A minimal fetch Response.
 * @param {number} status HTTP status.
 * @param {*} [body] JSON body (undefined = empty body, as Alpaca's 204).
 * @param {Object} [headers] Headers.
 * @returns {Object} response
 */
const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

/**
 * @description A PaperBroker over scripted responses. The last step repeats once the script runs out.
 * @param {Array} steps Each a response, an Error (thrown by fetch) or a function (called with url, init).
 * @returns {{broker: PaperBroker, calls: Object[], sleeps: number[]}} broker and recorders
 */
function scripted(steps) {
  const calls = [];
  const sleeps = [];
  const fake = async (url, init) => {
    const step = steps[Math.min(calls.length, steps.length - 1)];
    calls.push({url, method: init.method, body: init.body, signal: init.signal});
    if(step instanceof Error) {
      throw step;
    }
    return typeof step === 'function' ? step(url, init) : step;
  };
  const broker = new PaperBroker(CREDS, fake, async (ms) => {
    sleeps.push(ms);
  });
  return {broker, calls, sleeps};
}

/**
 * @description An open order as Alpaca returns it.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} order
 */
const openOrder = (over = {}) => ({
  id: ID,
  client_order_id: 'swg-c1-entry-0',
  symbol: 'SPY',
  side: 'buy',
  status: 'new',
  qty: '1',
  limit_price: '600',
  ...over,
});

/**
 * @description approveCancel for one open order.
 * @param {Object} [over] Order fields to replace.
 * @param {string} [reason] Cancel reason.
 * @returns {{cancel: (Object|null), reasons: string[]}} gate result
 */
const approve = (over = {}, reason = 'wash_conflict') => {
  const order = openOrder(over);
  return approveCancel({order, reason, openOrders: [order]});
};

/**
 * @description A gate-approved submit order (a buy of SPY, or a sell of MSFT).
 * @param {string} [side] Side.
 * @returns {Object} approved order
 */
function approvedOrder(side = 'buy') {
  const buy = {symbol: 'SPY', side: 'buy', qty: 0.5, limit_price: 600, kind: 'entry', plan_entry_id: 'p1', confidence: 0.9, rationale: 'r'};
  const sell = {symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'exit', plan_entry_id: 'p2', rationale: 'r'};
  const intents = [side === 'buy' ? buy : sell];
  const [approved] = evaluate({intents}, makeSnapshot(), makeLimits(), {now: NOW, cycleId: 'c1'}).approved;
  assert.equal(approved.side, side);
  return approved;
}

// ---------------------------------------------------------------- read retries

test('get retries then succeeds', async () => {
  const {broker, calls, sleeps} = scripted([new TypeError('fetch failed'), res(503, {message: 'busy'}), res(200, {cash: '1'})]);
  assert.deepEqual(await broker.getAccount(), {cash: '1'});
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1500]);
});

test('get retries on 429, 502, 503 and 504', async () => {
  for(const status of [429, 502, 503, 504]) {
    const {broker, calls, sleeps} = scripted([res(status, {message: 'x'}), res(200, {ok: 1})]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await broker.getClock(), {ok: 1}, String(status));
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [status === 429 ? 2000 : 500]);
  }
});

test('get waits longer after a 429: as long as Retry-After says, up to 10 s, else 2 s and then 5 s', async () => {
  const after = v => res(429, {message: 'x'}, v === undefined ? {} : {'Retry-After': v});
  const waits = async (...steps) => {
    const {broker, calls, sleeps} = scripted([...steps, res(200, {ok: 1})]);
    assert.deepEqual(await broker.getClock(), {ok: 1});
    assert.equal(calls.length, steps.length + 1);
    return sleeps;
  };
  assert.deepEqual(await waits(after(), after()), [2000, 5000]);
  assert.deepEqual(await waits(after('3'), after('1')), [3000, 1000]);
  assert.deepEqual(await waits(after('10'), after('3600')), [10000, 10000]);
  for(const bad of ['', '0', '-1', 'soon', 'NaN', 'Infinity', '1e9']) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await waits(after(bad), after(bad)), [2000, 5000], bad);
  }
  const [wait] = await waits(after(new Date(Date.now() + 6000).toUTCString()));
  assert.ok(wait > 4000 && wait <= 6000, String(wait));
  assert.deepEqual(await waits(after(new Date(Date.now() - 6000).toUTCString())), [2000], 'a date in the past');
  assert.deepEqual(await waits(after(new Date(Date.now() + 3600e3).toUTCString())), [10000]);
  // Each failure waits as its own kind says.
  assert.deepEqual(await waits(after(), res(503, {})), [2000, 1500]);
  assert.deepEqual(await waits(new TypeError('fetch failed'), after()), [500, 5000]);
  const bare = await waits({ok: false, status: 429, text: async () => ''}, {ok: false, status: 429, headers: null, text: async () => ''});
  assert.deepEqual(bare, [2000, 5000], 'no headers');
  const unread = scripted([{...after('4'), text: async () => Promise.reject(new TypeError('terminated'))}, res(200, {ok: 1})]);
  assert.deepEqual(await unread.broker.getClock(), {ok: 1});
  assert.deepEqual(unread.sleeps, [4000], 'a 429 whose body cannot be read is a 429 all the same');
});

test('get gives up after 3', async () => {
  const failed = new TypeError('fetch failed');
  const a = scripted([failed]);
  await assert.rejects(a.broker.getAccount(), err => err === failed);
  assert.equal(a.calls.length, 3);
  assert.deepEqual(a.sleeps, [500, 1500]);

  const b = scripted([res(502, {message: 'bad gateway'})]);
  await assert.rejects(b.broker.getAccount(), err => err instanceof BrokerError && err.status === 502);
  assert.equal(b.calls.length, 3);
});

test('get never retries other statuses', async () => {
  for(const status of [400, 401, 403, 404, 408, 422, 500, 501]) {
    const {broker, calls, sleeps} = scripted([res(status, {message: 'no'})]);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(broker.getAccount(), err => err instanceof BrokerError && err.status === status);
    assert.equal(calls.length, 1, String(status));
    assert.deepEqual(sleeps, []);
  }
});

test('get retries a timeout and a failed body read, with a fresh signal per attempt', async () => {
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const badBody = {
    ok: true,
    status: 200,
    text: async () => {
      throw new TypeError('terminated');
    },
  };
  const {broker, calls} = scripted([timeout, badBody, res(200, [])]);
  assert.deepEqual(await broker.getPositions(), []);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.signal instanceof AbortSignal));
  assert.equal(new Set(calls.map(c => c.signal)).size, 3);
});

test('a 4xx whose body cannot be read is still not retried', async () => {
  const terminated = new TypeError('terminated');
  const text = async () => {
    throw terminated;
  };
  const {broker, calls, sleeps} = scripted([{ok: false, status: 404, text}, res(200, {})]);
  await assert.rejects(broker.getAccount(), err => err === terminated);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
  // 429 and 5xx bodies that fail are retried like any other failed read.
  for(const status of [429, 500, 503]) {
    const again = scripted([{ok: false, status, text}, res(200, {ok: 1})]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await again.broker.getAccount(), {ok: 1});
  }
});

test('market data gets retry', async () => {
  const {broker, calls} = scripted([new TypeError('fetch failed'), res(200, {SPY: {}})]);
  assert.deepEqual(await broker.getSnapshots(['SPY']), {SPY: {}});
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url.startsWith(`${MARKET_DATA_BASE_URL}/`)));
});

test('a refused get is never fetched or retried', async () => {
  const {broker, calls, sleeps} = scripted([res(200, {})]);
  await assert.rejects(broker.request('https://api.alpaca.markets', 'GET', '/v2/account'), /non-paper/);
  await assert.rejects(broker.trading('GET', '/v2/../x'), /path must start/);
  assert.equal(calls.length, 0);
  assert.deepEqual(sleeps, []);
});

/**
 * @description Every failure that would be retried on a GET.
 * @returns {Array} scripted steps
 */
const retryableFailures = () => [
  new TypeError('fetch failed'),
  new DOMException('timeout', 'TimeoutError'),
  res(429, {message: 'x'}),
  res(502, {message: 'x'}),
  res(503, {message: 'x'}),
  res(504, {message: 'x'}),
  {
    ok: true,
    status: 200,
    text: async () => {
      throw new TypeError('terminated');
    },
  },
];

test('post never retries, and neither does patch, but for a sell order that got a 429', async () => {
  const writes = [
    ['POST', 'buy', b => b.submitOrder(approvedOrder())],
    ['POST', 'sell', b => b.submitOrder(approvedOrder('sell'))],
    ['PATCH', null, b => b.patchAccountConfigurations({no_shorting: true})],
  ];
  for(const [method, side, write] of writes) {
    const steps = retryableFailures().filter(step => side !== 'sell' || step.status !== 429);
    assert.equal(steps.length, side === 'sell' ? 6 : 7);
    for(const step of steps) {
      // Anything after the first attempt would succeed, so a hidden retry could not go unnoticed.
      const {broker, calls, sleeps} = scripted([step, res(200, {id: ID, status: 'canceled'})]);
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(write(broker), undefined, method);
      assert.deepEqual(calls.map(c => c.method), [method]);
      assert.deepEqual(sleeps, []);
    }
  }
});

test('a sell order that got a 429 is sent once more after 2 s, the same; whatever comes back then is final', async () => {
  const limited = res(429, {message: 'too many requests'}, {'Retry-After': '9'});
  const ok = scripted([limited, res(200, openOrder({symbol: 'MSFT', side: 'sell'})), res(500, {})]);
  const approved = approvedOrder('sell');
  assert.equal((await ok.broker.submitOrder(approved)).side, 'sell');
  assert.deepEqual(ok.calls.map(c => [c.method, c.url]), Array(2).fill(['POST', `${PAPER_TRADING_BASE_URL}/v2/orders`]));
  assert.equal(ok.calls[0].body, ok.calls[1].body);
  assert.equal(JSON.parse(ok.calls[0].body).client_order_id, approved.clientOrderId);
  assert.deepEqual(ok.sleeps, [2000]);
  // A body that cannot be read does not make the 429 less certain.
  const unread = scripted([{...limited, text: async () => Promise.reject(new TypeError('terminated'))}, res(200, openOrder())]);
  await unread.broker.submitOrder(approvedOrder('sell'));
  assert.equal(unread.calls.length, 2);

  for(const step of retryableFailures()) {
    const again = scripted([limited, step, res(200, openOrder())]);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(again.broker.submitOrder(approvedOrder('sell')));
    assert.equal(again.calls.length, 2);
    assert.deepEqual(again.sleeps, [2000]);
  }
  // Not for anything else, however it is asked for.
  const {broker, calls} = scripted([limited, res(200, openOrder())]);
  await assert.rejects(broker.trading('POST', '/v2/orders', {side: 'sell'}), /not an allowed write/);
  assert.equal(calls.length, 0);
});

test('a resent sell that is refused as a duplicate may have arrived the first time; nothing else refused is', async () => {
  const limited = res(429, {message: 'too many requests'});
  const twice = res(422, {code: 40010001, message: 'client_order_id must be unique'});
  const failure = async (side, steps) => {
    const {broker} = scripted(steps);
    return broker.submitOrder(approvedOrder(side)).then(() => assert.fail('not refused'), err => err);
  };
  for(const message of ['client_order_id must be unique', 'duplicate client order id', 'Client_Order_ID already exists']) {
    // eslint-disable-next-line no-await-in-loop
    const err = await failure('sell', [limited, res(422, {message})]);
    assert.deepEqual([err instanceof BrokerError, err.status, err.mayHaveArrived], [true, 422, true], message);
  }
  const others = [
    ['sell', [twice]],
    ['buy', [twice]],
    ['buy', [limited, twice]],
    ['sell', [limited, res(422, {message: 'insufficient qty available'})]],
    ['sell', [limited, res(422, {message: 'client_order_id must be at most 48 characters'})]],
    ['sell', [limited, res(403, {message: 'client_order_id must be unique'})]],
    ['sell', [limited, limited]],
  ];
  for(const [side, steps] of others) {
    // eslint-disable-next-line no-await-in-loop
    const err = await failure(side, steps);
    assert.notEqual(err.mayHaveArrived, true, `${side} ${err.message}`);
  }
});

test('sleep is off the instance and never receives the transport', async () => {
  const seen = [];
  const sleep = function sleep(...args) {
    seen.push({self: this, args});
    return Promise.resolve();
  };
  const replies = [res(503, {}), res(200, {})];
  const broker = new PaperBroker(CREDS, async () => replies.shift(), sleep);
  await broker.getAccount();
  assert.equal(seen[0].self === undefined || seen[0].self === globalThis, true);
  assert.deepEqual(seen[0].args, [500]);
  assert.deepEqual(Object.keys(broker), ['mode']);
  assert.equal(Reflect.ownKeys(broker).length, 1);
  assert.equal(broker.sleep, undefined);
});

// ---------------------------------------------------------------- approveCancel

test('approveCancel issues a frozen object with only the facts from openOrders', () => {
  const entry = openOrder();
  // The caller's order lies about everything except the two ids.
  const order = {id: ID, client_order_id: entry.client_order_id, symbol: 'QQQ', side: 'sell', status: 'filled'};
  const {cancel, reasons} = approveCancel({order, reason: 'wash_conflict', openOrders: [null, openOrder({id: 'x'}), entry]});
  assert.deepEqual(reasons, []);
  assert.deepEqual(cancel, {orderId: ID, clientOrderId: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', reason: 'wash_conflict'});
  assert.ok(Object.isFrozen(cancel));
  assert.equal(isGateApprovedCancel(cancel), true);
  assert.equal(isGateApprovedCancel({...cancel}), false);
  assert.equal(isGateApprovedCancel(null), false);
});

test('a lying caller cannot cancel a sell as a buy', () => {
  const entry = openOrder({side: 'sell'});
  const r = approveCancel({order: {...entry, side: 'buy'}, reason: 'wash_conflict', openOrders: [entry]});
  assert.equal(r.cancel, null);
  assert.match(r.reasons.join(), /wash_conflict/);
});

test('cancel refuses untagged order', () => {
  for(const id of ['manual-1', 'xswg-1', 'SWG-c1-entry-0', 'swgx-1', 'day_1', ' day-1', '', null, undefined, 7, ['swg-1']]) {
    const r = approve({client_order_id: id});
    assert.equal(r.cancel, null, String(id));
    assert.ok(r.reasons.length);
  }
});

test('wash_conflict refuses a sell', () => {
  for(const prefix of ['swg', 'day']) {
    const r = approve({side: 'sell', client_order_id: `${prefix}-c1-exit-0`});
    assert.equal(r.cancel, null);
    assert.match(r.reasons.join(), /wash_conflict/);
  }
});

test('reason is bound to side and prefix', () => {
  const allowed = new Set(['wash_conflict swg buy', 'wash_conflict day buy', 'entry_expired day buy', 'reprice_exit day sell']);
  const reasons = ['wash_conflict', 'entry_expired', 'reprice_exit', 'constructor', '__proto__', 'toString', '', undefined, null, {}];
  for(const reason of reasons) {
    for(const prefix of ['swg', 'day']) {
      for(const side of ['buy', 'sell', 'sell_short', undefined]) {
        // Not approve(): its default parameter would turn an undefined reason into wash_conflict.
        const order = openOrder({side, client_order_id: `${prefix}-c1-x-0`});
        const r = approveCancel({order, reason, openOrders: [order]});
        const key = `${String(reason)} ${prefix} ${side}`;
        assert.equal(r.cancel !== null, allowed.has(key), key);
        assert.equal(r.reasons.length === 0, allowed.has(key), key);
      }
    }
  }
});

test('only open statuses are cancellable, and pending_cancel says so', () => {
  for(const status of ['new', 'accepted', 'pending_new', 'accepted_for_bidding', 'partially_filled', 'held']) {
    assert.ok(approve({status}).cancel, status);
  }
  for(const status of ['filled', 'canceled', 'expired', 'rejected', 'replaced', 'pending_replace', 'done_for_day', 'stopped', 'NEW', '', null, undefined]) {
    const r = approve({status});
    assert.equal(r.cancel, null, String(status));
    assert.match(r.reasons.join(), /not open/);
  }
  const pending = approve({status: 'pending_cancel'});
  assert.equal(pending.cancel, null);
  assert.match(pending.reasons.join(), /already pending/);
});

test('the order must match one openOrders entry by id and client_order_id', () => {
  const entry = openOrder();
  const go = (order, openOrders) => approveCancel({order, reason: 'wash_conflict', openOrders});
  assert.ok(go({id: ID, client_order_id: entry.client_order_id}, [entry]).cancel);
  assert.equal(go(entry, []).cancel, null);
  assert.equal(go({...entry, client_order_id: 'swg-c1-entry-1'}, [entry]).cancel, null);
  assert.equal(go({...entry, id: '61e69015-8549-4bfd-b9c3-01e75843f47e'}, [entry]).cancel, null);
  assert.equal(go({id: ID}, [entry]).cancel, null);
  assert.equal(go({id: undefined, client_order_id: undefined}, [{}]).cancel, null);
  const twice = go(entry, [entry, openOrder({client_order_id: 'manual'})]);
  assert.equal(twice.cancel, null);
  assert.match(twice.reasons.join(), /more than one/);
});

test('missing or malformed inputs are refused, not thrown', () => {
  const order = openOrder();
  for(const openOrders of [undefined, null, {}, 'orders', 5, {length: 1, 0: order}, new Map(), [null, undefined, 3, 'x', [], {}]]) {
    const r = approveCancel({order, reason: 'wash_conflict', openOrders});
    assert.equal(r.cancel, null);
    assert.ok(r.reasons.length);
  }
  for(const bad of [undefined, null, 'x', 5, []]) {
    assert.equal(approveCancel({order: bad, reason: 'wash_conflict', openOrders: [order]}).cancel, null);
    assert.equal(approveCancel(bad).cancel, null);
  }
  assert.equal(approveCancel().cancel, null);
  // Values that cannot even be turned into a string.
  for(const bad of [Object.create(null), Symbol('x')]) {
    assert.equal(approve({}, bad).cancel, null);
    assert.equal(approve({status: bad}).cancel, null);
    assert.equal(approve({side: bad, symbol: bad}).cancel, null);
  }
  assert.equal(approve({symbol: undefined}).cancel, null);
  assert.equal(approve({symbol: ''}).cancel, null);
});

test('every field of the matched open order is read exactly once', () => {
  const reads = {};
  const entry = {};
  for(const [key, value] of Object.entries(openOrder())) {
    Object.defineProperty(entry, key, {
      enumerable: true,
      get() {
        reads[key] = (reads[key] || 0) + 1;
        return value;
      },
    });
  }
  const order = {id: ID, client_order_id: 'swg-c1-entry-0'};
  assert.ok(approveCancel({order, reason: 'wash_conflict', openOrders: [openOrder({id: 'x'}), entry]}).cancel);
  assert.deepEqual(reads, {id: 1, client_order_id: 1, symbol: 1, side: 1, status: 1});
});

test('a field that changes between reads cannot change the decision', () => {
  // Second and later reads would turn an untagged sell into a cancellable buy (or the reverse).
  const flips = [
    ['client_order_id', 'manual-1', 'swg-c1-entry-0'],
    ['client_order_id', 'swg-c1-entry-0', 'manual-1'],
    ['side', 'sell', 'buy'],
    ['status', 'filled', 'new'],
    ['symbol', 'SPY', 'QQQ'],
    ['id', ID, 'not-a-uuid'],
  ];
  for(const [key, first, later] of flips) {
    const entry = openOrder();
    let n = 0;
    Object.defineProperty(entry, key, {
      enumerable: true,
      get() {
        n += 1;
        return n === 1 ? first : later;
      },
    });
    const order = {id: ID, client_order_id: 'swg-c1-entry-0'};
    const {cancel} = approveCancel({order, reason: 'wash_conflict', openOrders: [entry]});
    if(cancel) {
      const want = {orderId: ID, clientOrderId: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', reason: 'wash_conflict'};
      assert.deepEqual(cancel, want, key);
    }
    assert.equal(cancel !== null, first === openOrder()[key], `${key} ${first}`);
  }
});

test('an exception while reading any input is a refusal, not a throw', () => {
  const boom = new Error('secret detail');
  const throwing = (target, key) => Object.defineProperty({...target}, key, {
    enumerable: true,
    get() {
      throw boom;
    },
  });
  const {proxy: revoked, revoke} = Proxy.revocable({}, {});
  revoke();
  const good = openOrder();
  const inputs = [
    ...['id', 'client_order_id', 'symbol', 'side', 'status']
      .map(k => ({order: good, reason: 'wash_conflict', openOrders: [throwing(good, k)]})),
    ...['id', 'client_order_id'].map(k => ({order: throwing(good, k), reason: 'wash_conflict', openOrders: [good]})),
    ...['order', 'reason', 'openOrders']
      .map(k => throwing({order: good, reason: 'wash_conflict', openOrders: [good]}, k)),
    {order: good, reason: 'wash_conflict', openOrders: [good, revoked]},
    {order: revoked, reason: 'wash_conflict', openOrders: [good]},
    {order: good, reason: 'wash_conflict', openOrders: revoked},
    revoked,
  ];
  for(const input of inputs) {
    const r = approveCancel(input);
    assert.equal(r.cancel, null);
    assert.equal(r.reasons.length, 1);
    assert.equal(r.reasons[0].includes('secret detail'), false);
  }
});

test('cancel path is a uuid only', async () => {
  const bad = [
    ID.toUpperCase(), ID.replace('e', 'E'), `${ID}/x`, `${ID}?x=1`, `${ID}\n`, ` ${ID}`, `${ID}#`, `${ID}0`, `g${ID.slice(1)}`, ID.replace(/-/g, ''),
    '..', '', '*', 'abc', 5, null, [ID],
  ];
  for(const id of bad) {
    const r = approve({id});
    assert.equal(r.cancel, null, String(id));
    assert.ok(r.reasons.length);
  }
  // The transport refuses DELETE without the module-private capability, whatever the path.
  const {broker, calls} = scripted([res(200, {})]);
  for(const cap of [undefined, Symbol('cancel-write'), 'cancel-write', true]) {
    for(const p of [`/v2/orders/${ID}`, '/v2/orders', '/v2/positions', '/v2/positions/SPY']) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(broker.trading('DELETE', p, undefined, cap), /not an allowed write/);
    }
  }
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------- cancelOrder

test('cancel refuses non-gate object and clones', async () => {
  const {broker, calls} = scripted([res(200, {})]);
  const fixture = new FixtureBroker();
  const {cancel} = approve();
  const proxy = new Proxy(cancel, {});
  const clones = [{...cancel}, Object.freeze({...cancel}), Object.create(cancel), proxy];
  for(const bad of [null, undefined, {}, ID, ...clones, openOrder(), approvedOrder()]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(broker.cancelOrder(bad), /did not come from the risk gate/);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(fixture.cancelOrder(bad), /did not come from the risk gate/);
  }
  assert.equal(calls.length, 0);
});

test('a cancel is never a submittable order, and an approved order is never a cancel', () => {
  const {broker, calls} = scripted([res(200, {})]);
  const {cancel} = approve();
  assert.equal(isGateApproved(cancel), false);
  assert.equal(isGateApprovedCancel(approvedOrder()), false);
  assert.throws(() => broker.submitOrder(cancel), /did not come from the risk gate/);
  assert.equal(calls.length, 0);
});

test('cancel sends one DELETE for the order uuid and returns the re-read order', async () => {
  const canceled = openOrder({status: 'canceled'});
  const {broker, calls, sleeps} = scripted([res(204), res(200, openOrder({status: 'pending_cancel'})), res(200, canceled)]);
  assert.deepEqual(await broker.cancelOrder(approve().cancel), canceled);
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [`DELETE ${ORDER_URL}`, `GET ${ORDER_URL}`, `GET ${ORDER_URL}`]);
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(sleeps, [400]);
});

test('cancel returns re-read order, including one that filled first', async () => {
  const filled = openOrder({status: 'filled', filled_qty: '1'});
  for(const reply of [res(204), res(422, {message: 'order is already filled'}), res(404, {message: 'not found'})]) {
    const {broker, calls, sleeps} = scripted([reply, res(200, filled)]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await broker.cancelOrder(approve().cancel), filled);
    assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET']);
    assert.deepEqual(sleeps, []);
  }
});

test('cancel stops polling on every terminal status', async () => {
  for(const status of ['filled', 'canceled', 'expired', 'rejected', 'replaced']) {
    const {broker, calls} = scripted([res(204), res(200, openOrder({status}))]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await broker.cancelOrder(approve().cancel)).status, status);
    assert.equal(calls.length, 2);
  }
});

test('cancel returns the last read when the order is still not terminal after 5 polls', async () => {
  let n = 0;
  const pending = () => {
    n += 1;
    return res(200, openOrder({status: 'pending_cancel', n}));
  };
  const {broker, calls, sleeps} = scripted([res(204), pending]);
  assert.deepEqual(await broker.cancelOrder(approve().cancel), openOrder({status: 'pending_cancel', n: 5}));
  assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET', 'GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(sleeps, [400, 400, 400, 400]);
});

test('a DELETE refused with 401 or 403 throws without a re-read, even if its body cannot be read', async () => {
  for(const status of [401, 403]) {
    const unreadable = {
      ok: false,
      status,
      text: async () => {
        throw new TypeError('terminated');
      },
    };
    for(const reply of [res(status, {message: 'no'}), unreadable]) {
      const {broker, calls} = scripted([reply, res(200, openOrder({status: 'canceled'}))]);
      const sameStatus = err => err instanceof BrokerError && err.status === status;
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(broker.cancelOrder(approve().cancel), sameStatus);
      assert.equal(calls.length, 1);
    }
  }
});

test('any other DELETE failure goes to the poll loop, and DELETE is never retried', async () => {
  const canceled = openOrder({status: 'canceled'});
  const failures = [...retryableFailures(), ...[400, 404, 408, 422, 500].map(s => res(s, {message: 'no'}))];
  for(const failure of failures) {
    const a = scripted([failure, res(200, canceled)]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await a.broker.cancelOrder(approve().cancel), canceled);
    assert.deepEqual(a.calls.map(c => c.method), ['DELETE', 'GET']);
    assert.deepEqual(a.sleeps, []);

    const b = scripted([failure, res(200, openOrder())]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await b.broker.cancelOrder(approve().cancel)).status, 'new');
    assert.deepEqual(b.calls.map(c => c.method), ['DELETE', 'GET', 'GET', 'GET', 'GET', 'GET']);

    const c = scripted([failure]);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(c.broker.cancelOrder(approve().cancel), {code: 'CANCEL_UNKNOWN'});
    assert.deepEqual(c.calls.map(x => x.method), ['DELETE', 'GET', 'GET', 'GET', 'GET', 'GET']);
  }
});

test('a poll read of another order is a failed poll', async () => {
  const other = '61e69015-8549-4bfd-b9c3-01e75843f47e';
  const canceled = openOrder({status: 'canceled'});
  for(const id of [other, ID.toUpperCase(), undefined, null, [ID]]) {
    const wrong = res(200, openOrder({id, status: 'canceled'}));
    const a = scripted([res(204), wrong, res(200, canceled)]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await a.broker.cancelOrder(approve().cancel), canceled);
    assert.equal(a.calls.length, 3);
    const b = scripted([res(204), wrong]);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(b.broker.cancelOrder(approve().cancel), {code: 'CANCEL_UNKNOWN'});
    assert.equal(b.calls.length, 6);
  }
});

test('a failed poll read counts as one poll, is not retried, and the loop goes on', async () => {
  const canceled = openOrder({status: 'canceled'});
  const failures = [...retryableFailures(), res(404, {message: 'x'}), res(500, {message: 'x'}), res(200), res(200, {})];
  for(const failure of failures) {
    const {broker, calls, sleeps} = scripted([res(204), failure, res(200, canceled)]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await broker.cancelOrder(approve().cancel), canceled);
    assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET', 'GET']);
    assert.deepEqual(sleeps, [400]);
  }
});

test('when later polls fail, cancel returns the last good read', async () => {
  const pending = openOrder({status: 'pending_cancel'});
  const {broker, calls, sleeps} = scripted([res(204), res(200, pending), new TypeError('fetch failed')]);
  assert.deepEqual(await broker.cancelOrder(approve().cancel), pending);
  assert.equal(calls.length, 6);
  assert.deepEqual(sleeps, [400, 400, 400, 400]);
});

test('all polls failing throws CANCEL_UNKNOWN after exactly 1 DELETE and 5 GETs', async () => {
  // An error that (like an invalid-header error) quotes a credential must not reach the caller.
  const leaky = new TypeError(`invalid header ${CREDS.secretKey} ${CREDS.keyId}`);
  for(const deleted of [res(204), res(404, {message: 'x'}), res(422, {message: 'x'})]) {
    for(const failure of [leaky, res(503, {message: CREDS.secretKey}), res(404, {message: 'x'}), res(200)]) {
      const {broker, calls, sleeps} = scripted([deleted, failure]);
      // eslint-disable-next-line no-await-in-loop
      const err = await broker.cancelOrder(approve().cancel).then(() => null, e => e);
      assert.ok(err instanceof CancelUnknownError);
      assert.equal(err.code, 'CANCEL_UNKNOWN');
      assert.equal(err.orderId, ID);
      assert.equal(err.clientOrderId, 'swg-c1-entry-0');
      assert.match(err.message, /cancel was requested but the order state is unknown/);
      const text = inspect(err, {showHidden: true, depth: 10});
      assert.equal(text.includes(CREDS.secretKey) || text.includes(CREDS.keyId), false);
      assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET', 'GET', 'GET', 'GET', 'GET']);
      assert.deepEqual(sleeps, [400, 400, 400, 400]);
    }
  }
});

test('poll reads time out after 5 s; the DELETE and ordinary reads keep 20 s', async (t) => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    timeouts.push(ms);
    return real(ms);
  });
  const timedOut = new DOMException('timeout', 'TimeoutError');
  const a = scripted([res(204), timedOut, res(200, openOrder({status: 'canceled'}))]);
  await a.broker.cancelOrder(approve().cancel);
  assert.deepEqual(timeouts, [20000, 5000, 5000]);
  timeouts.length = 0;
  const b = scripted([res(503, {}), res(200, openOrder())]);
  await b.broker.getOrder(ID);
  assert.deepEqual(timeouts, [20000, 20000]);
});

test('the public getOrder keeps its retries, and callers cannot select single-attempt reads', async () => {
  for(const extra of [[], [Symbol('poll-read')], [{single: true}]]) {
    const {broker, calls, sleeps} = scripted([new TypeError('fetch failed'), res(503, {}), res(200, openOrder())]);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await broker.getOrder(ID, ...extra), openOrder());
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [500, 1500]);
  }
});

test('the poll-read capability unlocks no write', async () => {
  const {broker, calls} = scripted([res(200, {})]);
  const caps = [];
  broker.trading = (method, p, body, cap) => {
    caps.push({method, cap});
    return Promise.resolve(openOrder({status: 'canceled'}));
  };
  await broker.cancelOrder(approve().cancel);
  const poll = caps.find(c => c.method === 'GET').cap;
  assert.equal(typeof poll, 'symbol');
  assert.notEqual(poll, caps.find(c => c.method === 'DELETE').cap);
  const writes = [['DELETE', `/v2/orders/${ID}`], ['POST', '/v2/orders'], ['PATCH', '/v2/account/configurations']];
  for(const [method, p] of writes) {
    const attempt = broker.request(PAPER_TRADING_BASE_URL, method, p, undefined, poll);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(attempt, /not an allowed write/);
  }
  assert.equal(calls.length, 0);
});

test('broker-side cancel checks hold on their own, without the gate', () => {
  const good = {orderId: ID, clientOrderId: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', reason: 'entry_expired'};
  assert.equal(assertCancellable(good), ID);
  const bads = [
    {orderId: `${ID}/../x`},
    {orderId: 'abc'},
    {orderId: ID.toUpperCase()},
    {orderId: [ID]},
    {clientOrderId: 'manual'},
    {clientOrderId: 'swg-c1-entry-0'},
    {clientOrderId: undefined},
    {side: 'sell'},
    {side: undefined},
    {reason: 'reprice_exit'},
    {reason: 'constructor'},
    {reason: ['entry_expired']},
    {side: ['buy']},
    {reason: 'wash_conflict', side: 'sell'},
    {reason: 'reprice_exit', side: 'sell', clientOrderId: 'swg-c1-exit-0'},
    {symbol: ''},
  ];
  for(const bad of bads) {
    assert.throws(() => assertCancellable({...good, ...bad}), /refusing to cancel/, JSON.stringify(bad));
  }
});

test('cancelOrder re-checks the cancel even if the gate registry were fooled', async () => {
  const gatePath = require.resolve('../src/risk-gate');
  const brokerPath = require.resolve('../src/broker');
  const saved = {gate: require.cache[gatePath], broker: require.cache[brokerPath]};
  try {
    delete require.cache[brokerPath];
    require.cache[gatePath] = {...saved.gate, exports: {...saved.gate.exports, isGateApprovedCancel: () => true}};
    // eslint-disable-next-line global-require
    const fooled = require('../src/broker');
    const calls = [];
    const broker = new fooled.PaperBroker(CREDS, async (url) => {
      calls.push(url);
      return res(200, openOrder({status: 'canceled'}));
    });
    const good = {...approve().cancel};
    for(const bad of [{orderId: `${ID}/x`}, {clientOrderId: 'manual'}, {side: 'sell'}, {reason: 'entry_expired'}]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(broker.cancelOrder({...good, ...bad}), /refusing to cancel/);
    }
    assert.equal(calls.length, 0);
    await broker.cancelOrder(good);
    assert.deepEqual(calls, [ORDER_URL, ORDER_URL]);
  } finally {
    require.cache[gatePath] = saved.gate;
    require.cache[brokerPath] = saved.broker;
  }
});

test('even holding the cancel capability, only DELETE of one order uuid is allowed', async () => {
  const {broker, calls} = scripted([res(200, openOrder({status: 'canceled'}))]);
  let capability = null;
  broker.trading = (method, p, body, cap) => {
    capability = capability || cap;
    return Promise.resolve(openOrder({status: 'canceled'}));
  };
  await broker.cancelOrder(approve().cancel);
  assert.equal(typeof capability, 'symbol');
  const tries = [
    ['DELETE', '/v2/orders'], ['DELETE', '/v2/orders/'], ['DELETE', '/v2/positions'], ['DELETE', '/v2/positions/SPY'],
    ['DELETE', `/v2/orders/${ID.toUpperCase()}`], ['DELETE', `/v2/orders/${ID}/x`], ['DELETE', `/v2/orders/${ID}?x=1`], ['DELETE', `/v2/orders/${ID}\n`],
    ['DELETE', `/v1/v2/orders/${ID}`], ['POST', '/v2/orders'], ['PATCH', `/v2/orders/${ID}`],
    ['PATCH', '/v2/account/configurations'],
  ];
  for(const [method, p] of tries) {
    const attempt = broker.request(PAPER_TRADING_BASE_URL, method, p, undefined, capability);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(attempt, /not an allowed write/);
  }
  const onData = broker.request(MARKET_DATA_BASE_URL, 'DELETE', `/v2/orders/${ID}`, undefined, capability);
  await assert.rejects(onData, /read-only/);
  assert.equal(calls.length, 0);
});

test('fixture broker applies the same cancel checks, then refuses', async () => {
  await assert.rejects(new FixtureBroker().cancelOrder(approve().cancel), /fixture broker cannot cancel orders/);
});

// ---------------------------------------------------------------- credentials

test('credentials must be printable non-space ASCII, and the refusal never quotes them', () => {
  const none = async () => {
    throw new Error('unexpected fetch');
  };
  const bads = ['PKabc def', 'PKabc\n', '\nPKabc', 'PKabc\r', '\tPKabc', 'PKabc\u0000', 'PKabc\u007f', 'PKabc\u00e9', 'PKabc\u2028'];
  for(const bad of [...bads, ['PKabc'], {toString: () => 'PKabc'}]) {
    for(const creds of [{...CREDS, keyId: bad}, {...CREDS, secretKey: bad}]) {
      assert.throws(() => new PaperBroker(creds, none), (err) => {
        const text = `${err.message} ${inspect({...err})}`;
        assert.match(err.message, /printable/);
        assert.equal(text.includes('PKabc') || text.includes(CREDS.secretKey) || text.includes(CREDS.keyId), false);
        return true;
      });
    }
  }
  assert.ok(new PaperBroker({keyId: 'PK!~09azAZ', secretKey: 'a+/=~!'}, none));
  assert.throws(() => new PaperBroker({...CREDS, keyId: 'AKLIVE'}, none), /LIVE key/);
  assert.throws(() => new PaperBroker({...CREDS, secretKey: ''}, none), /missing/);
});

test('submitOrder marks what it refuses before sending anything, and nothing else', async () => {
  const {NotSentError} = require('../src/broker'); // eslint-disable-line global-require
  const {broker, calls} = scripted([new TypeError('fetch failed')]);
  for(const bad of [undefined, null, {}, {...approvedOrder()}, 'x']) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(async () => broker.submitOrder(bad), NotSentError);
  }
  assert.throws(() => broker.submitOrder({}), /did not come from the risk gate/);
  assert.equal(calls.length, 0);
  const wasSent = e => !(e instanceof NotSentError) && /fetch failed/.test(e.message);
  await assert.rejects(broker.submitOrder(approvedOrder()), wasSent);
  assert.equal(calls.length, 1);
  await assert.rejects(broker.trading('POST', '/v2/orders', {}), NotSentError);
  const fixture = new FixtureBroker();
  await assert.rejects(fixture.submitOrder({}), NotSentError);
  await assert.rejects(fixture.submitOrder(approvedOrder()), NotSentError);
});
