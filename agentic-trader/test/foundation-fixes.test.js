/*
 * Fixes made before the first deployment of two agents on one account. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {runMonitor} = require('../src/monitor');
const {acquireLock, cachedProcessStart, parseProcessStart, readProcessStart} = require('../src/lock');
const {readPending} = require('../src/pending-alerts');
const {runReport} = require('../src/report');
const {BrokerError} = require('../src/broker');
const {readConflictCancels} = require('../src/conflict-log');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const h = require('./account-run-helpers');
const {Exchange, migratedState, swingOn, daysAgo, etDaysAgo} = require('./exchange');

const {hold, writePlan, TODAY} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const about = (s, re) => s.notes.filter(n => re.test(n.message));

/**
 * @description An exchange where swing holds 0.5 SPY (bought at 600) and, if asked, day 2.
 * @param {Object} [o] {price, day}.
 * @returns {Exchange} exchange
 */
function holdSpy({price = 560, day = 2} = {}) {
  const ex = new Exchange({prices: {SPY: price, MSFT: 400, NVDA: 180}});
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
  if(day) {
    ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: day, price: 590, at: daysAgo(1)});
  }
  return ex;
}

/**
 * @description A swing monitor on it: SPY's stop is 570.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {entries, ...dependency overrides}.
 * @returns {Object} setup with dayDir
 */
function monitorOn(ex, {entries = [hold('SPY', 570, 700)], ...over} = {}) {
  const {dayDir = migratedState(ex, 'day')} = over;
  const s = swingOn(ex, {...over, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries);
  return {...s, dayDir};
}

// ---------------------------------------------------------------- I1: a report whose sync fails

test('I1: a report whose sync fails leaves the day\'s report alone, sends no summary and fails', async () => {
  const ex = holdSpy({price: 610});
  const s = monitorOn(ex);
  const files = ['json', 'md'].map(x => path.join(s.dirs.reportDir, `${TODAY}.${x}`));
  fs.writeFileSync(files[0], JSON.stringify({day: TODAY, sleeveEquityUsd: 999.79}));
  fs.writeFileSync(files[1], '# earlier report\n');
  const before = files.map(f => fs.readFileSync(f, 'utf8'));
  const ledger = path.join(s.dirs.stateDir, 'ledger.jsonl');
  const saved = fs.readFileSync(ledger);
  fs.rmSync(ledger); // the new code, before the migration
  for(const attempt of [1, 2]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runReport({...s, scheduled: true, attempt}), /could not be attributed.*migrat/s);
  }
  assert.deepEqual(files.map(f => fs.readFileSync(f, 'utf8')), before);
  assert.deepEqual(s.notes.filter(n => n.thread === 'report'), [], 'no summary');
  assert.equal(about(s, /^Daily report failed: fills could not be attributed/).length, 1, JSON.stringify(s.notes));
  assert.equal(events(s, 'report_error').length, 2);
  assert.equal(events(s, 'report').length, 0);

  fs.writeFileSync(ledger, saved);
  await runReport({...s, scheduled: true, attempt: 3});
  assert.ok(JSON.parse(fs.readFileSync(files[0], 'utf8')).sleeveEquityUsd > 0, 'a later attempt writes it');
  assert.equal(s.notes.filter(n => n.thread === 'report').length, 1);
});

