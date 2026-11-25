/*
 * Phone notification via the shared `notify` CLI, if present. Missing CLI => skipped, never an error.
 * Every message is redacted in full (journal redact()) BEFORE it is cut to MAX_MESSAGE characters.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');
const {redact, redactClip} = require('./journal');
const {etDate} = require('./time');

const DEFAULT_PATHS = [
  '/Users/smokeybear/side_projects/notify/bin/notify',
  '/Users/smokeybear/side_projects/notify/notify',
];
const MAX_MESSAGE = 1000;
const SEND_TIMEOUT_MS = Number(process.env.NOTIFY_SEND_TIMEOUT_MS) || 60000; // env override is for tests
const PROBE_TIMEOUT_MS = 5000;
// What a muted sender (--no-notify) returns. It is not an attempt: pending alerts stay as they are.
const NO_NOTIFY = Object.freeze({sent: false, reason: '--no-notify'});
const THREADS = ['loss', 'halt', 'checkin', 'review', 'ops', 'report'];

// Per binary: whether `--help` advertises --priority. An old notify does not reject unknown flags (it exits 0 and
// sends them as message text), so support is probed once per process instead of inferred from a failed send.
const flagSupport = new Map();

/**
 * @description Test hook: forgets which notify binaries were probed.
 * @returns {void}
 */
function resetFlagSupport() {
  flagSupport.clear();
}

/**
 * @description Runs the notify CLI once.
 * @param {string} bin Executable.
 * @param {string[]} args Arguments.
 * @param {number} timeoutMs Longest wait.
 * @returns {void}
 */
function run(bin, args, timeoutMs) {
  execFileSync(bin, args, {stdio: ['ignore', 'ignore', 'pipe'], timeout: timeoutMs});
}

/**
 * @description Whether the binary supports --priority/--thread, from its `--help` text, probed once per process. A
 *   failed or timed-out probe is inconclusive: assume supported and do not cache, so it is probed again next time.
 * @param {string} bin Executable.
 * @param {number} timeoutMs Longest wait.
 * @returns {boolean} supported
 */
function supportsFlags(bin, timeoutMs) {
  if(flagSupport.has(bin)) {
    return flagSupport.get(bin);
  }
  try {
    const help = execFileSync(bin, ['--help'], {stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, encoding: 'utf8'});
    const supported = help.includes('--priority');
    flagSupport.set(bin, supported);
    return supported;
  } catch(err) {
    return true;
  }
}

/**
 * @description Sends a message if an executable notify CLI exists. The message is redacted, then shortened.
 * @param {string} message
 * @param {Object} [opts]
 * @param {string} [opts.title]
 * @param {string[]} [opts.paths]
 * @param {string} [opts.priority] 'high' or 'normal' (default).
 * @param {string} [opts.thread] Lock-screen group: loss, halt, checkin, review, ops or report.
 * @param {number} [opts.timeoutMs] Longest wait for the send (default 60 s), and for the probe.
 * @param {number} [opts.probeTimeoutMs] Longest wait for the probe (default 5 s, at most timeoutMs).
 * @returns {{sent: boolean, path?: string, reason?: string, flagsUnsupported?: boolean, timedOut?: boolean}} flagsUnsupported is set only
 *   on the send that first discovered the binary lacks --priority/--thread (the flags are then left off). timedOut is
 *   set when the CLI did not finish in time: it may have delivered, so callers treat the alert as sent unless it is durable.
 */
function sendNotification(
  message,
  {
    title = 'Agentic trader', paths = DEFAULT_PATHS, priority = 'normal', thread, timeoutMs = SEND_TIMEOUT_MS,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
  } = {},
) {
  const bin = (paths || DEFAULT_PATHS).find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch(err) {
      return false;
    }
  });
  if(!bin) {
    return {sent: false, reason: 'notify CLI not found; skipped'};
  }
  const text = redactClip(message, MAX_MESSAGE);
  const base = ['--title', redact(String(title))];
  const tail = ['--', text];
  const known = flagSupport.has(bin);
  const useFlags = supportsFlags(bin, Math.min(probeTimeoutMs, timeoutMs));
  const flags = useFlags
    ? ['--priority', priority === 'high' ? 'high' : 'normal', ...thread ? ['--thread', String(thread)] : []]
    : [];
  try {
    run(bin, [...base, ...flags, ...tail], timeoutMs);
    return {sent: true, path: bin, ...!useFlags && !known ? {flagsUnsupported: true} : {}};
  } catch(err) {
    const timedOut = err.code === 'ETIMEDOUT' ? {timedOut: true} : {};
    return {sent: false, path: bin, reason: `notify failed: ${redactClip(err.message, 200)}`, ...timedOut};
  }
}

/**
 * @description A notification title that names the agent it is about: two agents share the phone.
 * @param {string} agentId 'swing' or 'day'.
 * @param {string} [title] Title, such as 'Trader alert'.
 * @returns {string} e.g. 'Swing trader alert'
 */
function titleFor(agentId, title = 'Trader') {
  const name = `${agentId[0].toUpperCase()}${agentId.slice(1)} trader`;
  const rest = String(title).replace(/^((agentic|swing|day) )?trader\b ?/i, '');
  return rest ? `${name} ${rest}` : name;
}

