/*
 * How long the first sell waits when Alpaca is slow: every read of a run parks, and all that are parked are answered together
 * in rounds, so the number of rounds before a sell is the number of reads it waits for one after the other. The safety of
 * reading in parallel: what is compared, gated and reported is as if the reads were made one by one. No network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {openAccountSession} = require('../src/account-session');
const {getAgent} = require('../src/agents');
const {buildSnapshot} = require('../src/cycle');
const {runMonitor} = require('../src/monitor');
const {BrokerError} = require('../src/broker');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');
const h = require('./account-run-helpers');
const {Exchange, migratedState, daySync, swingOn, daysAgo} = require('./exchange');

const {hold, buy, writePlan, sleep} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const down = what => new BrokerError(`${what} down`, 503, null);
const METHODS = ['getAccountConfigurations', 'patchAccountConfigurations', 'getAccount', 'getClock', 'getPositions', 'getOpenOrders',
  'getOrdersSince', 'getFillActivitiesSince', 'getSnapshots', 'getDailyBars', 'getAsset', 'getOrder', 'submitOrder'];

/**
 * @description Swing holds 0.5 SPY (bought at 600, stop 570), day 2, and swing wants NVDA. It ran before, so its books are warm.
 * @param {Object} [o] {price, startDaysAgo, entries, ...dependency overrides}.
 * @returns {Promise<Object>} setup, with ex
 */
async function warm({price = 560, startDaysAgo = 10, entries = [hold('SPY', 570, 700), buy('NVDA', 185, 60)], ...over} = {}) {
  const ex = new Exchange({prices: {SPY: 610, MSFT: 400, NVDA: 180}});
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
  ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 2, price: 590, at: daysAgo(1)});
  const dayDir = migratedState(ex, 'day', {startDaysAgo});
  await daySync(ex, dayDir);
  const stateDir = migratedState(ex, 'swing', {startDaysAgo});
  const s = swingOn(ex, {...over, stateDir, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, []);
  await runMonitor(s);
  writePlan(s.dirs, entries);
  ex.state.prices.SPY = price;
  s.notes.length = 0;
  return {...s, ex};
}

/**
 * @description Runs the monitor with every call to Alpaca parked until all that can be made have been.
 * @param {Object} s Setup.
 * @param {Object} [o] {during: called with (round number, names) before a round is answered, dryRun}.
 * @returns {Promise<{rounds: string[][], result: Object}>} the calls answered together, sorted, up to the end of the run
 */
async function inRounds(s, {during = () => {}, dryRun = false} = {}) {
  const {ex} = s;
  const inner = new Map(METHODS.map(m => [m, ex[m]]));
  let parked = [];
  METHODS.forEach((m) => {
    ex[m] = (...args) => new Promise((resolve, reject) => {
      parked.push({m, go: () => inner.get(m).apply(ex, args).then(resolve, reject)});
    });
  });
  const rounds = [];
  let isOver = false;
  const run = runMonitor({...s, dryRun}).finally(() => {
    isOver = true;
  });
  let quiet = 0;
  while(!isOver) {
    const before = parked.length;
    // eslint-disable-next-line no-await-in-loop
    await sleep(5);
    quiet = parked.length && parked.length === before ? quiet + 1 : 0;
    if(quiet >= 4) {
      const round = parked;
      parked = [];
      quiet = 0;
      const names = round.map(c => c.m).sort();
      rounds.push(names);
      during(rounds.length, names);
      round.forEach(c => c.go());
    }
  }
  const result = await run;
  inner.forEach((f, m) => {
    ex[m] = f;
  });
  return {rounds, result};
}

/**
 * @param {string[][]} rounds Rounds.
 * @returns {number} how many rounds came before the one with the first order
 */
const before = rounds => rounds.findIndex(names => names.includes('submitOrder'));
// (The settled-cash fills are in the list that the sync read.)
const SNAPSHOT = ['getAccount', 'getAsset', 'getAsset', 'getClock', 'getOpenOrders', 'getOrdersSince', 'getPositions', 'getSnapshots'];

