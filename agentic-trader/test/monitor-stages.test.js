/*
 * Order of work in a monitor run: exits never wait for Claude, and nothing between the gate's snapshot and the gate can
 * hold them up. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor, runWeeklyReview} = require('./swing-fixture');
const {GATE_LOCK_WAIT_MS} = require('../src/monitor-stages');
const {WATCHDOG_MS, HARD_EXIT_MS} = require('../src/watchdog');
const {acquireLock} = require('../src/lock');
const {makeLimits} = require('./helpers');
const h = require('./account-run-helpers');

const {TODAY, sleep, cycleLock, reviewLock, events, readPlan, addDays, position, LiveBroker, hold, buy} = h;
const {writePlan, writeLedger, act, decision, setup, checkInSetup, withNews, reviewSetup} = h;
const {withTrigger, XOM_HOLD, XOM_BOOK} = h;

const held = (price, extra = {}) => new LiveBroker({
  positions: [position('MSFT', 1, 400, price)],
  prices: {MSFT: price, NVDA: 180, ...extra},
});
const BOOK = {MSFT: {qty: 1, avgCost: 400}};

// ---------------------------------------------------------------- stage order

test('a stop is sold before Claude is asked, in the same lock hold as its snapshot', async () => {
  const seen = {};
  const s = checkInSetup((ctx, {deps}) => {
    seen.sentBeforeCall = deps.broker.sent;
  }, {entries: [hold('MSFT', 370, 500), XOM_HOLD, buy('NVDA', 185, 60)], broker: withTrigger(360)});
  writeLedger(s.dirs, XOM_BOOK);
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(seen.sentBeforeCall, [['MSFT', 'stop']], 'sold before the call; the buy waits for Claude');
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop'], ['NVDA', 'entry']]);
  const ids = s.deps.broker.submitted.map(o => o.clientOrderId);
  assert.equal(new Set(ids).size, 2, ids.join());
  ids.forEach(id => assert.match(id, /^swg-.+-(stop|entry)-\d+$/));
});

test('client order ids never repeat between the two stages', async () => {
  const broker = new LiveBroker({
    positions: [position('MSFT', 3, 400, 360), position('AAPL', 1, 200, 200)],
    prices: {MSFT: 360, AAPL: 200},
  });
  broker.state.positions.push(position('XOM', 1, 100, 90));
  broker.state.prices.XOM = 90;
  const entries = [hold('MSFT', 370, 500), hold('AAPL', 180, 300), XOM_HOLD];
  const s = checkInSetup(() => broker.setPrice('AAPL', 150), {broker, entries});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop'], ['AAPL', 'stop']]);
  assert.equal(new Set(broker.submitted.map(o => o.clientOrderId)).size, 2);
});

test('nothing to ask Claude: everything is sent in one lock hold', async () => {
  const broker = held(390);
  const {dirs, deps} = setup({broker});
  writeLedger(dirs, BOOK);
  writePlan(dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 60)]);
  const locks = new Set();
  const {submitOrder} = LiveBroker.prototype;
  broker.submitOrder = async function submit(a) {
    locks.add(fs.readFileSync(cycleLock(dirs), 'utf8'));
    return submitOrder.call(broker, a);
  };
  const res = await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop'], ['NVDA', 'entry']]);
  assert.equal(res.submitted, 2);
  assert.equal(locks.size, 1);
  assert.equal(events(dirs, 'account_lock_reacquired').length, 0);
  assert.equal(events(dirs, 'account_snapshot').length, 1);
});

test('no Claude: the lock is not free for anyone between the snapshot and the exit (P1)', async () => {
  const broker = held(396);
  const {dirs, deps} = setup({broker, edgar: {recentFilings: async () => []}});
  writePlan(dirs, [hold('MSFT', 397, 500)]);
  const taken = [];
  const {getSnapshots, submitOrder} = LiveBroker.prototype;
  broker.getSnapshots = async (symbols) => {
    setTimeout(() => taken.push(acquireLock(cycleLock(dirs)).acquired), 5);
    return getSnapshots.call(broker, symbols);
  };
  broker.submitOrder = async (a) => {
    await sleep(30);
    return submitOrder.call(broker, a);
  };
  await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.ok(taken.length >= 1 && taken.every(x => x === false), taken.join());
});

test('a symbol sold before the call is not ordered again after it, and no false resting-order alert goes out', async () => {
  const broker = withTrigger(360);
  broker.showOrders = true;
  const s = checkInSetup((ctx, {deps}) => {
    deps.broker.state.positions = [{...position('MSFT', 1, 400, 360), qty_available: '0'}, position('XOM', 1, 100, 90)];
  }, {broker, entries: [hold('MSFT', 370, 500), XOM_HOLD]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  const falseAlerts = s.notes.filter(n => /open order is resting|Couldn't sell/.test(n.message));
  assert.deepEqual(falseAlerts, []);

  const lagging = withTrigger(360); // Alpaca shows neither the order nor the fill yet
  const t = checkInSetup(() => [], {broker: lagging, entries: [hold('MSFT', 370, 500), XOM_HOLD]});
  await runMonitor(t);
  assert.equal(t.calls.length, 1);
  assert.deepEqual(lagging.sent, [['MSFT', 'stop']]);
});

test('a stop resting on this run\'s own order is not reported as held back', async () => {
  const broker = withTrigger(360);
  broker.showOrders = true;
  const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500), XOM_HOLD]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.equal(events(s.dirs, 'plan_event').filter(e => e.type === 'stop_suppressed_open_order').length, 0);
  assert.equal(s.notes.filter(n => /open order is resting/.test(n.message)).length, 0, JSON.stringify(s.notes));
});

test('the intent cap is for buys: the sells of neither stage use it up or are held back by it', async () => {
  const run = async (aaplAfter) => {
    const broker = withTrigger(360);
    broker.state.positions.push(position('AAPL', 1, 200, 200));
    broker.state.prices.JPM = 250;
    const limits = {limits: makeLimits({maxProposalsPerCycle: 1}), sha256: 'x'};
    const entries = [hold('MSFT', 370, 500), hold('AAPL', 180, 300), XOM_HOLD, buy('NVDA', 185, 60), buy('JPM', 260, 60)];
    const s = checkInSetup(() => broker.setPrice('AAPL', aaplAfter), {broker, limits, entries});
    writeLedger(s.dirs, {...XOM_BOOK, AAPL: {qty: 1, avgCost: 200}});
    await runMonitor(s);
    const rejected = events(s.dirs, 'gate_rejected');
    assert.deepEqual(rejected.map(r => r.intent.symbol), ['JPM'], JSON.stringify(rejected));
    assert.match(rejected[0].reasons.join(), /maxProposalsPerCycle/);
    return broker.sent;
  };
  assert.deepEqual(await run(200), [['MSFT', 'stop'], ['NVDA', 'entry']]);
  assert.deepEqual(await run(150), [['MSFT', 'stop'], ['AAPL', 'stop'], ['NVDA', 'entry']]);
});

test('a sell the gate refused before the call is tried again after it', async () => {
  const broker = held(360);
  const {getSnapshots} = LiveBroker.prototype;
  let stale = true;
  broker.getSnapshots = async (symbols) => {
    const out = await getSnapshots.call(broker, symbols);
    if(stale) {
      out.MSFT.latestTrade.t = new Date(Date.now() - 3600e3).toISOString();
    }
    return out;
  };
  const s = checkInSetup(() => {
    stale = false;
  }, {broker, entries: [hold('MSFT', 370, 500)]});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
});

test('a price that recovers during the call does not undo the stop: it was already acted on', async () => {
  const broker = withTrigger(360);
  const s = checkInSetup(() => broker.setPrice('MSFT', 380), {broker, entries: [hold('MSFT', 370, 500), XOM_HOLD]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
});

test('hung trigger data (EDGAR, news) is given up on: exits still go', async () => {
  const edgar = {recentFilings: () => new Promise(() => {})};
  const broker = held(396);
  const {dirs, deps} = setup({broker, edgar, deadlines: {triggerDataMs: 50}});
  writePlan(dirs, [hold('MSFT', 397, 500)]);
  await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.ok(events(dirs, 'context_error').some(e => e.source === 'trigger_filings'));
});

test('trigger detection failing does not stop exits or buys', async () => {
  const broker = held(390);
  const {dirs, deps} = setup({broker, edgar: {recentFilings: async () => [{id: 'x'}, {id: 'y'}]}});
  writeLedger(dirs, BOOK);
  writePlan(dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 60)]);
  fs.mkdirSync(path.join(dirs.stateDir, 'edgar-seen.json')); // the save of seen filings throws
  await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop'], ['NVDA', 'entry']]);
});

// ---------------------------------------------------------------- I1: the gate's wait

/**
 * @description A clock whose sleeps advance it instead of waiting.
 * @returns {{now: Function, sleep: Function, total: Function}} clock
 */
