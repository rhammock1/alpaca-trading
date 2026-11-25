/*
 * The day agent by its profile alone: the whole program is moved to a temp directory (paths.js is replaced before anything is
 * loaded), no directory, limits, sources, config or kill switch is injected, every file access is recorded, and asking for
 * swing's profile throws. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'day-isolation-'));
const REAL = path.join(__dirname, '..');
const at = (...parts) => path.join(ROOT, ...parts);
const pathsId = require.resolve('../src/paths');
require.cache[pathsId] = {
  id: pathsId,
  filename: pathsId,
  loaded: true,
  exports: Object.freeze({
    AGENT_DIR: ROOT,
    PROJECT_ROOT: at('project'),
    AGENTS_DIR: at('agents'),
    RISK_LIMITS_PATH: at('risk-limits.json'),
    SOURCES_PATH: at('sources.json'),
    AGENT_CONFIG_PATH: at('config.json'),
    KILL_SWITCH_PATH: at('KILL_SWITCH'),
    LOG_DIR: at('logs'),
    STATE_DIR: at('state'),
    ACCOUNT_LOCK_PATH: at('state', 'cycle.lock'),
    REPORT_DIR: at('reports'),
    DOTENV_PATH: at('.env'),
  }),
};
for(const file of ['sources.json', 'risk-limits.json', path.join('agents', 'day', 'risk-limits.json')]) {
  fs.mkdirSync(path.dirname(at(file)), {recursive: true});
  fs.copyFileSync(path.join(REAL, file), at(file));
  fs.chmodSync(at(file), 0o444);
}
const example = JSON.parse(fs.readFileSync(path.join(REAL, 'agents', 'day', 'config.example.json'), 'utf8'));
fs.writeFileSync(at('agents', 'day', 'config.json'), JSON.stringify({...example, notify: {paths: []}}));

// Where swing's profile is needed: its ledger, for the account check, and its denylists.
const agents = require('../src/agents');
const ALLOWED_CALLERS = /readOther|otherStateDirFor|swingDenylists/;
const trap = {isOn: false};
const {getAgent} = agents;
agents.getAgent = (id) => {
  if(trap.isOn && id !== 'day' && !ALLOWED_CALLERS.test(new Error('x').stack)) {
    throw new Error(`asked for the ${id} agent`);
  }
  return getAgent(id);
};

const {runDay} = require('../src/day-runner');
const {runDayPlanning} = require('../src/day-planning');
const {runDayReport} = require('../src/day-report');
const {readJournal} = require('../src/journal');
const {migratedState} = require('./exchange');
const {DayMarket, buyOf, et} = require('./day-market');

const MON = '2026-11-23';
const READS = ['readFileSync', 'existsSync', 'statSync', 'accessSync', 'readdirSync'];
const WRITES = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'copyFileSync', 'linkSync',
  'truncateSync', 'openSync'];
const seen = {reads: new Set(), writes: new Set()};
for(const [names, set] of [[READS, 'reads'], [WRITES, 'writes']]) {
  for(const name of names) {
    const real = fs[name];
    fs[name] = (file, ...rest) => {
      if(trap.isOn && typeof file === 'string' && file.startsWith(ROOT)) {
        const isRead = name === 'openSync' && rest[0] === 'r';
        (isRead ? seen.reads : seen[set]).add(path.relative(ROOT, file));
        if((name === 'renameSync' || name === 'linkSync') && typeof rest[0] === 'string') {
          seen.writes.add(path.relative(ROOT, rest[0]));
        }
      }
      return real.call(fs, file, ...rest);
    };
  }
}
const isDays = file => file === path.join('agents', 'day') || file.startsWith(path.join('agents', 'day') + path.sep);
// Swing's files that a day run may read, and what it may write of the shared ones (the account lock, and its directory).
const SHARED_READS = new Set([
  'sources.json', 'risk-limits.json', 'KILL_SWITCH', 'KILL_SWITCH_day', 'state', 'state/cycle.lock', 'state/cycle.lock.break', 'state/ledger.jsonl',
  'state/order-agent.json', 'state/order-plan.json', 'state/cost-basis.json', 'state/ledger-drops.jsonl',
  'state/conflict-cancels.json', '.env',
]);
const SHARED_WRITES = new Set(['state', 'state/cycle.lock']);

/**
 * @description Every file under the moved program but the day agent's, with its contents.
 * @returns {Object} path -> text
 */
function others() {
  const out = {};
  const walk = (dir) => {
    for(const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const rel = path.relative(ROOT, file);
      if(!isDays(rel) && fs.statSync(file).isDirectory()) {
        walk(file);
      } else if(!isDays(rel)) {
        out[rel] = fs.readFileSync(file, 'utf8');
      }
    }
  };
  walk(ROOT);
  return out;
}

