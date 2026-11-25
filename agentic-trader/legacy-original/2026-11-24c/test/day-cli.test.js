/*
 * The day agent's commands, schedule gate and launchd templates. The commands' modules are replaced, and the one process that is
 * started runs under a preload that ends it if it touches anything (fixtures/day-gate-preload.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {execFileSync, spawnSync} = require('child_process');
const {getAgent} = require('../src/agents');
const {DAY_CALENDAR_FILE, dayRunDue} = require('../src/schedule-window');
const {main} = require('../cli');
const {tmp} = require('./exchange');
const {rowsFor} = require('./market-days');

const AGENT_DIR = path.join(__dirname, '..');
const est = (day, hhmm) => new Date(`${day}T${hhmm}:00-05:00`);
const LAUNCHD = path.join(AGENT_DIR, 'launchd');

/**
 * @description A state directory with a cached calendar.
 * @param {*} rows Rows; a string is written as it is.
 * @param {string} [fetchedOn] When they were read.
 * @returns {string} directory
 */
function withCalendar(rows, fetchedOn = '2026-11-23') {
  const dir = tmp();
  const text = typeof rows === 'string' ? rows : JSON.stringify({fetchedOn, rows});
  fs.writeFileSync(path.join(dir, DAY_CALENDAR_FILE), text);
  return dir;
}

test('the window: weekdays 9:28 to 16:02 New York time', () => {
  const rows = rowsFor('2026-10-01', '2027-01-15');
  const due = (day, time) => dayRunDue(est(day, time), withCalendar(rows, day)).due;
  for(const day of ['2026-11-23', '2026-11-24']) {
    assert.deepEqual(['09:27', '09:28', '12:00', '16:02', '16:03', '03:00', '23:59'].map(x => due(day, x)), [
      false, true, true, true, false, false, false]);
  }
  assert.deepEqual([due('2026-11-21', '12:00'), due('2026-11-22', '12:00')], [false, false]);
  // In summer, too.
  const summer = withCalendar([{date: '2027-07-01', open: '09:30', close: '16:00'}], '2027-07-01');
  const edt = hhmm => dayRunDue(new Date(`2027-07-01T${hhmm}:00-04:00`), summer).due;
  assert.deepEqual([edt('09:27'), edt('09:28'), edt('16:02'), edt('16:03')], [false, true, true, false]);
});

test('no run on a holiday, or more than 2 minutes after an early close; what the calendar cannot say is no reason', () => {
  const rows = rowsFor('2026-10-01', '2027-01-15');
  const of = (day, time, where = withCalendar(rows, day)) => dayRunDue(est(day, time), where);
  assert.deepEqual(of('2026-11-26', '12:00'), {due: false, reason: 'no_session'});
  assert.deepEqual([of('2026-11-27', '13:02').due, of('2026-11-27', '13:03')], [true, {due: false, reason: 'after_close'}]);
  const fetchedOn = '2026-11-26';
  for(const bad of ['{', 'null', '[]', '{"rows":5}', JSON.stringify({fetchedOn, rows: [{date: 'x'}]}),
    JSON.stringify({fetchedOn, rows: rows.slice(0, 20)})]) {
    assert.deepEqual(of('2026-11-26', '12:00', withCalendar(bad)), {due: true}, bad);
  }
  assert.deepEqual(of('2026-11-26', '12:00', path.join(tmp(), 'none')), {due: true});
});

test('outside its window the scheduled run does nothing at all, quickly and silently', () => {
  const preload = path.join(__dirname, 'fixtures', 'day-gate-preload.js');
  const command = ['--require', preload, path.join(AGENT_DIR, 'cli.js')];
  const opts = now => ({env: {...process.env, DAY_GATE_NOW: now}, encoding: 'utf8', timeout: 20000});
  const run = (now, ...args) => spawnSync(process.execPath, [...command, ...args], opts(now));
  const startedAt = Date.now();
  for(const now of ['2026-11-21T17:00:00Z', '2026-11-23T14:27:00Z', '2026-11-23T21:03:00Z']) {
    const res = run(now, 'day-run', '--in-window');
    assert.deepEqual([res.status, res.stdout, res.stderr], [0, '', ''], now);
  }
  assert.ok(Date.now() - startedAt < 3000, 'under a second each');
  // The preload does end a process that goes further.
  const inside = run('2026-11-23T15:00:00Z', 'day-run', '--in-window', '--dry-run', '--offline');
  assert.deepEqual([inside.status, /touched:/.test(inside.stderr)], [3, true]);
});