function fakeClock() {
  let t = 1e12;
  return {
    now: () => t,
    total: () => t - 1e12,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

test('the gate\'s lock wait outlasts the watchdog', async () => {
  assert.ok(GATE_LOCK_WAIT_MS > WATCHDOG_MS + HARD_EXIT_MS);
  assert.equal(GATE_LOCK_WAIT_MS, 200000);
  const clock = fakeClock();
  let lock = null;
  const s = checkInSetup((ctx, {dirs}) => {
    lock = acquireLock(cycleLock(dirs), {label: 'x'});
  }, {accountLock: clock});
  assert.equal((await runMonitor(s)).halted, 'locked');
  lock.release();
  assert.equal(clock.total(), GATE_LOCK_WAIT_MS);
});

test('exits not sent because the lock stayed held alert separately from the skip, per symbol set', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    s.lock = acquireLock(cycleLock(dirs));
    return [act({symbol: 'MSFT', action: 'trim', target_usd: 100})];
  });
  await runMonitor(s);
  s.lock.release();
  const alerts = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, `alerts-${TODAY}.json`), 'utf8'));
  assert.ok('skip_locked:monitor' in alerts);
  assert.ok('exits_not_sent:MSFT' in alerts, JSON.stringify(alerts));
});

test('a malformed check-in answer cannot break the lock-timeout path', async () => {
  for(const output of [{actions: 'x'}, {actions: [null, {symbol: 5, action: 'exit'}]}, 'text']) {
    const s = setup({broker: held(360)});
    s.deps.engine = {
      kind: 'test',
      checkIn: async () => {
        s.lock = acquireLock(cycleLock(s.dirs));
        return {output, retrievedUrls: [], meta: {}};
      },
    };
    writePlan(s.dirs, [hold('MSFT', 300, 500)]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await runMonitor(s)).halted, 'locked');
    s.lock.release();
  }
});