/**
 * @description Reads a JSON object state file. Missing -> {}; unreadable or not an object -> throws.
 * @param {string} file Path.
 * @returns {Object} value
 */
function readAlertState(file) {
  if(!fs.existsSync(file)) {
    return {};
  }
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  if(!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`${path.basename(file)} is not an object`);
  }
  return v;
}

/**
 * @description Records that alerts were sent. A failed write is journaled (at worst they are sent twice).
 * @param {string} stateDir State directory.
 * @param {string} fileName State file name.
 * @param {string|string[]} keys Dedupe key or keys.
 * @param {Object} journal Journal.
 * @param {string} [value] What is kept under each. Default: when.
 * @returns {void}
 */
function markAlertSent(stateDir, fileName, keys, journal, value = new Date().toISOString()) {
  const file = path.join(stateDir, fileName);
  let state;
  try {
    state = readAlertState(file);
  } catch(err) {
    state = {};
  }
  try {
    fs.mkdirSync(stateDir, {recursive: true});
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const added = Object.fromEntries([].concat(keys).map(key => [key, value]));
    fs.writeFileSync(tmp, `${JSON.stringify({...state, ...added})}\n`);
    fs.renameSync(tmp, file);
  } catch(err) {
    journal.write('alert_state_write_failed', {file: fileName, error: err.message});
  }
}

/**
 * @description Writes the marks of an alert that was sent.
 * @param {string} stateDir State directory.
 * @param {{file: string, key?: string, keys?: string[], value?: string}} mark Mark.
 * @param {Object} journal Journal.
 * @returns {void}
 */
function markDelivered(stateDir, {file, key, keys = [key], value}, journal) {
  markAlertSent(stateDir, file, keys, journal, value);
}

/**
 * @description Notifies once per key per state file (callers name the file per ET date, e.g. alerts-<date>.json).
 *   The message is redacted. Dry runs journal alert_dry_run instead of sending. An unreadable state file is
 *   journaled and treated as empty (the alert is sent, at worst twice). The key is recorded once the alert has been
 *   sent: here, or by the alert queue when it is holding alerts back; an alert that was not sent is not recorded.
 * @param {Object} ctx {stateDir, journal, isDry, notify}.
 * @param {string} fileName State file name.
 * @param {string} key Dedupe key.
 * @param {string} message Message.
 * @param {string} title Title.
 * @param {Object} [extra] {thread, priority} passed through to notify.
 * @param {boolean} [durable] Must survive a crash before it is sent (see alert-queue.js).
 * @param {string} [value] Once per value of the key rather than once per key; the last one sent is kept.
 * @returns {boolean} whether the alert was sent (or queued) now
 */
function notifyOnce(ctx, fileName, key, message, title, extra = {}, durable = false, value = undefined) {
  const {stateDir, journal, isDry, notify} = ctx;
  const text = redact(String(message));
  if(isDry) {
    journal.write('alert_dry_run', {key, message: text});
    return false;
  }
  const file = path.join(stateDir, fileName);
  let state;
  try {
    state = readAlertState(file);
  } catch(err) {
    journal.write('alert_state_unreadable', {file: fileName, error: err.message});
    state = {};
  }
  if(value === undefined ? state[key] : state[key] === value) {
    return false;
  }
  const id = `${fileName}:${key}${value === undefined ? '' : `:${value}`}`;
  let res;
  try {
    const mark = {file: fileName, key, ...value === undefined ? {} : {value}};
    res = notify(text, {title, ...extra}, {id, mark, durable});
    if(res && res.flagsUnsupported) {
      journal.write('notify_flags_unsupported', {key});
    }
  } catch(err) {
    journal.write('notify_failed', {key, error: redactClip(err.message, 200)});
    return false;
  }
  if(res && res.sent === false && (durable || !res.timedOut)) {
    return false;
  }
  if(res && res.timedOut) {
    journal.write('notify_failed', {key, error: redactClip(res.reason, 200)});
  }
  if(!res || !res.deferred) {
    markAlertSent(stateDir, fileName, key, journal, value);
  }
  return true;
}

/**
 * @description Once-per-ET-day alert (alerts-<date>.json in the state dir, shared by monitor, review and ledger) for a
 *   run that stopped trading or a failure that needs a person. Redacted; dry runs journal alert_dry_run instead.
 * @param {Object} ctx {stateDir, journal, isDry, notify, today?, now?}.
 * @param {string} key Dedupe key.
 * @param {string} message Message.
 * @param {Object} [extra] {thread, priority} passed through to notify (default thread ops, normal priority).
 * @returns {boolean} whether the alert was sent (or queued) now
 */
function alertDaily(ctx, key, message, extra = {thread: 'ops'}) {
  const today = ctx.today || etDate(ctx.now ? ctx.now() : new Date());
  return notifyOnce(ctx, `alerts-${today}.json`, key, message, 'Trader alert', extra);
}

module.exports = {
  sendNotification,
  titleFor,
  notifyOnce,
  alertDaily,
  markAlertSent,
  markDelivered,
  resetFlagSupport,
  NO_NOTIFY,
  MAX_MESSAGE,
  THREADS,
};