/**
 * @description Calls the CLI with the day agent's modules replaced.
 * @param {string[]} argv Arguments.
 * @returns {Promise<Object[]>} calls: [module, options]
 */
async function cli(...argv) {
  const calls = [];
  const replace = (name, exports) => {
    const id = require.resolve(`../src/${name}`);
    const was = require.cache[id];
    require.cache[id] = {id, filename: id, loaded: true, exports};
    return () => {
      delete require.cache[id];
      if(was) {
        require.cache[id] = was;
      }
    };
  };
  const fake = name => async (opts) => {
    calls.push([name, opts]);
    return {ok: true};
  };
  const undo = [replace('day-runner', {runDay: fake('run')}), replace('day-planning', {runDayPlanning: fake('session')})];
  const {log} = console;
  console.log = () => {};
  try {
    await main(argv);
  } finally {
    console.log = log;
    undo.forEach(fn => fn());
  }
  return calls;
}

test('the commands: their flags, and nothing else', async () => {
  const opts = over => ({dryRun: false, offline: false, inWindow: false, deps: {}, ...over});
  assert.deepEqual(await cli('day-run'), [['run', opts()]]);
  assert.deepEqual(await cli('day-run', '--dry-run', '--offline'), [['run', opts({dryRun: true, offline: true})]]);
  assert.deepEqual(await cli('day-session', '--dry-run'), [['session', opts({dryRun: true})]]);
  for(const cmd of ['day-run', 'day-session']) {
    // eslint-disable-next-line no-await-in-loop
    const [[, {deps}]] = await cli(cmd, '--no-notify');
    assert.deepEqual([deps.notify().sent, deps.isMuted], [false, true]);
    for(const [args, why] of [[['--offline'], /requires --dry-run/], [['--simulate-open'], /not supported/], [['--llm'], /not supported/],
      [['--scheduled'], /not supported/], [['--agent', 'day'], /--agent is only for/], [['extra'], /unexpected argument/]]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(cli(cmd, ...args), why, `${cmd} ${args}`);
    }
  }
  await assert.rejects(cli('day-session', '--in-window'), /only for monitor and day-run/);
  await assert.rejects(cli('review', '--in-window'), /only for monitor and day-run/);
  await assert.rejects(cli('report', '--agent', 'day'), /the day agent has no report yet/);
  await assert.rejects(cli('monitor', '--agent', 'day'), /the day agent has no monitor yet/);
});

test('npm scripts', () => {
  const {scripts} = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, '..', 'package.json'), 'utf8'));
  assert.equal(scripts['agent:day'], 'node agentic-trader/cli.js day-run');
  assert.equal(scripts['agent:day:dry'], 'node agentic-trader/cli.js day-run --dry-run');
});

/**
 * @description A launchd template.
 * @param {string} name Job.
 * @returns {Object} its contents
 */
const plist = name => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-',
  path.join(LAUNCHD, `${name}.plist`)], {encoding: 'utf8'}));

test('launchd templates: swing\'s node and layout, the day agent\'s logs, and nothing is run at load', () => {
  const swing = plist('com.alpaca-trading.agentic-trader.monitor');
  const jobs = [['com.alpaca-trading.day-trader.runner', ['day-run', '--in-window'], 300],
    ['com.alpaca-trading.day-trader.report', ['report', '--agent', 'day', '--scheduled'], 1800]];
  for(const [name, args, interval] of jobs) {
    const job = plist(name);
    assert.equal(job.Label, name);
    assert.deepEqual(job.ProgramArguments, [...swing.ProgramArguments.slice(0, 2), ...args]);
    assert.deepEqual([job.StartInterval, job.RunAtLoad, job.ProcessType], [interval, false, 'Background']);
    const {EnvironmentVariables, WorkingDirectory} = job;
    assert.deepEqual([EnvironmentVariables, WorkingDirectory], [swing.EnvironmentVariables, swing.WorkingDirectory]);
    for(const key of ['StandardOutPath', 'StandardErrorPath']) {
      assert.match(job[key], /\/agentic-trader\/agents\/day\/logs\/launchd-(runner|report)\.(out|err)\.log$/);
    }
    execFileSync('/usr/bin/plutil', ['-lint', path.join(LAUNCHD, `${name}.plist`)]);
  }
  const runner = plist('com.alpaca-trading.day-trader.runner');
  assert.equal(runner.AbandonProcessGroup, true, 'the planning process outlives the runner');
  assert.equal(path.basename(path.dirname(runner.StandardOutPath)), path.basename(getAgent('day').logDir));
});