test('I1: with no report of the day yet, a sync that fails writes none either', async () => {
  const ex = holdSpy({price: 610});
  const s = monitorOn(ex);
  ex.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await assert.rejects(runReport(s), /could not be attributed \(orders down\)/);
  assert.deepEqual(fs.readdirSync(s.dirs.reportDir), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8')).date, etDaysAgo(1));
});

// ---------------------------------------------------------------- I3: a lock whose pid is alive

const MINUTE = 60e3;
const ago = ms => new Date(Date.now() - ms);

/**
 * @description Writes a lock of this (live) process.
 * @param {string} lockPath Path.
 * @param {Date|string} startedAt Its startedAt.
 * @returns {Object} the lock's contents
 */
function liveLock(lockPath, startedAt) {
  const holder = {pid: process.pid, startedAt: startedAt instanceof Date ? startedAt.toISOString() : startedAt, label: 'swing monitor'};
  fs.writeFileSync(lockPath, JSON.stringify(holder));
  return holder;
}

test('I3: ps\'s start time is parsed strictly', () => {
  assert.equal(parseProcessStart('Wed Nov 25 04:33:19 2026    \n').toISOString(), '2026-11-25T04:33:19.000Z');
  assert.equal(parseProcessStart('Sun Feb  1 00:00:00 2026\n').toISOString(), '2026-02-01T00:00:00.000Z');
  const bad = ['', '\n', 'STARTED\n', 'Mi. 16 Sep. 21:32:21 2026', 'Wed Nov 25 04:33:19', 'Wed Foo 25 04:33:19 2026', 'Wed Nov 31 04:33:19 2026',
    'Wed Nov 25 24:33:19 2026', 'Tue Nov 25 04:33:19 2026', 'Wed Nov 25 04:33:19 2026\nWed Nov 25 04:33:19 2026\n', null, undefined, 7,
    '2026-11-25T04:33:19Z'];
  bad.forEach(text => assert.equal(parseProcessStart(text), null, JSON.stringify(text)));
});

test('I3: ps says when this process started; what it cannot say is null', () => {
  const started = Date.now() - (process.uptime() * 1000);
  const off = readProcessStart(process.pid).getTime() - started;
  assert.ok(Math.abs(off) < 3000, `${off} ms off`);
  const asked = [];
  const run = out => (...args) => {
    asked.push(args);
    if(out instanceof Error) {
      throw out;
    }
    return out;
  };
  assert.equal(readProcessStart(4242, {run: run(new Error('ETIMEDOUT'))}), null);
  assert.equal(readProcessStart(4242, {run: run('garbage')}), null);
  assert.equal(readProcessStart('4242; rm', {run: run('Wed Nov 25 04:33:19 2026')}), null, 'only a pid is asked about');
  assert.equal(asked.length, 2);
  const [[file, args, opts]] = asked;
  assert.deepEqual([file, args], ['/bin/ps', ['-o', 'lstart=', '-p', '4242']]);
  assert.ok(opts.timeout > 0 && opts.timeout <= 2000 && !opts.shell);
  assert.deepEqual(opts.env, {LC_ALL: 'C', TZ: 'UTC0'});
});

test('I3: a lock older than its live pid\'s process is stale; anything less certain is live', () => {
  const lockPath = path.join(h.tmp(), 'cycle.lock');
  const at = ago(60 * MINUTE);
  const take = (startedAt, processStartedAt) => {
    fs.rmSync(lockPath, {force: true});
    const holder = liveLock(lockPath, startedAt);
    const lock = acquireLock(lockPath, {processStartedAt});
    if(lock.acquired) {
      lock.release();
    }
    return {...lock, holder};
  };
  const reused = new Date(at.getTime() + (10 * MINUTE));
  const broken = take(at, () => reused);
  assert.equal(broken.acquired, true);
  assert.deepEqual(broken.staleRemoved, {...broken.holder, pidReused: reused.toISOString()});
  const live = [
    ['started before the lock', at, () => new Date(at.getTime() - 1)],
    ['at the same time', at, () => at],
    ['a moment after it: the clock may have been set', at, () => new Date(at.getTime() + (59 * 1000))],
    ['unknown', at, () => null],
    ['not a date', at, () => new Date(NaN)],
    ['in the future', at, () => new Date(Date.now() + (10 * MINUTE))],
    ['the question fails', at, () => {
      throw new Error('ps is gone');
    }],
    ['a young lock', ago(4 * MINUTE), () => ago(MINUTE)],
    ['no startedAt', 'soon', () => reused],
  ];
  for(const [why, startedAt, processStartedAt] of live) {
    const r = take(startedAt, processStartedAt);
    assert.equal(r.acquired, false, why);
    assert.equal(fs.existsSync(lockPath), true, why);
  }
});

test('I3: ps is not asked about a young lock, nor every time about the same one', () => {
  const lockPath = path.join(h.tmp(), 'cycle.lock');
  liveLock(lockPath, new Date());
  const never = () => assert.fail('asked');
  assert.equal(acquireLock(lockPath, {processStartedAt: never}).acquired, false);
  let asked = 0;
  const run = () => {
    asked += 1;
    return 'garbage';
  };
  for(let i = 0; i < 5; i += 1) {
    assert.equal(cachedProcessStart(7777, {run, now: 1000 + i}), null);
  }
  assert.equal(asked, 1);
  cachedProcessStart(7777, {run, now: 1000 + (40 * 1000)});
  assert.equal(asked, 2, 'asked again later');
});

test('I3: a monitor goes on past a lock that another process\'s reused pid left behind, and journals it', async () => {
  const s = monitorOn(holdSpy());
  // A child that started after the lock's time, alive while the monitor runs.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  try {
    const holder = {pid: child.pid, startedAt: ago(60 * MINUTE).toISOString(), label: 'swing monitor'};
    fs.writeFileSync(h.cycleLock(s.dirs), JSON.stringify(holder));
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
    const [note] = events(s, 'stale_lock_removed');
    assert.equal(note.holder.pid, child.pid);
    assert.ok(Date.parse(note.holder.pidReused) > ago(MINUTE).getTime());
  } finally {
    child.kill();
  }
});

