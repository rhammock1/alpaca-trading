/*
 * --no-notify leaves pending alerts alone, and a send that timed out counts as sent. No network or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {createAlertQueue} = require('../src/alert-queue');
const {addPending, readPending, clearIfEmpty, donePending, PENDING_FILE} = require('../src/pending-alerts');
const {notifyOnce, sendNotification, resetFlagSupport} = require('../src/notify');
const {runMonitor, runReport} = require('./swing-fixture');
const h = require('./account-run-helpers');

const {TODAY, tmp, position, LiveBroker, writePlan, writeLedger, setup} = h;
const MUTED = () => ({sent: false, reason: '--no-notify'});
const journalStub = () => ({
  list: [],
  write(event, data) {
    this.list.push({event, ...data});
  },
});

/**
 * @description Leaves a pending alert as a dead process would.
 * @param {string} dir State directory.
 * @param {string} id Alert id.
 */
function leftBehind(dir, id) {
  const {pid} = spawnSync(process.execPath, ['-e', '0']);
  addPending(dir, {id, message: 'Loss: X', opts: {}});
  const f = path.join(dir, PENDING_FILE);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(`"pid":${process.pid}`, `"pid":${pid}`));
}

/**
 * @description A run setup with a loss to book.
 * @returns {Object} setup
 */
function lossSetup() {
  const s = setup({broker: new LiveBroker({positions: [position('MSFT', 2, 400, 390)], prices: {MSFT: 390}})});
  s.deps.broker.state.fills = [{
    id: 'f1',
    symbol: 'MSFT',
    side: 'sell',
    qty: '1',
    price: '360',
    order_id: 'x',
    transaction_time: new Date().toISOString(),
  }];
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  writePlan(s.dirs, []);
  return s;
}

const losses = s => s.notes.filter(n => /^Loss/.test(n.message)).length;

test('D: --no-notify runs neither send nor use up pending alerts (Q3), and store new ones', async () => {
  const s = lossSetup();
  leftBehind(s.dirs.stateDir, 'loss:old');
  const real = s.deps.notify;
  s.deps.notify = MUTED;
  const lines = () => fs.readFileSync(path.join(s.dirs.stateDir, PENDING_FILE), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  for(let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.deepEqual(readPending(s.dirs.stateDir).map(p => p.id).sort(), ['loss:f1', 'loss:old']);
  assert.equal(lines().filter(l => l.failed || l.done).length, 0, 'no attempt is counted');
  s.deps.notify = real;
  await runMonitor(s);
  const told = s.notes.filter(n => /2 alerts that could not be sent before/.test(n.message));
  assert.equal(told.length, 1);
  assert.match(told[0].message, /Loss: X; .*Loss: MSFT/);
  assert.deepEqual(readPending(s.dirs.stateDir), []);
});

test('D: report --no-notify stores a loss for a later run instead of sending or losing it', async () => {
  const s = lossSetup();
  await runReport({...s, notify: false});
  assert.equal(losses(s), 0);
  assert.deepEqual(readPending(s.dirs.stateDir).map(p => p.id), ['loss:f1']);
  await runMonitor(s);
  assert.equal(losses(s), 1);
});

test('D: the CLI mutes with the value the queue knows', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'cli.js'), 'utf8');
  const {NO_NOTIFY} = require('../src/notify'); // eslint-disable-line global-require
  assert.equal(NO_NOTIFY.reason, '--no-notify');
  assert.equal((cli.match(/notify: \(\) => NO_NOTIFY/g) || []).length, 3);
});

test('minor 3: a send that timed out counts as sent: marked, not pending, not repeated', () => {
  const timedOut = () => ({sent: false, timedOut: true, reason: 'notify failed: ETIMEDOUT'});
  const stateDir = tmp();
  const journal = journalStub();
  const q = createAlertQueue(timedOut, journal, {stateDir});
  q.hold();
  notifyOnce({stateDir, journal, isDry: false, notify: q.notify}, `alerts-${TODAY}.json`, 'held', 'm', 'T');
  q.release();
  notifyOnce({stateDir, journal, isDry: false, notify: timedOut}, `alerts-${TODAY}.json`, 'direct', 'm', 'T');
  assert.deepEqual(readPending(stateDir), []);
  const marks = JSON.parse(fs.readFileSync(path.join(stateDir, `alerts-${TODAY}.json`), 'utf8'));
  assert.deepEqual(Object.keys(marks).sort(), ['direct', 'held']);
  assert.ok(journal.list.some(e => e.event === 'notify_failed' && /ETIMEDOUT/.test(e.error)), 'still journaled');
});

test('minor 3: sendNotification says when it timed out, and when it failed otherwise', () => {
  const dir = tmp();
  const bin = (name, body) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\n[ "$1" = "--help" ] && echo "--priority" && exit 0\n${body}\n`, {mode: 0o755});
    return p;
  };
  resetFlagSupport();
  const slow = sendNotification('x', {paths: [bin('slow', 'exec sleep 20')], timeoutMs: 1500});
  assert.deepEqual([slow.sent, slow.timedOut], [false, true]);
  const broken = sendNotification('x', {paths: [bin('broken', 'exit 3')], timeoutMs: 1500});
  assert.equal(broken.sent, false);
  assert.ok(!broken.timedOut);
  resetFlagSupport();
});

test('minor 3: a timed-out drain stops, so exits are not held up by the rest', () => {
  const stateDir = tmp();
  leftBehind(stateDir, 'a');
  leftBehind(stateDir, 'b');
  let n = 0;
  createAlertQueue(() => {
    n += 1;
    return {sent: false, timedOut: true, reason: 'x'};
  }, journalStub(), {stateDir}).drain();
  assert.equal(n, 1);
  assert.deepEqual(readPending(stateDir).map(p => p.id), ['a', 'b'], 'one attempt of the first, none of the second');
});

test('the pending file is only cleared when it is old as well as empty (alerts may be added without the lock)', () => {
  const dir = tmp();
  const f = path.join(dir, PENDING_FILE);
  addPending(dir, {id: 'a', message: 'm'});
  donePending(dir, 'a');
  clearIfEmpty(dir);
  assert.equal(fs.existsSync(f), true);
  const old = new Date(Date.now() - (2 * 3600e3));
  fs.utimesSync(f, old, old);
  clearIfEmpty(dir);
  assert.equal(fs.existsSync(f), false);
  addPending(dir, {id: 'b', message: 'm'});
  fs.utimesSync(f, old, old);
  clearIfEmpty(dir);
  assert.equal(readPending(dir).length, 1);
});
