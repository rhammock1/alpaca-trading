const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {acquireLock, pidAlive, STALE_MS} = require('../src/lock');
const {runCycle, submitApproved, CYCLE_DEADLINE_MS} = require('../src/cycle');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {lockStatus, lockReport, summariseJournal} = require('../src/report');

test('report surfaces skip_locked events and an old lock, with the one-line fix', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-rep-'));
  assert.deepEqual(lockStatus(dir), {present: false});
  assert.equal(lockReport(0, {present: false}).problem, false);
  assert.equal(lockReport(0, {present: false}).phone, '');

  const p = path.join(dir, 'cycle.lock');
  fs.writeFileSync(p, JSON.stringify({pid: 4242}));
  const t = new Date(Date.now() - (40 * 60e3));
  fs.utimesSync(p, t, t);
  const st = lockStatus(dir);
  assert.equal(st.pid, 4242);
  assert.equal(st.ageMin, 40);

  const skips = summariseJournal([{event: 'skip_locked'}, {event: 'skip_locked'}]).lockedSkips;
  const r = lockReport(skips, st);
  assert.equal(r.problem, true);
  assert.match(r.mdLines.join('\n'), /2 cycle\(s\) skipped.*40 min old, pid 4242/s);
  assert.match(r.mdLines.join('\n'), /delete agentic-trader\/state\/cycle\.lock/);
  assert.match(r.phone, /LOCK 2 skipped, 40m old: delete state\/cycle\.lock/);
  assert.equal(lockReport(1, {present: false}).problem, true, 'skips alone are reported');
});

test('breaking a lock that vanished concurrently (ENOENT) is "not broken", and acquisition still works', () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agt-enoent-')), 'cycle.lock');
  const realUnlink = fs.unlinkSync;
  fs.writeFileSync(p, JSON.stringify({pid: deadPid(), startedAt: new Date().toISOString()}));
  let injected = false;
  fs.unlinkSync = (target) => {
    if(target === p && !injected) {
      injected = true;
      realUnlink(target); // another process removes it first...
      const e = new Error('gone');
      e.code = 'ENOENT';
      throw e; // ...so our unlink sees ENOENT
    }
    return realUnlink(target);
  };
  try {
    const a = acquireLock(p);
    assert.equal(injected, true);
    assert.equal(a.acquired, true);
    assert.equal(a.staleRemoved, null, 'we did not break it');
    a.release();
  } finally {
    fs.unlinkSync = realUnlink;
  }
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-lock-'));
const RACER = path.join(__dirname, 'fixtures', 'lock-racer.js');
const RACE_ITERATIONS = Number(process.env.LOCK_RACE_ITERATIONS || 100);
const RACERS = 6;

/** @returns {number} pid of a process that has already exited */
function deadPid() {
  for(let i = 0; i < 5; i += 1) {
    const {pid} = spawnSync(process.execPath, ['-e', '0']);
    if(!pidAlive(pid)) {
      return pid;
    }
  }
  throw new Error('could not obtain a dead pid');
}

const old = () => new Date(Date.now() - STALE_MS - 60e3);

test('lock is exclusive and released', () => {
  const p = path.join(tmp(), 'cycle.lock');
  const a = acquireLock(p);
  assert.equal(a.acquired, true);
  const b = acquireLock(p);
  assert.equal(b.acquired, false);
  assert.equal(b.holder.pid, process.pid);
  a.release();
  assert.equal(fs.existsSync(p), false);
  const c = acquireLock(p);
  assert.equal(c.acquired, true);
  c.release();
});

test('stale lock: dead pid is broken', () => {
  const p = path.join(tmp(), 'cycle.lock');
  const pid = deadPid();
  fs.writeFileSync(p, JSON.stringify({pid, startedAt: new Date().toISOString()}));
  const a = acquireLock(p);
  assert.equal(a.acquired, true);
  assert.equal(a.staleRemoved.pid, pid);
  assert.equal(fs.existsSync(`${p}.break`), false, 'breaker lock removed');
  a.release();
});

test('OLD lock whose holder pid is still ALIVE is never broken', () => {
  const p = path.join(tmp(), 'cycle.lock');
  fs.writeFileSync(p, JSON.stringify({pid: process.pid, startedAt: new Date(0).toISOString()}));
  fs.utimesSync(p, new Date(0), new Date(0));
  const r = acquireLock(p);
  assert.equal(r.acquired, false);
  assert.equal(fs.existsSync(p), true);
});

test('unreadable lock: broken only when its mtime is older than 15 minutes', () => {
  const p = path.join(tmp(), 'cycle.lock');
  fs.writeFileSync(p, ''); // e.g. creator died before writing
  assert.equal(acquireLock(p).acquired, false, 'fresh unreadable lock is respected');
  fs.utimesSync(p, old(), old());
  const a = acquireLock(p);
  assert.equal(a.acquired, true);
  a.release();
});

test('leftover breaker lock from a crash is cleaned up, never deadlocks', () => {
  const p = path.join(tmp(), 'cycle.lock');
  fs.writeFileSync(p, JSON.stringify({pid: deadPid(), startedAt: new Date().toISOString()}));
  fs.writeFileSync(`${p}.break`, '{}');
  assert.equal(acquireLock(p).acquired, false, 'fresh breaker: someone may be breaking right now');
  fs.utimesSync(`${p}.break`, old(), old());
  const a = acquireLock(p);
  assert.equal(a.acquired, true, 'stale breaker removed, then the dead lock is broken and taken');
  assert.equal(fs.existsSync(`${p}.break`), false);
  a.release();
});

/**
 * @description One race: RACERS child processes hit a stale lock at the same instant.
 * @returns {Promise<number>} number of children that acquired the lock
 */
async function race(i) {
  const dir = tmp();
  const lockPath = path.join(dir, 'cycle.lock');
  const doneFile = path.join(dir, 'done');
  if(i % 2 === 0) {
    fs.writeFileSync(lockPath, JSON.stringify({pid: deadPid(), startedAt: new Date().toISOString()}));
  } else {
    fs.writeFileSync(lockPath, 'garbage');
    fs.utimesSync(lockPath, old(), old());
  }
  const startAt = Date.now() + 400;
  const results = [];
  const exits = [];
  for(let k = 0; k < RACERS; k += 1) {
    const child = spawn(process.execPath, [RACER, lockPath, String(startAt), doneFile], {stdio: ['ignore', 'pipe', 'inherit']});
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      if(buf.includes('\n')) {
        results.push(JSON.parse(buf.trim()));
        if(results.length === RACERS) {
          fs.writeFileSync(doneFile, '');
        }
      }
    });
    exits.push(new Promise((resolve) => {
      child.on('exit', resolve);
    }));
  }
  const codes = await Promise.all(exits);
  assert.deepEqual(codes, Array(RACERS).fill(0));
  assert.equal(results.length, RACERS);
  assert.equal(fs.existsSync(`${lockPath}.break`), false);
  return results.filter(r => r.acquired).length;
}

