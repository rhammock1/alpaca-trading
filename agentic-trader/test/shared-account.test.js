/*
 * The account lock, review.lock and watchdog inside the real runs: what happens while the lock is released for a Claude
 * call, and that the gate only ever sees what was read after it. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {migrate, runMonitor, runReport, runWeeklyReview} = require('./swing-fixture');
const {acquireLock} = require('../src/lock');
const {SpendTracker} = require('../src/spend');
const {WATCHDOG_EXIT_CODE} = require('../src/watchdog');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const {
  TODAY,
  sleep,
  cycleLock,
  reviewLock,
  events,
  readPlan,
  addDays,
  position,
  LiveBroker,
  hold,
  buy,
  writePlan,
  writeLedger,
  act,
  decision,
  setup,
  checkInSetup,
  withNews,
  withTrigger,
  XOM_HOLD,
  XOM_BOOK,
  reviewSetup,
  until,
} = require('./account-run-helpers');

// ---------------------------------------------------------------- the lock around a run

test('monitor waits for the account lock, then runs', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 5000}});
  writePlan(dirs, []);
  const held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  setTimeout(held.release, 100);
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, undefined);
  assert.equal(events(dirs, 'monitor_end').length, 1);
  assert.equal(events(dirs, 'skip_locked').length, 0);
  assert.equal(fs.existsSync(cycleLock(dirs)), false);
});

test('monitor times out: journaled as skipped with the holder, nothing read from the broker', async () => {
  const broker = new Proxy({}, {
    get: () => () => {
      throw new Error('must not be called');
    },
  });
  const {dirs, deps, notes} = setup({broker});
  const held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  const res = await runMonitor({dirs, deps});
  held.release();
  assert.deepEqual(res, {runId: null, submitted: 0, approved: 0, rejected: 0, checkIns: 0, halted: 'locked'});
  const [skip] = events(dirs, 'skip_locked');
  assert.equal(skip.holder.pid, process.pid);
  assert.equal(skip.holder.label, 'day runner');
  assert.equal(events(dirs, 'monitor_end').length, 0);
  assert.match(notes[0].message, /^Trader: monitor skipped/);
});

test('two overlapping monitors run one after the other and place one order between them', async () => {
  const broker = new LiveBroker({prices: {NVDA: 180}});
  const {dirs, deps} = setup({broker, accountLock: {waitMs: 20000}});
  writePlan(dirs, [buy('NVDA', 185, 300)]);
  // The broker never shows the first order (an eventually consistent list), the worst case for a second run.
  const [a, b] = await Promise.all([runMonitor({dirs, deps}), runMonitor({dirs, deps})]);
  assert.deepEqual([a.halted, b.halted], [undefined, undefined]);
  assert.equal(broker.submitted.length, 1, JSON.stringify(broker.sent));
  assert.equal(events(dirs, 'order_skipped_recent').length, 1);
  assert.equal(events(dirs, 'monitor_end').length, 2);
});

test('an order placed by an earlier run only holds back a run within the same minute', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  const old = {ts: new Date(Date.now() - 61e3).toISOString(), cycleId: 'mn-old', event: 'order_submitted', symbol: 'MSFT'};
  fs.writeFileSync(path.join(dirs.logDir, `${etDate()}.jsonl`), `${JSON.stringify(old)}\n`);
  await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
});

test('report waits for the account lock before reconciling', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 5000}});
  const held = acquireLock(cycleLock(dirs));
  setTimeout(held.release, 100);
  await runReport({dirs, deps});
  assert.equal(events(dirs, 'reconcile_skipped_locked').length, 0);
  assert.ok(fs.existsSync(path.join(dirs.stateDir, 'cost-basis.json')));
});

// ---------------------------------------------------------------- watchdog

for(const [what, hang] of [['snapshot', 'getPositions'], ['submit', 'submitOrder'], ['reconcile', 'getFillActivitiesSince']]) {
  test(`watchdog: a hung ${what} ends the process, alerts once and leaves the lock`, async () => {
    const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
    broker[hang] = () => new Promise(() => {});
    const exitCodes = [];
    const accountLock = {waitMs: 0, watchdogMs: 150, exit: c => exitCodes.push(c)};
    const {dirs, deps, notes} = setup({broker, accountLock});
    writePlan(dirs, [hold('MSFT', 395, 500)]);
    runMonitor({dirs, deps});
    await until(() => exitCodes.length > 0);
    assert.deepEqual(exitCodes, [WATCHDOG_EXIT_CODE]);
    assert.equal(events(dirs, 'watchdog_expired').length, 1);
    assert.equal(notes.filter(n => /account lock/.test(n.message)).length, 1, JSON.stringify(notes));
    assert.ok(fs.existsSync(cycleLock(dirs)), 'left for the dead-process rule');
  });
}

test('watchdog is stopped on a normal release and does not run during a Claude call', async () => {
  const exitCodes = [];
  const s = checkInSetup(() => sleep(400), {accountLock: {waitMs: 0, watchdogMs: 250, exit: c => exitCodes.push(c)}});
  const res = await runMonitor(s);
  assert.equal(res.checkIns, 1);
  await sleep(300);
  assert.deepEqual(exitCodes, []);
});

test('watchdog alert is redacted, and in a dry run only journaled', async () => {
  const broker = new LiveBroker();
  broker.getPositions = () => new Promise(() => {});
  const exitCodes = [];
  const {dirs, deps, notes} = setup({broker, accountLock: {waitMs: 0, watchdogMs: 50, exit: c => exitCodes.push(c)}});
  runMonitor({dryRun: true, dirs, deps});
  await until(() => exitCodes.length > 0);
  assert.equal(notes.length, 0);
  assert.equal(events(dirs, 'alert_dry_run').length, 1);
});

test('alerts raised under the lock are sent after it is released', async () => {
  const lockedAt = [];
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  broker.submitOrder = async () => {
    throw new Error('broker said no');
  };
  const {dirs, deps} = setup({broker});
  deps.notify = message => lockedAt.push([message, fs.existsSync(cycleLock(dirs))]);
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  assert.ok(lockedAt.some(([m]) => /stop sell of MSFT failed/.test(m)), JSON.stringify(lockedAt));
  assert.deepEqual(lockedAt.filter(([, locked]) => locked), []);
});

// ---------------------------------------------------------------- Claude outside the lock: check-ins

test('check-in: the account lock is free during the call, review.lock is held, both free afterwards', async () => {
  const seen = {};
  const s = checkInSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = acquireLock(reviewLock(dirs)).acquired === false;
  });
  await runMonitor(s);
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true});
  assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('kill switch during a check-in: nothing merged, nothing more submitted', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    fs.writeFileSync(deps.killSwitchPath, '');
    return [act({symbol: 'MSFT', action: 'exit'})];
  });
  const before = fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8');
  const res = await runMonitor(s);
  assert.equal(res.halted, 'kill switch');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8'), before);
  assert.ok(events(s.dirs, 'halt').length >= 1);
});

test('limits that become unreadable during a check-in stop the run before anything more is submitted', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    Object.defineProperty(deps, 'limits', {
      get: () => {
        throw new Error('risk-limits.json is writable');
      },
    });
    return [act({symbol: 'MSFT', action: 'exit'})];
  });
  const res = await runMonitor(s);
  assert.equal(res.halted, 'limits or sources unreadable');
  assert.equal(s.deps.broker.submitted.length, 0);
});

test('limits changed during a check-in are the ones the gate uses', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
  const s = checkInSetup((ctx, {deps}) => {
    deps.limits = {limits: makeLimits({maxOrdersPerDay: 1, symbolDenylist: [...makeLimits().symbolDenylist, 'NVDA']}), sha256: 'new'};
  }, {broker, entries: [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  await runMonitor(s);
  assert.equal(broker.submitted.length, 0, JSON.stringify(broker.sent));
  const rejected = events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA');
  assert.match(rejected.reasons.join(), /denylist/);
  assert.equal(events(s.dirs, 'account_lock_reacquired')[0].limitsSha256, 'new');
});

test('account suspended during a check-in: the gate uses the account check made after the call', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    deps.broker.state.config.suspend_trade = true;
    return [act({symbol: 'MSFT', action: 'exit'})];
  });
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.ok(events(s.dirs, 'gate_rejected')[0].reasons.some(r => /suspended/.test(r)));
});

test('daily loss during a check-in halts buys; exits still go', async () => {
  const broker = withTrigger(360);
  const s = checkInSetup(() => {
    broker.state.account.equity = String(Number(broker.state.account.last_equity) - 1000);
    broker.setPrice('MSFT', 340);
    migrate(s.dirs, broker);
  }, {broker, entries: [hold('MSFT', 350, 500), XOM_HOLD, buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, XOM_BOOK);
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.match(events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA').reasons.join(), /daily loss/);
  assert.equal(s.notes.filter(n => /Daily loss halt/.test(n.message)).length, 1);
});

test('halts another run writes during a check-in stop buys, not exits', async () => {
  for(const [file, body] of [[`halt-${TODAY}.json`, '{}'], ['drawdown-halt.json', '{}']]) {
    const broker = withTrigger(360);
    const s = checkInSetup((ctx, {dirs}) => {
      fs.writeFileSync(path.join(dirs.stateDir, file), body);
      broker.setPrice('MSFT', 340);
    }, {broker, entries: [hold('MSFT', 350, 500), XOM_HOLD, buy('NVDA', 185, 60)]});
    writeLedger(s.dirs, XOM_BOOK);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(broker.sent, [['MSFT', 'stop']], file);
    assert.match(events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA').reasons.join(), /halt/, file);
  }
});

test('a plan event seen in both stages is journaled once', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  assert.equal(events(dirs, 'plan_event').filter(e => e.type === 'stop_hit').length, 1);
});

test('position sold during a check-in: no second sell, and the hold for it is not merged', async () => {
  const s = checkInSetup((ctx, {dirs, deps}) => {
    deps.broker.state.positions = [];
    migrate(dirs, deps.broker);
    return [act({symbol: 'MSFT', action: 'hold', exit_plan: {stop_price: 200, target_price: 600, review_by: addDays(TODAY, 9)}})];
  });
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(events(s.dirs, 'plan_merged').length, 0);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /not held/.test(r.reasons.join())));
});

test('position sold during a check-in: a buy decided while it was held is dropped', async () => {
  const s = checkInSetup((ctx, {dirs, deps}) => {
    deps.broker.state.positions = [];
    migrate(dirs, deps.broker);
    return [act({
      symbol: 'MSFT',
      action: 'buy',
      target_usd: 300,
      entry: {limit_price_max: 365, valid_until: addDays(TODAY, 3)},
      exit_plan: {stop_price: 330, target_price: 420, review_by: addDays(TODAY, 20)},
      sources: [{type: 'id', value: ctx.sourceIds[0]}],
    })];
  }, {broker: withNews(new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}}))});
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /position changed/);
  assert.equal(readPlan(s.dirs).entries[0].action, 'hold');
});

test('price falls through the stop during a check-in: sold after it, at the fresh price', async () => {
  const s = checkInSetup((ctx, {deps}) => deps.broker.setPrice('MSFT', 340), {entries: [hold('MSFT', 350, 500)]});
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(s.deps.broker.submitted[0].referencePrice, 340);
  assert.equal(events(s.dirs, 'plan_event').filter(e => e.type === 'stop_hit').length, 1);
});

test('a fill during a check-in is in the books before the gate, and its loss alerts once', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
  const s = checkInSetup(() => {
    broker.state.fills = [{id: 'f1', symbol: 'MSFT', side: 'sell', qty: '1', price: '360', order_id: 'x', transaction_time: new Date().toISOString()}];
    broker.state.positions = [position('MSFT', 2, 400, 360)];
    migrate(s.dirs, broker);
  }, {broker, entries: [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  await runMonitor(s);
  const book = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'cost-basis.json'), 'utf8'));
  assert.equal(book.book.MSFT.qty, 2);
  assert.equal(s.notes.filter(n => /^Loss: MSFT/.test(n.message)).length, 1);
  assert.deepEqual(broker.sent, [['NVDA', 'entry']], 'the sleeve is known again, so the buy goes');
});

/**
 * @description A grounded buy of NVDA from a check-in.
 * @param {Object} ctx Context.
 * @param {number} target Target USD.
 * @returns {Object} action
 */