test('I3: a live lock held for over 5 minutes is never broken, and says that exits are not being sent, once a day', async () => {
  const s = monitorOn(holdSpy());
  // pid 1 is alive, and started before the lock was taken.
  const at = ago(6 * MINUTE).toISOString();
  const lockPath = h.cycleLock(s.dirs);
  const holder = {pid: 1, startedAt: at, label: 'day runner'};
  fs.writeFileSync(lockPath, JSON.stringify(holder));
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await runMonitor(s)).halted, 'locked');
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')), holder);
  assert.deepEqual(s.deps.broker.sent, []);
  const alerts = about(s, /exits are not being sent/);
  assert.equal(alerts.length, 1, JSON.stringify(s.notes));
  assert.equal(alerts[0].priority, 'high');
  assert.ok(alerts[0].message.includes(`${lockPath} held by pid 1 since ${at}`), alerts[0].message);
  assert.equal(events(s, 'skip_locked').length, 2);
  const noted = events(s, 'exits_blocked_by_lock').map(e => [e.lockPath, e.holder.pid, e.holder.startedAt]);
  assert.deepEqual(noted, [[lockPath, 1, at], [lockPath, 1, at]]);
  assert.equal(s.notes.length, 1, 'not the quiet alert as well');
});

test('I3: the alert about a held lock is durable; a lock held for less, or of unknown age, only gets the quiet one', async () => {
  const s = monitorOn(holdSpy());
  fs.writeFileSync(h.cycleLock(s.dirs), JSON.stringify({pid: 1, startedAt: ago(6 * MINUTE).toISOString()}));
  const {notify} = s.deps;
  s.deps.notify = () => ({sent: false, reason: 'phone out of reach'});
  await runMonitor(s);
  assert.equal(readPending(s.dirs.stateDir).length, 1);
  s.deps.notify = notify;
  await runMonitor(s);
  assert.equal(about(s, /exits are not being sent/).length, 1);

  for(const startedAt of [ago(4 * MINUTE).toISOString(), 'soon', undefined]) {
    const t = monitorOn(holdSpy());
    fs.writeFileSync(h.cycleLock(t.dirs), JSON.stringify({pid: 1, startedAt}));
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await runMonitor(t)).halted, 'locked');
    assert.equal(about(t, /exits are not being sent/).length, 0, startedAt);
    assert.equal(about(t, /another run holds state\/cycle\.lock/).length, 1);
  }
});

// ---------------------------------------------------------------- M3, M6: what the alerts say

/**
 * @description Makes an exchange lose its answers to submits: the orders arrive all the same (or not).
 * @param {Exchange} ex Exchange.
 * @param {Error} error What the caller gets.
 * @param {boolean} [arrives] Whether the order arrives.
 */
function loseAnswers(ex, error, arrives = true) {
  const inner = ex.submitOrder.bind(ex);
  ex.submitOrder = async (a) => {
    if(arrives) {
      await inner(a);
    }
    throw error;
  };
}

