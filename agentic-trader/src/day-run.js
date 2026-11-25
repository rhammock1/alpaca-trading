/*
 * What a process of the day agent (the runner, a planning session) starts with: its journal, config, alerts, keys and broker
 * client. No lock, and nothing is read from Alpaca. Everything is the day agent's own, by its profile: its directories, limits
 * file, config and kill switches. Of swing's, only the account lock is used, and its ledger is read for the account check.
 *
 * Alerts of the day agent start with "Day trader", and one with an id is durable: it survives a crash before it is sent.
 * Losses are grouped (loss-alerts.js), and so are failed exits (day-failures.js). What alerts may take is limited: 5 s before the
 * exits, 30 s after the lock; what does not get out stays pending for the next run. A dry run writes nothing, its journal included, and sends nothing.
 */

const fs = require('fs');
const {createAlertQueue} = require('./alert-queue');
const {getAgent} = require('./agents');
const {PaperBroker} = require('./broker');
const {newId} = require('./check-in');
const {loadAlpacaPaperCredentials} = require('./credentials');
const {deadlinesFor} = require('./deadline');
const {FixtureBroker} = require('./fixture-broker');
const {Journal, redact, redactClip} = require('./journal');
const {createLossAlerts} = require('./loss-alerts');
const {alertDaily, sendNotification, titleFor, NO_NOTIFY} = require('./notify');
const {createAssets} = require('./day-state');
const {ensureDirs} = require('./day-dirs');
const {tellAtRisk} = require('./day-failures');
const {abortRun, haltIfKilled} = require('./run-account');

const HIGH = Object.freeze({thread: 'ops', priority: 'high'});
const DRAIN_MS = 5000;
const ALERTS_MS = 30e3;
// With less time than this nothing is sent at all.
const MIN_SEND_MS = 2000;
const SEND_MS = 60e3;
const PROBE_MS = 5000;

/**
 * @description A journal that is printed and kept in memory, not written.
 * @param {string} cycleId Run id.
 * @param {boolean} echo Print it.
 * @returns {Object} {cycleId, rows, write}
 */
function dryJournal(cycleId, echo) {
  const rows = [];
  const write = (event, data = {}) => {
    const record = redact({ts: new Date().toISOString(), cycleId, event, ...data});
    rows.push(record);
    if(echo) {
      console.log(JSON.stringify(record).slice(0, 300));
    }
  };
  return {cycleId, rows, write};
}

/**
 * @description The day agent's config. Without a file there is none to obey.
 * @param {Object} run Run state {agent, deps, journal}.
 * @returns {{config: Object, error: (string|null)}} error: it is there and cannot be used, so nothing that costs money is done
 */
function loadDayConfig({agent, deps}) {
  if('config' in deps) {
    return {config: deps.config, error: null};
  }
  try {
    const config = JSON.parse(fs.readFileSync(agent.configPath, 'utf8'));
    if(!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('not an object');
    }
    return {config, error: null};
  } catch(err) {
    return {config: {}, error: err.code === 'ENOENT' ? null : redactClip(err.message, 150)};
  }
}

/**
 * @description A message as the day agent says it.
 * @param {string} message Message, of shared code or its own.
 * @returns {string} "Day trader: ..."
 */
const dayText = message => `Day trader: ${message.replace(/^(Day trader|Trader): /, '')}`;

/**
 * @description Time for alerts: begins with the first one after begin().
 * @returns {{begin: Function, left: Function}} begin(ms); left() ms
 */
function createBudget() {
  let total = ALERTS_MS;
  let until = null;
  return {
    begin: (ms) => {
      total = ms;
      until = null;
    },
    left: () => {
      until = until === null ? Date.now() + total : until;
      return Math.max(until - Date.now(), 0);
    },
  };
}

/**
 * @description The function that sends one alert of the day agent, in the time there is. Without any, or when what there was
 *   ran out, it is as if it were muted: no attempt, so that it stays pending.
 * @param {Object} deps notify: instead of the phone.
 * @param {Object} config Config.
 * @param {Object} budget From createBudget.
 * @returns {Function} (message, opts) => notify result
 */