const nvdaBuy = (ctx, target) => act({
  symbol: 'NVDA',
  action: 'buy',
  target_usd: target,
  entry: {limit_price_max: 190, valid_until: addDays(TODAY, 3)},
  exit_plan: {stop_price: 170, target_price: 220, review_by: addDays(TODAY, 20)},
  sources: [{type: 'id', value: ctx.sourceIds[0]}],
});

test('a plan saved during a check-in is never overwritten by its result', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 310, 520)], {reviewId: 'rv2', createdAt: new Date().toISOString()});
    return [act({symbol: 'MSFT', action: 'exit'})];
  });
  await runMonitor(s);
  const plan = readPlan(s.dirs);
  assert.equal(plan.reviewId, 'rv2');
  assert.deepEqual(plan.entries.map(e => e.action), ['hold']);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /newer plan/);
  assert.equal(events(s.dirs, 'plan_merged').length, 0);
});

test('an entry filled during a check-in is not bought again by its result', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const s = checkInSetup((ctx) => {
    broker.state.positions = [position('NVDA', 1.6, 180, 180)]; // 288 of 300: filled
    migrate(s.dirs, broker);
    return [nvdaBuy(ctx, 340)];
  }, {broker, entries: [{...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()}]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1, 'the buy with fresh news triggered a check-in');
  assert.equal(broker.submitted.length, 0);
  const [e] = readPlan(s.dirs).entries;
  assert.equal(e.status, 'filled');
  assert.equal(e.targetUsd, 300);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /entry changed/);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`)), false, 'retried next run, within the caps');
});

test('a cancelled entry is not brought back by a check-in result', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const original = {...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()};
  for(const entries of [[{...original, status: 'expired'}], []]) {
    const s = checkInSetup((ctx, {dirs}) => {
      writePlan(dirs, entries);
      return [nvdaBuy(ctx, 300)];
    }, {broker, entries: [original]});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(readPlan(s.dirs).entries, entries);
  }
  assert.equal(broker.submitted.length, 0);
});

test('an entry replaced or removed during a check-in wins over any result for it, even an exit', async () => {
  for(const now of [[], [{...hold('MSFT', 310, 520), id: 'owner-1'}]]) {
    const s = checkInSetup((ctx, {dirs}) => {
      writePlan(dirs, now);
      return [act({symbol: 'MSFT', action: 'exit'})];
    });
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(readPlan(s.dirs).entries, now);
    assert.deepEqual(s.deps.broker.sent, []);
    assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /added, removed or replaced/);
  }
});

test('a check-in exit still applies when the entry was only marked filled meanwhile', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const s = checkInSetup(() => {
    broker.state.positions = [position('NVDA', 1.6, 180, 180)];
    migrate(s.dirs, broker);
    return [act({symbol: 'NVDA', action: 'exit'})];
  }, {broker, entries: [{...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()}]});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['NVDA', 'exit']]);
});

test('entry marks made by another run during a check-in survive the merge', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    const plan = readPlan(dirs);
    writePlan(dirs, plan.entries.map(e => (e.symbol === 'NVDA' ? {...e, status: 'expired'} : e)));
    return [act({symbol: 'MSFT', action: 'hold', exit_plan: {stop_price: 310, target_price: 520, review_by: addDays(TODAY, 9)}})];
  }, {entries: [hold('MSFT', 300, 500), buy('NVDA', 100, 300)]});
  await runMonitor(s);
  const bySymbol = Object.fromEntries(readPlan(s.dirs).entries.map(e => [e.symbol, e]));
  assert.equal(bySymbol.NVDA.status, 'expired');
  assert.equal(bySymbol.MSFT.exitPlan.stopPrice, 310);
  assert.equal(events(s.dirs, 'plan_merged').length, 1);
});

test('a whole monitor run inside another run\'s check-in: same trigger not handled twice, its orders not repeated', async () => {
  let inner = null;
  const broker = withTrigger(390);
  const s = checkInSetup(async (ctx, {dirs, deps}) => {
    broker.setPrice('MSFT', 340); // through the stop while the outer run waits for Claude
    inner = await runMonitor({dirs, deps});
  }, {broker, entries: [hold('MSFT', 350, 500), XOM_HOLD, buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, XOM_BOOK);
  const outer = await runMonitor(s);
  assert.equal(s.calls.length, 1, 'one Claude call');
  assert.equal(inner.halted, undefined);
  assert.equal(inner.checkIns, 0);
  assert.equal(outer.checkIns, 1);
  const [skipped] = events(s.dirs, 'checkin_skipped_busy');
  assert.equal(skipped.cycleId, inner.runId);
  assert.equal(skipped.holder.pid, process.pid);
  assert.deepEqual(broker.sent, [['MSFT', 'stop'], ['NVDA', 'entry']], 'all by the inner run');
  assert.equal(events(s.dirs, 'order_skipped_recent').length, 2);
  const caps = fs.readdirSync(s.dirs.stateDir).find(f => f.startsWith('checkins-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, caps), 'utf8')).days[TODAY], 1);
});

test('check-in skipped while review.lock is held: journaled, exits still go, trigger and filing kept for later', async () => {
  const edgar = {recentFilings: async () => [{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}]};
  const broker = withTrigger(360);
  const s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 370, 500), XOM_HOLD], edgar});
  const seenFile = path.join(s.dirs.stateDir, 'edgar-seen.json');
  fs.writeFileSync(seenFile, JSON.stringify({XOM: ['edgar:old']}));
  const held = acquireLock(reviewLock(s.dirs), {label: 'weekly review'});
  const res = await runMonitor(s);
  assert.equal(res.halted, undefined);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(events(s.dirs, 'checkin_skipped_busy')[0].holder.label, 'weekly review');
  assert.deepEqual(JSON.parse(fs.readFileSync(seenFile, 'utf8')).XOM, ['edgar:old']);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`)), false);
  assert.ok(fs.existsSync(reviewLock(s.dirs)), 'not ours to remove');
  held.release();
  s.deps.broker = withTrigger(400);
  await runMonitor(s);
  assert.equal(s.calls.length, 1, 'picked up by the next run');
  assert.deepEqual(s.calls[0].symbolData[0].newFilings.map(f => f.id), ['edgar:new']);
  assert.ok(JSON.parse(fs.readFileSync(seenFile, 'utf8')).XOM.includes('edgar:new'));
});

