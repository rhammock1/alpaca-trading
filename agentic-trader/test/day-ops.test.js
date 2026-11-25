/*
 * The day runner's housekeeping: what is spawned, what alerts may cost in time, what is kept on disk, what a dry run touches,
 * and how long it waits for what. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {BrokerError} = require('../src/broker');
const {createAlertQueue} = require('../src/alert-queue');
const {acquireLock} = require('../src/lock');
const {NO_NOTIFY} = require('../src/notify');
const {addPending, readPending} = require('../src/pending-alerts');
const {createLossAlerts, readLosses} = require('../src/loss-alerts');
const {createDayRun} = require('../src/day-run');
const {sendNotification} = require('../src/notify');
const {dayRunDue} = require('../src/schedule-window');
const {main} = require('../cli');
const {tmp} = require('./exchange');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {rowsFor} = require('./market-days');

const MON = '2026-11-23';
const TUE = '2026-11-24';
const messages = d => d.notes.map(n => n.message);
const refuseWith = (status) => {
  throw new BrokerError('down', status, null);
};

/**
 * @description The day agent on a Monday.
 * @param {Object} t Test context.
 * @param {Object} [o] {time, ...dependency overrides}.
 * @returns {Object} see dayOn
 */
function monday(t, {time = '09:30', ...over} = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, time)});
  return dayOn(new DayMarket(), {t, ...over});
}

/**
 * @description The day agent holding symbols.
 * @param {Object} t Test context.
 * @param {string[]} [symbols] Symbols.
 * @param {Object} [o] See monday.
 * @returns {Promise<Object>} see dayOn
 */
async function holding(t, symbols = ['NVDA'], o = {}) {
  const d = monday(t, o);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', symbols.map(s => buyOf(d.ex, s)));
  await d.runAt(MON, '09:50');
  assert.equal(d.sent().length, symbols.length);
  d.notes.length = 0;
  return d;
}

// ---------------------------------------------------------------- M-2, M-3: the planning process

test('M-2, N-2: no second child for a session that was skipped for a reason that lasts; the next session gets one', async (t) => {
  const skips = [
    ['no_key', (d) => {
      d.deps.anthropicKey = null;
    }],
    ['pacing', (d) => {
      const usage = {month: '2026-11', totalUsd: 29, calls: 1};
      fs.writeFileSync(path.join(d.dirs.stateDir, 'anthropic-usage-2026-11.json'), JSON.stringify(usage));
    }],
    ['monthly_cap', (d) => {
      d.deps.engine = {kind: 'claude', budgetFor: () => ({allowed: false, error: 'cap'})};
    }],
    ['nothing_to_decide', (d) => {
      d.ex.fault = name => (['getMostActives', 'getMovers', 'getAsset'].includes(name) ? refuseWith(503) : undefined);
      fs.rmSync(path.join(d.dirs.stateDir, 'day-assets.json'), {force: true});
    }],
    ['no_time', (d) => {
      d.deps.deadlines = {dayMinCallMs: 10 * 60e3};
    }],
    ['stub_engine', (d) => {
      d.deps.engine = {kind: 'stub'};
    }],
  ];
  for(const [reason, change] of skips) {
    /* eslint-disable no-await-in-loop */
    const d = monday(t);
    await d.runAt(MON, '09:40');
    change(d);
    await d.runAt(MON, '09:46');
    assert.equal(d.spawned.length, 1, reason);
    const res = await d.sessionAt(MON, '09:47', []);
    assert.deepEqual([res.planned.status, res.planned.reason], ['skipped', reason]);
    assert.deepEqual(d.state('day-session-skips.json').sessions, {'09:45': reason});
    await d.runAt(MON, '09:51');
    await d.runAt(MON, '09:56');
    assert.equal(d.spawned.length, 1, reason);
    await d.runAt(MON, '11:01');
    assert.equal(d.spawned.length, 2, `${reason}: the next session`);
    await d.sessionAt(MON, '11:02', []);
    const said = d.events('day_session_skipped').filter(e => e.session === '09:45').map(e => e.reason);
    assert.deepEqual([...new Set(said)], [reason], 'it was skipped, not missed');
    /* eslint-enable no-await-in-loop */
  }
});