function sender(deps, config, budget) {
  const {paths} = config.notify || {};
  const where = Array.isArray(paths) ? {paths} : {};
  const phone = deps.notify || ((message, opts) => sendNotification(message, {...opts, ...where}));
  return (message, opts = {}) => {
    const left = budget.left();
    if(left < MIN_SEND_MS) {
      return NO_NOTIFY;
    }
    // The probe of the CLI comes first, and takes its own time.
    const probeTimeoutMs = Math.min(PROBE_MS, Math.floor(left / 4));
    const timeoutMs = Math.min(opts.timeoutMs || SEND_MS, left - probeTimeoutMs);
    const times = {timeoutMs, probeTimeoutMs};
    const res = phone(dayText(redact(String(message))), {...opts, ...times, title: titleFor('day', opts.title)});
    const isCutShort = timeoutMs < (opts.timeoutMs || SEND_MS);
    return isCutShort && res && res.timedOut ? {...NO_NOTIFY, timedOut: true} : res;
  };
}

/**
 * @description The broker, its requests counted, and what it says about assets kept for the day.
 * @param {Object} broker Broker.
 * @param {Object} run Run state {assets, requests}.
 * @returns {Object} broker
 */
function counted(broker, {assets, requests}) {
  const ask = (symbol) => {
    requests.n += 1;
    return broker.getAsset(symbol);
  };
  const wrapped = new Map([['getAsset', symbol => assets.get(symbol, ask)]]);
  return new Proxy(broker, {
    get: (target, name) => {
      const value = target[name];
      if(typeof value !== 'function') {
        return value;
      }
      if(!wrapped.has(name)) {
        // Called on the broker itself: its transport is bound to that instance.
        wrapped.set(name, (...args) => {
          requests.n += name === 'cancelOrder' ? 2 : 1;
          return value.apply(target, args);
        });
      }
      return wrapped.get(name);
    },
  });
}

// Tells the alerts of this process apart that have no id of their own.
let noteCount = 0;

/**
 * @description The notify function of a run: losses and failed exits are collected, and everything else is durable, so that
 *   what there is no time for is sent later.
 * @param {Object} run Run state {alerts, losses, journal, exitFailed, summary}.
 * @returns {Function} (message, opts, meta) => result
 */
const notifier = ({alerts, losses, journal, exitFailed, summary}) => (message, opts, meta = {}) => {
  if(meta.exit) {
    exitFailed(meta.exit.symbol, meta.exit.why);
    return {deferred: true};
  }
  if(meta.loss) {
    try {
      losses.record(meta.id, meta.loss);
      return {deferred: true};
    } catch(err) {
      // Rather one message too many.
      journal.write('loss_alert_failed', {error: redactClip(err.message, 200)});
    }
  }
  noteCount += 1;
  const {id = `note:${summary.runId}:${noteCount}`} = meta;
  return alerts.notify(message, opts, {...meta, id, durable: true});
};

/**
 * @description The broker client.
 * @param {Object} run Run state (fixtureFallback is set).
 * @returns {Object|null} broker, null when there are no keys
 */
function brokerFor(run) {
  const {deps, offline, isDry, journal} = run;
  run.fixtureFallback = false;
  if(deps.broker) {
    return deps.broker;
  }
  const known = () => ('alpacaCredentials' in deps ? deps.alpacaCredentials : loadAlpacaPaperCredentials());
  const creds = offline ? null : known();
  if(creds) {
    return new PaperBroker(creds);
  }
  if(!isDry) {
    return null;
  }
  if(!offline) {
    journal.write('offline_fallback', {reason: 'Alpaca paper credentials not found; using fixture broker'});
  }
  run.fixtureFallback = true;
  return new FixtureBroker();
}

/**
 * @description What is particular to one pass.
 * @returns {Object} fields of the run state
 */
const freshPass = () => {
  const time = {offsetMs: 0}; // what is to be added to the Mac's clock (alpaca-clock.js)
  return {
    time,
    clockNow: () => Date.now() + time.offsetMs,
    failedExits: new Map(),
    buyHalts: [],
    ordered: new Set(),
    unsent: new Set(),
    soldQty: new Map(),
    gatedBuys: 0,
    session: null,
    read: null,
    orderFillsDue: false,
  };
};

/**
 * @description Creates the state of a run.
 * @param {Object} p
 * @param {string} p.job What alerts call it, e.g. 'run'.
 * @param {string} p.idPrefix Of its run id.
 * @param {boolean} p.dryRun Write and send nothing.
 * @param {boolean} p.offline Fixture broker (dry runs).
 * @param {Object} p.dirs {stateDir, logDir}; default: the day agent's.
 * @param {boolean} [p.isQuiet] Do not print the journal.
 * @param {boolean} [p.evenIfKilled] A kill switch does not end it (the report's).
 * @param {Object} p.deps See day-runner.js runDay.
 * @returns {{run: Object, ended: (Object|null)}} ended: the summary of a run that ends before it begins (kill switch, no keys)
 */
