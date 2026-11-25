/*
 * The second look: what confirms a stop or target, and at which price it is sold. What counts as already being sold. News
 * that stays unreadable. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {runMonitor} = require('./swing-fixture');
const {ceilCents} = require('../src/executor');
const {PaperBroker, BrokerError} = require('../src/broker');
const {buildDailyReport} = require('../src/report');
const {DEADLINES} = require('../src/deadline');
const h = require('./account-run-helpers');

const {sleep, events, position, LiveBroker, hold, buy, writePlan, writeLedger, setup, checkInSetup} = h;

const T0 = new Date(Date.now() - 30e3).toISOString();
const T1 = new Date(Date.now() - 20e3).toISOString();
const trade = (p, t, quote) => ({latestTrade: {p, t}, prevDailyBar: {c: p}, ...quote ? {latestQuote: quote} : {}});
const QUOTE_400 = {bp: 399.9, ap: 400.1};

/**
 * @description A monitor holding 1 MSFT (stop 370, target 500 unless given), without triggers.
 * @param {Array} reads What each quote read returns for MSFT (the last repeats); a function may throw or hang.
 * @param {Object} [o] {stop, target, deadlines, entries}.
 * @returns {Object} setup with reads (times of each read)
 */
function look(reads, {stop = 370, target = 500, deadlines = {}, entries} = {}) {
  const broker = new LiveBroker({positions: [position('MSFT', 1, 400, 400)], prices: {MSFT: 400}});
  const times = [];
  broker.getSnapshots = async () => {
    const next = reads[Math.min(times.length, reads.length - 1)];
    times.push(Date.now());
    return {MSFT: typeof next === 'function' ? await next() : next};
  };
  const s = setup({broker, deadlines: {secondLookWaitMs: 40, ...deadlines}});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries || [hold('MSFT', stop, target)]);
  s.times = times;
  return s;
}

const limitAt = p => ceilCents(p * 0.99);
const sameTrade = s => events(s.dirs, 'second_look_same_trade');

// ---------------------------------------------------------------- E1

test('E1: the same trade twice is judged by the live quote: a bad print is not sold (R1)', async () => {
  const s = look([trade(360, T0, QUOTE_400)]);
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, []);
  assert.deepEqual(sameTrade(s).map(e => [e.symbol, e.path]), [['MSFT', 'quote']]);
  assert.match(events(s.dirs, 'gate_rejected')[0].reasons.join(), /back above its stop/);
  assert.equal(s.times.length, 2, 'no extra read');
  assert.equal(s.notes.filter(n => /^Couldn't sell MSFT/.test(n.message)).length, 1);
});

test('E1: the same trade twice and a quote past the stop: sold, priced on the quote\'s mid', async () => {
  const s = look([trade(360, T0, {bp: 354, ap: 356})]);
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(s.deps.broker.submitted[0].referencePrice, 355);
  assert.equal(s.deps.broker.submitted[0].limitPrice, limitAt(355));
});

test('E1: an unusable quote waits, reads once more, and a new trade then decides', async () => {
  const unusable = [
    undefined, {bp: 0, ap: 400}, {bp: 400, ap: 0}, {bp: -1, ap: 400}, {bp: 'x', ap: 400}, {bp: 390, ap: 410}, {bp: 401, ap: 400}, {},
  ];
  for(const q of unusable) {
    const s = look([trade(360, T0, q), trade(360, T0, q), trade(400, T1, q)]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent, [], JSON.stringify(q));
    assert.equal(s.times.length, 3);
    assert.ok(s.times[2] - s.times[1] >= 35, 'waited');
    assert.equal(sameTrade(s)[0].path, 'reread_new_trade');
  }
});

test('E1: the spread limit is 2% of mid', async () => {
  for(const [half, calls] of [[3.99, 2], [4.01, 3]]) {
    const s = look([trade(360, T0, {bp: 400 - half, ap: 400 + half})]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.times.length, calls, String(half));
  }
});

test('E1: still the same trade after the wait: sent on it', async () => {
  const s = look([trade(360, T0)]);
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(s.deps.broker.submitted[0].limitPrice, limitAt(360));
  assert.equal(s.times.length, 3);
  assert.deepEqual(sameTrade(s).map(e => e.path), ['still_same_trade']);
});

test('E1: a quote that becomes usable on the extra read decides', async () => {
  const s = look([trade(360, T0), trade(360, T0), trade(360, T0, QUOTE_400)]);
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, []);
  assert.equal(sameTrade(s)[0].path, 'reread_quote');
});