test('a whole day, and a dry run, by the profile alone: nothing of swing\'s is written, and only its books are read', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:30')});
  const ex = new DayMarket();
  ex.trade({tag: 'swg-a-entry-0', symbol: 'XOM', side: 'buy', qty: 3, price: 95, at: new Date(Date.now() - (3 * 86400e3))});
  ex.trade({tag: 'swg-a-entry-1', symbol: 'NVDA', side: 'buy', qty: 1, price: 170, at: new Date(Date.now() - (3 * 86400e3))});
  migratedState(ex, 'swing', {dir: at('state')});
  for(const [file, text] of [['plan.json', '{"of":"swing"}'], ['equity-hwm.json', '{"hwm":1}'], ['drawdown-halt.json', '{}'],
    ['loss-sales.json', '{'], [`halt-${MON}.json`, '{}'], ['day-calendar.json', '{']]) {
    fs.writeFileSync(at('state', file), text); // all of it would stop, or break, a run that looked
  }
  const before = others();
  const notes = [];
  const spawned = [];
  let actions = [];
  const planDay = async () => ({
    output: {market_view: 'm', actions, research_next: [], notes_for_next_review: ''},
    retrievedUrls: [],
    meta: {model: 'claude-opus-5-5', costUsd: 0.2},
  });
  const deps = {
    broker: ex,
    engine: {kind: 'claude', planDay},
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null},
    notify: (message, o) => notes.push({message, ...o}) && {sent: true},
    echo: false,
    spawn: (...args) => {
      spawned.push(args);
      const once = (event, fn) => event === 'spawn' && setImmediate(fn);
      return {pid: 1, on: once, once, unref: () => {}};
    },
  };
  const go = async (time, fn, opts = {}) => {
    t.mock.timers.setTime(et(MON, time));
    ex.step();
    trap.isOn = true;
    try {
      return await fn({deps, ...opts});
    } finally {
      trap.isOn = false;
      ex.step();
    }
  };
  assert.equal((await go('09:40', runDay, {inWindow: true})).halted, undefined);
  actions = [buyOf(ex, 'NVDA'), buyOf(ex, 'MSFT'), buyOf(ex, 'QQQ')];
  const session = await go('09:46', runDayPlanning);
  assert.deepEqual([session.planned.status, session.submitted], ['saved', 3], JSON.stringify(notes));
  await go('09:50', runDay);
  ex.state.prices.NVDA = 170;
  await go('10:05', runDay);
  await go('10:10', runDay);
  assert.equal((await go('11:01', runDay)).planning, '11:00');
  const dry = await go('11:05', runDay, {dryRun: true});
  assert.equal(dry.mode, 'dry-run');
  await go('11:06', runDayPlanning, {dryRun: true});
  assert.equal((await go('15:30', runDay)).submitted, 2);
  await go('15:35', runDay);
  assert.deepEqual(await go('16:03', runDay, {inWindow: true}), {skipped: 'outside_window'});
  // A config that cannot be read may hold a cap: nothing that costs money is done, and the trading goes on.
  fs.writeFileSync(at('agents', 'day', 'config.json'), '{');
  assert.equal((await go('12:16', runDayPlanning)).session, 'config unreadable');
  const without = await go('12:20', runDay);
  assert.deepEqual([without.halted, without.planning], [undefined, null]);
  fs.writeFileSync(at('agents', 'day', 'config.json'), JSON.stringify({...example, notify: {paths: []}}));
  // The report reads one file of swing's more, and that only the report.
  const closeOfSwing = path.join('state', 'sleeve-close.json');
  assert.equal(seen.reads.has(closeOfSwing), false);
  const {md} = await go('16:30', runDayReport, {scheduled: true});
  assert.equal(seen.reads.delete(closeOfSwing), true);
  assert.match(md, /Swing: \$\d/);
  for(const name of [`${MON}.md`, `${MON}.json`]) {
    assert.ok(fs.existsSync(at('agents', 'day', 'reports', name)), name);
  }
  assert.equal(JSON.parse(fs.readFileSync(at('agents', 'day', 'state', 'sleeve-close.json'), 'utf8')).date, MON);
  // The shared kill switch stops it, swing's own does not.
  fs.writeFileSync(at('KILL_SWITCH_swing'), '');
  assert.equal((await go('15:40', runDay)).halted, undefined);
  fs.writeFileSync(at('KILL_SWITCH'), '');
  assert.equal((await go('15:45', runDay)).halted, 'kill switch');
  fs.rmSync(at('KILL_SWITCH'));
  fs.rmSync(at('KILL_SWITCH_swing'));

  const isForeign = file => !isDays(file);
  assert.deepEqual([...seen.writes].filter(f => isForeign(f) && !SHARED_WRITES.has(f)), []);
  assert.deepEqual([...seen.reads].filter(f => isForeign(f) && !SHARED_READS.has(f)), []);
  assert.deepEqual(others(), before);
  const ofDay = ex.submitted.filter(o => o.clientOrderId.startsWith('day-'));
  assert.deepEqual([ofDay.length, ex.submitted.length], [6, 6]);
  assert.deepEqual([ex.net('NVDA'), ex.net('XOM'), ex.net('MSFT')], [1000000000n, 3000000000n, 0n], 'swing has what it had');
  assert.ok(notes.every(n => /^Day trader: /.test(n.message) && /^Day trader/.test(n.title)), JSON.stringify(notes));
  const events = readJournal(MON, at('agents', 'day', 'logs')).map(e => e.event);
  assert.ok(events.includes('order_submitted') && events.includes('day_session_started'));
  assert.equal(fs.existsSync(at('logs')), false);
  assert.ok(fs.existsSync(at('agents', 'day', 'state', 'anthropic-usage-2026-11.json')) === false, 'a fake engine costs nothing');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0][1], [at('cli.js'), 'day-session']);
});