// ---------------------------------------------------------------- I2: after a call, only buys pay for failures

test('account configuration re-read fails after a check-in: buys halt, the exit goes (P4)', async () => {
  let down = false;
  const broker = held(360);
  const inner = broker.getAccountConfigurations.bind(broker);
  broker.getAccountConfigurations = async () => {
    if(down) {
      throw new Error('timeout');
    }
    return inner();
  };
  const s = checkInSetup(() => {
    down = true;
    broker.setPrice('MSFT', 340);
  }, {broker, entries: [hold('MSFT', 350, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, BOOK);
  const res = await runMonitor(s);
  assert.equal(res.halted, undefined);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  const rejected = events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA');
  assert.match(rejected.reasons.join(), /account configuration/);
});

/**
 * @description Makes every write of equity-hwm.json throw until the returned function is called.
 * @param {Object} dirs Directories (a low mark is stored, so the next update writes).
 * @returns {Function} restore
 */
function breakHwmWrites(dirs) {
  fs.writeFileSync(path.join(dirs.stateDir, 'equity-hwm.json'), '{"hwm":1}');
  const inner = fs.renameSync;
  fs.renameSync = (from, to) => {
    if(String(to).endsWith('equity-hwm.json')) {
      throw new Error('disk full');
    }
    inner(from, to);
  };
  return () => {
    fs.renameSync = inner;
  };
}

test('account configuration reasons from before the call stand when it cannot be re-read', async () => {
  let down = false;
  const broker = held(360);
  broker.state.config.suspend_trade = true;
  const inner = broker.getAccountConfigurations.bind(broker);
  broker.getAccountConfigurations = async () => {
    if(down) {
      throw new Error('timeout');
    }
    return inner();
  };
  const s = checkInSetup(() => {
    down = true;
  }, {broker, entries: [hold('MSFT', 370, 500)]});
  await runMonitor(s);
  assert.equal(events(s.dirs, 'gate_rejected').length, 2, 'refused before the call and after it');
  assert.deepEqual(broker.sent, [], 'last known unsafe');
});

test('reconcile or high-water mark failing after a check-in halts buys only', async () => {
  let restore = () => {};
  const cases = {
    'fill reconcile': ({dirs}) => fs.writeFileSync(path.join(dirs.stateDir, 'fills-seen.json'), '{garbage'),
    'high-water mark': ({dirs}) => {
      restore = breakHwmWrites(dirs);
    },
  };
  for(const [name, change] of Object.entries(cases)) {
    const broker = held(360);
    const s = checkInSetup((ctx, x) => {
      change(x);
      broker.setPrice('MSFT', 340);
    }, {broker, entries: [hold('MSFT', 350, 500), buy('NVDA', 185, 60)]});
    writeLedger(s.dirs, BOOK);
    let res;
    try {
      // eslint-disable-next-line no-await-in-loop
      res = await runMonitor(s);
    } finally {
      restore();
    }
    assert.equal(res.halted, undefined, name);
    assert.deepEqual(broker.sent, [['MSFT', 'stop']], name);
    const rejected = events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA');
    assert.ok(rejected.reasons.some(r => r.includes(name)), JSON.stringify(rejected));
  }
});

test('a high-water mark write that throws never stops a stop in the first stage', async () => {
  const broker = held(390);
  const {dirs, deps} = setup({broker});
  writeLedger(dirs, BOOK);
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  const restore = breakHwmWrites(dirs);
  try {
    await runMonitor({dirs, deps});
  } finally {
    restore();
  }
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
});

test('no broker read but the second look happens between the snapshot and the gate of the sells', async () => {
  const broker = withTrigger(360);
  const reads = [];
  const answered = [];
  for(const m of ['getAccountConfigurations', 'getFillActivitiesSince', 'getOrdersSince', 'getSnapshots', 'getDailyBars',
    'getNews', 'getPositions', 'getAsset', 'getOrder', 'getAccount', 'getClock', 'getOpenOrders']) {
    const inner = broker[m] ? broker[m].bind(broker) : async () => ({news: []});
    broker[m] = async (...a) => {
      reads.push({m, answered: answered.length}); // how many had been answered when it was made
      await sleep(2);
      answered.push(m);
      return inner(...a);
    };
  }
  const {submitOrder} = LiveBroker.prototype;
  const tail = [];
  broker.submitOrder = async (a) => {
    // Those made together with the positions are the snapshot's own.
    const i = reads.findLastIndex(r => r.m === 'getPositions');
    tail.push(reads.slice(i).filter(r => r.answered > reads[i].answered).map(r => r.m).sort());
    return submitOrder.call(broker, a);
  };
  const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500), XOM_HOLD, buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, XOM_BOOK);
  await runMonitor(s);
  // A sell: only a stop's second look at its price. A buy waits for what only buys need, read once the sells are out.
  assert.deepEqual(broker.sent, [['MSFT', 'stop'], ['NVDA', 'entry']]);
  assert.deepEqual(tail, [['getSnapshots'], ['getDailyBars', 'getOrdersSince']]);
});

// ---------------------------------------------------------------- I3: filings

const FILING = {id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'};

/**
 * @description A run whose only trigger is a new filing of MSFT.
 * @param {Function} during Called with (n, s) for the n-th Claude call.
 * @param {Object} [over] Dependency overrides.
 * @returns {Object} setup, with seen() reading edgar-seen.json
 */
function filingSetup(during, over = {}) {
  const s = setup({
    broker: held(399),
    edgar: {recentFilings: async () => [FILING]},
    engine: {
      kind: 'test',
      checkIn: async () => {
        s.n += 1;
        return during(s.n, s);
      },
    },
    ...over,
  });
  s.n = 0;
  s.seen = () => JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), 'utf8')).MSFT;
  fs.writeFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), JSON.stringify({MSFT: ['edgar:old']}));
  writePlan(s.dirs, [hold('MSFT', 370, 500)]);
  return s;
}

