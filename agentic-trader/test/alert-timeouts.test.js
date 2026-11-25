/*
 * A send that timed out: a failure for a durable alert (tried again), sent for any other. No network or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {createAlertQueue} = require('../src/alert-queue');
const {addPending, readPending, PENDING_FILE} = require('../src/pending-alerts');
const {notifyOnce, NO_NOTIFY} = require('../src/notify');
const {TODAY, tmp} = require('./account-run-helpers');

const FILE = `alerts-${TODAY}.json`;
const TIMED_OUT = {sent: false, timedOut: true, reason: 'notify failed: ETIMEDOUT'};
const journalStub = () => {
  const list = [];
  return {list, write: (event, data) => list.push({event, ...data})};
};
const marks = (dir) => {
  const f = path.join(dir, FILE);
  return fs.existsSync(f) ? Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))) : [];
};

/**
 * @description Leaves a pending alert as a dead process would.
 * @param {string} dir State directory.
 * @param {string} id Alert id.
 */
function leftBehind(dir, id) {
  const {pid} = spawnSync(process.execPath, ['-e', '0']);
  addPending(dir, {id, message: 'Loss: X', opts: {}, mark: {file: FILE, key: id}});
  const f = path.join(dir, PENDING_FILE);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(`"pid":${process.pid}`, `"pid":${pid}`));
}

/**
 * @description One run's worth of a held alert.
 * @param {string} stateDir State directory.
 * @param {Object} o {send, durable, journal}.
 */
function alertOnce(stateDir, {send, durable, journal = journalStub()}) {
  const q = createAlertQueue(send, journal, {stateDir});
  q.hold();
  notifyOnce({stateDir, journal, isDry: false, notify: q.notify}, FILE, 'k', 'm', 'T', {}, durable);
  q.release();
}

test('F: a durable alert that timed out stays pending, unmarked, and is tried three times before it rests', () => {
  const stateDir = tmp();
  const journal = journalStub();
  let n = 0;
  const send = () => {
    n += 1;
    return TIMED_OUT;
  };
  alertOnce(stateDir, {send, durable: true, journal});
  assert.equal(readPending(stateDir).length, 1);
  assert.deepEqual(marks(stateDir), []);
  for(let i = 0; i < 4; i += 1) {
    createAlertQueue(send, journal, {stateDir}).drain();
  }
  assert.equal(n, 3);
  assert.equal(readPending(stateDir).length, 1, 'it is tried again later');
  assert.deepEqual(marks(stateDir), []);
  assert.equal(journal.list.filter(e => e.event === 'notify_failed').length, 3);
});

test('F: a durable alert that got through on a later try is done and marked', () => {
  const stateDir = tmp();
  alertOnce(stateDir, {send: () => TIMED_OUT, durable: true});
  const sent = [];
  createAlertQueue(m => sent.push(m), journalStub(), {stateDir}).drain();
  assert.deepEqual(sent, ['m']);
  assert.deepEqual(readPending(stateDir), []);
  assert.deepEqual(marks(stateDir), ['k']);
});

test('F: a once-a-day alert that nobody has seen is not marked, and is not sent every run either', () => {
  const stateDir = tmp();
  let n = 0;
  const send = () => {
    n += 1;
    return TIMED_OUT;
  };
  for(let run = 0; run < 6; run += 1) {
    createAlertQueue(send, journalStub(), {stateDir}).drain();
    alertOnce(stateDir, {send, durable: true});
  }
  assert.equal(n, 3);
  assert.deepEqual(marks(stateDir), []);
  assert.equal(readPending(stateDir).length, 1);
});

test('F: an id that is pending is not added twice, and can be raised again once it is done', () => {
  const stateDir = tmp();
  for(let i = 0; i < 4; i += 1) {
    const q = createAlertQueue(() => ({sent: false, reason: 'x'}), journalStub(), {stateDir});
    q.notify(`n${i}`, {}, {id: 'drawdown_halt:1000', durable: true});
  }
  assert.deepEqual(readPending(stateDir).map(p => p.message), ['n0']);
  createAlertQueue(() => ({sent: true}), journalStub(), {stateDir}).drain();
  assert.deepEqual(readPending(stateDir), []);
  const q = createAlertQueue(() => TIMED_OUT, journalStub(), {stateDir});
  q.notify('second', {}, {id: 'drawdown_halt:1000', durable: true});
  assert.deepEqual(readPending(stateDir).map(p => p.message), ['second']);
});

test('F: any other alert that timed out counts as sent', () => {
  const stateDir = tmp();
  let n = 0;
  const send = () => {
    n += 1;
    return TIMED_OUT;
  };
  alertOnce(stateDir, {send, durable: false});
  alertOnce(stateDir, {send, durable: false});
  assert.equal(n, 1);
  assert.deepEqual(marks(stateDir), ['k']);
});

test('F: durable without a queue is not marked on a timeout either', () => {
  const stateDir = tmp();
  notifyOnce({stateDir, journal: journalStub(), isDry: false, notify: () => TIMED_OUT}, FILE, 'k', 'm', 'T', {}, true);
  assert.deepEqual(marks(stateDir), []);
});

test('F: a drained alert gets 15 s; an urgent one (the process is being ended) keeps its 4 s', () => {
  const stateDir = tmp();
  leftBehind(stateDir, 'x');
  const timeouts = [];
  const q = createAlertQueue((m, o) => timeouts.push(o.timeoutMs), journalStub(), {stateDir});
  q.drain();
  q.hold();
  q.flushUrgent({message: 'hung', opts: {}});
  assert.deepEqual(timeouts, [15000, 4000]);
});

test('at release, a durable alert whose id this run\'s drain already tried is not sent again', () => {
  for(const [result, left] of [[TIMED_OUT, 1], [{sent: false, reason: 'x'}, 1], [{sent: true}, 0]]) {
    const stateDir = tmp();
    leftBehind(stateDir, 'loss:1');
    const sent = [];
    const q = createAlertQueue((m) => {
      sent.push(m);
      return result;
    }, journalStub(), {stateDir});
    q.drain();
    q.hold();
    q.notify('Loss: X again', {}, {id: 'loss:1', durable: true});
    q.notify('Loss: Y', {}, {id: 'loss:2', durable: true});
    q.release();
    assert.deepEqual(sent, ['Loss: X', 'Loss: Y'], JSON.stringify(result));
    assert.equal(readPending(stateDir).filter(p => p.id === 'loss:1').length, left);
  }
});

test('at release, an alert a muted drain could not try is sent', () => {
  const stateDir = tmp();
  leftBehind(stateDir, 'loss:1');
  let result = NO_NOTIFY;
  const sent = [];
  const q = createAlertQueue((m) => {
    sent.push(m);
    return result;
  }, journalStub(), {stateDir});
  q.drain();
  result = {sent: true};
  q.hold();
  q.notify('Loss: X again', {}, {id: 'loss:1', durable: true});
  q.release();
  assert.deepEqual(sent, ['Loss: X', 'Loss: X again']);
  assert.deepEqual(readPending(stateDir), []);
});