test('I4: the first sell waits for 4 reads, one after the other: orders, fills, the account, the second look', async () => {
  const s = await warm();
  const {rounds, result} = await inRounds(s);
  assert.deepEqual(rounds.slice(0, 5), [
    ['getAccountConfigurations', 'getOpenOrders', 'getOrdersSince'],
    ['getFillActivitiesSince'],
    SNAPSHOT,
    ['getSnapshots'],
    ['submitOrder'],
  ]);
  // Then what only buys need.
  assert.deepEqual(rounds.slice(5), [['getDailyBars', 'getOrdersSince'], ['submitOrder']]);
  assert.equal(result.submitted, 2);
  assert.deepEqual(s.ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
});

test('I4: with a dispute it waits for 7: the second look is made after the second sync\'s fills', async () => {
  for(const extra of [{SPY: 1}, {MSFT: 2}, {SPY: 1, MSFT: -1}]) {
    /* eslint-disable no-await-in-loop */
    const s = await warm();
    s.ex.extra = extra;
    const {rounds, result} = await inRounds(s);
    const name = JSON.stringify({extra, rounds});
    assert.equal(before(rounds), 7, name);
    assert.deepEqual(rounds.slice(2, 6), [SNAPSHOT, ['getOpenOrders', 'getOrdersSince'], ['getFillActivitiesSince'], SNAPSHOT], name);
    assert.equal(s.ex.sent[0][0], 'SPY', name);
    assert.ok(result.submitted >= 1, name);
    /* eslint-enable no-await-in-loop */
  }
});

// ---------------------------------------------------------------- failures are what they are one by one

const FAILED = {
  getClock: {halted: 'snapshot failed'},
  getAccount: {halted: 'snapshot failed'},
  getSnapshots: {halted: 'snapshot failed'},
  getOpenOrders: {halted: 'attribution sync failed'},
  getOrdersSince: {halted: 'attribution sync failed'},
  getFillActivitiesSince: {halted: 'attribution sync failed'},
  getPositions: {halted: 'snapshot failed'},
  getAccountConfigurations: {halted: 'account config check failed'},
};

test('I4: a read that fails does what it did one by one: no snapshot, no orders, and one alert about it', async () => {
  for(const [name, {halted}] of Object.entries(FAILED)) {
    /* eslint-disable no-await-in-loop */
    const s = await warm();
    s.ex[name] = async () => {
      throw down(name);
    };
    const r = await runMonitor(s);
    assert.equal(r.halted, halted, name);
    assert.deepEqual(s.ex.sent, [], name);
    const [abort] = events(s, 'abort');
    assert.match(abort.error, new RegExp(`${name} down`), name);
    assert.equal(s.notes.length, 1, `${name} ${JSON.stringify(s.notes)}`);
    /* eslint-enable no-await-in-loop */
  }
});

test('I4: when several reads fail the first one counts, as it would one by one', async () => {
  const s = await warm();
  ['getOpenOrders', 'getOrdersSince', 'getFillActivitiesSince', 'getAccountConfigurations'].forEach((name) => {
    s.ex[name] = async () => {
      throw down(name);
    };
  });
  const r = await runMonitor(s);
  assert.equal(r.halted, 'account config check failed');
  assert.deepEqual(events(s, 'attribution_sync_failed'), []);
  assert.equal(s.notes.length, 1, JSON.stringify(s.notes));
  const t = await warm();
  ['getAccount', 'getAsset', 'getOrdersAnew', 'getFillActivitiesSince'].forEach((name) => {
    const inner = t.ex[name];
    let n = 0;
    t.ex[name] = async (...args) => {
      n += 1;
      if(name === 'getFillActivitiesSince' && n === 1) {
        return inner.apply(t.ex, args); // the sync's
      }
      throw down(name);
    };
  });
  assert.equal((await runMonitor(t)).halted, 'snapshot failed');
  assert.match(events(t, 'abort')[0].error, /getAccount down/);
  assert.deepEqual(events(t, 'asset_lookup_failed'), [], 'not reached');
  assert.deepEqual(events(t, 'settled_cash_unknown'), []);
});

test('I4: the week\'s orders that cannot be read fail the snapshot; a missing asset or settled cash do not', async () => {
  const s = await warm();
  const list = s.ex.getOrdersSince.bind(s.ex);
  let n = 0;
  s.ex.getOrdersSince = async (...args) => {
    n += 1;
    if(n === 2) {
      throw down('week');
    }
    return list(...args);
  };
  assert.equal((await runMonitor(s)).halted, 'snapshot failed');
  assert.match(events(s, 'abort')[0].error, /week down/);

  const a = await warm();
  a.ex.getAsset = async () => {
    throw down('asset');
  };
  await runMonitor(a);
  assert.deepEqual(events(a, 'asset_lookup_failed').map(e => e.symbol).sort(), ['NVDA', 'SPY']);
  assert.deepEqual(events(a, 'sell_without_asset_data').map(e => [e.symbol, e.kind]), [['SPY', 'stop']], 'sold all the same');
  assert.deepEqual(a.ex.sent.map(x => [x[0], x[1]]), [['SPY', 'sell']]);
  assert.equal(a.ex.sent.length, 1, 'no buys');

  // The settled cash, when its fills are in no list that a sync read.
  const c = await warm({startDaysAgo: 2});
  const fills = c.ex.getFillActivitiesSince.bind(c.ex);
  c.ex.getFillActivitiesSince = async (...args) => {
    if(args[0].getTime() < daysAgo(3.9).getTime()) {
      throw down('fills');
    }
    return fills(...args);
  };
  await runMonitor(c);
  assert.equal(events(c, 'settled_cash_unknown').length, 1);
  assert.deepEqual(c.ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
});

test('I4: what only buys need: bars or order fills that cannot be read stop buys, after the sells', async () => {
  const s = await warm();
  s.ex.getDailyBars = async () => {
    throw down('bars');
  };
  await runMonitor(s);
  assert.deepEqual(s.ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
  assert.match(events(s, 'gate_rejected')[0].reasons.join(), /average dollar volume/i);

  const t = await warm();
  const list = t.ex.getOrdersSince.bind(t.ex);
  let n = 0;
  t.ex.getOrdersSince = async (...args) => {
    n += 1;
    if(n === 3) {
      assert.equal(t.ex.sent.length, 1, 'after the sell');
      throw down('order fills');
    }
    return list(...args);
  };
  const r = await runMonitor(t);
  assert.equal(n, 3);
  assert.deepEqual(t.ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
  assert.match(events(t, 'gate_rejected')[0].reasons.join(), /fill reconcile failed/);
  assert.ok(r.buyHaltReasons.includes('fill reconcile failed'));
  assert.equal(events(t, 'reconcile_error').length, 1);
  assert.equal(t.notes.filter(x => /fill reconcile failed/.test(x.message)).length, 1);
});

test('I4: order fills are journaled however a stage ends, and no bars are read when nothing is bought', async () => {
  const s = await warm({entries: [hold('SPY', 500, 700)]});
  s.ex.trade({tag: 'swg-c5-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 560});
  const {rounds} = await inRounds(s);
  assert.ok(!rounds.flat().includes('getDailyBars'), JSON.stringify(rounds));
  assert.equal(events(s, 'fill').length, 1);
  const names = events(s).map(e => e.event);
  assert.ok(names.lastIndexOf('fill') < names.lastIndexOf('monitor_end'));

  for(const breakIt of [t => fs.rmSync(path.join(t.dirs.stateDir, 'plan.json')), (t) => {
    t.ex.getClock = async () => {
      throw down('clock');
    };
  }]) {
    /* eslint-disable no-await-in-loop */
    const t = await warm();
    t.ex.trade({tag: 'swg-c5-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 560});
    breakIt(t);
    await runMonitor(t);
    assert.deepEqual(t.ex.sent, []);
    assert.equal(events(t, 'fill').length, 1);
    /* eslint-enable no-await-in-loop */
  }
  const dry = await warm();
  dry.ex.trade({tag: 'swg-c5-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 560});
  await runMonitor({...dry, dryRun: true});
  assert.deepEqual(events(dry, 'fill'), []);
});

// ---------------------------------------------------------------- the account configuration, read alongside the sync

test('I4: until the configuration is there nothing is written, journaled or alerted; if it fails nothing ever is', async () => {
  for(const fails of [true, false]) {
    /* eslint-disable no-await-in-loop */
    const s = await warm();
    s.ex.trade({tag: 'swg-c5-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 560});
    fs.appendFileSync(path.join(s.dirs.stateDir, 'order-plan.json'), '{garbage'); // noted by any sync
    const snapshotOf = () => ['ledger.jsonl', 'order-agent.json', 'cost-basis.json', 'fills-seen.json']
      .map(f => fs.readFileSync(path.join(s.dirs.stateDir, f), 'utf8')).join('\n');
    const start = snapshotOf();
    const noted = events(s).length;
    const isUsual = e => /^(monitor_start|edgar_skipped)$/.test(e);
    const since = () => events(s).slice(noted).map(e => e.event).filter(e => !isUsual(e));
    const asked = [];
    ['getOpenOrders', 'getOrdersSince', 'getFillActivitiesSince'].forEach((name) => {
      const inner = s.ex[name].bind(s.ex);
      s.ex[name] = async (...args) => {
        asked.push(name);
        return inner(...args);
      };
    });
    const config = s.ex.getAccountConfigurations.bind(s.ex);
    s.ex.getAccountConfigurations = async () => {
      await sleep(60);
      assert.deepEqual(asked, ['getOpenOrders', 'getOrdersSince'], 'the fills wait');
      assert.equal(snapshotOf(), start);
      assert.deepEqual(since(), []);
      if(fails) {
        throw down('config');
      }
      return config();
    };
    const r = await runMonitor(s);
    const names = since();
    if(fails) {
      assert.equal(r.halted, 'account config check failed');
      assert.equal(snapshotOf(), start);
      assert.deepEqual(asked, ['getOpenOrders', 'getOrdersSince']);
      assert.deepEqual(names, ['abort']);
      assert.deepEqual(s.notes.map(n => /account configuration check failed/.test(n.message)), [true]);
    } else {
      assert.notEqual(snapshotOf(), start);
      assert.ok(names.indexOf('account_config') < names.indexOf('order_plan_unreadable'), names.join());
      assert.ok(names.includes('order_plan_unreadable'), names.join());
    }
    /* eslint-enable no-await-in-loop */
  }
});

test('I4: a configuration that fails ends the run at once, whatever the orders do', async () => {
  const s = await warm();
  s.ex.getAccountConfigurations = async () => {
    throw down('config');
  };
  s.ex.getOpenOrders = () => new Promise(() => {});
  assert.equal((await runMonitor(s)).halted, 'account config check failed');
  const files = fs.readdirSync(s.dirs.stateDir);
  assert.ok(!files.includes('cycle.lock'), 'released');
});

// ---------------------------------------------------------------- positions after fills

/**
 * @description Has something happen while a method's n-th call is being answered: Alpaca reads its answer, then it happens.
 * @param {Exchange} ex Exchange.
 * @param {string} name Method.
 * @param {number} nth Which call.
 * @param {Function} happens What.
 * @returns {Function} how many calls there were
 */
function afterAnswer(ex, name, nth, happens) {
  const inner = ex[name].bind(ex);
  let n = 0;
  ex[name] = async (...args) => {
    n += 1;
    const isIt = n === nth;
    const answer = await inner(...args);
    if(isIt) {
      happens();
    }
    return answer;
  };
  return () => n;
}

test('I4: a fill between the positions and the fills of a second look cannot hide a shortage', async () => {
  // 0.5 is missing: short. While the second look is made the day agent sells 1 of its 2: positions from before it and fills from
  // after it would together show 0.5 too many, and swing could sell shares of the day agent's.
  const s = await warm();
  s.ex.extra = {SPY: -0.5};
  const order = s.ex.place({tag: 'day-c5-target-0', symbol: 'SPY', side: 'sell', qty: 1, limit: 559});
  const fills = s.ex.getFillActivitiesSince.bind(s.ex);
  s.ex.getFillActivitiesSince = async (...args) => {
    await sleep(20); // answered after positions asked for at the same time would be
    return fills(...args);
  };
  const looks = afterAnswer(s.ex, 'getPositions', 2, () => s.ex.fill(order));
  await runMonitor(s);
  assert.equal(looks(), 2);
  assert.deepEqual(s.ex.sent.filter(o => o[1] === 'sell'), []);
  assert.equal(events(s, 'attribution').at(-1).disputed.SPY, 'short');
});

test('I4: every look\'s positions are asked for once the sync\'s fills, and the orders it looks up, have been answered', async () => {
  const odd = {id: 'late', activity_type: 'FILL', order_id: 'gone', symbol: 'NVDA', side: 'buy', qty: '1', price: '180'};
  for(const isLookedUp of [false, true]) {
    /* eslint-disable no-await-in-loop */
    const s = await warm();
    s.ex.extra = {MSFT: 2};
    const log = [];
    ['getPositions', 'getFillActivitiesSince', 'getOrder'].forEach((name) => {
      const inner = s.ex[name].bind(s.ex);
      s.ex[name] = async (...args) => {
        log.push(name);
        await sleep(15);
        try {
          return await inner(...args);
        } finally {
          log.push(`${name} done`);
        }
      };
    });
    if(isLookedUp) { // a fill of an order in no list, published between the looks
      afterAnswer(s.ex, 'getPositions', 1, () => s.ex.state.fills.push({...odd, transaction_time: daysAgo(0.1).toISOString()}));
    }
    await runMonitor(s);
    const fills = ['getFillActivitiesSince', 'getFillActivitiesSince done'];
    const positions = ['getPositions', 'getPositions done'];
    const lookUp = isLookedUp ? ['getOrder', 'getOrder done'] : [];
    const last = log.lastIndexOf('getPositions done') + 1;
    assert.deepEqual(log.slice(0, last), [...fills, ...positions, ...fills, ...lookUp, ...positions]);
    assert.deepEqual(s.ex.sent.map(o => o.slice(0, 2))[0], ['SPY', 'sell']);
    /* eslint-enable no-await-in-loop */
  }
});

test('I4: the snapshot is of the look that counted, and all of it was read after takenAt', async () => {
  for(const extra of [{}, {MSFT: 2}]) {
    /* eslint-disable no-await-in-loop */
    const s = await warm({entries: [hold('SPY', 500, 700)]});
    s.ex.extra = extra;
    const log = [];
    ['getPositions', 'getAccount', 'getClock', 'getSnapshots', 'getAsset'].forEach((name) => {
      const inner = s.ex[name].bind(s.ex);
      s.ex[name] = async (...args) => {
        log.push({name, at: Date.now()});
        await sleep(15);
        return inner(...args);
      };
    });
    const looks = Object.keys(extra).length ? 2 : 1;
    const quiet = {write: () => {}, cycleId: 'x'};
    const {stateDir, logDir} = s.dirs;
    const session = await openAccountSession({
      broker: s.ex,
      agent: getAgent('swing'),
      stateDir,
      otherStateDir: s.deps.otherStateDir,
      logDir,
      journal: quiet,
      alertCtx: {stateDir, journal: quiet, isDry: true, notify: () => {}},
      persist: true,
    });
    const opts = {symbols: ['NVDA'], accountGuard: {reasons: []}, journal: quiet, stateDir, logDir, persistHalt: false};
    const snap = await buildSnapshot(session, s.deps.limits.limits, opts);
    const takenAt = Date.parse(snap.takenAt);
    const counted = log.filter(x => x.name === 'getPositions').at(-1);
    assert.equal(log.filter(x => x.name === 'getPositions').length, looks);
    const since = log.slice(log.indexOf(counted));
    ['getPositions', 'getAccount', 'getClock', 'getSnapshots', 'getAsset'].forEach((name) => {
      assert.ok(since.some(x => x.name === name && x.at >= takenAt), name);
    });
    assert.deepEqual(snap.positions.map(p => p.symbol), ['SPY']);
    assert.deepEqual(Object.keys(snap.quotes).sort(), ['NVDA', 'SPY']);
    /* eslint-enable no-await-in-loop */
  }
});

test('I4: a position that the second sync brings in is quoted too, also when the second look then fails', async () => {
  for(const fails of [false, true]) {
    /* eslint-disable no-await-in-loop */
    const s = await warm({entries: [hold('SPY', 500, 700)]});
    s.ex.extra = {MSFT: 2};
    // Bought a minute ago, published between the looks.
    s.ex.trade({tag: 'swg-c5-entry-0', symbol: 'NVDA', side: 'buy', qty: 0.2, price: 180, at: daysAgo(0.001), hidden: true});
    const positions = s.ex.getPositions.bind(s.ex);
    let n = 0;
    s.ex.getPositions = async () => {
      n += 1;
      s.ex.hidden.clear();
      if(fails && n === 2) {
        throw down('positions');
      }
      return positions();
    };
    const {rounds, result} = await inRounds(s);
    assert.equal(result.halted, undefined);
    assert.equal(n, 2);
    const next = rounds[rounds.findLastIndex(r => r.includes('getPositions')) + 1];
    assert.equal(JSON.stringify(next) === '["getAsset","getSnapshots"]', fails, 'only then they are read afterwards');
    const [snap] = events(s, 'account_snapshot').slice(-1);
    assert.deepEqual(snap.positions.map(p => p.symbol), ['NVDA', 'SPY']);
    assert.equal(rounds.flat().filter(x => x === 'getAsset').length, 3 + (fails ? 1 : 0), 'the failed look\'s two, too');
    /* eslint-enable no-await-in-loop */
  }
});

test('I4: buys that had to wait too long after the snapshot are refused by the gate', async () => {
  const s = await warm({limits: {limits: makeLimits({maxSnapshotAgeSeconds: 2}), sha256: 'x'}});
  const bars = s.ex.getDailyBars.bind(s.ex);
  s.ex.getDailyBars = async (...args) => {
    await sleep(2300);
    return bars(...args);
  };
  await runMonitor(s);
  assert.deepEqual(s.ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
  assert.match(events(s, 'gate_rejected').find(e => e.intent.symbol === 'NVDA').reasons.join(), /snapshot is stale/);
});

// ---------------------------------------------------------------- the two lists of orders, read together

test('I4: an order that closes, or fills some, between the two lists of orders is not lost', async () => {
  const s = await warm({entries: [hold('SPY', 500, 700)]});
  const order = s.ex.place({tag: 'swg-c5-target-0', symbol: 'SPY', side: 'sell', qty: 0.4, limit: 620, at: daysAgo(0.1)});
  const listed = {...order};
  // The list of orders is of a moment at which it was open and had filled nothing; the open orders are from after a part filled.
  s.ex.fill(order, {qty: 0.1, at: daysAgo(0.05), hidden: true});
  const list = s.ex.getOrdersSince.bind(s.ex);
  s.ex.getOrdersSince = async (...args) => (await list(...args)).map(o => (o.id === order.id ? listed : o));
  await runMonitor(s);
  const at = () => events(s, 'account_snapshot').at(-1);
  assert.equal(at().accountOk, true);
  assert.deepEqual(events(s, 'attribution').at(-1).disputed, {}, 'the 0.1 is known to be on its way');
  assert.equal(events(s, 'attribution').at(-1).lagging, 1);

  // Open in the list, gone from the open orders: looked up.
  const t = await warm({entries: [hold('SPY', 500, 700)]});
  const closed = t.ex.place({tag: 'swg-c5-target-0', symbol: 'SPY', side: 'sell', qty: 0.4, limit: 620, at: daysAgo(0.1)});
  const was = {...closed};
  t.ex.fill(closed, {at: daysAgo(0.05), hidden: true});
  const all = t.ex.getOrdersSince.bind(t.ex);
  t.ex.getOrdersSince = async (...args) => (await all(...args)).map(o => (o.id === closed.id ? was : o));
  await runMonitor(t);
  assert.deepEqual(events(t, 'attribution').at(-1).disputed, {});
  assert.equal(events(t, 'attribution').at(-1).lagging, 1);
});
