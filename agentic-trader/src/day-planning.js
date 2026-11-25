/*
 * Planning sessions, apart from the runner: launchd does not start the runner again while one runs, and a session may take 4
 * minutes, so a session gets a process of its own and the exits go on every 5 minutes meanwhile.
 *
 * The runner only starts it (startPlanning): detached, in its own process group (launchd kills what is left of a job's group
 * when the job ends), with its own log files, and never waited for. The child (`cli.js day-session`) reads the account under
 * the lock, plans without it (day-session.js: holding the day agent's review.lock, so a second child finds it busy), and after a
 * session was held makes one trading pass in a new lock hold, so that new entries go out at once.
 *
 * A child that dies leaves its mark (the session does not run again), its reserved cost and a dead process's review.lock, which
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
const {couldNotStart, createDayRun, freshPass} = require('./day-run');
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
 * @description Starts the planning session that is due, if one is, in a process of its own. Never throws, and waits for nothing.
 * @param {Object} run Run state of a runner that has traded.
 * @param {*} calendar Calendar rows.
 * @returns {string|null} the session started
 */
function startPlanning(run, calendar) {
  const {logDir, journal, isDry, deps, configError} = run;
  if(configError) {
    return null;
  }
  let session = null;
  const fds = [];
  try {
    session = sessionDue(run, calendar);
    if(session === null || isDry) {
      return session;
    }
    const {spawn = childProcess.spawn, planningArgs = [CLI_PATH, 'day-session'], isMuted = false} = deps;
    fs.mkdirSync(logDir, {recursive: true});
    fds.push(...['out', 'err'].map(x => fs.openSync(path.join(logDir, `day-session.${x}.log`), 'a')));
    const options = {detached: true, stdio: ['ignore', ...fds]};
    const child = spawn(process.execPath, [...planningArgs, ...isMuted ? ['--no-notify'] : []], options);
    child.on('error', err => journal.write('day_session_spawn_failed', {session, error: redactClip(err.message, 200)}));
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
  const first = await underLock(run, 'day planning session (read)', LOCK_WAIT_MS, () => look(run));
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
    isDry,
    isOffline: offline,
    killSwitchPaths: run.killSwitchPath,
    deps,
  });
  journal.write('day_session_end', planned);
  if(planned.status !== 'saved' && planned.status !== 'failed') {
    return {...summary, planned};
  }
  Object.assign(run, freshPass());
  const traded = await underLock(run, 'day runner', LOCK_WAIT_MS, () => tradingPass(run));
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
    if(!out) {
      out = await planAndTrade(run);
    }
  } catch(err) {
    const error = redactClip(err && err.message ? err.message : err, 150);
    journal.write('day_run_error', {job: run.job, error});
    alertDaily(run, `day_run_error:${run.job}`, `Trader: the planning session failed: ${error}. The runner goes on.`);
    out = {...summary, halted: 'error', error};
  } finally {
    stop();
  }
  if(!dryRun) {
    run.losses.flush();
  }
  journal.write('day_run_end', {job: run.job, ...out});
  return out;
}

module.exports = {CLI_PATH, runDayPlanning, startPlanning};
