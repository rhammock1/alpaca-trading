/*
 * What conflicts.js did: state/conflict-cancels.json of the agent that did it, {cancels, rejections}. The buys it set out to
 * cancel (recorded before the cancel is sent) count toward no limit of their agent's if they end up cancelled unfilled; both
 * agents' files are read for that. A sell that Alpaca refused limits the cancels completed after it for its symbol that day,
 * until a sell of it is accepted.
 */

const fs = require('fs');
const path = require('path');
const {writeFileAtomic} = require('./ledger');
const {redactClip} = require('./journal');
const {etDate} = require('./time');

const CONFLICT_FILE = 'conflict-cancels.json';
const KEEP_MS = 14 * 86400e3; // longer than any limit looks back

/**
 * @description Reads the records. A file that cannot be read counts as empty, journaled: then every order counts.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {{cancels: Object[], rejections: Object[]}} {orderId, clientOrderId, symbol, date, at, doneAt (once the buy is
 *   known to be closed)} and {symbol, date, at}
 */
function readConflictCancels(stateDir, journal) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, CONFLICT_FILE), 'utf8'));
    const isRow = r => !!r && typeof r === 'object' && typeof r.symbol === 'string' && !Number.isNaN(Date.parse(r.at));
    const isList = v => Array.isArray(v) && v.every(isRow);
    if(!raw || !isList(raw.cancels) || !isList(raw.rejections)) {
      throw new Error('malformed');
    }
    return {cancels: raw.cancels, rejections: raw.rejections};
  } catch(err) {
    if(err.code !== 'ENOENT') {
      journal.write('conflict_log_unreadable', {error: redactClip(err.message, 120)});
    }
    return {cancels: [], rejections: []};
  }
}

/**
 * @description Changes the records, atomically, and forgets old ones. A failed write is journaled: the order then counts.
 * @param {string} stateDir State directory.
 * @param {Function} change Called with {cancels, rejections}; returns them changed.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function update(stateDir, change, {now, journal}) {
  const log = readConflictCancels(stateDir, journal);
  const isFresh = r => now.getTime() - Date.parse(r.at) < KEEP_MS;
  const next = change({cancels: log.cancels.filter(isFresh), rejections: log.rejections.filter(isFresh)});
  try {
    fs.mkdirSync(stateDir, {recursive: true});
    writeFileAtomic(path.join(stateDir, CONFLICT_FILE), `${JSON.stringify(next)}\n`);
  } catch(err) {
    journal.write('conflict_log_write_failed', {error: redactClip(err.message, 120)});
  }
}

/**
 * @description A new record's dates.
 * @param {Date} now Clock reading.
 * @returns {{date: string, at: string}} ET date and instant
 */
const dated = now => ({date: etDate(now), at: now.toISOString()});

/**
 * @description Records a cancel that is about to be sent.
 * @param {string} stateDir The cancelling agent's state directory.
 * @param {Object} cancel {orderId, clientOrderId, symbol}.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function recordCancel(stateDir, {orderId, clientOrderId, symbol}, o) {
  const row = {orderId, clientOrderId, symbol, ...dated(o.now)};
  update(stateDir, log => ({...log, cancels: [...log.cancels, row]}), o);
}

/**
 * @description Records that a buy set out to be cancelled is known to be closed.
 * @param {string} stateDir State directory.
 * @param {string} orderId Order id.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function recordDone(stateDir, orderId, o) {
  const mark = c => (c.orderId === orderId ? {...c, doneAt: o.now.toISOString()} : c);
  update(stateDir, log => ({...log, cancels: log.cancels.map(mark)}), o);
}

/**
 * @description Records that Alpaca refused the sell a conflict was cleared for.
 * @param {string} stateDir State directory.
 * @param {string} symbol Symbol.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function recordRejection(stateDir, symbol, o) {
  update(stateDir, log => ({...log, rejections: [...log.rejections, {symbol, ...dated(o.now)}]}), o);
}

/**
 * @description Forgets the refusals of a symbol: a sell of it was accepted. Writes nothing when there are none.
 * @param {string} stateDir State directory.
 * @param {string} symbol Symbol.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function clearRejections(stateDir, symbol, o) {
  if(readConflictCancels(stateDir, o.journal).rejections.some(r => r.symbol === symbol)) {
    update(stateDir, log => ({...log, rejections: log.rejections.filter(r => r.symbol !== symbol)}), o);
  }
}

module.exports = {CONFLICT_FILE, readConflictCancels, recordCancel, recordDone, recordRejection, clearRejections};
