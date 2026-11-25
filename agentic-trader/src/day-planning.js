/*
 * Planning sessions, apart from the runner: launchd does not start the runner again while one runs, and a session may take 4
 * minutes, so a session gets a process of its own and the exits go on every 5 minutes meanwhile.
 *
 * The runner only starts it (startPlanning): detached, in its own process group (launchd kills what is left of a job's group
 * when the job ends), with its own log files, and never waited for. The child (`cli.js day-session`) reads the account under
 * the lock, plans without it (day-session.js: holding the day agent's review.lock, so a second child finds it busy), and after a
 * session was held makes one trading pass in a new lock hold, so that new entries go out at once.
 *
 * A session that a child skipped for a reason that lasts gets no second child (day-session-skips.json), and was not missed; one whose child found
 * buys halted or another child busy, or died before it began, does. A child that dies leaves its mark (the session does not run again), its reserved cost and a dead process's review.lock, which
 * the next session breaks.
 */

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const {AGENT_DIR} = require('./paths');
const {redactClip} = require('./journal');
const {alertDaily} = require('./notify');
const {loadSources} = require('./sources');
const {dayConfig, dueSession, readMarks, runDaySession} = require('./day-session');
const {couldNotStart, createDayRun, drainAlerts, freshPass} = require('./day-run');
const {tellAtRisk} = require('./day-failures');
const {writeFileAtomic} = require('./ledger');
const {loadDayCalendar} = require('./day-state');
const {loadDayLimits, readAccount, readDayPlan, tradingPass} = require('./day-pass');
const {abortRun, haltIfKilled} = require('./run-account');
const {underLock} = require('./run-lock');
const {startWatchdog} = require('./watchdog');
const {etDate} = require('./time');

const LOCK_WAIT_MS = 90e3;
// A session has 4 minutes; around it the account is read once and traded on once, each with its wait for the lock.
const CHILD_LIMIT_MS = 14 * 60e3;
const CLI_PATH = path.join(AGENT_DIR, 'cli.js');
// How long a process is waited for to say that it was started, or that it could not be.
const SPAWN_MS = 2000;
// Sessions a child has skipped for a reason that lasts: no other one is started for them. Anything else (halted buys, a kill
// switch, an unsafe account, another child at work) may be over by the next run.
const SKIPS_FILE = 'day-session-skips.json';
const LASTING_SKIPS = new Set(['no_key', 'pacing', 'monthly_cap', 'nothing_to_decide', 'no_time', 'stub_engine']);

/**
 * @description The session that is due, as far as its marks say.
 * @param {Object} run Run state {config, stateDir}.
 * @param {*} calendar Calendar rows.
 * @returns {string|null} session id. Throws when the marks cannot be read.
 */
function sessionDue({config, stateDir}, calendar) {
  const now = new Date();
  const maxCalls = dayConfig(config).llm.maxCallsPerDay;
  const {session} = dueSession({now, calendar, marks: readMarks(stateDir, etDate(now)), maxCalls});
  return session && session.id;
}

/**
 * @description The sessions of today that children have skipped.
 * @param {string} stateDir State directory.
 * @returns {Object} {[session]: reason}; {} when there are none, or they cannot be read
 */
function readSkips(stateDir) {
  try {
    const {date, sessions} = JSON.parse(fs.readFileSync(path.join(stateDir, SKIPS_FILE), 'utf8'));
    return date === etDate() && sessions && typeof sessions === 'object' ? sessions : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description Remembers that a session was skipped for a reason that lasts, so that no other child is started for it.
 * @param {Object} run Run state.
 * @param {{status: string, session: string, reason: string}} planned runDaySession's result.
 */
function noteSkip({stateDir, journal, isDry}, {status, session, reason}) {
  if(isDry || status !== 'skipped' || !LASTING_SKIPS.has(reason)) {
    return;
  }
  try {
    const sessions = {...readSkips(stateDir), [session]: reason};
    fs.mkdirSync(stateDir, {recursive: true});
    writeFileAtomic(path.join(stateDir, SKIPS_FILE), `${JSON.stringify({date: etDate(), sessions})}\n`);
  } catch(err) {
    journal.write('day_marks_unreadable', {error: redactClip(err.message, 150)});
  }
}

/**
 * @description Waits until a process was started, or could not be.
 * @param {Object} child Child process.
 * @returns {Promise<Error|null>} why it could not be started; null: it was, or does not say
 */
const started = child => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), SPAWN_MS);
  const settle = (value) => {
    clearTimeout(timer);
    resolve(value);
  };
  child.on('error', settle); // stays: a later one must not end this process
  child.once('spawn', () => settle(null));
});

/**
 * @description Starts the planning session that is due, if one is, in a process of its own. Never throws, and waits only until
 *   the process has started.
 * @param {Object} run Run state of a runner that has traded.
 * @param {*} calendar Calendar rows.
 * @returns {Promise<string|null>} the session started
 */