test('E1: an extra read that fails or hangs sends on the first price, within the time budget', async () => {
  for(const bad of [() => {
    throw new Error('down');
  }, () => new Promise(() => {})]) {
    const s = look([trade(360, T0), trade(360, T0), bad], {deadlines: {secondLookMs: 60}});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
    assert.equal(s.times.length, 3, 'one extra read, not retried');
    assert.equal(sameTrade(s)[0].path, 'reread_failed');
  }
});

test('E1: the whole look stays within its total budget; no extra read when it is used up', async () => {
  let n = 0;
  const slow = async () => {
    n += 1;
    await sleep(n === 2 ? 1500 : 0); // the first attempt of the second look times out, the retry answers
    return trade(360, T0);
  };
  // Used up: what is left after the first attempt (400 ms) is less than the wait (600), with room on both sides for a slow machine.
  const s = look([slow], {deadlines: {secondLookMs: 400, secondLookTotalMs: 900, secondLookWaitMs: 600}});
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(n, 3, 'snapshot, timed-out attempt, retry');
  assert.equal(sameTrade(s)[0].path, 'no_time_left');
  assert.equal(DEADLINES.secondLookWaitMs, 2000);
  assert.ok(DEADLINES.secondLookTotalMs <= 15000);
});

test('E1: no attempt outlasts the total budget', async () => {
  let n = 0;
  const s = look([() => {
    n += 1;
    return n === 1 ? trade(360, T0) : new Promise(() => {});
  }], {deadlines: {secondLookMs: 2000, secondLookTotalMs: 80}});
  const at = Date.now();
  await runMonitor(s);
  assert.ok(Date.now() - at < 1000, `${Date.now() - at} ms`);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']], 'on the first price');
  assert.equal(events(s.dirs, 'second_quote_failed').length, 1);
});

test('E1: a trade in the same millisecond but with another timestamp is another trade', async () => {
  const s = look([trade(360, T0.replace('Z', '000001Z')), trade(400, T0.replace('Z', '000002Z'))]);
  await runMonitor(s);
  assert.equal(sameTrade(s).length, 0);
  assert.deepEqual(s.deps.broker.sent, []);
});

// ---------------------------------------------------------------- E2, E3

test('E2: a target is priced and gated on the lower of the two prices (R2)', async () => {
  for(const [first, second, used] of [[505, 800, 505], [520, 505, 505]]) {
    const s = look([trade(first, T0), trade(second, T1)]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent, [['MSFT', 'target']], `${first} ${second}`);
    assert.equal(s.deps.broker.submitted[0].limitPrice, limitAt(used));
    assert.equal(s.deps.broker.submitted[0].referencePrice, used);
  }
});

test('E2: a target judged by the quote is priced on the lower of trade and mid', async () => {
  const s = look([trade(520, T0, {bp: 504, ap: 506})]);
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted[0].limitPrice, limitAt(505));
  const bad = look([trade(520, T0, QUOTE_400)]);
  await runMonitor(bad);
  assert.deepEqual(bad.deps.broker.sent, []);
});

test('E3: refused only when the second price is on the safe side AND more than the band from the first', async () => {
  const cases = [
    // first, second, sold
    [340, 344, true], // 1.2% up, still below the stop
    [300, 370, true], // exactly at the stop
    [369.9, 370.1, true], // S1: hovers around the stop
    [369, 372.69, true], // above the stop, exactly 1% up
    [369, 372.7, false], // above the stop, a little over 1% up
    [360, 400, false], // Q4
    [365, 200, true],
    [520, 500, true], // exactly at the target
    [505, 499.99, true], // below the target, 0.99% down
    [505, 499.94, false],
    [501, 640, true],
  ];
  for(const [first, second, sold] of cases) {
    const s = look([trade(first, T0), trade(second, T1)]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.deps.broker.sent.length === 1, sold, `${first} -> ${second}`);
    const refusals = events(s.dirs, 'gate_rejected').map(r => r.reasons.join());
    assert.equal(refusals.length, sold ? 0 : 1, refusals.join());
    if(!sold) {
      assert.match(refusals[0], /back (above its stop|below its target)/);
    }
  }
});

test('E3: a quote that hovers around the stop sells (S2), priced on its mid', async () => {
  const s = look([trade(369, T0, {bp: 370.2, ap: 370.3})]);
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(s.deps.broker.submitted[0].referencePrice, 370.25);
  assert.equal(s.deps.broker.submitted[0].limitPrice, limitAt(370.25));
});