test('a filing whose check-in could not be applied stays new (P2, P2b, engine error)', async () => {
  const cases = {
    lock: async (n, s) => {
      if(n === 1) {
        s.lock = acquireLock(cycleLock(s.dirs));
        setTimeout(s.lock.release, 100);
      }
      return decision([]);
    },
    stale: async (n, s) => {
      if(n === 1) {
        writePlan(s.dirs, [hold('MSFT', 371, 500)], {reviewId: 'rv2'});
      }
      return decision([act({symbol: 'MSFT', action: 'hold'})]);
    },
    throws: async (n) => {
      if(n === 1) {
        throw new Error('x');
      }
      return decision([]);
    },
  };
  for(const [name, during] of Object.entries(cases)) {
    const s = filingSetup(during);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.seen(), ['edgar:old'], name);
    // eslint-disable-next-line no-await-in-loop
    await sleep(150);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.n, 2, `${name}: asked again`);
    assert.ok(s.seen().includes('edgar:new'), name);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.n, 2, `${name}: handled once`);
  }
});

test('filings are saved at once when no check-in is made for them: no key, caps, not a trigger', async () => {
  const noKey = filingSetup(async () => decision([]), {anthropicKey: null});
  await runMonitor(noKey);
  assert.ok(noKey.seen().includes('edgar:new'));

  const capped = filingSetup(async () => decision([]));
  capped.deps.config = {...capped.deps.config, checkIns: {maxPerDay: 0, maxPerWeek: 0}};
  await runMonitor(capped);
  assert.ok(capped.seen().includes('edgar:new'));

  const seeded = filingSetup(async () => decision([]));
  fs.writeFileSync(path.join(seeded.dirs.stateDir, 'edgar-seen.json'), '{}');
  await runMonitor(seeded);
  assert.ok(seeded.seen().includes('edgar:new'));
  assert.equal(seeded.n, 0);
});

