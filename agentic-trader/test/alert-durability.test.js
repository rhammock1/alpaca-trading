/*
 * Alerts survive a crash, a SIGKILL or a watchdog exit between a state change and the phone. No network or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {createAlertQueue} = require('../src/alert-queue');
const {addPending, donePending, readPending, PENDING_FILE, MAX_FAILURES} = require('../src/pending-alerts');
const {notifyOnce} = require('../src/notify');
const {reconcileFillsAndLedger, updateHighWaterMark} = require('../src/ledger');
const {migrate, runMonitor, sessionFor} = require('./swing-fixture');
const {registerSecret} = require('../src/journal');
const {makeLimits} = require('./helpers');
const h = require('./account-run-helpers');

const {TODAY, tmp, events, position, LiveBroker, hold, buy, writePlan, writeLedger, setup} = h;

const CRASH = path.join(__dirname, 'fixtures', 'alert-crash-child.js');
const journalStub = () => {
  const list = [];
  return {list, write: (event, data) => list.push({event, ...data})};
};
// Every day's: a run may start before midnight and end after it.
const marks = dir => Object.assign({}, ...fs.readdirSync(dir).filter(f => /^alerts-\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))));

/**
 * @description A pid that is not running.
 * @returns {number} pid
 */
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

/**
 * @description Writes a pending alert as a dead process would have left it.
 * @param {string} dir State directory.
 * @param {Object} alert Alert.
 */
function leftBehind(dir, alert) {
  addPending(dir, alert);
  const f = path.join(dir, PENDING_FILE);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(`"pid":${process.pid}`, `"pid":${deadPid()}`));
}

/**
 * @description Records failed sends of an alert, half an hour apart.
 * @param {string} dir State directory.
 * @param {string} id Alert id.
 * @param {number} i Which of them.
 */
function failed(dir, id, i) {
  const at = new Date(Date.now() - ((MAX_FAILURES - i) * 30 * 60e3)).toISOString();
  fs.appendFileSync(path.join(dir, PENDING_FILE), `\n${JSON.stringify({failed: id, at})}\n`);
}

test('pending file: add, done, twelve failures, old entries, torn lines', () => {
  const dir = tmp();
  assert.deepEqual(readPending(dir), []);
  addPending(dir, {id: 'a', message: 'A', opts: {title: 't'}});
  fs.appendFileSync(path.join(dir, PENDING_FILE), '{"add":{"id":"torn'); // a crash mid-write
  addPending(dir, {id: 'b', message: 'B', opts: {}});
  assert.deepEqual(readPending(dir).map(p => p.id), ['a', 'b'], 'a torn line never swallows the next one');
  donePending(dir, 'a');
  for(let i = 0; i < MAX_FAILURES; i += 1) {
    assert.equal(readPending(dir).length, 1);
    failed(dir, 'b', i);
  }
  assert.deepEqual(readPending(dir), [], 'dropped after its last failed attempt');
  addPending(dir, {id: 'c', message: 'C', opts: {}, at: new Date(Date.now() - (4 * 86400e3)).toISOString()});
  assert.deepEqual(readPending(dir), [], 'too old');
});

test('a held alert is marked as sent only when it is sent', () => {
  const stateDir = tmp();
  const journal = journalStub();
  const sent = [];
  const q = createAlertQueue(m => sent.push(m), journal, {stateDir});
  const ctx = {stateDir, journal, isDry: false, notify: q.notify};
  q.hold();
  notifyOnce(ctx, `alerts-${TODAY}.json`, 'k', 'hello', 'T');
  notifyOnce(ctx, `alerts-${TODAY}.json`, 'k', 'hello', 'T');
  assert.deepEqual(marks(stateDir), {});
  q.release();
  assert.deepEqual(sent, ['hello'], 'queued once');
  assert.ok('k' in marks(stateDir));
  notifyOnce(ctx, `alerts-${TODAY}.json`, 'k', 'hello', 'T');
  assert.equal(sent.length, 1);
});

test('an alert that was not sent is not marked', () => {
  for(const notify of [() => ({sent: false, reason: 'x'}), () => {
    throw new Error('x');
  }]) {
    const stateDir = tmp();
    notifyOnce({stateDir, journal: journalStub(), isDry: false, notify}, `alerts-${TODAY}.json`, 'k', 'm', 'T');
    assert.deepEqual(marks(stateDir), {});
  }
});

test('a held alert whose send fails is not marked either', () => {
  const stateDir = tmp();
  const journal = journalStub();
  const q = createAlertQueue(() => ({sent: false, reason: 'x'}), journal, {stateDir});
  q.hold();
  notifyOnce({stateDir, journal, isDry: false, notify: q.notify}, `alerts-${TODAY}.json`, 'k', 'm', 'T');
  q.release();
  assert.deepEqual(marks(stateDir), {});
});

