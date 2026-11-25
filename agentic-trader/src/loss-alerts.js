/*
 * Loss alerts of the day agent, grouped: small losses are routine for it, so at most one alert per 30 minutes, with every
 * loss since the last one, at normal priority when they are less than a dollar together. The first goes out at once, and the report after the close sends what is left.
 *
 * state/loss-alerts.jsonl is an append-only log of {loss}, {tried}, {failed} and {sent} lines, written as pending-alerts.js
 * writes its own. A loss is in it, fsynced, before the books say that it was booked (ledger.js calls notify first), and
 * stays pending until an alert with it was sent, or timed out 12 times: a crash can only repeat one. Losses are recorded under the account lock
 * and sent after it, by one process at a time (loss-alerts.lock). What does not fit into one message waits for the next.
 */

const fs = require('fs');
const path = require('path');
const {redactClip} = require('./journal');
const {acquireLock} = require('./lock');
const {NO_NOTIFY} = require('./notify');
const {appendLine, readLines, MAX_FAILURES: MAX_TRIES} = require('./pending-alerts');

const LOSS_FILE = 'loss-alerts.jsonl';
const LOCK_FILE = 'loss-alerts.lock';
const GROUP_MS = 30 * 60e3;
const CLEAR_AFTER_MS = 24 * 3600e3;
// Losses that are less than this together make no noise.
const LOUD_CENTS = 100;
// Below notify.js MAX_MESSAGE, with room for the prefix.
const MAX_TEXT = 900;

/**
 * @description What the log says. Lines that cannot be read are left out.
 * @param {string} stateDir State directory.
 * @returns {{pending: Object[], lastAt: number}} pending: {id, symbol, pnlUsd, isRestated, tries}, oldest first; lastAt: when an
 *   alert was last sent, or may have been (ms; -Infinity: never)
 */
function readLosses(stateDir) {
  const pending = new Map();
  let lastAt = -Infinity;
  let before = -Infinity;
  let last = []; // the losses in the last try
  for(const {loss, tried, ids, failed, sent} of readLines(stateDir, LOSS_FILE)) {
    if(loss && typeof loss.id === 'string' && Number.isFinite(loss.pnlUsd)) {
      pending.set(loss.id, {...loss, tries: 0});
    } else if(typeof tried === 'string') {
      before = lastAt;
      lastAt = Date.parse(tried) || lastAt;
      last = (Array.isArray(ids) ? ids : []).map(id => pending.get(id)).filter(Boolean);
      last.forEach((l) => {
        l.tries += 1;
      });
    } else if(typeof failed === 'string') {
      lastAt = before;
      last.forEach((l) => {
        l.tries -= 1;
      });
      last = [];
    } else if(Array.isArray(sent)) {
      sent.forEach(id => pending.delete(id));
    }
  }
  return {pending: [...pending.values()], lastAt};
}

/**
 * @description An amount of dollars, with its sign.
 * @param {number} usd Amount.
 * @returns {string} e.g. "−$1.20"
 */
const money = usd => `${usd < 0 ? '−' : '+'}$${Math.abs(usd).toFixed(2)}`;

/**
 * @description The alert for pending losses: by symbol, as many as fit.
 * @param {Object[]} pending From readLosses.
 * @returns {{message: string, ids: string[], priority: string}} text, the losses in it, and 'high' or, under a dollar, 'normal'
 */
function groupText(pending) {
  const groups = new Map();
  for(const loss of pending) {
    const key = `${loss.symbol}${loss.isRestated ? ' (restated)' : ''}`;
    groups.set(key, [...groups.get(key) || [], loss]);
  }
  const parts = [];
  const shown = [];
  for(const [key, losses] of groups) {
    const usd = losses.reduce((sum, l) => sum + l.pnlUsd, 0);
    const part = `${key} ${money(usd)}${losses.length > 1 ? ` (${losses.length} sales)` : ''}`;
    if(!parts.length || [...parts, part].join(', ').length <= MAX_TEXT) {
      parts.push(part);
      shown.push(...losses);
    }
  }
  const total = shown.filter(l => !l.isRestated).reduce((sum, l) => sum + l.pnlUsd, 0);
  const sum = shown.length > 1 ? `. Together ${money(total)}` : '';
  const message = `${shown.length === 1 ? 'Loss' : 'Losses'}: ${parts.join(', ')}${sum}`;
  // A restatement counts whichever way it goes.
  const cents = Math.round(shown.reduce((all, l) => all + Math.abs(l.pnlUsd), 0) * 100);
  return {message, ids: shown.map(l => l.id), priority: cents < LOUD_CENTS ? 'normal' : 'high'};
}