/**
 * @description A broker that runs a callback once, during a chosen read.
 * @param {string} method Broker method.
 * @param {Function} cb Callback.
 * @returns {Object} broker
 */
function brokerWithGap(method, cb) {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
  const inner = broker[method] ? broker[method].bind(broker) : async () => ({news: []});
  let done = false;
  broker[method] = async (...a) => {
    if(!done) {
      done = true;
      cb();
    }
    return inner(...a);
  };
  return broker;
}

test('a trigger another run checked in on while we waited for the account lock is not checked in again', async () => {
  let s = null;
  const broker = brokerWithGap('getPositions', () => fs.writeFileSync(
    path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`),
    JSON.stringify({'drop_from_entry:MSFT': 'x', 'drop_on_day:MSFT': 'x'}),
  ));
  s = checkInSetup(() => [], {broker});
  const res = await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.equal(res.checkIns, 0);
  assert.equal(events(s.dirs, 'trigger_suppressed').length, 1);
});

test('the check-in cap is read while holding review.lock; a capped run sends its buys at once', async () => {
  let s = null;
  const {isoWeek} = require('../src/monitor'); // eslint-disable-line global-require
  const broker = brokerWithGap('getPositions', () => fs.writeFileSync(
    path.join(s.dirs.stateDir, `checkins-${isoWeek(TODAY)}.json`),
    JSON.stringify({days: {[TODAY]: 2}}),
  ));
  broker.state.prices.NVDA = 180;
  broker.state.positions = [position('MSFT', 1, 400, 360)];
  s = checkInSetup(() => [], {broker, entries: [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 1, avgCost: 400}});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.match(events(s.dirs, 'checkin_deferred')[0].reason, /daily check-in cap/);
  assert.deepEqual(broker.sent, [['NVDA', 'entry']]);
  assert.equal(events(s.dirs, 'account_lock_reacquired').length, 0);
});

test('a plan that changed before the call was made is not sent to Claude', async () => {
  let s = null;
  const broker = brokerWithGap('getNews', () => writePlan(s.dirs, [hold('MSFT', 310, 520)], {reviewId: 'rv2'}));
  s = checkInSetup(() => [], {broker});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.match(events(s.dirs, 'checkin_skipped_busy')[0].reason, /plan changed/);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('account lock not free after a check-in: skipped, nothing merged, and an alert names the exits not sent', async () => {
  let held = null;
  const s = checkInSetup((ctx, {dirs}) => {
    held = acquireLock(cycleLock(dirs), {label: 'day runner'});
    return [act({symbol: 'MSFT', action: 'exit'}), act({symbol: 'NOTMINE', action: 'exit'})];
  });
  const res = await runMonitor(s);
  assert.equal(res.halted, 'locked');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(events(s.dirs, 'skip_locked')[0].holder.label, 'day runner');
  assert.equal(events(s.dirs, 'monitor_end')[0].halted, 'locked');
  assert.equal(readPlan(s.dirs).entries[0].action, 'hold');
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  assert.ok(fs.existsSync(cycleLock(s.dirs)), 'the holder keeps its lock');
  const alert = s.notes.filter(n => /exits not sent/i.test(n.message));
  assert.equal(alert.length, 1, JSON.stringify(s.notes));
  assert.match(alert[0].message, /MSFT/);
  assert.doesNotMatch(alert[0].message, /NOTMINE/);
  assert.equal(alert[0].priority, 'high');
  held.release();
});

test('account lock not free after a check-in with nothing to sell: no exit alert', async () => {
  let held = null;
  const s = checkInSetup((ctx, {dirs}) => {
    held = acquireLock(cycleLock(dirs));
  });
  await runMonitor(s);
  held.release();
  assert.equal(s.notes.filter(n => /exits not sent/i.test(n.message)).length, 0);
});

test('review.lock and the account lock are released when the check-in throws', async () => {
  const s = checkInSetup(() => {
    throw new Error('engine exploded');
  }, {broker: withTrigger(360), entries: [hold('MSFT', 370, 500), XOM_HOLD]});
  await runMonitor(s);
  assert.equal(events(s.dirs, 'checkin_error').length, 1);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
});

test('dry run takes the same locks, calls outside the lock, and leaves no state behind', async () => {
  const seen = {};
  const s = checkInSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = fs.existsSync(reviewLock(dirs));
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {entries: [hold('MSFT', 300, 500), {...buy('NVDA', 100, 50), entry: {limitPriceMax: 100, validUntil: addDays(TODAY, -1)}}]});
  const inner = s.deps.broker.getPositions.bind(s.deps.broker);
  s.deps.broker.getPositions = async () => {
    seen.snapshotLocked = fs.existsSync(cycleLock(s.dirs));
    return inner();
  };
  const before = fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8');
  const res = await runMonitor({dryRun: true, ...s});
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true, snapshotLocked: true});
  assert.equal(res.approved, 1, 'the merged exit reached the gate');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.deepEqual(fs.readdirSync(s.dirs.stateDir), ['ledger.jsonl', 'plan.json']);
  assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8'), before);
  assert.equal(events(s.dirs, 'plan_entry_mark_dry_run').length, 1, 'the expired entry is reported once');
});

// ---------------------------------------------------------------- Claude outside the lock: reviews

test('review: the account lock is free during the call and while gathering data, held for the snapshot and the save', async () => {
  const seen = {};
  const s = reviewSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = fs.existsSync(reviewLock(dirs));
  });
  const inner = s.deps.broker.getPositions.bind(s.deps.broker);
  seen.snapshots = [];
  s.deps.broker.getPositions = async () => {
    seen.snapshots.push(fs.existsSync(cycleLock(s.dirs)));
    return inner();
  };
  s.deps.broker.getNews = async () => {
    seen.newsLocked = fs.existsSync(cycleLock(s.dirs));
    return {news: []};
  };
  const res = await runWeeklyReview(s);
  assert.equal(res.error, undefined);
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true, snapshots: [true, true], newsLocked: false});
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('two simultaneous reviews: one runs, the other is journaled', async () => {
  const s = reviewSetup(() => sleep(100));
  const [a, b] = await Promise.all([runWeeklyReview(s), runWeeklyReview(s)]);
  assert.deepEqual([a.halted, b.halted], [undefined, 'locked']);
  assert.equal(s.calls.length, 1);
  assert.equal(events(s.dirs, 'review_skipped_busy').length, 1);
  assert.equal(events(s.dirs, 'plan_saved').length, 1);
  assert.equal(events(s.dirs, 'review_end').length, 1);
  assert.equal(s.notes.filter(n => /^Trader: weekly review skipped/.test(n.message)).length, 1);
});

test('review skipped while a check-in is running', async () => {
  let review = null;
  const s = checkInSetup(async (ctx, {dirs, deps}) => {
    review = await runWeeklyReview({dirs, deps});
  });
  await runMonitor(s);
  assert.equal(review.halted, 'locked');
  assert.equal(readPlan(s.dirs).reviewId, 'rv1');
});

test('a monitor run during a review trades on the current plan; its marks survive the save', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  let inner = null;
  const s = reviewSetup(async (ctx, {dirs, deps}) => {
    // NVDA's resting buy fills during the call; a monitor run marks it and sells MSFT at its stop.
    broker.state.positions.push(position('NVDA', 1.6, 180, 180));
    inner = await runMonitor({dirs, deps});
    assert.equal(readPlan(dirs).entries.find(e => e.symbol === 'NVDA').status, 'filled');
  }, {broker});
  writePlan(s.dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 300)]);
  const res = await runWeeklyReview(s);
  assert.equal(inner.submitted, 1);
  assert.equal(res.error, undefined);
  const plan = readPlan(s.dirs);
  assert.equal(plan.reviewId, res.reviewId);
  const nvda = plan.entries.find(e => e.symbol === 'NVDA');
  assert.equal(nvda.action, 'hold', 'bought during the call: carried forward with its stop, not dropped');
  assert.equal(nvda.exitPlan.stopPrice, 185 * 0.9);
});

test('a review carries forward the plan as it is when saving, not as it was before the call', async () => {
  const s = reviewSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 350, 500)]); // the same plan, its stop edited by the owner meanwhile
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  await runWeeklyReview(s);
  assert.equal(readPlan(s.dirs).entries[0].exitPlan.stopPrice, 350);
});

test('a daily loss during a review is left for the monitor to write and announce', async () => {
  const s = reviewSetup((ctx, {deps}) => {
    deps.broker.state.account.equity = String(Number(deps.broker.state.account.last_equity) - 1000);
  });
  await runWeeklyReview(s);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `halt-${TODAY}.json`)), false);
});

test('a review never overwrites a plan saved while it was running', async () => {
  const s = reviewSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 310, 520)], {reviewId: 'rvNewer', createdAt: new Date(Date.now() + 5).toISOString()});
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  const res = await runWeeklyReview(s);
  assert.match(res.error, /newer plan/);
  assert.equal(readPlan(s.dirs).reviewId, 'rvNewer');
  assert.equal(events(s.dirs, 'plan_saved').length, 0);
  assert.equal(events(s.dirs, 'review_not_saved').length, 1);
});

test('position sold during a review: a hold for it is rejected against the fresh positions', async () => {
  const s = reviewSetup((ctx, {dirs, deps}) => {
    deps.broker.state.positions = [];
    migrate(dirs, deps.broker);
    return [act({symbol: 'MSFT', action: 'hold'})];
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  await runWeeklyReview(s);
  assert.deepEqual(readPlan(s.dirs).entries, []);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /not held/.test(r.reasons.join())));
});

test('kill switch, limits or a failed snapshot after the review call leave the plan unchanged', async () => {
  const cases = [
    [({deps}) => fs.writeFileSync(deps.killSwitchPath, ''), /kill switch/],
    [({deps}) => Object.defineProperty(deps, 'limits', {
      get: () => {
        throw new Error('writable');
      },
    }), /limits or sources/],
    [({deps}) => {
      deps.broker.getPositions = async () => {
        throw new Error('positions down');
      };
    }, /snapshot/],
  ];
  for(const [change, why] of cases) {
    const s = reviewSetup((ctx, x) => {
      change(x);
    }, {retryWait: async () => {}});
    writePlan(s.dirs, [hold('MSFT', 300, 500)]);
    // eslint-disable-next-line no-await-in-loop
    const res = await runWeeklyReview(s);
    assert.match(res.error, why);
    assert.equal(readPlan(s.dirs).reviewId, 'rv1');
    assert.equal(events(s.dirs, 'plan_saved').length, 0);
    assert.equal(events(s.dirs, 'review_end').length, 1);
    assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
    assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
    assert.ok(s.notes.some(n => /Plan unchanged/.test(n.message)), JSON.stringify(s.notes));
  }
});

test('limits changed during a review are the ones its plan is validated with', async () => {
  const s = reviewSetup((ctx, {deps}) => {
    deps.limits = {limits: makeLimits({symbolDenylist: [...makeLimits().symbolDenylist, 'MSFT']}), sha256: 'new'};
    return [act({
      symbol: 'MSFT',
      action: 'add',
      target_usd: 300,
      entry: {limit_price_max: 395, valid_until: addDays(TODAY, 3)},
      exit_plan: {stop_price: 350, target_price: 450, review_by: addDays(TODAY, 20)},
      sources: [{type: 'id', value: ctx.sourceIds[0]}],
    })];
  });
  withNews(s.deps.broker);
  await runWeeklyReview(s);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /excluded by the owner/.test(r.reasons.join())));
});

test('account lock not free to save the review: plan unchanged, journaled as skipped, reported', async () => {
  let held = null;
  const s = reviewSetup((ctx, {dirs}) => {
    held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  const res = await runWeeklyReview(s);
  held.release();
  assert.equal(res.halted, 'locked');
  assert.equal(readPlan(s.dirs).reviewId, 'rv1');
  assert.equal(events(s.dirs, 'skip_locked')[0].holder.label, 'day runner');
  assert.match(events(s.dirs, 'review_end')[0].error, /account lock/);
});

test('scheduled review: a plan saved between the schedule gate and review.lock means it does not run again', async () => {
  const s = reviewSetup(() => {
    throw new Error('must not be called');
  });
  writePlan(s.dirs, [], {createdAt: new Date().toISOString()});
  const res = await runWeeklyReview({scheduled: true, ...s});
  assert.equal(s.calls.length, 0);
  assert.equal(res.halted, 'already reviewed today');
  assert.equal(events(s.dirs, 'review_skipped_schedule')[0].reason, 'already_done');
  // A manual review is not limited.
  s.deps.engine = {kind: 'test', review: async () => decision([])};
  assert.equal((await runWeeklyReview(s)).halted, undefined);
});

test('dry review takes the same locks and leaves no state behind', async () => {
  let held = null;
  const s = reviewSetup((ctx, {dirs}) => {
    held = [fs.existsSync(cycleLock(dirs)), fs.existsSync(reviewLock(dirs))];
  });
  await runWeeklyReview({dryRun: true, ...s});
  assert.deepEqual(held, [false, true]);
  assert.deepEqual(fs.readdirSync(s.dirs.stateDir), ['ledger.jsonl']);
});

// ---------------------------------------------------------------- spend cap with two planners

/**
 * @description An engine that checks the real cap before and records real usage after a slow call, like DecisionEngine.
 * @param {string} dir State directory.
 * @param {number} cap Monthly cap.
 * @returns {{engine: Object, made: number[], refused: number[]}} engine and what it did
 */
function spendingEngine(dir, cap) {
  const log = {made: [], refused: []};
  const call = async () => {
    const spend = new SpendTracker({monthlyCapUsd: cap, dir});
    if(!spend.canSpend(0.4).allowed) {
      log.refused.push(1);
      return {output: null, error: 'cap', skipped: true, meta: {}};
    }
    await sleep(60);
    log.made.push(spend.record({input_tokens: 100000, output_tokens: 0}, ['claude-opus-5-5'])); // $0.40
    return decision([]);
  };
  return {engine: {kind: 'test', review: call, checkIn: call}, ...log};
}

test('monthly cap holds with two planners at once: only one call is in flight, the next sees its cost', async () => {
  const s = checkInSetup(() => []);
  const spending = spendingEngine(s.dirs.stateDir, 0.7); // room for one call
  s.deps.engine = spending.engine;
  await Promise.all([runWeeklyReview(s), runMonitor(s), runWeeklyReview(s)]);
  await runWeeklyReview(s);
  const spent = new SpendTracker({monthlyCapUsd: 0.7, dir: s.dirs.stateDir}).read();
  assert.equal(spent.calls, 1, JSON.stringify(spent));
  assert.ok(spent.totalUsd <= 0.7);
  assert.equal(spending.made.length, 1);
  assert.ok(spending.refused.length >= 1);
});
