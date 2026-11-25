/*
 * What the owner is told when the day agent's exits fail.
 *
 * An exit that fails in a run (refused, withheld, blocked, not replaced, its answer lost, no time left) is said once per symbol
 * and day, all of a run's in one message; those still failing in the last 15 minutes before the close once more. The marks are
 * in exit-alerts-<date>.json, written once the message was sent; while it is pending it is not raised again (group-alerts.js).
 *
 * A run that cannot trade at all (no lock, no snapshot, ...) while something is due, or in the last half hour with anything
 * held, says so once per 30 minutes (the same not again while it is pending): what is held is read from the books on disk, without the network.
 */

const fs = require('fs');
const path = require('path');
const {redactClip} = require('./journal');
const {writeFileAtomic} = require('./ledger');
const {readLedger} = require('./lots');
const {holdingsOf} = require('./holdings');
const {readOrderPlans} = require('./order-plan');
const {closeOf, coversDay, etInstant, openOf} = require('./market-calendar');
const {sellByOf} = require('./day-session');
const {tellGroup, untold} = require('./group-alerts');
const {readDayCalendar} = require('./schedule-window');
const {etDate} = require('./time');

const HIGH = Object.freeze({title: 'Trader alert', thread: 'ops', priority: 'high'});
const FOLLOW_UP_MINUTES = 15;
const LATE_MS = 30 * 60e3;
const RISK_EVERY_MS = 30 * 60e3;
const RISK_FILE = 'day-risk.json';
const MAX_WHY = 90;
// What a run that ended says it ended for.
const REASONS = new Map([
  ['locked', 'the account lock was not free'],
  ['attribution sync failed', 'the sync of fills failed'],
  ['snapshot failed', 'the snapshot failed'],
  ['account config check failed', 'the account configuration check failed'],
  ['limits unreadable', 'the limits could not be loaded'],
  ['no alpaca credentials', 'no Alpaca keys'],
  ['error', 'an unforeseen error'],
]);
// Nothing is due later than this, when the calendar cannot say.
const LATEST = {open: '09:30', close: '16:00'};

/**
 * @description Text for a list of failed exits.
 * @param {Map<string, string>} failed Symbol -> why.
 * @param {string[]} symbols Symbols.
 * @returns {string} "NVDA, MSFT (why); XOM (other why)"
 */
function listText(failed, symbols) {
  const byWhy = new Map();
  symbols.forEach((s) => {
    const why = redactClip(failed.get(s), MAX_WHY);
    byWhy.set(why, [...byWhy.get(why) || [], s]);
  });
  return [...byWhy].map(([why, list]) => `${list.join(', ')} (${why})`).join('; ');
}

/**
 * @description Says which exits failed in a run (see the top of this file). Called once, under the account lock.
 * @param {Object} run Run state {failedExits (symbol -> why), today, stateDir, journal, isDry, notify}.
 * @param {number|null} minutesLeft To the close; null: not known.
 */
function tellFailedExits(run, minutesLeft) {
  const {failedExits, today, stateDir, journal, isDry} = run;
  if(!failedExits.size) {
    return;
  }
  const symbols = [...failedExits.keys()].sort();
  journal.write('exits_failed', {exits: Object.fromEntries(failedExits)});
  if(isDry) {
    return;
  }
  const name = `exit-alerts-${today}.json`;
  const tell = (text, some, keys) => {
    const message = `Trader: ${text}: ${listText(failedExits, some)}. The next run tries again.`;
    tellGroup(run, {file: name, keys, message, opts: HIGH});
  };
  const keyOf = s => `failed:${s}`;
  const keys = untold(stateDir, name, [...symbols.map(keyOf), 'follow_up']);
  const fresh = symbols.filter(s => keys.includes(keyOf(s)));
  const old = symbols.filter(s => !fresh.includes(s));
  if(fresh.length) {
    tell('exits failing', fresh, fresh.map(keyOf));
  }
  const isLate = minutesLeft !== null && minutesLeft <= FOLLOW_UP_MINUTES;
  if(isLate && old.length && keys.includes('follow_up')) {
    tell('exits still failing, 15 minutes before the close', old, ['follow_up']);
  }
}

/**
 * @description The holdings that are due now, or, in the last half hour, all of them; from the books on disk.
 * @param {string} stateDir State directory.
 * @param {Object} limits Limits that say at least maxHoldTradingDays.
 * @param {Date} now Clock reading.
 * @returns {string[]} symbols; [] out of the session. Throws when the books cannot be read.
 */
function atRisk(stateDir, limits, now) {
  const today = etDate(now);
  const {rows} = readDayCalendar(stateDir);
  const isKnown = coversDay(today, rows);
  const [open, close] = isKnown ? [openOf(today, rows), closeOf(today, rows)]
    : [etInstant(today, LATEST.open), etInstant(today, LATEST.close)];
  if(!open || now < open || now >= close) {
    return [];
  }
  const quiet = {write: () => {}};
  const held = holdingsOf(readLedger(stateDir), readOrderPlans(stateDir, quiet));
  const isLate = close - now <= LATE_MS;
  const isDue = h => Date.parse(sellByOf(h, rows, limits)) <= now.getTime();
  return held.filter(h => isLate || isDue(h)).map(h => h.symbol).sort();
}

/**
 * @description When it was last said that nothing could be sent.
 * @param {string} file Path.
 * @returns {number} ms, -Infinity when never (or it cannot be read)
 */
function lastRisk(file) {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).at) || -Infinity;
  } catch(err) {
    return -Infinity;
  }
}

/**
 * @description Says that a run could send no exits, if something had to be sold.
 * @param {Object} p {stateDir, journal, isDry, notify, halted (the summary's)}.
 */
function tellAtRisk({stateDir, journal, isDry, notify, halted}) {
  const why = REASONS.get(halted);
  if(!why || isDry) {
    return;
  }
  const now = new Date();
  let symbols;
  try {
    symbols = atRisk(stateDir, {maxHoldTradingDays: 2}, now);
  } catch(err) {
    journal.write('at_risk_unknown', {error: redactClip(err.message, 150)});
    symbols = ['what is held (the books could not be read)'];
  }
  const file = path.join(stateDir, RISK_FILE);
  if(!symbols.length || Math.abs(now - lastRisk(file)) < RISK_EVERY_MS) {
    return;
  }
  journal.write('exits_at_risk', {symbols, reason: why});
  const message = `Trader: no exits could be sent for ${symbols.join(', ')}: ${why}. The next run tries again.`;
  notify(message, HIGH, {id: `at_risk:${etDate(now)}:${halted}:${symbols.join(',')}`, durable: true});
  try {
    fs.mkdirSync(stateDir, {recursive: true});
    writeFileAtomic(file, `${JSON.stringify({at: now.toISOString()})}\n`);
  } catch(err) {
    journal.write('at_risk_unknown', {error: `not kept: ${redactClip(err.message, 150)}`});
  }
}

module.exports = {tellAtRisk, tellFailedExits};