test('a filing with a check-in that gave no usable output is handled', async () => {
  const s = filingSetup(async () => ({output: null, error: 'x', meta: {}}));
  await runMonitor(s);
  assert.ok(s.seen().includes('edgar:new'));
  await runMonitor(s);
  assert.equal(s.n, 1);
});

// ---------------------------------------------------------------- minors

test('planning failing after the merge falls back to the plan before it', async () => {
  const broker = held(360);
  const s = checkInSetup(() => {
    broker.setPrice('MSFT', 340);
    return [act({symbol: 'MSFT', action: 'hold', exit_plan: {stop_price: 330, target_price: 520, review_by: addDays(TODAY, 9)}})];
  }, {broker, entries: [hold('MSFT', 350, 500)]});
  // A merged plan that planIntents cannot read.
  s.deps.mergeCheckIn = (plan) => {
    const bad = {
      ...plan.entries[0],
      get exitPlan() {
        throw new Error('poisoned plan');
      },
    };
    return {...plan, entries: [bad]};
  };
  await runMonitor(s);
  assert.equal(events(s.dirs, 'plan_merged').length, 1, 'the merge itself happened');
  assert.deepEqual(broker.sent, [['MSFT', 'stop']], 'the stop of the plan before the merge (350)');
  assert.ok(events(s.dirs, 'checkin_error').some(e => /poisoned/.test(e.error)));
});

/**
 * @description Journals an order another run submitted.
 * @param {Object} dirs Directories.
 * @param {Object} o {ageMs, symbol, orderId}.
 */
function otherRunOrdered(dirs, {ageMs, symbol, orderId}) {
  const row = {ts: new Date(Date.now() - ageMs).toISOString(), cycleId: 'mn-other', event: 'order_submitted', symbol, orderId};
  fs.appendFileSync(path.join(dirs.logDir, `${TODAY}.jsonl`), `${JSON.stringify(row)}\n`);
}

test('a just-placed order of another run holds back a buy always, a sell only while Alpaca does not list it', async () => {
  const run = async ({listed, ageMs}) => {
    const broker = held(390);
    const at = new Date().toISOString();
    const own = {client_order_id: 'swg-other-entry-0', qty: '1', status: 'canceled', filled_qty: '0'};
    const order = (id, symbol, side) => ({...own, id, symbol, side, submitted_at: at, created_at: at});
    broker.state.orders = listed ? [order('o-msft', 'MSFT', 'sell'), order('o-nvda', 'NVDA', 'buy')] : [];
    const {dirs, deps} = setup({broker});
    writeLedger(dirs, BOOK);
    writePlan(dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 60)]);
    otherRunOrdered(dirs, {ageMs, symbol: 'MSFT', orderId: 'o-msft'});
    otherRunOrdered(dirs, {ageMs, symbol: 'NVDA', orderId: 'o-nvda'});
    await runMonitor({dirs, deps});
    return {sent: broker.sent.map(([x]) => x), skipped: events(dirs, 'order_skipped_recent').map(e => e.symbol)};
  };
  assert.deepEqual(await run({listed: false, ageMs: 5e3}), {sent: [], skipped: ['MSFT', 'NVDA']});
  assert.deepEqual(await run({listed: true, ageMs: 5e3}), {sent: ['MSFT'], skipped: ['NVDA']});
  assert.deepEqual(await run({listed: false, ageMs: 61e3}), {sent: ['MSFT', 'NVDA'], skipped: []});
  assert.deepEqual(await run({listed: false, ageMs: -30e3}), {sent: ['MSFT', 'NVDA'], skipped: []}, 'a time in the future is ignored');
});