async function startPlanning(run, calendar) {
  const {logDir, stateDir, journal, isDry, deps, configError} = run;
  if(configError) {
    return null;
  }
  let session = null;
  const fds = [];
  try {
    session = sessionDue(run, calendar);
    if(session === null || Object.prototype.hasOwnProperty.call(readSkips(stateDir), session)) {
      return null;
    }
    if(isDry) {
      return session;
    }
    const {spawn = childProcess.spawn, planningArgs = [CLI_PATH, 'day-session'], isMuted = false} = deps;
    fs.mkdirSync(logDir, {recursive: true});
    fds.push(...['out', 'err'].map(x => fs.openSync(path.join(logDir, `day-session.${x}.log`), 'a')));
    const options = {detached: true, stdio: ['ignore', ...fds]};
    const child = spawn(process.execPath, [...planningArgs, ...isMuted ? ['--no-notify'] : []], options);
    const error = await started(child);
    if(error) {
      throw error;
    }
    child.unref();
    journal.write('day_session_started', {session, pid: child.pid === undefined ? null : child.pid});
    return session;
  } catch(err) {
    journal.write('day_session_spawn_failed', {session, error: redactClip(err.message, 200)});
    alertDaily(run, 'day_session', `Trader: the planning session could not be started (${redactClip(err.message, 120)}). Exits go on.`);
    return null;
  } finally {
    fds.forEach(fd => fs.closeSync(fd));
  }
}

/**
 * @description Reads the account for a session. Under the account lock; nothing is ordered.
 * @param {Object} run Run state.
 * @returns {Promise<{done: Object}|Object>} {snapshot, calendar, holdings}
 */
async function look(run) {
  const killed = haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return {done: killed};
  }
  try {
    Object.assign(run, loadDayLimits(run));
  } catch(err) {
    return {done: abortRun(run, 'risk limits failed to load', 'limits unreadable', err)};
  }
  const read = await readAccount(run, readDayPlan(run));
  return read.done ? read : {...read, holdings: run.session.view.holdings()};
}

/**
 * @description The session, and the trading pass after it.
 * @param {Object} run Run state.
 * @returns {Promise<Object>} summary
 */
async function planAndTrade(run) {
  const {deps, journal, stateDir, isDry, offline, config, alerts, summary} = run;
  if(run.configError) {
    return {...summary, session: 'config unreadable'};
  }
  const session = sessionDue(run, await loadDayCalendar(run));
  if(session === null) {
    return {...summary, session: null};
  }
  let domains;
  try {
    ({domains} = deps.sources || loadSources());
  } catch(err) {
    return abortRun(run, 'sources failed to load', 'sources unreadable', err);
  }
  // A dry run takes no lock: it may see a run of either agent half done.
  const inLock = (label, fn) => (isDry ? fn().then(out => ({out})) : underLock(run, label, LOCK_WAIT_MS, fn));
  const first = await inLock('day planning session (read)', () => look(run));
  if(first.lockTimeout) {
    return {...summary, halted: 'locked'};
  }
  if(first.out.done) {
    return first.out.done;
  }
  const {snapshot, calendar, holdings} = first.out;
  const planned = await runDaySession({
    calendar,
    snapshot,
    holdings,
    broker: run.broker,
    limits: run.limits,
    domains,
    config,
    stateDir,
    journal,
    alerts,
    buyHalts: run.buyHalts,
    skipped: Object.keys(readSkips(stateDir)),
    isDry,
    isOffline: offline,
    killSwitchPaths: run.killSwitchPath,
    deps,
  });
  journal.write('day_session_end', planned);
  noteSkip(run, planned);
  run.assets.save();
  if(planned.status !== 'saved' && planned.status !== 'failed') {
    return {...summary, planned};
  }
  Object.assign(run, freshPass());
  const traded = await inLock('day runner', () => tradingPass(run));
  const out = traded.lockTimeout ? {...summary, halted: 'locked'} : traded.out;
  return {...out, planned};
}

/**
 * @description Runs the planning session that is due, if one is, and then one trading pass. Never throws.
 * @param {Object} [opts] See day-runner.js runDay.
 * @returns {Promise<Object>} summary {..., planned (runDaySession's result)}
 */
async function runDayPlanning({dryRun = false, offline = false, dirs = {}, deps = {}} = {}) {
  if(offline && !dryRun) {
    throw new Error('--offline is only allowed with --dry-run');
  }
  const p = {job: 'planning session', idPrefix: 'dp', dryRun, offline, dirs, deps};
  let created;
  try {
    created = createDayRun(p);
  } catch(err) {
    return couldNotStart(p, err);
  }
  const {run, ended} = created;
  const {journal, summary} = run;
  const onExpire = () => journal.write('day_run_expired', {job: run.job});
  const stop = dryRun ? () => {} : startWatchdog({ms: deps.childLimitMs || CHILD_LIMIT_MS, onExpire, exit: deps.exit});
  let out = ended;
  try {
    if(!out && !dryRun) {
      drainAlerts(run);
    }
    out = out || await planAndTrade(run);
  } catch(err) {
    const error = redactClip(err && err.message ? err.message : err, 150);
    journal.write('day_run_error', {job: run.job, error});
    alertDaily(run, `day_run_error:${run.job}`, `Trader: the planning session failed: ${error}. The runner goes on.`);
    out = {...summary, halted: 'error', error};
  } finally {
    stop();
  }
  if(!dryRun) {
    tellAtRisk({...run, halted: out.halted});
    run.losses.flush();
  }
  journal.write('day_run_end', {job: run.job, ...out});
  return out;
}

module.exports = {CLI_PATH, look, runDayPlanning, startPlanning};