/**
 * @description Creates the grouping for a run.
 * @param {Object} p
 * @param {string} p.stateDir State directory.
 * @param {Object} p.journal Journal.
 * @param {Function} p.send (message, opts) => notify result. Redacts. May throw.
 * @returns {{record: Function, flush: Function}} record(id, loss): throws when it cannot be written; flush({isLast}): sends what is
 *   due (isLast: what is pending, however long ago the last alert was), never throws
 */
function createLossAlerts({stateDir, journal, send}) {
  const file = path.join(stateDir, LOSS_FILE);
  const append = line => appendLine(stateDir, line, LOSS_FILE);

  /**
   * @description Begins the log again when nothing in it is pending and it is old. Only under the account lock, where
   *   losses are recorded.
   */
  const clear = () => {
    const st = fs.statSync(file, {throwIfNoEntry: false});
    if(st && Date.now() - st.mtimeMs > CLEAR_AFTER_MS && !readLosses(stateDir).pending.length) {
      fs.truncateSync(file);
    }
  };

  /**
   * @description Sends one alert with what is pending, if one may be sent now.
   * @param {boolean} isLast No run comes after this one today.
   */
  const sendDue = (isLast) => {
    const {pending, lastAt} = readLosses(stateDir);
    if(!pending.length || (!isLast && Math.abs(Date.now() - lastAt) < GROUP_MS)) {
      return;
    }
    const {message, ids, priority} = groupText(pending);
    // First: should this process end in between, the next alert still keeps its distance.
    append({tried: new Date().toISOString(), ids});
    let error = null;
    let timedOut = false;
    try {
      const res = send(message, {title: 'Trader loss', thread: 'loss', priority});
      error = res && res.sent === false ? res.reason || 'not sent' : null;
      timedOut = !!res && res.timedOut === true;
    } catch(err) {
      error = String(err.message);
    }
    if(error === null) {
      append({sent: ids, at: new Date().toISOString()});
      journal.write('loss_alert_sent', {losses: ids.length});
      return;
    }
    if(!timedOut) {
      append({failed: new Date().toISOString()}); // certainly not delivered: the next run tries again
    }
    if(error !== NO_NOTIFY.reason) {
      journal.write('notify_failed', {title: 'Trader loss', error: redactClip(error, 200)});
    }
    const over = timedOut ? readLosses(stateDir).pending.filter(l => l.tries >= MAX_TRIES).map(l => l.id) : [];
    if(over.length) {
      append({sent: over, at: new Date().toISOString()}); // given up: it may have arrived every time
      journal.write('alert_given_up', {id: 'losses', tries: MAX_TRIES, message: redactClip(message, 200)});
    }
  };

  return {
    record: (id, {symbol, pnlUsd, kind, isRestated}) => {
      clear();
      append({loss: {id, symbol, pnlUsd, kind, isRestated, at: new Date().toISOString()}});
    },
    flush: ({isLast = false} = {}) => {
      try {
        if(!fs.existsSync(file)) {
          return;
        }
        const lock = acquireLock(path.join(stateDir, LOCK_FILE), {label: 'loss alerts'});
        if(!lock.acquired) {
          return; // the process that has it is sending
        }
        try {
          sendDue(isLast);
        } finally {
          lock.release();
        }
      } catch(err) {
        journal.write('loss_alert_failed', {error: redactClip(err.message, 200)});
      }
    },
  };
}

module.exports = {LOSS_FILE, createLossAlerts, groupText, readLosses};
