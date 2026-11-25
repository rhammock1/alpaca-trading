/*
 * `report --agent day` and its schedule gate, which is the day agent's own: the program is moved to a temp directory (paths.js is
 * replaced before anything is loaded) and the reports are replaced, so nothing real is read, written or sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'day-report-cli-'));
const REAL = path.join(__dirname, '..');
const at = (...parts) => path.join(ROOT, ...parts);
/**
 * @description Replaces a module before it is loaded.
 * @param {string} name Module in src.
 * @param {Object} exports Exports.
 */
function replace(name, exports) {
  const id = require.resolve(`../src/${name}`);
  require.cache[id] = {id, filename: id, loaded: true, exports};
}
replace('paths', Object.freeze({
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
}));
const calls = [];
const fake = name => async (opts) => {
  calls.push([name, opts]);
  return {md: `md of ${name}`, notified: null};
};
replace('day-report', {runDayReport: fake('day')});
const report = require('../src/report');

report.runReport = fake('swing');
const {main} = require('../cli');
const {readJournal} = require('../src/journal');

const MON = '2026-11-23';
const DAY = at('agents', 'day');
const mode = dir => (fs.statSync(dir).mode & 0o777).toString(8); // eslint-disable-line no-bitwise
const events = dir => (fs.existsSync(dir) ? readJournal(MON, dir).map(r => [r.event, r.attempt || r.reason]) : []);

/**
 * @description Runs the CLI in the moved program, emptied before, at a New York time.
 * @param {Object} t Test context.
 * @param {string} time HH:MM.
 * @returns {Function} (...argv) => what was called
 */
function cli(t, time) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: Date.parse(`${MON}T${time}:00-05:00`)});
  fs.rmSync(ROOT, {recursive: true, force: true});
  fs.mkdirSync(DAY, {recursive: true});
  t.mock.method(console, 'log', () => {});
  return async (...argv) => {
    calls.length = 0;
    await main(argv);
    return calls.map(([name, {notify, scheduled, attempt}]) => [name, notify, scheduled, attempt]);
  };
}

test('report --agent day runs the day agent\'s report, report alone swing\'s', async (t) => {
  const run = cli(t, '12:00');
  assert.deepEqual(await run('report', '--agent', 'day'), [['day', true, false, 1]]);
  assert.deepEqual(await run('report', '--agent', 'day', '--no-notify'), [['day', false, false, 1]]);
  assert.deepEqual(await run('report'), [['swing', true, false, 1]]);
  assert.deepEqual(await run('report', '--agent', 'swing'), [['swing', true, false, 1]]);
  for(const cmd of ['monitor', 'review']) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(run(cmd, '--agent', 'day'), new RegExp(`the day agent has no ${cmd}`));
  }
  await assert.rejects(run('report', '--agent', 'day', '--in-window'), /only for monitor and day-run/);
});

test('the day agent\'s schedule: its own attempts, its own close, its own journal', async (t) => {
  const run = cli(t, '16:20');
  const scheduled = () => run('report', '--agent', 'day', '--scheduled');
  fs.mkdirSync(at('logs'), {recursive: true});
  fs.mkdirSync(at('state'), {recursive: true});
  const marker = `${JSON.stringify({event: 'report_scheduled_attempt'})}\n`;
  fs.writeFileSync(at('logs', `${MON}.jsonl`), marker.repeat(4));
  fs.writeFileSync(at('state', 'sleeve-close.json'), JSON.stringify({date: MON, equityUsd: 1}));
  for(const n of [1, 2, 3, 4]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await scheduled(), [['day', true, true, n]], 'swing\'s attempts and close are not its');
  }
  assert.deepEqual(await scheduled(), []);
  assert.deepEqual(events(path.join(DAY, 'logs')).slice(-2), [
    ['report_scheduled_attempt', 4], ['report_skipped_schedule', 'attempts_exhausted']]);
  assert.equal(fs.readFileSync(at('logs', `${MON}.jsonl`), 'utf8'), marker.repeat(4), 'swing\'s journal is left alone');
});

test('swing\'s schedule is not the day agent\'s either', async (t) => {
  const run = cli(t, '16:20');
  for(const dir of ['logs', 'state']) {
    fs.mkdirSync(path.join(DAY, dir), {recursive: true});
  }
  fs.writeFileSync(path.join(DAY, 'state', 'sleeve-close.json'), JSON.stringify({date: MON, equityUsd: 1}));
  assert.deepEqual(await run('report', '--agent', 'day', '--scheduled'), []);
  assert.deepEqual(events(path.join(DAY, 'logs')), [['report_skipped_schedule', 'already_done']]);
  assert.deepEqual(await run('report', '--scheduled'), [['swing', true, true, 1]]);
  assert.deepEqual(events(at('logs')), [['report_scheduled_attempt', 1]]);
  assert.equal(events(path.join(DAY, 'logs')).length, 1);
});

test('outside its window it is skipped, in the day agent\'s journal; its directories are made, of mode 755', async (t) => {
  const was = process.umask(0o077);
  try {
    for(const time of ['16:19', '09:00']) {
      const run = cli(t, time);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await run('report', '--agent', 'day', '--scheduled'), []);
      assert.deepEqual(events(path.join(DAY, 'logs')), [['report_skipped_schedule', 'outside_window']]);
      for(const dir of ['state', 'logs', 'reports']) {
        assert.equal(mode(path.join(DAY, dir)), '755', dir);
      }
      assert.deepEqual(fs.readdirSync(ROOT), ['agents'], 'nothing of swing\'s is made');
    }
  } finally {
    process.umask(was);
  }
});

test('resume --agent day makes the day agent\'s directories, too', async (t) => {
  const run = cli(t, '12:00');
  fs.copyFileSync(path.join(REAL, 'agents', 'day', 'risk-limits.json'), path.join(DAY, 'risk-limits.json'));
  fs.chmodSync(path.join(DAY, 'risk-limits.json'), 0o444);
  await run('resume', '--agent', 'day');
  assert.deepEqual(['state', 'logs', 'reports'].map(dir => mode(path.join(DAY, dir))), ['755', '755', '755']);
  assert.deepEqual(events(path.join(DAY, 'logs')).map(e => e[0]), ['buying_resumed']);
});

test('what the day agent writes is not for git', () => {
  const ignored = fs.readFileSync(path.join(REAL, '..', '.gitignore'), 'utf8').split('\n');
  for(const name of ['config.json', 'state/', 'logs/', 'reports/']) {
    assert.ok(ignored.includes(`agentic-trader/agents/day/${name}`), name);
  }
});