test('a review save retries a failed snapshot three times, releasing the lock in between, before giving up', async () => {
  for(const [failures, saved] of [[3, true], [4, false]]) {
    const waits = [];
    const lockedWhileWaiting = [];
    const s = reviewSetup((ctx, {deps}) => {
      const inner = deps.broker.getPositions.bind(deps.broker);
      deps.broker.getPositions = async () => {
        if(waits.length < failures) { // every read of that many tries
          throw new Error('positions down');
        }
        return inner();
      };
    });
    s.deps.retryWait = async (ms) => {
      waits.push(ms);
      lockedWhileWaiting.push(fs.existsSync(cycleLock(s.dirs)));
    };
    writePlan(s.dirs, [hold('MSFT', 300, 500)]);
    // eslint-disable-next-line no-await-in-loop
    const res = await runWeeklyReview(s);
    assert.equal(waits.length, 3);
    assert.ok(waits.every(ms => ms > 0));
    assert.deepEqual(lockedWhileWaiting, [false, false, false]);
    assert.equal(readPlan(s.dirs).reviewId === res.reviewId, saved);
  }
});

// ---------------------------------------------------------------- deadlines

test('a hung check-in is abandoned at its deadline: the run goes on, buys go, and it counts toward the caps', async () => {
  let signal = null;
  const s = setup({broker: held(360), deadlines: {checkInMs: 80, graceMs: 20}});
  s.deps.engine = {
    kind: 'test',
    checkIn: (ctx, opts) => {
      ({signal} = opts);
      return new Promise(() => {});
    },
  };
  writeLedger(s.dirs, BOOK);
  writePlan(s.dirs, [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]);
  const res = await runMonitor(s);
  assert.equal(res.halted, undefined);
  assert.equal(signal.aborted, true, 'the request is cancelled, so the process can end');
  assert.deepEqual(s.deps.broker.sent, [['NVDA', 'entry']]);
  assert.match(events(s.dirs, 'checkin_error')[0].error, /abandoned/);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  const caps = fs.readdirSync(s.dirs.stateDir).find(f => f.startsWith('checkins-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, caps), 'utf8')).days[TODAY], 1);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`)), false);
});

test('an answer that arrives after the deadline changes nothing', async () => {
  let answer = null;
  const s = setup({broker: held(360), deadlines: {checkInMs: 50, graceMs: 10}});
  s.deps.engine = {
    kind: 'test',
    checkIn: () => new Promise((resolve) => {
      answer = () => resolve(decision([act({symbol: 'MSFT', action: 'exit'})]));
    }),
  };
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  await runMonitor(s);
  const files = () => fs.readdirSync(s.dirs.stateDir).map(f => [f, fs.statSync(path.join(s.dirs.stateDir, f)).mtimeMs]);
  const before = files();
  answer();
  await sleep(50);
  assert.deepEqual(files(), before);
  assert.equal(readPlan(s.dirs).entries[0].action, 'hold');
});

test('a hung weekly review is abandoned at its own deadline: plan unchanged, reported, lock free', async () => {
  const s = reviewSetup(() => new Promise(() => {}), {deadlines: {reviewMs: 50, graceMs: 10}});
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  const res = await runWeeklyReview(s);
  assert.match(res.error, /abandoned/);
  assert.equal(readPlan(s.dirs).reviewId, 'rv1');
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  assert.ok(s.notes.some(n => /Weekly review failed/.test(n.message)));
});

test('default deadlines: 5 minutes for a check-in, 15 for a review', () => {
  const {DEADLINES} = require('../src/deadline'); // eslint-disable-line global-require
  assert.equal(DEADLINES.checkInMs, 300000);
  assert.equal(DEADLINES.reviewMs, 900000);
});

test('news for the check-in is part of its deadline', async () => {
  const broker = withNews(held(360));
  const {getNews} = broker;
  let n = 0;
  broker.getNews = (...a) => {
    n += 1;
    return n === 1 ? new Promise(() => {}) : getNews(...a);
  };
  const s = checkInSetup(() => [], {broker, deadlines: {checkInMs: 50, graceMs: 10}});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.equal(events(s.dirs, 'monitor_end').length, 1);

  const slow = withNews(held(360));
  const read = slow.getNews;
  slow.getNews = async (...a) => {
    await sleep(120);
    return read(...a);
  };
  const t = checkInSetup(() => [], {broker: slow, deadlines: {checkInMs: 40, graceMs: 10}});
  await runMonitor(t);
  await sleep(150);
  assert.equal(t.calls.length, 0, 'Claude is not called once the deadline has passed');
});
