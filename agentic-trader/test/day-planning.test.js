/*
 * Planning sessions in a process of their own: the exits go on meanwhile, and nothing that happens to that process holds
 * anything up. Fixture exchange and temp directories; the child processes here run day-planning.js on a fixture, too.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {acquireReviewLock} = require('../src/review-lock');
const {startPlanning} = require('../src/day-planning');
const {SpendTracker} = require('../src/spend');
const {tmp} = require('./exchange');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');

const MON = '2026-11-23';
const CHILD = path.join(__dirname, 'fixtures', 'day-planning-child.js');
const sleep = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * @description Waits until a condition holds.
 * @param {Function} cond Condition.
 * @returns {Promise<void>} Resolves when it does.
 */
async function until(cond) {
  for(let i = 0; i < 400 && !cond(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(25);
  }
  assert.ok(cond(), 'never held');
}

/**
 * @description The day agent on a Monday.
 * @param {Object} t Test context.
 * @param {Object} [o] {time, ...dependency overrides}.
 * @returns {Object} see dayOn
 */
function monday(t, {time = '09:40', ...over} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, time)});
  return dayOn(new DayMarket(), {t, ...over});
}

/**
 * @description The arguments file of a planning child.
 * @param {Object} d From dayOn.
 * @param {Object} [o] {engineMs, die}.
 * @returns {{file: string, done: string}} paths
 */
function childArgs(d, {engineMs = 0, die = false} = {}) {
  const dir = tmp();
  const [file, done] = [path.join(dir, 'args.json'), path.join(dir, 'done.json')];
  fs.writeFileSync(file, JSON.stringify({...d.dirs, now: Date.now(), engineMs, die, done}));
  return {file, done};
}

test('the runner starts the session that is due: detached, with its own logs, and waits for nothing', async (t) => {
  const d = monday(t);
  assert.equal((await d.runAt(MON, '09:44')).planning, null);
  assert.equal(d.spawned.length, 0);
  assert.equal((await d.runAt(MON, '09:46')).planning, '09:45');
  const [[command, args, options, unref]] = d.spawned;
  assert.equal(unref, 'unref', 'it does not keep the runner alive');
  assert.deepEqual([command, args[args.length - 1], path.basename(args[0])], [process.execPath, 'day-session', 'cli.js']);
  assert.deepEqual([options.detached, options.stdio[0], options.stdio.length], [true, 'ignore', 3]);
  assert.deepEqual(fs.readdirSync(d.dirs.logDir).filter(f => f.endsWith('.log')), ['day-session.err.log', 'day-session.out.log']);
  assert.deepEqual(d.events('day_session_started').map(e => e.session), ['09:45']);
  await d.runAt(MON, '09:50');
  assert.equal(d.spawned.length, 2, 'it has not begun: started again');
  assert.equal((await d.sessionAt(MON, '09:51', [])).planned.status, 'saved');
  assert.equal((await d.runAt(MON, '09:55')).planning, null, 'it has begun');
  assert.equal(d.spawned.length, 2);
  await d.run({deps: {...d.deps, isMuted: true}});
  d.at(MON, '11:01');
  await d.run({deps: {...d.deps, isMuted: true}});
  assert.equal(d.spawned[2][1].pop(), '--no-notify');
});

test('a session that cannot be started, and marks or a config that cannot be read, change nothing about the trading', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.state.prices.NVDA = 170;
  d.at(MON, '11:01');
  const boom = () => {
    throw new Error('no more processes');
  };
  const out = await d.run({deps: {...d.deps, spawn: boom}});
  assert.deepEqual([out.submitted, out.planning, out.halted], [1, null, undefined]);
  assert.match(d.notes[0].message, /^Day trader: the planning session could not be started \(no more processes\)/);
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-sessions.json'), '{');
  const marks = await d.runAt(MON, '11:05');
  assert.deepEqual([marks.planning, marks.halted, d.spawned.length], [null, undefined, 0]);
  assert.equal(d.notes.filter(n => /could not be started/.test(n.message)).length, 1, 'once a day');
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-sessions.json'), JSON.stringify({date: MON, sessions: {}}));
  // A config that is there and is none may hold a cap the owner set.
  const where = {logDir: d.dirs.logDir, stateDir: d.dirs.stateDir};
  const run = {...d.deps, ...where, configError: 'not JSON', deps: d.deps};
  assert.equal(await startPlanning({...run, journal: {write: () => {}}}, d.ex.calendarRows), null);
  assert.equal(d.spawned.length, 0);
});