const SENT = /^Trader: stop sell of SPY was sent but Alpaca's answer was lost \(.*\); checking next run\.$/;
const FOUND = /^Trader: the stop sell of SPY whose answer was lost did reach Alpaca\. It is resting, not filled yet/;

test('M3: a sell whose answer is lost, and that rests, is one story: sent, then found', async () => {
  const lost = [new TypeError('fetch failed'), new DOMException('timed out', 'TimeoutError'), new BrokerError('gateway', 504, null)];
  for(const error of lost) {
    const ex = holdSpy({day: 0});
    const s = monitorOn(ex);
    loseAnswers(ex, error);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(ex.open.length, 1);
    assert.equal(s.notes.length, 1, JSON.stringify(s.notes));
    assert.match(s.notes[0].message, SENT);
    assert.equal(s.notes[0].priority, 'high');
    assert.equal(events(s, 'order_error')[0].maybeSent, true);
    for(let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runMonitor(s);
    }
    assert.equal(ex.open.length, 1, 'not sent again');
    assert.equal(s.notes.length, 2, JSON.stringify(s.notes));
    assert.match(s.notes[1].message, FOUND);
    assert.notEqual(s.notes[1].priority, 'high');
  }
});

test('a sell resent after a 429 and refused as a duplicate reads "sent, checking"; its shares stay reserved', async () => {
  const error = Object.assign(new BrokerError('client_order_id must be unique', 422, null), {mayHaveArrived: true});
  for(const arrives of [true, false]) {
    const ex = holdSpy({day: 0});
    const s = monitorOn(ex);
    loseAnswers(ex, error, arrives);
    /* eslint-disable no-await-in-loop */
    await runMonitor(s);
    assert.equal(s.notes.length, 1, JSON.stringify(s.notes));
    assert.match(s.notes[0].message, SENT);
    assert.equal(events(s, 'order_error')[0].maybeSent, true);
    assert.equal(readConflictCancels(s.dirs.stateDir, {write: () => {}}).rejections.length, 0, 'not a refusal');
    await runMonitor(s);
    assert.equal(ex.open.length, arrives ? 1 : 0);
    assert.equal(about(s, FOUND).length, arrives ? 1 : 0);
    /* eslint-enable no-await-in-loop */
  }
});

test('M3: one that never arrived is sent by the next run; a refusal and another resting sell read as before', async () => {
  const ex = holdSpy({day: 0});
  const s = monitorOn(ex);
  const inner = ex.submitOrder;
  loseAnswers(ex, new TypeError('fetch failed'), false);
  await runMonitor(s);
  ex.submitOrder = inner;
  await runMonitor(s);
  assert.equal(ex.open.length, 1);
  assert.equal(s.notes.length, 1, JSON.stringify(s.notes));

  const refused = holdSpy({day: 0});
  const r = monitorOn(refused);
  loseAnswers(refused, new BrokerError('no', 422, null), false);
  await runMonitor(r);
  assert.match(r.notes[0].message, /^Trader: stop sell of SPY failed: no/);
  assert.equal(events(r, 'order_error')[0].maybeSent, undefined);

  // An own sell rests that is not the one whose answer was lost.
  const other = holdSpy({day: 0});
  const t = monitorOn(other);
  const {submitOrder} = other;
  loseAnswers(other, new TypeError('fetch failed'), false);
  await runMonitor(t);
  other.submitOrder = submitOrder;
  other.place({tag: 'swg-c9-target-0', symbol: 'SPY', side: 'sell', qty: 0.5, limit: 700});
  await runMonitor(t);
  assert.equal(about(t, /SPY stop not sent: an open sell of it is resting/).length, 1, JSON.stringify(t.notes));
});

test('M6: a sync failure says that the next run tries again', async () => {
  const ex = holdSpy();
  const s = monitorOn(ex);
  ex.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await runMonitor(s);
  const [alert] = about(s, /could not be attributed/);
  assert.match(alert.message, /No orders, sells included, until it completes\. The next run tries again\.$/);
});