test('the pending file redacts by itself too', () => {
  const dir = tmp();
  registerSecret('PENDSECRET-000000002');
  addPending(dir, {id: 'a', message: 'x PENDSECRET-000000002', opts: {title: 'PENDSECRET-000000002'}});
  assert.ok(!fs.readFileSync(path.join(dir, PENDING_FILE), 'utf8').includes('PENDSECRET'));
});

test('P3: while the lock is held nothing is marked as sent that has not been', async () => {
  const broker = new LiveBroker({
    positions: [position('MSFT', 3, 400, 396), position('AAPL', 1, 200, 200)],
    prices: {MSFT: 396, AAPL: 200},
  });
  const s = setup({broker});
  let at = null;
  broker.submitOrder = async () => {
    at = {sent: s.notes.length, marks: marks(s.dirs.stateDir)};
    throw new Error('x');
  };
  writePlan(s.dirs, [hold('MSFT', 397, 500)]);
  await runMonitor(s);
  assert.deepEqual(at, {sent: 0, marks: {}});
  assert.ok('unprotected:AAPL' in marks(s.dirs.stateDir), 'marked once sent');
});

test('durable alerts are on disk, redacted, before the queue holds them, and gone once sent', () => {
  const stateDir = tmp();
  registerSecret('PENDSECRET-000000001');
  const q = createAlertQueue(() => ({sent: true}), journalStub(), {stateDir});
  q.hold();
  q.notify('loss with PENDSECRET-000000001', {title: 'T'}, {id: 'loss:1', durable: true});
  const raw = fs.readFileSync(path.join(stateDir, PENDING_FILE), 'utf8');
  assert.ok(!raw.includes('PENDSECRET'), raw);
  assert.equal(readPending(stateDir).length, 1);
  q.release();
  assert.deepEqual(readPending(stateDir), []);
});

test('a failed send stays pending for the next run, however many fail at once', () => {
  const stateDir = tmp();
  const journal = journalStub();
  const sends = [];
  const bad = m => sends.push(m) && {sent: false, reason: 'hung'};
  const q = createAlertQueue(bad, journal, {stateDir});
  q.hold();
  q.notify('m', {}, {id: 'loss:1', durable: true});
  q.release();
  for(let i = 0; i < 20; i += 1) {
    createAlertQueue(bad, journal, {stateDir}).drain();
  }
  assert.equal(sends.length, 21);
  assert.equal(readPending(stateDir).length, 1, 'all of them count as one');
  assert.ok(journal.list.some(e => e.event === 'notify_failed'));
});

test('drain sends what a dead process left, with its dedupe mark; leaves a live process\'s alone; stops at a failure', () => {
  const stateDir = tmp();
  leftBehind(stateDir, {id: 'x', message: 'left', opts: {title: 'T'}, mark: {file: `alerts-${TODAY}.json`, key: 'k'}});
  const sent = [];
  const opts = [];
  createAlertQueue((m, o) => sent.push(m) && opts.push(o), journalStub(), {stateDir}).drain();
  assert.deepEqual(sent, ['left']);
  assert.ok(opts[0].timeoutMs > 0 && opts[0].timeoutMs <= 15000, 'bounded: exits follow');
  assert.ok('k' in marks(stateDir));
  createAlertQueue(m => sent.push(m), journalStub(), {stateDir}).drain();
  assert.equal(sent.length, 1);

  const live = tmp();
  addPending(live, {id: 'y', message: 'theirs', opts: {}});
  const f = path.join(live, PENDING_FILE);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(`"pid":${process.pid}`, `"pid":${process.ppid}`));
  createAlertQueue(m => sent.push(m), journalStub(), {stateDir: live}).drain();
  assert.equal(sent.length, 1, 'its owner is about to send it');

  const down = tmp();
  leftBehind(down, {id: 'a', message: 'a', opts: {}});
  for(let i = 0; i < 5; i += 1) {
    leftBehind(down, {id: `b${i}`, message: `b${i} ${'x'.repeat(300)}`, opts: {}}); // more than one message
  }
  const tried = [];
  createAlertQueue(m => tried.push(m) && {sent: false}, journalStub(), {stateDir: down}).drain();
  assert.equal(tried.length, 1);
});

test('dry runs neither write nor drain pending alerts', () => {
  const stateDir = tmp();
  leftBehind(stateDir, {id: 'x', message: 'left', opts: {}});
  const sent = [];
  const q = createAlertQueue(m => sent.push(m), journalStub(), {stateDir, isDry: true});
  q.drain();
  q.notify('m', {}, {id: 'z', durable: true});
  assert.deepEqual(sent, ['m']);
  assert.deepEqual(readPending(stateDir).map(p => p.id), ['x']);
});

