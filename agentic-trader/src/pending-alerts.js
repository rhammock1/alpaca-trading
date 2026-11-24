/*
 * Alerts that must not be lost (realized losses, halts, failed exits) are on disk before the state change they announce
 * and until they have been sent, so a crash, a SIGKILL or the watchdog can only delay or repeat one, never lose it.
 *
 * state/pending-alerts.jsonl is an append-only log of {add}, {done} and {failed} lines. Nothing is ever rewritten, so a
 * run that finishes sending after the account lock was released cannot lose another run's new alert. Adding happens under
 * the account lock (the state changes do); the file is removed, under the lock, once nothing in it is pending. Messages
 * are redacted before they are written.
 */

const fs = require('fs');
const path = require('path');
const {redact} = require('./journal');

const PENDING_FILE = 'pending-alerts.jsonl';
const MAX_AGE_MS = 3 * 86400e3;
// A phone that stays out of reach: the alert is in the journal and the daily report; it is not tried forever.
const MAX_FAILURES = 3;

/**
 * @description Appends one line. Starts with a line break, so a line torn by a crash cannot swallow it.
 * @param {string} stateDir State directory.
 * @param {Object} line Line.
 * @returns {void}
 */
function append(stateDir, line) {
  fs.mkdirSync(stateDir, {recursive: true});
  const fd = fs.openSync(path.join(stateDir, PENDING_FILE), 'a');
  try {
    fs.writeSync(fd, `\n${JSON.stringify(line)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @description Every readable line of the file, in order.
 * @param {string} stateDir State directory.
 * @returns {Object[]} lines
 */
function readLines(stateDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, PENDING_FILE), 'utf8');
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
 * @description Alerts not sent yet, oldest first. Leaves out what is too old or has failed too often.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {id, at, pid, message, opts, mark}
 */
function readPending(stateDir) {
  const open = new Map();
  for(const line of readLines(stateDir)) {
    const {add} = line;
    if(add && typeof add.id === 'string' && typeof add.message === 'string' && !open.has(add.id)) {
      open.set(add.id, {...add, failures: 0});
    } else if(typeof line.done === 'string') {
      open.delete(line.done);
    } else if(typeof line.failed === 'string' && open.has(line.failed)) {
      open.get(line.failed).failures += 1;
    }
  }
  const oldest = Date.now() - MAX_AGE_MS;
  return [...open.values()].filter(p => p.failures < MAX_FAILURES && Date.parse(p.at) >= oldest)
    .map(({id, at, pid, message, opts, mark}) => ({id, at, pid, message, opts, mark}));
}

/**
 * @description Records an alert as pending.
 * @param {string} stateDir State directory.
 * @param {Object} alert {id, message, opts, mark?, at?}. mark is {file, key}, the dedupe mark to write once it is sent.
 * @returns {void}
 */
function addPending(stateDir, {id, message, opts = {}, mark = null, at = new Date().toISOString()}) {
  append(stateDir, {add: redact({id, at, pid: process.pid, message: String(message), opts, mark})});
}

/**
 * @description Records that an alert was sent.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @returns {void}
 */
const donePending = (stateDir, id) => append(stateDir, {done: redact(id)});

/**
 * @description Records a failed attempt to send an alert.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @returns {void}
 */
const failPending = (stateDir, id) => append(stateDir, {failed: redact(id)});

/**
 * @description Removes the file when nothing in it is pending. Call it under the account lock (where alerts are added).
 * @param {string} stateDir State directory.
 * @returns {void}
 */
function clearIfEmpty(stateDir) {
  if(fs.existsSync(path.join(stateDir, PENDING_FILE)) && !readPending(stateDir).length) {
    fs.rmSync(path.join(stateDir, PENDING_FILE), {force: true});
  }
}

module.exports = {
  addPending,
  donePending,
  failPending,
  readPending,
  clearIfEmpty,
  PENDING_FILE,
  MAX_FAILURES,
};
