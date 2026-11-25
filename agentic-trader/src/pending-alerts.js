/*
 * Alerts that must not be lost (realized losses, halts, failed exits) are on disk before the state change they announce
 * and until they have been sent, so a crash, a SIGKILL or the watchdog can only delay or repeat one.
 *
 * state/pending-alerts.jsonl is an append-only log of {add}, {done} and {failed} lines. Lines are never rewritten, so a run
 * that finishes sending after the account lock was released cannot lose another run's new alert. Most alerts are added
 * under the account lock, but not all (one that says the lock could not be had, for example), so the file is removed only
 * when nothing in it is pending AND nothing has been written to it for an hour. Messages are redacted before they are
 * written.
 *
 * An alert leaves the file when it was sent, after MAX_FAILURES failed sends, or when it is three days old. Of the failures within
 * COUNT_EVERY_MS one counts, however often a run tries: a runner that comes every 5 minutes must not use up an alert's tries in a
 * short outage. A send that timed out, or ran out of the little time it was given, is a failure, too; it may have arrived (a
 * duplicate is accepted), so from the third such send on it is not made again for a while (`isResting`). Whoever sends alerts
 * journals those that are over (readOver) before they are taken out.
 */

const fs = require('fs');
const path = require('path');
const {redact} = require('./journal');

const PENDING_FILE = 'pending-alerts.jsonl';
const MAX_AGE_MS = 3 * 86400e3;
const MAX_FAILURES = 12;
const COUNT_EVERY_MS = 30 * 60e3;
// A little less than swing's 30 minutes, so that its every run tries.
const REST_MS = 28 * 60e3;
const PROMPT_LATE_SENDS = 3;
const CLEAR_AFTER_MS = 3600e3;

/**
 * @description Appends one line. Starts with a line break, so a line torn by a crash cannot swallow it.
 * @param {string} stateDir State directory.
 * @param {Object} line Line.
 * @param {string} name File name.
 * @returns {void}
 */
