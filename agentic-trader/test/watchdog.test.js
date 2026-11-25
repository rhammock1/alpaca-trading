const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {spawnSync} = require('child_process');
const {startWatchdog, WATCHDOG_EXIT_CODE} = require('../src/watchdog');
const {createAlertQueue} = require('../src/alert-queue');
const {sendNotification, resetFlagSupport} = require('../src/notify');

const CHILD = path.join(__dirname, 'fixtures', 'watchdog-child.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
const sleep = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * @description Runs the watchdog child and returns its exit plus how long it took.
 * @param {string} scenario Scenario name.
 * @param {string} [dir] State directory.
 * @returns {Object} spawnSync result with elapsedMs
 */
function child(scenario, dir = tmp()) {
  const at = Date.now();
  const res = spawnSync(process.execPath, [CHILD, scenario, dir], {encoding: 'utf8', timeout: 30000});
  return {...res, elapsedMs: Date.now() - at};
}

test('fires while a promise hangs: alert once, then exits nonzero', async () => {
  const calls = [];
  const exits = [];
  startWatchdog({ms: 20, onExpire: () => calls.push('alert'), exit: code => exits.push(code)});
  await sleep(120);
  assert.deepEqual(calls, ['alert']);
  assert.deepEqual(exits, [WATCHDOG_EXIT_CODE]);
  assert.ok(WATCHDOG_EXIT_CODE > 0);
});

test('stop() prevents it', async () => {
  const exits = [];
  const stop = startWatchdog({ms: 20, onExpire: () => exits.push('alert'), exit: code => exits.push(code)});
  stop();
  stop();
  await sleep(60);
  assert.deepEqual(exits, []);
});

test('an alert that throws, rejects or never settles still ends in exactly one exit', async () => {
  const bad = [
    () => {
      throw new Error('no');
    },
    async () => {
      throw new Error('no');
    },
    () => new Promise(() => {}),
  ];
  for(const onExpire of bad) {
    const exits = [];
    startWatchdog({ms: 5, onExpire, exit: code => exits.push(code), hardExitMs: 60});
    // eslint-disable-next-line no-await-in-loop
    await sleep(150);
    assert.deepEqual(exits, [WATCHDOG_EXIT_CODE]);
  }
});

test('stop() after expiry does not call off the exit', async () => {
  const exits = [];
  const stop = startWatchdog({ms: 5, onExpire: () => sleep(40), exit: code => exits.push(code)});
  await sleep(20);
  stop();
  await sleep(80);
  assert.deepEqual(exits, [WATCHDOG_EXIT_CODE]);
});

test('child process: a stopped one, and a released lock\'s, does not keep a finished process alive', () => {
  for(const scenario of ['idle', 'released']) {
    const r = child(scenario);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.elapsedMs < 5000, scenario);
  }
});

test('child process: a promise that never settles, with nothing else alive, still ends in the watchdog', () => {
  const dir = tmp();
  const r = child('unsettled', dir);
  assert.equal(r.status, WATCHDOG_EXIT_CODE, `${r.status} ${r.stderr}${r.stdout}`);
  const journal = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.match(journal, /watchdog_expired/);
});

test('child process: hung call under the account lock exits nonzero and leaves the lock for the dead-process rule', () => {
  const dir = tmp();
  const r = child('hung', dir);
  assert.equal(r.status, WATCHDOG_EXIT_CODE, `${r.stderr}${r.stdout}`);
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'cycle.lock'), 'utf8'));
  const {acquireLock} = require('../src/lock'); // eslint-disable-line global-require
  const next = acquireLock(path.join(dir, 'cycle.lock'));
  assert.equal(next.acquired, true);
  assert.equal(next.staleRemoved.pid, lock.pid);
  next.release();
  const journal = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.match(journal, /watchdog_expired/);
});

test('child process: an alert that blocks the whole process cannot stop it ending', () => {
  const r = child('blocked');
  assert.ok(r.signal === 'SIGKILL' || r.status > 0, `status ${r.status} signal ${r.signal} ${r.stderr}`);
  assert.ok(r.elapsedMs < 10000, `${r.elapsedMs} ms`);
});

test('child process: a run that resumes after expiry still exits nonzero', () => {
  const r = child('resumed');
  assert.equal(r.status, WATCHDOG_EXIT_CODE, r.stderr);
});

test('alert queue: held alerts are sent in order after release, and a failing send does not stop the next', () => {
  const sent = [];
  const events = [];
  const q = createAlertQueue((m) => {
    if(m === 'bad') {
      throw new Error('cli down');
    }
    sent.push(m);
    return m === 'old cli' ? {flagsUnsupported: true} : {sent: true};
  }, {write: (e, d) => events.push({event: e, ...d})});
  q.notify('direct', {});
  q.hold();
  q.notify('a', {});
  q.notify('bad', {});
  q.notify('old cli', {});
  assert.deepEqual(sent, ['direct']);
  assert.deepEqual(q.pending().map(p => p.message), ['a', 'bad', 'old cli']);
  q.release();
  assert.deepEqual(sent, ['direct', 'a', 'old cli']);
  assert.deepEqual(events.map(e => e.event), ['notify_failed', 'notify_flags_unsupported']);
  q.notify('direct again', {});
  assert.equal(sent.length, 4);
});

test('sendNotification bounds the probe and the send with timeoutMs', () => {
  const bin = path.join(tmp(), 'notify');
  fs.writeFileSync(bin, '#!/bin/sh\nexec sleep 20\n', {mode: 0o755});
  resetFlagSupport();
  const at = Date.now();
  const res = sendNotification('x', {paths: [bin], timeoutMs: 300});
  assert.equal(res.sent, false);
  assert.ok(Date.now() - at < 3000);
  resetFlagSupport();
});
