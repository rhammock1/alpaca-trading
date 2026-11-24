const test = require('node:test');
const assert = require('node:assert/strict');
const {PaperBroker, PAPER_TRADING_BASE_URL} = require('../src/broker');

const CREDS = {keyId: 'PKTEST000000', secretKey: 'secretsecret'};
const T0 = Date.UTC(2026, 10, 23, 14, 30);
const SINCE = new Date(T0 - 1000);

/**
 * @description An order as Alpaca returns it.
 * @param {number} n Order number (its id).
 * @param {string|number} at submitted_at, or milliseconds after T0.
 * @returns {Object} order
 */
const order = (n, at) => ({
  id: `o${n}`,
  client_order_id: `swg-c-${n}`,
  submitted_at: typeof at === 'number' ? new Date(T0 + at).toISOString() : at,
});

/**
 * @description A PaperBroker whose orders endpoint behaves like Alpaca's: `after` is exclusive on submitted_at, oldest
 *   first, at most `limit` rows.
 * @param {Object[]} orders All orders.
 * @param {Function} [intercept] Called with the request number (from 1); a returned response replaces the real one.
 * @returns {{broker: PaperBroker, urls: string[], sleeps: number[]}} broker and recorders
 */
function server(orders, intercept = () => null) {
  const urls = [];
  const sleeps = [];
  const ms = o => Date.parse(o.submitted_at);
  const fake = async (url, init) => {
    urls.push(url);
    assert.equal(init.method, 'GET');
    const special = intercept(urls.length);
    if(special) {
      return special;
    }
    const q = new URL(url).searchParams;
    const after = q.get('after') ? Date.parse(q.get('after')) : -Infinity;
    const until = q.get('until') ? Date.parse(q.get('until')) : Infinity;
    const rows = orders.filter(o => ms(o) > after && ms(o) < until).sort((a, b) => ms(a) - ms(b)).slice(0, Number(q.get('limit')));
    return {ok: true, status: 200, text: async () => JSON.stringify(rows)};
  };
  const broker = new PaperBroker(CREDS, fake, async (d) => {
    sleeps.push(d);
  });
  return {broker, urls, sleeps};
}

/**
 * @description A fixed JSON response.
 * @param {*} body Body.
 * @param {number} [status] HTTP status.
 * @returns {Object} response
 */
const json = (body, status = 200) => ({ok: status < 300, status, text: async () => JSON.stringify(body)});

/**
 * @description The ids 'o0' to 'o<n-1>'.
 * @param {number} n How many.
 * @returns {string[]} ids
 */
const ids = n => Array.from({length: n}, (_, i) => `o${i}`);

test('getOrdersSince: one short page is one request', async () => {
  const {broker, urls} = server([order(0, 0), order(1, 5)]);
  assert.deepEqual((await broker.getOrdersSince(SINCE)).map(o => o.id), ids(2));
  assert.deepEqual(urls, [`${PAPER_TRADING_BASE_URL}/v2/orders?status=all&limit=500&direction=asc&after=${encodeURIComponent(SINCE.toISOString())}`]);
  assert.deepEqual(await server([]).broker.getOrdersSince(SINCE), []);
});

test('getOrdersSince: returns every order across pages, once, oldest first', async () => {
  for(const n of [499, 500, 501, 999, 1000, 1700]) {
    const {broker} = server(Array.from({length: n}, (_, i) => order(i, i * 10)));
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual((await broker.getOrdersSince(SINCE)).map(o => o.id), ids(n), String(n));
  }
});

test('getOrdersSince: equal submitted_at across a page boundary loses nothing', async () => {
  // Orders 450-559 share one timestamp, so the first page ends in the middle of them.
  const orders = Array.from({length: 900}, (_, i) => order(i, i >= 450 && i < 560 ? 4500 : i * 10));
  const {broker, urls} = server(orders);
  assert.deepEqual((await broker.getOrdersSince(SINCE)).map(o => o.id), ids(900));
  assert.equal(urls.length, 2);
});

test('getOrdersSince: sub-millisecond timestamps across a page boundary lose nothing', async () => {
  const at = i => `2026-11-23T14:30:01.123${String(i % 600).padStart(6, '0')}Z`;
  const orders = Array.from({length: 700}, (_, i) => order(i, i >= 400 && i < 600 ? at(i) : i * (i < 400 ? 1 : 10)));
  assert.deepEqual((await server(orders).broker.getOrdersSince(SINCE)).map(o => o.id).sort(), ids(700).sort());
});