function createDayRun({job, idPrefix, dryRun, offline, dirs, deps, isQuiet = false, evenIfKilled = false}) {
  const agent = getAgent('day');
  const {stateDir = agent.stateDir, logDir = agent.logDir} = dirs;
  if(!dryRun) {
    ensureDirs({stateDir, logDir, reportDir: dirs.stateDir ? dirs.reportDir : agent.reportDir});
  }
  const runId = newId(idPrefix, new Date());
  const {echo = !isQuiet} = deps;
  const journal = dryRun ? dryJournal(runId, echo) : new Journal({cycleId: runId, dir: logDir, echo});
  const summary = {runId, mode: dryRun ? 'dry-run' : 'paper', submitted: 0, approved: 0, rejected: 0, cancelled: 0, errors: []};
  const isOffline = offline || false;
  const run = {
    agent,
    job,
    stateDir,
    logDir,
    journal,
    summary,
    isDry: dryRun,
    offline: isOffline,
    // The fixture account is not swing's: its books say nothing about it.
    deps: {...deps, otherStateDir: isOffline && !('otherStateDir' in deps) ? null : deps.otherStateDir},
    deadlines: deadlinesFor(deps.deadlines),
    killSwitchPath: deps.killSwitchPath || agent.killSwitchPaths,
    simulateOpen: false,
    newsKnown: null,
    seenEvents: new Set(),
    requests: {n: 0},
    budget: createBudget(),
    assets: createAssets({stateDir, journal, isDry: dryRun}),
    ...freshPass(),
  };
  // The first reason counts, unless a later one says more.
  run.exitFailed = (symbol, why, saysMore = /^its answer was lost/.test(why)) => {
    if(saysMore || !run.failedExits.has(symbol)) {
      run.failedExits.set(symbol, why);
    }
  };
  const {config, error} = loadDayConfig(run);
  const send = dryRun ? () => ({sent: false, reason: 'dry run'}) : sender(deps, config, run.budget);
  run.config = config;
  run.configError = error;
  run.send = send;
  run.alerts = createAlertQueue(send, journal, {stateDir, isDry: dryRun});
  run.losses = createLossAlerts({stateDir, journal, send});
  run.notify = notifier(run);
  journal.write('day_run_start', {job, mode: summary.mode, offline: isOffline});
  if(error) {
    journal.write('day_config_unreadable', {error});
    alertDaily(run, 'day_config_unreadable', `Trader: config.json cannot be used (${error}): no planning sessions. Exits go on.`);
  }
  const killed = evenIfKilled ? null : haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return {run, ended: killed};
  }
  const broker = brokerFor(run);
  if(!broker && evenIfKilled) {
    return {run, ended: {...summary, halted: 'no alpaca credentials'}}; // its caller says so
  }
  if(!broker) {
    return {run, ended: abortRun(run, 'Alpaca paper credentials not found', 'no alpaca credentials')};
  }
  run.broker = counted(broker, run);
  return {run, ended: null};
}

/**
 * @description Sends what earlier runs could not, in the little time there is before the exits; then begins the time for the
 *   alerts of this one.
 * @param {Object} run Run state.
 */
function drainAlerts({alerts, budget}) {
  budget.begin(DRAIN_MS);
  alerts.drain();
  budget.begin(ALERTS_MS);
}

/**
 * @description Says, once a day, that a run could not even begin (its journal or alerts may be what is missing).
 * @param {Object} p {job, dirs, deps, dryRun}.
 * @param {Error} err What went wrong.
 * @returns {Object} summary
 */
function couldNotStart({job, dirs, deps, dryRun}, err) {
  const error = redactClip(err && err.message ? err.message : err, 150);
  const {stateDir = getAgent('day').stateDir} = dirs;
  console.error(`day trader: the ${job} could not start: ${error}`);
  if(!dryRun) {
    const send = sender(deps, {}, createBudget());
    const ctx = {stateDir, journal: {write: () => {}}, isDry: false, notify: send};
    alertDaily(ctx, `day_run_start:${job}`, `Trader: the ${job} could not start: ${error}. No exits until it can.`, HIGH);
    try {
      tellAtRisk({...ctx, halted: 'error', id: 'start'});
    } catch(e) {
      // said above
    }
  }
  return {halted: 'error', error};
}

module.exports = {HIGH, couldNotStart, createDayRun, drainAlerts, freshPass};