test('E3: a refused second look does not use up the day\'s "Couldn\'t sell" alert', async () => {
  const s = look([trade(360, T0), trade(400, T1)]);
  await runMonitor(s);
  s.deps.broker.getSnapshots = async () => ({MSFT: trade(360, new Date().toISOString())});
  s.deps.broker.state.clock.is_open = false;
  await runMonitor(s);
  const refusals = s.notes.map(n => n.message).filter(m => /^Couldn't sell MSFT/.test(m));
  assert.deepEqual(refusals.map(m => /market is not open/.test(m)), [false, true]);
});

test('E3: a confirmed stop is gated on the price it was set from; every other gate check still applies', async () => {
  const s = look([trade(340, T0), trade(344, T1)]);
  await runMonitor(s);
  const [o] = s.deps.broker.submitted;
  assert.deepEqual([o.referencePrice, o.limitPrice], [344, limitAt(344)]);

  const closed = look([trade(340, T0), trade(344, T1)]);
  closed.deps.broker.state.clock.is_open = false;
  await runMonitor(closed);
  assert.deepEqual(closed.deps.broker.sent, []);
  const old = t => new Date(Date.now() - t).toISOString();
  const stale = look([trade(340, old(5000e3)), trade(344, old(4000e3))]);
  await runMonitor(stale);
  assert.deepEqual(stale.deps.broker.sent, []);
  assert.match(events(stale.dirs, 'gate_rejected')[0].reasons.join(), /stale/);
});

test('E3: the trigger is the one of the entry the sell came from', async () => {
  const entries = [
    {...hold('MSFT', 200, 900), id: 'other', status: 'expired'},
    hold('MSFT', 370, 500),
  ];
  const s = look([trade(366, T0), trade(368, T1)], {entries}); // below 370, far above the other entry's 200
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
});

// ---------------------------------------------------------------- M1, M2

test('M1: a sell the broker rejected is not being sold: its check-in is made; a timed-out or sent one is not asked about', async () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'});
  const cases = [
    [new Error('422 rejected'), 1],
    [new BrokerError('Alpaca POST /v2/orders failed: nope', 422, null), 1],
    [timeout, 0],
    [new BrokerError('Alpaca POST /v2/orders failed: HTTP 504', 504, null), 0],
    [new TypeError('fetch failed'), 0],
    [new TypeError('terminated'), 0], // the answer's body could not be read
    [new TypeError('x is not a function'), 1],
    [null, 0],
  ];
  for(const [err, calls] of cases) {
    const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
    const {submitOrder} = LiveBroker.prototype;
    broker.submitOrder = async (a) => {
      if(err) {
        throw err;
      }
      return submitOrder.call(broker, a);
    };
    const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500)]});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.calls.length, calls, String(err));
    assert.equal(broker.sent.length, err ? 0 : 1);
    if(calls) {
      assert.equal('pendingSells' in s.calls[0], false);
    }
    assert.ok(events(s.dirs, 'order_error').length <= 1, 'never tried twice in one run');
  }
});

test('M1: a dry run counts its sells as sent, as a paper run would', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
  const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500)]});
  const res = await runMonitor({dryRun: true, ...s});
  assert.equal(res.approved, 1);
  assert.equal(s.calls.length, 0);
});

test('M2: a stop held back by a resting sell far from the market gets its check-in (R5); one near the market does not', async () => {
  for(const [limit, calls] of [['500', 1], ['343', 0], [undefined, 0]]) {
    const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 340)], prices: {MSFT: 340}});
    const id = 'r1';
    broker.state.openOrders = [{id, client_order_id: 'swg-x-target-0', symbol: 'MSFT', side: 'sell', qty: '3', filled_qty: '0', limit_price: limit}];
    const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500)]});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(broker.sent, []);
    assert.equal(s.calls.length, calls, String(limit));
    if(calls) {
      assert.deepEqual(s.calls[0].pendingSells, {MSFT: 3}, 'Claude is told of it');
    }
  }
});

test('M2: without a stop being held back, a resting sell of everything still means no check-in', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 340)], prices: {MSFT: 340}});
  broker.state.openOrders = [{id: 'r1', client_order_id: 'swg-x-target-0', symbol: 'MSFT', side: 'sell', qty: '3', filled_qty: '0', limit_price: '500'}];
  const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 300, 900)]});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
});

// ---------------------------------------------------------------- M3