test('getOrdersSince: a full page that cannot be paged past throws, it does not loop or truncate', async () => {
  const {broker, urls} = server(Array.from({length: 700}, (_, i) => order(i, 0)));
  await assert.rejects(broker.getOrdersSince(SINCE), /cannot page past/);
  assert.equal(urls.length, 2);
  const noTime = Array.from({length: 500}, (_, i) => ({id: `o${i}`}));
  await assert.rejects(server([], () => json(noTime)).broker.getOrdersSince(SINCE), /submitted_at/);
});

test('getOrdersSince: a hard page cap throws rather than truncating', async () => {
  const {broker, urls} = server(Array.from({length: 12000}, (_, i) => order(i, i * 10)));
  await assert.rejects(broker.getOrdersSince(SINCE), /more than 20 pages of orders/);
  assert.equal(urls.length, 20);
  const most = server(Array.from({length: 9900}, (_, i) => order(i, i * 10)));
  assert.equal((await most.broker.getOrdersSince(SINCE)).length, 9900);
});

test('getOrdersSince: pages keep their read retries, and a failed page fails the whole read', async () => {
  const orders = Array.from({length: 700}, (_, i) => order(i, i * 10));
  const flaky = server(orders, n => (n === 2 ? json({message: 'busy'}, 503) : null));
  assert.equal((await flaky.broker.getOrdersSince(SINCE)).length, 700);
  assert.deepEqual(flaky.sleeps, [500]);
  const down = server(orders, n => (n >= 2 ? json({message: 'busy'}, 503) : null));
  await assert.rejects(down.broker.getOrdersSince(SINCE), /busy/);
  await assert.rejects(server([], () => json({message: 'odd'})).broker.getOrdersSince(SINCE), /unexpected orders response/);
});

test('getOrdersSince: a page boundary never reaches back before the requested date', async () => {
  const at = i => `2026-11-23T14:30:00.000${String(i).padStart(6, '0')}Z`;
  const {broker, urls} = server(Array.from({length: 501}, (_, i) => order(i, i < 500 ? at(i) : 10)));
  // Every order on the first page shares the millisecond right after SINCE; re-reading cannot advance, so it throws.
  await assert.rejects(broker.getOrdersSince(new Date(T0 - 1)), /cannot page past/);
  for(const url of urls) {
    assert.equal(new URL(url).searchParams.get('after'), new Date(T0 - 1).toISOString());
  }
});

test('reads take an end date, and say when there is too much to page through', async () => {
  const orders = Array.from({length: 1200}, (_, i) => order(i, i * 10));
  const {broker, urls} = server(orders);
  const some = await broker.getOrdersSince(SINCE, new Date(T0 + 7000));
  assert.deepEqual(some.map(o => o.id), ids(700));
  assert.ok(urls.every(u => new URL(u).searchParams.get('until') === new Date(T0 + 7000).toISOString()));
  const many = server(Array.from({length: 12000}, (_, i) => order(i, i * 10)));
  await assert.rejects(many.broker.getOrdersSince(SINCE), {code: 'TOO_MANY_ROWS'});
  const asked = [];
  const fills = new PaperBroker(CREDS, async (url) => {
    asked.push(new URL(url).searchParams.get('until'));
    return json(Array.from({length: 100}, (_, i) => ({id: `f${asked.length}-${i}`})));
  });
  await assert.rejects(fills.getFillActivitiesSince(SINCE, new Date(T0)), {code: 'TOO_MANY_ROWS'});
  assert.ok(asked.every(u => u === new Date(T0).toISOString()));
});

test('getOpenOrders: 500 orders may be truncated, so it throws', async () => {
  const rows = n => Array.from({length: n}, (_, i) => order(i, i));
  assert.equal((await server([], () => json(rows(499))).broker.getOpenOrders()).length, 499);
  await assert.rejects(server([], () => json(rows(500))).broker.getOpenOrders(), /500 open orders/);
  await assert.rejects(server([], () => json({message: 'odd'})).broker.getOpenOrders(), /unexpected open orders response/);
});
