/*
 * The day agent's processes for real: the runner starting `cli.js day-session`, and a runner and a planning process at the same
 * time on one account. Their broker is a fixture exchange in a file; temp directories only. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {agentOfClientOrderId} = require('../src/agents');
const {runDay} = require('../src/day-runner');
const {readJournal} = require('../src/journal');
const {loadPlan} = require('../src/plan');
const {readLedger} = require('../src/lots');
const {tmp} = require('./exchange');
const {DayMarket, buyOf, dayOn, et, loadMarket, marketText} = require('./day-market');

const MON = '2026-11-23';
const REAL = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'fixtures', 'day-cli-preload.js');
const SHARED = path.join(__dirname, 'fixtures', 'day-shared-child.js');

/**
 * @description Waits until a condition holds.
 * @param {Function} cond Condition.
 * @param {string} what For the message.
 * @returns {Promise<void>} Resolves when it does.
 */
async function until(cond, what) {
  for(let i = 0; i < 1200 && !cond(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  assert.ok(cond(), `${what} never came`);
}

test('the runner starts the real cli.js day-session, which plans and trades', async (t) => {
  // The program, moved to a temp directory, as the preload tells it.
  const root = fs.realpathSync(tmp());
  for(const file of ['sources.json', 'risk-limits.json', path.join('agents', 'day', 'risk-limits.json')]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.copyFileSync(path.join(REAL, file), path.join(root, file));
    fs.chmodSync(path.join(root, file), 0o444);
  }
  fs.writeFileSync(path.join(root, 'agents', 'day', 'config.json'), JSON.stringify({notify: {paths: []}}));
  const [market, args, done] = ['market.json', 'args.json', 'done.json'].map(f => path.join(root, f));
  const dirs = {stateDir: path.join(root, 'agents', 'day', 'state'), logDir: path.join(root, 'agents', 'day', 'logs')};
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:40')});
  const ex = new DayMarket();
  const d = dayOn(ex, {t, dirs});
  await d.runAt(MON, '09:40');
  d.at(MON, '09:46');
  fs.writeFileSync(market, marketText(ex));
  fs.writeFileSync(args, JSON.stringify({root, market, now: Date.now(), done}));

  const was = {NODE_OPTIONS: process.env.NODE_OPTIONS, DAY_CHILD: process.env.DAY_CHILD};
  Object.assign(process.env, {NODE_OPTIONS: `--require ${PRELOAD}`, DAY_CHILD: args});
  try {
    // Nothing is started unless the preload certainly is in the way of what it would do.
    const say = 'process.stdout.write(String(globalThis.DAY_PRELOADED))';
    const probe = spawnSync(process.execPath, ['-e', say], {encoding: 'utf8'});
    assert.equal(probe.stdout, 'true', probe.stderr);
    const deps = {...d.deps};
    delete deps.spawn;
    const out = await runDay({dirs, deps});
    assert.equal(out.planning, '09:45');
  } finally {
    Object.entries(was).forEach(([key, value]) => {
      if(value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
  }
  await until(() => fs.existsSync(done), 'the child\'s end');
  const ended = JSON.parse(fs.readFileSync(done, 'utf8'));
  const said = fs.readFileSync(path.join(dirs.logDir, 'day-session.err.log'), 'utf8');
  assert.deepEqual([ended.code, ended.sent], [0, [['NVDA', 'buy']]], said);
  assert.deepEqual(ended.argv, [path.join(REAL, 'cli.js'), 'day-session']);
  assert.equal(loadPlan(dirs.stateDir).reviewId, 'dy20261123-0945');
  const events = readJournal(MON, dirs.logDir).map(e => e.event);
  ['day_session_started', 'plan_saved', 'order_submitted'].forEach(e => assert.ok(events.includes(e), e));
  assert.match(fs.readFileSync(path.join(dirs.logDir, 'day-session.out.log'), 'utf8'), /SUMMARY \{.*"status":"saved"/);
});

test('a runner and a planning process at once: one account lock, nothing twice, each sees what the other did', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:40')});
  const ex = new DayMarket();
  const d = dayOn(ex, {t});
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(ex, 'MSFT'), buyOf(ex, 'XOM')]);
  await d.runAt(MON, '09:50');
  ex.frozen.add('XOM');
  ex.state.prices.XOM = 96;
  await d.runAt(MON, '10:55');
  Object.assign(ex.state.prices, {MSFT: 380, XOM: 90});
  d.at(MON, '11:01');
  const root = tmp();
  const [market, log] = ['market.json', 'log.txt'].map(f => path.join(root, f));
  fs.writeFileSync(market, marketText(ex));
  fs.writeFileSync(log, '');
  const start = (kind) => {
    const file = path.join(root, `${kind}.json`);
    const done = path.join(root, `${kind}.done`);
    fs.writeFileSync(file, JSON.stringify({kind, dirs: d.dirs, market, log, done, now: Date.now(), delayMs: 25}));
    const child = spawn(process.execPath, [SHARED, file], {stdio: ['ignore', 'ignore', 'pipe']});
    t.after(() => child.exitCode === null && child.kill('SIGKILL'));
    return {done, child};
  };
  const both = [start('session'), start('run')];
  await until(() => both.every(x => fs.existsSync(x.done)), 'both ends');
  const [session, run] = both.map(x => JSON.parse(fs.readFileSync(x.done, 'utf8')));
  assert.deepEqual([session.planned.status, session.halted, run.halted], ['saved', undefined, undefined]);
  // What is read and written under the lock: three holds (read, pass, run), one after the other.
  const LOCKED = /AccountConfigurations|OpenOrders|Positions|OrdersSince|FillActivities|submitOrder|cancelOrder/;
  const kinds = fs.readFileSync(log, 'utf8').split('\n').filter(l => LOCKED.test(l)).map(l => l.split(' ')[0]);
  const changes = kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length;
  assert.ok(changes >= 1 && changes <= 2, `${changes} changes of hands`);
  // Between them: MSFT's stop, XOM's resting exit priced again, and the planned buy; each once.
  const after = loadMarket(new DayMarket(), fs.readFileSync(market, 'utf8'));
  const mine = after.state.orders.filter(x => agentOfClientOrderId(x.client_order_id) === 'day');
  const now = mine.filter(x => Date.parse(x.submitted_at) >= et(MON, '11:01')).map(x => `${x.symbol} ${x.side}`).sort();
  assert.deepEqual(now, ['MSFT sell', 'NVDA buy', 'XOM sell']);
  assert.equal(new Set(after.state.orders.map(x => x.client_order_id)).size, after.state.orders.length);
  const open = after.open.filter(x => x.status !== 'pending_cancel').map(x => `${x.symbol} ${x.side}`);
  assert.equal(new Set(open).size, open.length);
  assert.deepEqual(fs.readdirSync(d.dirs.stateDir).filter(f => f.endsWith('.lock')), []);
  assert.equal(readLedger(d.dirs.stateDir).length, 2);
});