test('M3: news that fails once is tried again within the budget, with a short timeout per request', async () => {
  const bad = [() => {
    throw new Error('blip');
  }, () => new Promise(() => {}), () => ({nope: 1})];
  for(const first of bad) {
    const broker = new LiveBroker({prices: {NVDA: 180}});
    const asked = [];
    broker.getNews = async (symbols, limit, opts) => {
      asked.push(opts);
      return asked.length === 1 ? first() : {news: []};
    };
    const s = setup({broker, deadlines: {newsRequestMs: 60, triggerDataMs: 1000}});
    writeLedger(s.dirs, {});
    writePlan(s.dirs, [buy('NVDA', 185, 60)]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(broker.sent, [['NVDA', 'entry']]);
    assert.equal(asked.length, 2);
    assert.equal(asked[0].quick, true);
  }
  assert.ok(DEADLINES.newsRequestMs * 2 < DEADLINES.triggerDataMs);
});

test('M3: news that fails twice is not tried a third time, and holds the buy', async () => {
  const broker = new LiveBroker({prices: {NVDA: 180}});
  let n = 0;
  broker.getNews = async () => {
    n += 1;
    throw new Error('down');
  };
  const s = setup({broker});
  writeLedger(s.dirs, {});
  writePlan(s.dirs, [buy('NVDA', 185, 60)]);
  await runMonitor(s);
  assert.equal(n, 2);
  assert.deepEqual(broker.sent, []);
});

test('M3: a quick news read makes one attempt with a 5 s timeout', async () => {
  let n = 0;
  const broker = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async () => {
    n += 1;
    throw new Error('network');
  }, async () => {});
  await assert.rejects(broker.getNews(['SPY'], 5, {quick: true}));
  assert.equal(n, 1);
  await assert.rejects(broker.getNews(['SPY'], 5));
  assert.equal(n, 4);
});

/**
 * @description Journal records of monitor runs; each item says which symbols' buys were held for lack of news ('sent': a
 *   buy was gated; none: no buy was wanted).
 * @param {Array} runs e.g. [['NVDA'], [], ['NVDA'], 'sent'].
 * @param {string} [mode] Run mode.
 * @returns {Object[]} records
 */
const runRecords = (runs, mode = 'paper') => runs.flatMap((symbols, i) => [
  ...symbols === 'sent' ? [{event: 'gate_approved', cycleId: `mn${i}`, order: {side: 'buy', symbol: 'X'}}]
    : symbols.map(symbol => ({event: 'buy_held_no_news', cycleId: `mn${i}`, symbol})),
  {event: 'monitor_end', cycleId: `mn${i}`, mode},
]);

/**
 * @description "Halts and alerts" lines of a report that mention held buys.
 * @param {Object[]} records Records.
 * @returns {string[]} lines
 */
function heldLines(records) {
  const {md} = buildDailyReport({records, plan: null, positions: [], costBasis: null, spend: null, date: '2026-11-24'});
  return md.slice(md.indexOf('## Halts and alerts')).split('\n').filter(l => /buy_held_no_news/.test(l));
}

test('M3: buys held for lack of news are in the daily report once, after 3 runs in a row', () => {
  assert.deepEqual(heldLines(runRecords([['NVDA'], ['NVDA']])), []);
  assert.deepEqual(heldLines(runRecords([['NVDA'], ['NVDA'], 'sent', ['NVDA'], ['NVDA']])), [], 'not in a row');
  assert.equal(heldLines(runRecords([['NVDA'], ['AAPL'], ['NVDA', 'AAPL']])).length, 1);
  const many = heldLines(runRecords([['NVDA'], ['NVDA'], ['NVDA'], 'sent', ['AAPL'], ['AAPL'], ['AAPL'], ['AAPL']]));
  assert.equal(many.length, 1);
  assert.match(many[0], /4 runs in a row/);
  assert.match(many[0], /AAPL, NVDA/);
  assert.deepEqual(heldLines(runRecords([['NVDA'], ['NVDA'], ['NVDA']], 'dry-run')), []);
});

test('M3: only runs in which a buy was wanted count: one without neither breaks a stretch nor adds to it', () => {
  assert.deepEqual(heldLines(runRecords([['NVDA'], [], [], ['NVDA']])), []);
  assert.match(heldLines(runRecords([['NVDA'], [], ['NVDA'], [], ['NVDA']])).join(), /3 runs in a row/);
  const rejected = {event: 'gate_rejected', cycleId: 'mn2', intent: {side: 'buy'}, reasons: []};
  const records = runRecords([['NVDA'], ['NVDA'], [], ['NVDA'], ['NVDA']]);
  assert.deepEqual(heldLines([rejected, ...records]), [], 'a refused buy was wanted, with its news known');
  const sells = [{...rejected, intent: {side: 'sell'}}, {...rejected, intent: null}];
  assert.equal(heldLines([...sells, ...records]).length, 1, 'a sell is no buy');
});