test('no session is started after a pass that could not read the account, or in a dry run', async (t) => {
  const d = monday(t, {time: '09:46'});
  d.ex.fault = (name) => {
    if(name === 'getPositions') {
      throw new Error('down');
    }
  };
  assert.equal((await d.run()).planning, null);
  d.ex.fault = () => {};
  assert.equal((await d.run({dryRun: true})).planning, '09:45', 'it says which one would be');
  assert.equal(d.spawned.length, 0);
});

test('the child: reads, plans without the account lock, trades once; with nothing due it reads nothing', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  let lockDuring = null;
  const res = await d.sessionAt(MON, '09:46', () => {
    lockDuring = [fs.existsSync(path.join(d.dirs.stateDir, 'cycle.lock')), fs.existsSync(path.join(d.dirs.stateDir, 'review.lock'))];
    return [buyOf(d.ex, 'NVDA')];
  });
  assert.deepEqual([lockDuring, res.planned.status, res.submitted], [[false, true], 'saved', 1]);
  assert.deepEqual(fs.readdirSync(d.dirs.stateDir).filter(f => f.endsWith('.lock')), []);
  d.ex.takeCount();
  const none = await d.sessionAt(MON, '09:52', []);
  assert.deepEqual([none.session, d.ex.takeCount()], [null, 0]);
});

test('what is shown to Claude is the day agent\'s own, and buys halted by the read go no further', async (t) => {
  const d = monday(t);
  d.ex.trade({tag: 'swg-a-entry-0', symbol: 'MSFT', side: 'buy', qty: 3, price: 400, at: new Date(Date.now() - 86400e3)});
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', []);
  assert.deepEqual(d.contexts[0].holdings, []);
  assert.equal(JSON.stringify(d.contexts[0]).includes('1000000'), false, 'nothing of the account');
});

test('what went wrong while the child looked does not halt what it buys after the session', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'MSFT', {horizon: 'two_day'})]);
  const {renameSync} = fs;
  let hwm = 0;
  fs.rmSync(path.join(d.dirs.stateDir, 'equity-hwm.json'));
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if(String(to).endsWith('equity-hwm.json')) {
      hwm += 1;
      if(hwm === 1) {
        throw new Error('disk busy');
      }
    }
    return renameSync.call(fs, from, to);
  });
  const res = await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'NVDA')]);
  assert.equal(d.contexts[1].buying.halted, true, 'Claude was told');
  rename.mock.restore();
  assert.deepEqual([hwm, res.planned.status, res.submitted], [2, 'saved', 1]);
});

test('a second child is refused by review.lock and does not trade', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  const lock = acquireReviewLock(d.dirs.stateDir, 'day planning session');
  const res = await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  assert.deepEqual([res.planned.status, res.planned.reason, d.contexts.length, d.ex.submitted.length], ['skipped', 'busy', 0, 0]);
  lock.release();
  assert.equal((await d.sessionAt(MON, '09:51', [buyOf(d.ex, 'NVDA')])).planned.status, 'saved');
});

test('a session that failed is followed by a pass all the same; the kill switch stops the child', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.state.prices.NVDA = 170;
  const failed = await d.sessionAt(MON, '11:01', () => {
    throw new Error('overloaded');
  });
  assert.deepEqual([failed.planned.status, failed.submitted], ['failed', 1]);
  fs.writeFileSync(d.deps.killSwitchPath[1], '');
  assert.equal((await d.sessionAt(MON, '12:16', [])).halted, 'kill switch');
});

test('a dry session asks the stub and writes nothing', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  d.at(MON, '09:46');
  const listing = () => [d.dirs.stateDir, d.dirs.logDir].flatMap(dir => fs.readdirSync(dir)
    .map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const before = listing();
  const res = await d.session({dryRun: true, deps: {...d.deps, engine: undefined, anthropicKey: undefined}});
  assert.equal(res.planned.status, 'dry_run');
  assert.deepEqual([listing(), d.ex.submitted, d.notes], [before, [], []]);
});

// ---------------------------------------------------------------- real processes