test('N-2: what may be over in 5 minutes (halted buys, a kill switch, an unsafe account) marks no session', async (t) => {
  const passing = [
    ['buys_halted', d => fs.writeFileSync(path.join(d.dirs.stateDir, 'drawdown-halt.json'), '{}'),
      d => fs.unlinkSync(path.join(d.dirs.stateDir, 'drawdown-halt.json'))],
    ['account_guard', (d) => {
      d.ex.state.account.trading_blocked = true;
    }, (d) => {
      d.ex.state.account.trading_blocked = false;
    }],
  ];
  for(const [reason, change, undo] of passing) {
    /* eslint-disable no-await-in-loop */
    const d = monday(t);
    await d.runAt(MON, '09:40');
    change(d);
    const res = await d.sessionAt(MON, '09:47', []);
    assert.deepEqual([res.planned.status, res.planned.reason], ['skipped', reason]);
    undo(d);
    await d.runAt(MON, '09:51');
    assert.equal(d.spawned.length, 1, `${reason}: the session still has its chance`);
    const held = await d.sessionAt(MON, '09:52', [buyOf(d.ex, 'NVDA')]);
    assert.equal(held.planned.status, 'saved');
    /* eslint-enable no-await-in-loop */
  }
});

test('a session that nothing lasting kept from being held, and was not, is still journaled as missed', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  fs.writeFileSync(path.join(d.dirs.stateDir, 'drawdown-halt.json'), '{}');
  await d.sessionAt(MON, '09:47', []);
  fs.unlinkSync(path.join(d.dirs.stateDir, 'drawdown-halt.json'));
  await d.sessionAt(MON, '11:02', [buyOf(d.ex, 'NVDA')]);
  const said = d.events('day_session_skipped').filter(e => e.session === '09:45').map(e => e.reason);
  assert.deepEqual(said, ['buys_halted', 'missed']);
});

test('M-2: a child that found another one busy, or died, does not mark its session', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  await d.runAt(MON, '09:46');
  const lock = acquireLock(path.join(d.dirs.stateDir, 'review.lock'), {label: 'day planning session'});
  assert.equal((await d.sessionAt(MON, '09:47', [])).planned.reason, 'busy');
  lock.release();
  await d.runAt(MON, '09:51');
  assert.equal(d.spawned.length, 2);
});

test('M-3: a process that cannot be started is journaled and said before the runner ends', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  const once = (event, fn) => event === 'error' && setTimeout(() => fn(new Error('spawn EAGAIN')), 30);
  const spawn = () => ({pid: undefined, on: once, once, removeListener: () => {}, unref: () => {}});
  d.at(MON, '09:46');
  const out = await d.run({deps: {...d.deps, spawn}});
  assert.deepEqual([out.planning, out.halted], [null, undefined]);
  assert.match(d.events('day_session_spawn_failed')[0].error, /EAGAIN/);
  assert.equal(d.events('day_session_started').length, 0);
  assert.match(messages(d)[0], /^Day trader: the planning session could not be started \(spawn EAGAIN\)/);
  // One that says nothing at all is not waited for.
  const silent = () => ({pid: 7, on: () => {}, once: () => {}, removeListener: () => {}, unref: () => {}});
  const startedAt = process.hrtime.bigint();
  d.at(MON, '09:47');
  const quiet = await d.run({deps: {...d.deps, spawn: silent}});
  assert.equal(quiet.planning, '09:45');
  assert.ok(Number(process.hrtime.bigint() - startedAt) / 1e6 < 4000);
});

// ---------------------------------------------------------------- M-4, M-5: alerts

