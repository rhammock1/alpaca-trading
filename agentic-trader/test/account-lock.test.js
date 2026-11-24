const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {acquireLock, pidAlive} = require('../src/lock');
const {withAccountLock, accountLockPathFor} = require('../src/account-lock');
const {acquireReviewLock, REVIEW_LOCK_FILE} = require('../src/review-lock');
const {getAgent} = require('../src/agents');
const paths = require('../src/paths');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acct-lock-'));
const lockIn = dir => path.join(dir, 'cycle.lock');

/**
 * @description The pid of a process that has exited.
 * @returns {number} pid
 */
function deadPid() {
  for(let i = 0; i < 5; i += 1) {
    const {pid} = spawnSync(process.execPath, ['-e', '0']);
    if(!pidAlive(pid)) {
      return pid;
    }
  }
  throw new Error('could not obtain a dead pid');
}

/**
 * @description A fake clock whose sleep advances it, recording every wait.
 * @param {Function} [onSleep] Called after each sleep with the total waited.
 * @returns {{now: Function, sleep: Function, waits: number[]}} clock
 */
function fakeClock(onSleep = () => {}) {
  let t = 1e12;
  const waits = [];
  return {
    waits,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      waits.push(ms);
      onSleep(waits.length);
    },
  };
}

test('one account lock for both agents: swing state/cycle.lock, whatever the agent', () => {
  assert.equal(paths.ACCOUNT_LOCK_PATH, path.join(paths.STATE_DIR, 'cycle.lock'));
  assert.equal(accountLockPathFor(getAgent('swing').stateDir), paths.ACCOUNT_LOCK_PATH);
  assert.equal(accountLockPathFor(getAgent('day').stateDir), paths.ACCOUNT_LOCK_PATH);
  // Only a directory outside the program (a test's temp dir) gets its own lock.
  const dir = tmp();
  assert.equal(accountLockPathFor(dir), lockIn(dir));
});

test('waits for the lock, then runs and releases', async () => {
  const p = lockIn(tmp());
  const held = acquireLock(p);
  const clock = fakeClock(n => n === 3 && held.release());
  const out = await withAccountLock({label: 'swing monitor', lockPath: p, ...clock}, async () => {
    const holder = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.equal(holder.pid, process.pid);
    assert.equal(holder.label, 'swing monitor');
    return 'ran';
  });
  assert.equal(out, 'ran');
  assert.deepEqual(clock.waits, [500, 500, 500]);
  assert.equal(fs.existsSync(p), false, 'released');
});

test('tries once more at the very end of the wait', async () => {
  const p = lockIn(tmp());
  const held = acquireLock(p);
  const clock = fakeClock(n => n === 3 && held.release());
  assert.equal(await withAccountLock({waitMs: 1200, label: 'x', lockPath: p, ...clock}, () => 'ran'), 'ran');
  assert.deepEqual(clock.waits, [500, 500, 200]);
});

test('timeout throws LOCK_TIMEOUT naming the holder, and never breaks a live holder', async () => {
  const p = lockIn(tmp());
  const held = acquireLock(p, {label: 'day runner'});
  fs.utimesSync(p, new Date(0), new Date(0)); // however old
  const clock = fakeClock();
  let ran = false;
  await assert.rejects(withAccountLock({label: 'swing monitor', lockPath: p, ...clock}, () => {
    ran = true;
  }), (err) => {
    assert.equal(err.code, 'LOCK_TIMEOUT');
    assert.match(err.message, new RegExp(`pid ${process.pid}`));
    assert.match(err.message, /day runner/);
    assert.equal(err.holder.pid, process.pid);
    assert.equal(err.holder.label, 'day runner');
    assert.equal('token' in err.holder, false);
    return true;
  });
  assert.equal(ran, false);
  assert.equal(clock.waits.reduce((a, b) => a + b, 0), 90000, 'default wait');
  assert.equal(fs.existsSync(p), true);
  held.release();
  assert.equal(fs.existsSync(p), false, 'the holder still owned it');
});

test('a clock that never moves cannot make the wait endless, and a bad waitMs is refused', async () => {
  const p = lockIn(tmp());
  const held = acquireLock(p);
  const frozen = {now: () => 5, sleep: async () => {}};
  await assert.rejects(withAccountLock({waitMs: 3000, label: 'x', lockPath: p, ...frozen}, () => {}), {code: 'LOCK_TIMEOUT'});
  for(const waitMs of [NaN, -1, Infinity, '5']) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(withAccountLock({waitMs, label: 'x', lockPath: p}, () => {}), /waitMs/);
  }
  held.release();
});

test('a dead holder is broken at once and reported', async () => {
  const p = lockIn(tmp());
  const pid = deadPid();
  fs.writeFileSync(p, JSON.stringify({pid, startedAt: new Date().toISOString()}));
  const seen = [];
  const clock = fakeClock();
  await withAccountLock({label: 'x', lockPath: p, ...clock, onAcquired: info => seen.push(info) && undefined}, () => {});
  assert.deepEqual(clock.waits, []);
  assert.equal(seen[0].staleRemoved.pid, pid);
  assert.equal(fs.existsSync(p), false);
});

test('releases in finally after a throw, and runs the stop hook after releasing', async () => {
  const p = lockIn(tmp());
  let lockedAtStop = null;
  const onAcquired = () => () => {
    lockedAtStop = fs.existsSync(p);
  };
  await assert.rejects(withAccountLock({label: 'x', lockPath: p, onAcquired}, async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(fs.existsSync(p), false);
  assert.equal(lockedAtStop, false);
  // A hook that throws must not leave the lock behind either.
  await assert.rejects(withAccountLock({
    label: 'x',
    lockPath: p,
    onAcquired: () => {
      throw new Error('hook');
    },
  }, () => {}), /hook/);
  assert.equal(fs.existsSync(p), false);
});

test('never releases a lock it does not own', async () => {
  const p = lockIn(tmp());
  const theirs = JSON.stringify({pid: process.pid, token: 'theirs'});
  await withAccountLock({label: 'x', lockPath: p}, () => fs.writeFileSync(p, theirs));
  assert.equal(fs.readFileSync(p, 'utf8'), theirs);
});

test('review.lock is per agent, exclusive, and breaks only a dead holder', () => {
  const dir = tmp();
  const a = acquireReviewLock(dir, 'weekly review');
  assert.equal(a.acquired, true);
  const b = acquireReviewLock(dir, 'check-in');
  assert.equal(b.acquired, false);
  assert.equal(b.holder.label, 'weekly review');
  assert.equal(acquireReviewLock(tmp(), 'other agent').acquired, true);
  a.release();
  const events = [];
  fs.writeFileSync(path.join(dir, REVIEW_LOCK_FILE), JSON.stringify({pid: deadPid()}));
  const c = acquireReviewLock(dir, 'check-in', {write: (e, d) => events.push({event: e, ...d})});
  assert.equal(c.acquired, true);
  assert.equal(events[0].event, 'stale_lock_removed');
  c.release();
  assert.equal(fs.existsSync(path.join(dir, REVIEW_LOCK_FILE)), false);
});