test('exits go on every 5 minutes while a session plans: the account lock is free', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'MSFT', {horizon: 'two_day'})]);
  d.at(MON, '11:01');
  let finish = null;
  d.answer = () => new Promise((resolve) => {
    finish = () => resolve([buyOf(d.ex, 'NVDA')]);
  });
  const planning = d.session();
  await until(() => finish !== null);
  d.ex.state.prices.MSFT = 380;
  assert.deepEqual([(await d.runAt(MON, '11:03')).submitted, d.sent()[1]], [1, ['MSFT', 'sell', 'stop']]);
  assert.equal((await d.runAt(MON, '11:04')).planning, null);
  finish();
  const res = await planning;
  assert.deepEqual([res.planned.status, d.sent()[2]], ['saved', ['NVDA', 'buy', 'entry']]);
});

test('a detached child outlives the runner\'s process group', async (t) => {
  const d = monday(t, {time: '09:46'});
  const {file, done} = childArgs(d, {engineMs: 1500});
  // A process that does what the runner does, and then is killed with all of its group, as launchd does.
  const script = `
    const {startPlanning} = require(${JSON.stringify(require.resolve('../src/day-planning'))});
    const {mock} = require('node:test');
    const {rowsFor} = require(${JSON.stringify(require.resolve('./market-days'))});
    mock.timers.enable({apis: ['Date'], now: ${Date.now()}});
    const run = {stateDir: ${JSON.stringify(d.dirs.stateDir)}, logDir: ${JSON.stringify(d.dirs.logDir)}, config: {}, isDry: false,
      journal: {write: (e, x) => console.log(e, JSON.stringify(x))}, configError: null, deps: {planningArgs: ${JSON.stringify([CHILD, file])}}};
    startPlanning(run, rowsFor('2026-10-01', '2026-12-31')).then(x => console.log('started', x));
    setTimeout(() => {}, 30000);`;
  const parent = spawn(process.execPath, ['-e', script], {detached: true, stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => parent.exitCode === null && parent.signalCode === null && parent.kill('SIGKILL'));
  let said = '';
  parent.stdout.on('data', (x) => {
    said += x;
  });
  await until(() => /started 09:45/.test(said) && fs.existsSync(`${done}.asked`));
  process.kill(-parent.pid, 'SIGKILL');
  await until(() => fs.existsSync(done));
  const {out, sent} = JSON.parse(fs.readFileSync(done, 'utf8'));
  assert.deepEqual([out.planned.status, sent], ['saved', [['NVDA', 'buy']]], 'it went on, and traded');
  assert.ok(fs.readFileSync(path.join(d.dirs.logDir, 'day-session.out.log'), 'utf8').includes('day_session_end'));
});

test('a child that dies mid-call: charged no more than its reservation, and the next session runs', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  d.at(MON, '09:46');
  const tracker = new SpendTracker({monthlyCapUsd: 30, dir: d.dirs.stateDir});
  const {file, done} = childArgs(d, {die: true});
  const child = spawn(process.execPath, [CHILD, file], {stdio: 'ignore'});
  const [, signal] = await new Promise((resolve) => {
    child.on('exit', (...a) => resolve(a));
  });
  assert.deepEqual([signal, fs.existsSync(`${done}.asked`)], ['SIGKILL', true]);
  // What the engine reserved before its request outlives the process, and that is all it costs.
  const charged = tracker.read('2026-11').totalUsd;
  assert.ok(charged > 0.3 && charged < 1.2, `charged ${charged}`);
  assert.equal(fs.existsSync(path.join(d.dirs.stateDir, 'review.lock')), true, 'left behind');
  assert.equal(fs.existsSync(path.join(d.dirs.stateDir, 'cycle.lock')), false);
  const out = await d.runAt(MON, '09:50');
  assert.deepEqual([out.halted, out.planning], [undefined, null], 'that session is over');
  const next = await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'NVDA')]);
  assert.deepEqual([next.planned.status, next.planned.session, next.submitted], ['saved', '11:00', 1]);
  assert.equal(tracker.read('2026-11').totalUsd, charged);
  assert.equal(d.events('stale_lock_removed').length, 1);
});

test('a child that hangs is ended', async (t) => {
  const d = monday(t);
  await d.runAt(MON, '09:40');
  d.at(MON, '09:46');
  let code = null;
  const exit = (c) => {
    code = c;
  };
  d.answer = () => new Promise(() => {});
  const deadlines = {daySessionMs: 60e3, dayMinCallMs: 0, daySaveMs: 0, graceMs: 0};
  d.session({deps: {...d.deps, deadlines, childLimitMs: 300, exit}});
  await until(() => code !== null);
  assert.equal(code, 70);
  assert.equal(d.events('day_run_expired').length, 1);
});
