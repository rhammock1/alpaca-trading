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
 * An alert leaves the file when it was sent, after MAX_FAILURES sends that failed or timed out (one that timed out may have
 * arrived: a duplicate is accepted), after MAX_TRIES sends in all, {cut} lines (those that were not given their time) included,
 * or after three days. What it was about is in the journal either way.
 */

const fs = require('fs');
const path = require('path');
const {redact} = require('./journal');

const PENDING_FILE = 'pending-alerts.jsonl';
const MAX_AGE_MS = 3 * 86400e3;
const MAX_FAILURES = 3;
const MAX_TRIES = 12;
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
 * @description Alerts not sent yet, oldest first. Leaves out what is too old or has failed too often.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {id, at, pid, message, opts, mark}
 */
function readPending(stateDir) {
  const open = new Map();
  for(const line of readLines(stateDir, PENDING_FILE)) {
    const {add} = line;
    if(add && typeof add.id === 'string' && typeof add.message === 'string' && !open.has(add.id)) {
      open.set(add.id, {...add, failures: 0, cuts: 0});
    } else if(typeof line.done === 'string') {
      open.delete(line.done);
    } else if(typeof line.failed === 'string' && open.has(line.failed)) {
      open.get(line.failed).failures += 1;
    } else if(typeof line.cut === 'string' && open.has(line.cut)) {
      open.get(line.cut).cuts += 1;
    }
  }
  const oldest = Date.now() - MAX_AGE_MS;
  const isOver = p => p.failures >= MAX_FAILURES || p.failures + p.cuts >= MAX_TRIES || Date.parse(p.at) < oldest;
  return [...open.values()].filter(p => !isOver(p))
    .map(({id, at, pid, message, opts, mark}) => ({id, at, pid, message, opts, mark}));
}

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
 * @description Records a failed attempt to send an alert.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @returns {void}
 */
const failPending = (stateDir, id) => appendLine(stateDir, {failed: redact(id)}, PENDING_FILE);

/**
 * @description Records a send that ran out of the little time it was given.
 * @param {string} stateDir State directory.
 * @param {string} id Alert id.
 * @returns {void}
 */
const cutPending = (stateDir, id) => appendLine(stateDir, {cut: redact(id)}, PENDING_FILE);

/**
 * @description Removes the file when nothing in it is pending and it has been left alone for an hour.
 * @param {string} stateDir State directory.
 * @returns {void}
 */
function clearIfEmpty(stateDir) {
  const file = path.join(stateDir, PENDING_FILE);
  const st = fs.statSync(file, {throwIfNoEntry: false});
  if(st && Date.now() - st.mtimeMs > CLEAR_AFTER_MS && !readPending(stateDir).length) {
    fs.rmSync(file, {force: true});
  }
}

module.exports = {
  addPending,
  appendLine,
  donePending,
  failPending,
  cutPending,
  readLines,
  readPending,
  clearIfEmpty,
  PENDING_FILE,
  MAX_FAILURES,
  MAX_TRIES,
};
