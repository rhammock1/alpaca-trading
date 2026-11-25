/*
 * The sleeve's equity at the last close (state/sleeve-close.json, written by the daily report), and the day P&L measured
 * from it. Both agents trade one account, so the account's own day change says nothing about one of them.
 *
 * The file is {date, equityUsd, previous}: the last report's entry, and the one of the trading day before it, so a report
 * that runs during the day, or twice, does not take away the close that day is measured from.
 */

const fs = require('fs');
const path = require('path');
const {loadSleeve, writeFileAtomic} = require('./ledger');

const CLOSE_FILE = 'sleeve-close.json';
const MAX_AGE_DAYS = 5;
const DAY_MS = 86400e3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @description True for a usable entry.
 * @param {*} e Candidate.
 * @returns {boolean} whether it is one
 */
const isEntry = e => !!e && typeof e === 'object' && typeof e.date === 'string' && DATE_RE.test(e.date)
  && typeof e.equityUsd === 'number' && Number.isFinite(e.equityUsd);

/**
 * @description The stored entries, newest first.
 * @param {string} stateDir State directory.
 * @returns {Object[]} {date, equityUsd}; [] when there is no file. Throws when it cannot be read.
 */
function readCloses(stateDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, CLOSE_FILE), 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const raw = JSON.parse(text);
  if(!isEntry(raw)) {
    throw new Error(`${CLOSE_FILE} is malformed`);
  }
  const rest = isEntry(raw.previous) ? [raw.previous] : [];
  return [raw, ...rest].map(({date, equityUsd}) => ({date, equityUsd}));
}

/**
 * @description Stores today's close, atomically.
 * @param {string} stateDir State directory.
 * @param {{date: string, equityUsd: number}} entry ET date and sleeve equity.
 */
function writeSleeveClose(stateDir, {date, equityUsd}) {
  let closes = [];
  try {
    closes = readCloses(stateDir);
  } catch(err) {
    // replaced
  }
  const previous = closes.find(c => c.date < date);
  fs.mkdirSync(stateDir, {recursive: true});
  const entry = {date, equityUsd, ...previous ? {previous} : {}};
  writeFileAtomic(path.join(stateDir, CLOSE_FILE), `${JSON.stringify(entry)}\n`);
}

/**
 * @description The sleeve's equity at the previous close: the last entry from before today, at most 5 calendar days old; on
 *   the sleeve's first day, its starting capital.
 * @param {string} stateDir State directory.
 * @param {{startDate: string, startingCapitalUsd: number}} record The sleeve's record.
 * @param {string} today ET date.
 * @returns {{equityUsd: number}|{reason: string}} equity, or why it is unknown
 */
function previousClose(stateDir, record, today) {
  let closes;
  try {
    closes = readCloses(stateDir);
  } catch(err) {
    return {reason: `${CLOSE_FILE} is unreadable`};
  }
  const last = closes.find(c => c.date < today && c.date >= record.startDate);
  if(!last) {
    return record.startDate === today ? {equityUsd: record.startingCapitalUsd}
      : {reason: 'no close from before today (the daily report writes it)'};
  }
  const oldest = new Date(Date.parse(`${today}T12:00:00Z`) - (MAX_AGE_DAYS * DAY_MS)).toISOString().slice(0, 10);
  return last.date >= oldest ? {equityUsd: last.equityUsd} : {reason: `the last close is from ${last.date}`};
}

/**
 * @description The sleeve's P&L today: its equity now less its equity at the previous close.
 * @param {string} stateDir State directory.
 * @param {{known: boolean, equityUsd: (number|null)}} sleeve Sleeve figures now.
 * @param {string} today ET date.
 * @returns {{pnlUsd: number, reason: (string|null)}} pnlUsd is NaN, and reason says why, when it is unknown
 */
function sleeveDayPnl(stateDir, sleeve, today) {
  const unknown = reason => ({pnlUsd: NaN, reason});
  if(!sleeve || sleeve.known !== true || !Number.isFinite(sleeve.equityUsd)) {
    return unknown('the sleeve is unknown');
  }
  let loaded;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    loaded = null;
  }
  if(!loaded || !loaded.sleeve) {
    return unknown('the sleeve has not started');
  }
  const close = previousClose(stateDir, loaded.sleeve, today);
  return close.reason ? unknown(close.reason)
    : {pnlUsd: Math.round((sleeve.equityUsd - close.equityUsd) * 100) / 100, reason: null};
}

module.exports = {CLOSE_FILE, sleeveDayPnl, writeSleeveClose};