test('M-4: alerts after the lock get 30 s in all; what is left stays pending and goes out with the next run', async (t) => {
  let slowMs = 20e3;
  const tried = [];
  const notify = (message, opts) => {
    tried.push([message, opts.timeoutMs]);
    const ms = Math.min(slowMs, opts.timeoutMs);
    t.mock.timers.setTime(Date.now() + ms);
    return ms < slowMs ? {sent: false, timedOut: true, reason: 'ETIMEDOUT'} : {sent: true};
  };
  const d = await holding(t, ['NVDA', 'MSFT', 'XOM'], {notify});
  // Five alerts at once: dust-like ones about symbols, a dispute, a failing exit, a loss.
  d.ex.extra.MSFT = -0.01;
  d.ex.state.prices.XOM = 95;
  fs.writeFileSync(path.join(d.dirs.stateDir, 'plan.json'), '{');
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-run.json'), '{');
  d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString());
  d.at(MON, '15:31');
  const before = Date.now();
  await d.run();
  const took = Date.now() - before;
  assert.ok(took <= 31e3, `${took / 1000} s of alerts`);
  assert.ok(tried.length < 4);
  const left = readPending(d.dirs.stateDir).length;
  assert.ok(left >= 2, `${left} left`);
  assert.equal(d.sent().filter(x => x[1] === 'sell').length, 1);
  slowMs = 1;
  tried.length = 0;
  for(const time of ['15:36', '15:41', '15:46']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  assert.deepEqual(readPending(d.dirs.stateDir), []);
  assert.ok(tried.length >= left);
});

test('M-4: the drain before the exits takes 5 s at most', async (t) => {
  const tried = [];
  const notify = (message, opts) => {
    tried.push(opts.timeoutMs);
    t.mock.timers.setTime(Date.now() + opts.timeoutMs);
    return {sent: false, timedOut: true, reason: 'ETIMEDOUT'};
  };
  const d = await holding(t, ['NVDA'], {notify});
  for(let i = 0; i < 5; i += 1) {
    addPending(d.dirs.stateDir, {id: `x${i}`, message: `left ${i}`, opts: {}});
  }
  const pending = fs.readFileSync(path.join(d.dirs.stateDir, 'pending-alerts.jsonl'), 'utf8');
  fs.writeFileSync(path.join(d.dirs.stateDir, 'pending-alerts.jsonl'), pending.replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  d.ex.state.prices.NVDA = 170;
  d.at(MON, '10:05');
  const before = Date.now();
  let firstRead = null;
  d.ex.fault = () => {
    firstRead = firstRead || Date.now();
  };
  await d.run();
  assert.ok(firstRead - before <= 5000, `${firstRead - before}`);
  assert.equal(d.sent().length, 2);
  assert.ok(tried[0] <= 5000 && tried.length >= 1);
});

test('M-4: the notify CLI is given no more than the time there is, its probe included', () => {
  const dir = tmp();
  const bin = path.join(dir, 'notify');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 5\n');
  fs.chmodSync(bin, 0o755);
  const startedAt = process.hrtime.bigint();
  const res = sendNotification('x', {paths: [bin], timeoutMs: 600, probeTimeoutMs: 300});
  const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  assert.deepEqual([res.sent, res.timedOut], [false, true]);
  assert.ok(ms < 1500, `${ms}`);
});

test('N-3: sends that run out of the little time they were given: the alert stays until it had its time', async (t) => {
  const tried = [];
  let isHung = true;
  const notify = (message, opts) => {
    tried.push([message, opts]);
    t.mock.timers.setTime(Date.now() + (isHung ? opts.timeoutMs : 1));
    return isHung ? {sent: false, timedOut: true, reason: 'ETIMEDOUT'} : {sent: true};
  };
  const d = await holding(t, ['NVDA'], {notify});
  const file = path.join(d.dirs.stateDir, 'pending-alerts.jsonl');
  addPending(d.dirs.stateDir, {id: 'x', message: 'left', opts: {priority: 'high', thread: 'ops'}});
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  for(const time of ['10:05', '10:10', '10:15', '10:20', '10:25']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  assert.equal(tried.length, 3, 'three at once; it may have arrived every time, so then it rests');
  assert.equal(readPending(d.dirs.stateDir).length, 1, 'hung drains of 5 s in half an hour are one failure');
  isHung = false;
  await d.runAt(MON, '10:45');
  assert.deepEqual(readPending(d.dirs.stateDir), []);
  const [message, opts] = tried.pop();
  assert.deepEqual([message, opts.priority, opts.thread], ['Day trader: left', 'high', 'ops']);
});

test('N-3: one that failed, or whose time was not cut short, is an attempt', async (t) => {
  const results = [{sent: false, reason: 'down'}, {sent: false, timedOut: true, reason: 'ETIMEDOUT'}];
  for(const [i, result] of results.entries()) {
    const notify = (message, opts) => {
      t.mock.timers.setTime(Date.now() + 1);
      return i === 1 && opts.timeoutMs < 1000 ? {sent: true} : result;
    };
    /* eslint-disable no-await-in-loop */
    const d = await holding(t, ['NVDA'], {notify});
    const opts = i === 1 ? {timeoutMs: 1000} : {};
    d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString());
    fs.writeFileSync(path.join(d.dirs.stateDir, 'day-run.json'), '{');
    if(i === 1) {
      const {run} = createDayRun({job: 'run', idPrefix: 'dr', dryRun: false, offline: false, dirs: d.dirs, deps: d.deps});
      run.notify('x', opts, {id: 'urgent', durable: true});
    } else {
      await d.runAt(MON, '10:05');
    }
    const text = fs.readFileSync(path.join(d.dirs.stateDir, 'pending-alerts.jsonl'), 'utf8');
    assert.match(text, /"failed"/, `${i}`);
    /* eslint-enable no-await-in-loop */
  }
});

test('N-3: a loss alert that ran out of time keeps its distance, as it may have arrived', async (t) => {
  const tried = [];
  const notify = (message, opts) => {
    tried.push(message);
    t.mock.timers.setTime(Date.now() + opts.timeoutMs);
    return {sent: false, timedOut: true, reason: 'ETIMEDOUT'};
  };
  const d = await holding(t, ['NVDA'], {notify});
  d.ex.state.prices.NVDA = 170;
  for(const time of ['10:05', '10:10', '10:15', '10:20']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  assert.equal(tried.filter(m => /Loss/.test(m)).length, 1);
  await d.runAt(MON, '10:45');
  assert.equal(tried.filter(m => /Loss/.test(m)).length, 2);
  assert.equal(readLosses(d.dirs.stateDir).pending.length, 1);
});

test('an alert whose sends keep running out of time is given up after 12 half hours, journaled, and not marked', async (t) => {
  const tried = [];
  const notify = (message, opts) => {
    tried.push(message);
    t.mock.timers.setTime(Date.now() + opts.timeoutMs);
    return {sent: false, timedOut: true, reason: 'ETIMEDOUT'};
  };
  const d = await holding(t, ['NVDA'], {notify});
  const file = path.join(d.dirs.stateDir, 'pending-alerts.jsonl');
  addPending(d.dirs.stateDir, {id: 'x', message: 'left', opts: {}, mark: {file: 'marks.json', key: 'k'}});
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  const start = Date.now();
  const isLeft = () => readPending(d.dirs.stateDir).some(p => p.id === 'x');
  let minutes = 0;
  while(isLeft() && minutes < 24 * 60) {
    minutes += 5;
    t.mock.timers.setTime(start + (minutes * 60e3));
    // eslint-disable-next-line no-await-in-loop
    await d.run();
  }
  assert.ok(minutes >= 11 * 30 && minutes < 9 * 60, `${minutes}`);
  const of = tried.filter(m => /left/.test(m)).length;
  assert.ok(of >= 12 && of <= 15, `${of} sends`);
  const given = d.events('alert_given_up').filter(e => e.id === 'x');
  assert.deepEqual(given.map(e => [e.id, e.failures]), [['x', 12]]);
  assert.match(given[0].message, /left/);
  assert.equal(fs.existsSync(path.join(d.dirs.stateDir, 'marks.json')), false, 'nobody has seen it');
});

test('an alert that the drain has tried is not tried again by the same run', () => {
  const dir = tmp();
  let n = 0;
  const send = () => {
    n += 1;
    return {...NO_NOTIFY, timedOut: true};
  };
  const queue = createAlertQueue(send, {write: () => {}}, {stateDir: dir});
  addPending(dir, {id: 'x', message: 'left', opts: {}});
  queue.drain();
  queue.hold();
  queue.notify('left', {}, {id: 'x', durable: true});
  queue.release();
  assert.equal(n, 1);
});

test('a loss alert whose sends keep running out of time is given up after 12 tries, too', async (t) => {
  let n = 0;
  const notify = (message, opts) => {
    n += /Loss/.test(message) ? 1 : 0;
    t.mock.timers.setTime(Date.now() + opts.timeoutMs);
    return {sent: false, timedOut: true, reason: 'ETIMEDOUT'};
  };
  const d = await holding(t, ['NVDA'], {notify});
  d.ex.state.prices.NVDA = 170;
  for(let i = 0; i < 14; i += 1) {
    const minutes = 5 + (35 * i);
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, `${10 + Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`);
    // eslint-disable-next-line no-await-in-loop
    await d.run();
  }
  assert.equal(n, 12);
  assert.deepEqual(readLosses(d.dirs.stateDir).pending, []);
  assert.ok(d.events('alert_given_up').some(e => /NVDA/.test(e.message)));
  // Sends that failed outright are none of the 12, however many.
  const dir = tmp();
  const down = {n: 0};
  const losses = createLossAlerts({
    stateDir: dir,
    journal: {write: () => {}},
    send: () => {
      down.n += 1;
      return down.n < 20 ? {sent: false, reason: 'down'} : {sent: false, timedOut: true, reason: 'late'};
    },
  });
  losses.record('a', {symbol: 'XOM', pnlUsd: -1});
  Array.from({length: 20}).forEach(() => losses.flush({isLast: true}));
  assert.deepEqual([down.n, readLosses(dir).pending[0].tries], [20, 1]);
});

test('N-3: a hung probe under a short budget keeps the priority and the thread', () => {
  const dir = tmp();
  const bin = path.join(dir, 'notify');
  const log = path.join(dir, 'args');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--help" ]; then sleep 5; fi\necho "$@" > "${log}"\n`);
  fs.chmodSync(bin, 0o755);
  const opts = {paths: [bin], timeoutMs: 3000, probeTimeoutMs: 200, priority: 'high', thread: 'ops'};
  assert.equal(sendNotification('x', opts).sent, true);
  assert.match(fs.readFileSync(log, 'utf8'), /--priority high --thread ops/);
});

test('M-5: with the kill switch on, pending alerts and losses still go out, and nothing is read', async (t) => {
  const d = await holding(t);
  d.ex.state.prices.NVDA = 170;
  const notify = () => ({sent: false, reason: 'down'});
  d.at(MON, '10:05');
  await d.run({deps: {...d.deps, notify}});
  d.ex.step();
  d.at(MON, '10:10');
  await d.run({deps: {...d.deps, notify}});
  assert.equal(readLosses(d.dirs.stateDir).pending.length, 1);
  addPending(d.dirs.stateDir, {id: 'left', message: 'left behind', opts: {}});
  const file = path.join(d.dirs.stateDir, 'pending-alerts.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  fs.writeFileSync(d.deps.killSwitchPath[0], '');
  d.ex.takeCount();
  d.notes.length = 0;
  assert.equal((await d.runAt(MON, '10:45')).halted, 'kill switch');
  assert.equal(d.ex.takeCount(), 0);
  assert.deepEqual([readLosses(d.dirs.stateDir).pending, readPending(d.dirs.stateDir)], [[], []]);
  assert.equal(d.notes.length, 2, messages(d).join());
});

// ---------------------------------------------------------------- M-6 to M-9

test('M-6: only a calendar that was read today keeps a scheduled run from running; the run reads it anew', async (t) => {
  const dir = tmp();
  const rows = rowsFor('2026-10-01', '2027-01-15');
  const keep = fetchedOn => fs.writeFileSync(path.join(dir, 'day-calendar.json'), JSON.stringify({fetchedOn, rows}));
  const holiday = new Date('2026-11-26T12:00:00-05:00');
  keep('2026-11-25');
  assert.deepEqual(dayRunDue(holiday, dir), {due: true});
  keep('2026-11-26');
  assert.deepEqual(dayRunDue(holiday, dir), {due: false, reason: 'no_session'});
  const late = new Date('2026-11-27T14:00:00-05:00');
  assert.deepEqual(dayRunDue(late, dir), {due: true});
  keep('2026-11-27');
  assert.deepEqual(dayRunDue(late, dir), {due: false, reason: 'after_close'});
  // On a holiday: one run, which reads the calendar, and then none.
  const d = monday(t);
  await d.runAt(MON, '09:30');
  d.at('2026-11-26', '09:30');
  assert.equal((await d.run({inWindow: true})).halted, undefined);
  d.at('2026-11-26', '09:35');
  assert.deepEqual(await d.run({inWindow: true}), {skipped: 'no_session'});
});

test('M-7: a scheduled run does not echo its journal; the journal itself is whole', async (t) => {
  const d = await holding(t);
  const lines = [];
  const {log} = console;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    d.at(MON, '10:05');
    await d.run({inWindow: true, deps: {...d.deps, echo: undefined}});
    assert.deepEqual(lines, []);
    await d.run({deps: {...d.deps, echo: undefined}});
    assert.ok(lines.length > 3, 'by hand it does');
  } finally {
    console.log = log;
  }
  assert.ok(d.events('account_snapshot').length >= 3);
});

test('M-7: per-day alert files older than 60 days go; nothing else does', async (t) => {
  const d = await holding(t);
  const old = ['alerts-2026-09-01.json', 'exit-alerts-2026-09-01.json'];
  const kept = ['alerts-2026-10-01.json', 'halt-2026-09-01.json', 'anthropic-usage-2026-01.json', 'alerts-2026-09-01.json.bak',
    'x-alerts-2026-09-01.json', 'alerts-latest.json'];
  [...old, ...kept].forEach(f => fs.writeFileSync(path.join(d.dirs.stateDir, f), '{}'));
  fs.writeFileSync(path.join(d.dirs.logDir, 'alerts-2026-09-01.json'), '{}');
  await d.run({dryRun: true});
  assert.ok(fs.existsSync(path.join(d.dirs.stateDir, old[0])), 'not by a dry run');
  await d.runAt(MON, '10:05');
  const names = fs.readdirSync(d.dirs.stateDir);
  assert.deepEqual(old.filter(f => names.includes(f)), []);
  assert.deepEqual(kept.filter(f => !names.includes(f)), []);
  assert.ok(fs.existsSync(path.join(d.dirs.logDir, 'alerts-2026-09-01.json')));
});

test('M-8: a dry run does not take the account lock, says so, and reads beside whoever has it', async (t) => {
  const d = await holding(t);
  const lock = acquireLock(path.join(d.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  d.ex.state.prices.NVDA = 170;
  d.at(MON, '10:05');
  const out = await d.run({dryRun: true});
  assert.deepEqual([out.halted, out.intents.map(i => i.symbol)], [undefined, ['NVDA']]);
  assert.match(out.note, /account lock not taken/);
  const root = tmp();
  const fresh = dayOn(d.ex, {t, dirs: {stateDir: path.join(root, 'state'), logDir: path.join(root, 'logs')}});
  await fresh.run({dryRun: true});
  assert.deepEqual(fs.readdirSync(root), [], 'nothing is created');
  d.at(MON, '11:01');
  const session = await d.session({dryRun: true, deps: {...d.deps, engine: undefined, anthropicKey: undefined}});
  assert.equal(session.planned.status, 'dry_run');
  lock.release();
});

test('M-9: assets are asked for once a day, also by the next process; a sell does not depend on any', async (t) => {
  const d = await holding(t, ['NVDA', 'MSFT']);
  d.ex.takeCount();
  await d.runAt(MON, '09:55');
  assert.equal(d.ex.counts.getAsset || 0, 0, 'on disk');
  const file = path.join(d.dirs.stateDir, 'day-assets.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).date, MON);
  // What says that it cannot be traded, or is damaged, is asked for again.
  const assets = JSON.parse(fs.readFileSync(file, 'utf8'));
  assets.assets.NVDA.tradable = false;
  fs.writeFileSync(file, JSON.stringify(assets));
  d.ex.state.prices.NVDA = 170;
  await d.runAt(MON, '10:00');
  assert.deepEqual([d.ex.counts.getAsset, d.sent()[2]], [1, ['NVDA', 'sell', 'stop']]);
  const {MSFT} = JSON.parse(fs.readFileSync(file, 'utf8')).assets;
  const of = (date, kept) => JSON.stringify({date, assets: kept});
  for(const text of ['{', '[]', of(MON, 5), of(MON, {MSFT: null}), of('2026-11-20', {MSFT})]) {
    fs.writeFileSync(file, text);
    d.ex.takeCount();
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, '10:05');
    assert.equal(d.ex.counts.getAsset, 1, text);
  }
  fs.unlinkSync(file);
  await d.runAt(MON, '10:08');
  assert.ok(fs.existsSync(file), 'the runner keeps them, too');
  // Nothing to be had: the sell goes all the same.
  fs.writeFileSync(file, '{');
  d.ex.fault = (name) => {
    if(name === 'getAsset') {
      throw new BrokerError('down', 503, null);
    }
  };
  d.ex.state.prices.MSFT = 380;
  await d.runAt(MON, '10:10');
  assert.deepEqual(d.sent()[3], ['MSFT', 'sell', 'stop']);
  d.ex.fault = () => {};
  // Tomorrow everything is asked again.
  d.endDay(MON);
  await d.runAt(TUE, '09:35');
  d.ex.takeCount();
  await d.sessionAt(TUE, '09:46', [buyOf(d.ex, 'XOM')]);
  assert.ok(d.ex.counts.getAsset >= 5, 'the candidates');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).date, TUE);
  // Nothing is written by a dry run.
  fs.writeFileSync(file, '{');
  await d.run({dryRun: true});
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

// ---------------------------------------------------------------- how long things are waited for

/**
 * @description The delays of the timers that a call sets.
 * @param {Object} t Test context.
 * @param {Function} fn Call.
 * @returns {Promise<number[]>} ms
 */
async function delaysOf(t, fn) {
  const real = globalThis.setTimeout;
  const delays = [];
  const mock = t.mock.method(globalThis, 'setTimeout', (cb, ms, ...rest) => {
    delays.push(ms);
    return real(cb, ms, ...rest);
  });
  await fn();
  mock.mock.restore();
  return delays;
}

test('the account lock is waited for 90 s, by the runner and by each stage of a planning process', async (t) => {
  const d = await holding(t);
  for(const call of [() => d.run(), () => d.session()]) {
    d.at(MON, '11:01');
    const lock = acquireLock(path.join(d.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
    let waited = 0;
    d.deps.accountLock = {
      now: () => waited,
      sleep: async (ms) => {
        waited += ms;
      },
    };
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await call()).halted, 'locked');
    assert.equal(waited, 90e3);
    lock.release();
  }
});

test('the watchdog has 180 s; a whole run 8 minutes, a planning process 14', async (t) => {
  const d = await holding(t);
  const run = await delaysOf(t, () => d.run());
  assert.ok(run.includes(180e3) && run.includes(8 * 60e3), run.join());
  d.at(MON, '11:01');
  d.answer = [];
  const child = await delaysOf(t, () => d.session());
  assert.ok(child.includes(180e3) && child.includes(14 * 60e3), child.join());
  assert.ok(!(await delaysOf(t, () => d.run({dryRun: true}))).includes(180e3), 'a dry run has no lock to hang on to');
});

test('a run that outlives its limit ends its process', async (t) => {
  const d = await holding(t);
  let code = null;
  d.ex.getCalendar = () => new Promise(() => {});
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-calendar.json'), '{');
  const exit = (c) => {
    code = c;
  };
  d.run({deps: {...d.deps, deadlines: {calendarMs: 5000}, runLimitMs: 200, exit}});
  for(let i = 0; i < 100 && code === null; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  assert.equal(code, 70);
});

test('an expired entry in the way of its own symbol\'s sell is cancelled once, with the sell', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  d.ex.fillFraction = 0.3;
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'MSFT')]);
  d.ex.frozen.add('NVDA').add('MSFT');
  d.ex.state.prices.NVDA = 170;
  await d.runAt(MON, '11:05'); // the entries are over, and NVDA is at its stop
  assert.deepEqual(d.ex.cancelled.map(c => [c.symbol, c.reason]).sort(), [['MSFT', 'entry_expired'], ['NVDA', 'wash_conflict']]);
  assert.deepEqual(d.sent().slice(2), [['NVDA', 'sell', 'stop']]);
});

test('the CLI passes --in-window on, so that the journal of a scheduled run is not echoed', async () => {
  const id = require.resolve('../src/day-runner');
  const was = require.cache[id];
  const calls = [];
  require.cache[id] = {id, filename: id, loaded: true, exports: {runDay: async o => calls.push(o) && {}}};
  const {log} = console;
  console.log = () => {};
  const window = require('../src/schedule-window'); // eslint-disable-line global-require
  try {
    if(window.dayRunDue(new Date(), path.join(tmp(), 'none')).due) {
      await main(['day-run', '--in-window']);
      assert.equal(calls[0].inWindow, true);
    }
    await main(['day-run']);
    assert.equal(calls.pop().inWindow, false);
  } finally {
    console.log = log;
    require.cache[id] = was;
    if(!was) {
      delete require.cache[id];
    }
  }
});