test('a realized loss is pending before the ledger says it was applied', async () => {
  const s = setup({broker: new LiveBroker()});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  const fill = {id: 'f1', symbol: 'MSFT', side: 'sell', qty: '1', price: '360', order_id: 'x'};
  s.deps.broker.state.fills = [{...fill, transaction_time: new Date().toISOString()}];
  const {stateDir} = s.dirs;
  const q = createAlertQueue(() => {}, journalStub(), {stateDir});
  q.hold();
  const inner = fs.renameSync;
  let pendingAtCommit = null;
  fs.renameSync = (from, to) => {
    if(String(to).endsWith('cost-basis.json')) {
      pendingAtCommit = readPending(stateDir).map(p => p.id);
    }
    inner(from, to);
  };
  try {
    const common = {journal: journalStub(), stateDir, notify: q.notify, limits: makeLimits()};
    migrate(s.dirs, s.deps.broker);
    const {view} = await sessionFor(s.deps.broker, s.dirs);
    await reconcileFillsAndLedger({broker: view, ...common});
  } finally {
    fs.renameSync = inner;
  }
  assert.deepEqual(pendingAtCommit, ['loss:f1']);
});

test('a drawdown halt and a daily loss halt are pending before their halt files exist', async () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, 'equity-hwm.json'), JSON.stringify({hwm: 1000}));
  const q = createAlertQueue(() => {}, journalStub(), {stateDir});
  q.hold();
  let seen = null;
  const notify = (m, o, meta) => {
    seen = fs.existsSync(path.join(stateDir, 'drawdown-halt.json'));
    return q.notify(m, o, meta);
  };
  updateHighWaterMark({equity: 500, stateDir, limits: makeLimits(), journal: journalStub(), notify});
  assert.equal(seen, false);
  assert.match(readPending(stateDir)[0].id, /^drawdown_halt/);

  const s = setup({broker: new LiveBroker({account: {equity: '9000', last_equity: '10000'}})});
  writeLedger(s.dirs, {});
  writePlan(s.dirs, []);
  const inner = fs.writeFileSync;
  let atHalt = null;
  fs.writeFileSync = (file, ...rest) => {
    if(/halt-\d{4}-\d{2}-\d{2}\.json$/.test(String(file))) {
      atHalt = readPending(s.dirs.stateDir).map(p => p.id);
    }
    return inner(file, ...rest);
  };
  try {
    await runMonitor(s);
  } finally {
    fs.writeFileSync = inner;
  }
  assert.equal(atHalt.length, 1);
  assert.match(atHalt[0], /^daily_halt:\d{4}-\d{2}-\d{2}$/);
  assert.equal(s.notes.filter(n => /Daily loss halt/.test(n.message)).length, 1);
  assert.deepEqual(readPending(s.dirs.stateDir), []);
});

for(const how of ['sigkill', 'watchdog', 'throw']) {
  test(`child process ended by ${how} after a loss was booked: the next run sends it once`, async () => {
    const s = setup({broker: new LiveBroker({positions: [position('MSFT', 2, 400, 390)], prices: {MSFT: 390}})});
    const r = spawnSync(process.execPath, [CRASH, how, JSON.stringify(s.dirs)], {encoding: 'utf8', timeout: 30000});
    assert.ok(r.signal || r.status !== 0, `${r.status} ${r.stdout} ${r.stderr}`);
    const ledger = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'cost-basis.json'), 'utf8'));
    assert.ok(ledger.applied['act:f1'], 'the loss is in the books');
    const ids = readPending(s.dirs.stateDir).map(p => p.id);
    assert.ok(ids.includes('loss:f1'), JSON.stringify(ids));
    await runMonitor(s);
    assert.equal(s.notes.filter(n => /^Loss: MSFT/.test(n.message)).length, 1, JSON.stringify(s.notes));
    await runMonitor(s);
    assert.equal(s.notes.filter(n => /^Loss: MSFT/.test(n.message)).length, 1);
    assert.deepEqual(readPending(s.dirs.stateDir), []);
  });
}

test('a failed exit is pending until its alert is sent', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 1, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  const s = setup({broker});
  const seen = [];
  broker.submitOrder = async (a) => {
    seen.push(readPending(s.dirs.stateDir).length);
    if(a.symbol === 'MSFT') {
      throw new Error('broker said no');
    }
    return {id: 'o', symbol: a.symbol, side: a.side};
  };
  writeLedger(s.dirs, {MSFT: {qty: 1, avgCost: 400}});
  writePlan(s.dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 60)]);
  await runMonitor(s);
  assert.deepEqual(seen, [0, 1], 'on disk while the next order is being sent');
  assert.equal(s.notes.filter(n => /stop sell of MSFT failed/.test(n.message)).length, 1);
  assert.deepEqual(readPending(s.dirs.stateDir), []);
  assert.equal(events(s.dirs, 'order_error').length, 1);
});