function appendLine(stateDir, line, name) {
  fs.mkdirSync(stateDir, {recursive: true});
  const fd = fs.openSync(path.join(stateDir, name), 'a');
  try {
    fs.writeSync(fd, `\n${JSON.stringify(line)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @description Every readable line of a file, in order.
 * @param {string} stateDir State directory.
 * @param {string} name File name.
 * @returns {Object[]} lines
 */
function readLines(stateDir, name) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, name), 'utf8');
  } catch(err) {
    return [];
  }
  return text.split('\n').filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch(err) {
      return null;
    }
  }).filter(l => l && typeof l === 'object');
}

/**
 * @description An alert with one more failed send.
 * @param {Object} alert {failures, countedMs, lates, lateMs}.
 * @param {{atMs: number, isLate: boolean}} failure atMs: NaN for a line without a time, which counts.
 * @returns {Object} alert
 */
function withFailure(alert, {atMs, isLate}) {
  const isCounted = Number.isNaN(atMs) || !(Math.abs(atMs - alert.countedMs) < COUNT_EVERY_MS);
  return {
    ...alert,
    failures: alert.failures + (isCounted ? 1 : 0),
    countedMs: isCounted && !Number.isNaN(atMs) ? atMs : alert.countedMs,
    lates: alert.lates + (isLate ? 1 : 0),
    lateMs: isLate ? atMs : NaN,
  };
}

/**
 * @description Alerts that are in the file and not done, oldest first.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {id, at, pid, message, opts, mark, failures (that count), countedMs (when the last one that counts was),
 *   lates (how many timed out), lateMs (when the last send did; NaN: it did not)}
 */
function readOpen(stateDir) {
  const open = new Map();
  for(const line of readLines(stateDir, PENDING_FILE)) {
    const {add, done, failed, cut} = line;
    const failedId = typeof failed === 'string' ? failed : cut;
    if(add && typeof add.id === 'string' && typeof add.message === 'string' && !open.has(add.id)) {
      open.set(add.id, {...add, failures: 0, countedMs: NaN, lates: 0, lateMs: NaN});
    } else if(typeof done === 'string') {
      open.delete(done);
    } else if(typeof failedId === 'string' && open.has(failedId)) {
      const failure = {atMs: Date.parse(line.at), isLate: line.late === true};
      open.set(failedId, withFailure(open.get(failedId), failure));
    }
  }
  return [...open.values()];
}

/**
 * @description Why an alert is given up.
 * @param {Object} alert From readOpen.
 * @returns {string|null} reason; null: it is not
 */
function overReason({failures, at}) {
  if(failures >= MAX_FAILURES) {
    return `${MAX_FAILURES} failed sends`;
  }
  return Date.parse(at) < Date.now() - MAX_AGE_MS ? 'not sent in 3 days' : null;
}

/**
 * @description Alerts not sent yet, oldest first. Leaves out what is too old or has failed too often.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {id, at, pid, message, opts, mark, isResting (it may have arrived a short time ago)}
 */
function readPending(stateDir) {
  const isResting = ({lates, lateMs}) => lates >= PROMPT_LATE_SENDS && Math.abs(Date.now() - lateMs) < REST_MS;
  return readOpen(stateDir).filter(p => overReason(p) === null)
    .map((p) => {
      const {id, at, pid, message, opts, mark} = p;
      return {id, at, pid, message, opts, mark, isResting: isResting(p)};
    });
}

/**
 * @description Alerts that are given up and still in the file.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {id, message, failures, reason}
 */
const readOver = stateDir => readOpen(stateDir).map(p => ({...p, reason: overReason(p)})).filter(p => p.reason !== null)
  .map(({id, message, failures, reason}) => ({id, message, failures, reason}));

/**
 * @description Records an alert as pending.
 * @param {string} stateDir State directory.
 * @param {Object} alert {id, message, opts, mark?, at?}. mark is {file, key}, the dedupe mark to write once it is sent.
 * @returns {void}
 */
function addPending(stateDir, {id, message, opts = {}, mark = null, at = new Date().toISOString()}) {
  appendLine(stateDir, {add: redact({id, at, pid: process.pid, message: String(message), opts, mark})}, PENDING_FILE);
}

/**
 * @description Records that an alert was sent.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @returns {void}
 */
const donePending = (stateDir, id) => appendLine(stateDir, {done: redact(id)}, PENDING_FILE);

/**
 * @description Records a failed attempt to send an alert. One that says nothing new is not written.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @param {{isLate?: boolean}} [o] isLate: it timed out, or ran out of the time it was given, so it may have arrived.
 * @returns {void}
 */
function failPending(stateDir, id, {isLate = false} = {}) {
  const at = new Date();
  const was = readOpen(stateDir).find(p => p.id === id);
  if(!was) {
    return;
  }
  const is = withFailure(was, {atMs: at.getTime(), isLate});
  if(is.failures > was.failures || isLate || !Number.isNaN(was.lateMs)) {
    appendLine(stateDir, {failed: redact(id), at: at.toISOString(), ...isLate ? {late: true} : {}}, PENDING_FILE);
  }
}

/**
 * @description Removes the file when nothing in it is open and it has been left alone for an hour.
 * @param {string} stateDir State directory.
 * @returns {void}
 */
function clearIfEmpty(stateDir) {
  const file = path.join(stateDir, PENDING_FILE);
  const st = fs.statSync(file, {throwIfNoEntry: false});
  if(st && Date.now() - st.mtimeMs > CLEAR_AFTER_MS && !readOpen(stateDir).length) {
    fs.rmSync(file, {force: true});
  }
}

module.exports = {
  addPending,
  appendLine,
  donePending,
  failPending,
  readLines,
  readOver,
  readPending,
  clearIfEmpty,
  PENDING_FILE,
  MAX_FAILURES,
};