test(`${RACERS} processes racing on a stale lock yield exactly one holder (x${RACE_ITERATIONS})`, {timeout: 300000}, async () => {
  const holders = [];
  for(let i = 0; i < RACE_ITERATIONS; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    holders.push(await race(i));
  }
  const bad = holders.map((h, i) => [i, h]).filter(([, h]) => h !== 1);
  assert.deepEqual(bad, [], `iterations without exactly one holder: ${JSON.stringify(bad)}`);
});

test('cycle deadline: no submission once the cycle has run too long', async () => {
  const calls = [];
  const broker = {submitOrder: async (a) => {
    calls.push(a);
    return {id: `o${calls.length}`, symbol: a.symbol};
  }};
  const events = [];
  const journal = {write: (e, d) => events.push([e, d])};
  const approved = [{symbol: 'SPY'}, {symbol: 'QQQ'}];
  const noKill = path.join(tmp(), 'no-kill-switch');

  const late = await submitApproved({approved, broker, journal, cycleStartedAt: Date.now() - CYCLE_DEADLINE_MS - 1, killSwitchPath: noKill});
  assert.equal(late.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(events[0][0], 'deadline_exceeded');

  // Deadline passes between the first and second order.
  let t = 0;
  const now = () => {
    t += 1;
    return t === 1 ? 1000 : 1000 + CYCLE_DEADLINE_MS + 1;
  };
  const partial = await submitApproved({approved, broker, journal, cycleStartedAt: 1000, now, killSwitchPath: noKill});
  assert.equal(partial.length, 1);
  assert.equal(calls.length, 1);

  const bogus = await submitApproved({approved, broker, journal, cycleStartedAt: NaN, killSwitchPath: noKill});
  assert.equal(bogus.length, 0, 'unknown start time fails closed');
});

test('kill switch appearing mid-cycle stops submission', async () => {
  const dir = tmp();
  const ks = path.join(dir, 'KILL_SWITCH');
  fs.writeFileSync(ks, '');
  const calls = [];
  const res = await submitApproved({
    approved: [{symbol: 'SPY'}], broker: {submitOrder: async a => calls.push(a)}, journal: {write: () => {}},
    cycleStartedAt: Date.now(), killSwitchPath: ks,
  });
  assert.equal(res.length, 0);
  assert.equal(calls.length, 0);
});

// rewritten in Task 4
test.skip('two concurrent runCycle calls produce exactly one gated run', async () => {
  const dirs = {stateDir: tmp(), logDir: tmp()};
  const [a, b] = await Promise.all([
    runCycle({dryRun: true, offline: true, dirs}),
    runCycle({dryRun: true, offline: true, dirs}),
  ]);
  const locked = [a, b].filter(r => r.halted === 'locked');
  assert.equal(locked.length, 1, JSON.stringify([a, b]));
  const records = readJournal(etDate(), dirs.logDir);
  assert.equal(records.filter(r => r.event === 'cycle_end').length, 1);
  assert.equal(records.filter(r => r.event === 'skip_locked').length, 1);
  assert.ok(records.some(r => r.event === 'gate_rejected' || r.event === 'gate_approved'));
  assert.equal(fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')), false, 'lock released');
  const c = await runCycle({dryRun: true, offline: true, dirs});
  assert.notEqual(c.halted, 'locked');
});
