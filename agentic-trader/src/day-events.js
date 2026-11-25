/*
 * What the day executor says about its decisions (dayIntents' events): for the journal, and, where the owner must know, for
 * the phone. Each alert goes out once per key; what is only repeated by every run is journaled once a day.
 */

const fs = require('fs');
const path = require('path');
const {readJournal} = require('./journal');
const {markAlertSent, notifyOnce} = require('./notify');
const {etDate} = require('./time');

// Alerts about a holding are kept apart from the day's, so that they are not repeated the next day.
const HOLDING_ALERTS_FILE = 'day-alerts.json';
const KEEP_MS = 60 * 86400e3;
const HIGH = Object.freeze({thread: 'ops', priority: 'high'});
const QUIET = Object.freeze({thread: 'ops'});
const DATE_AT_END = /:\d{4}-\d{2}-\d{2}$/;

/**
 * @description The alert for an event that has a key.
 * @param {Object} e Event {type, symbol, detail}.
 * @returns {{message: string, extra: Object}|null} null: nothing to say
 */
function alertFor({type, symbol, detail}) {
  switch(type) {
    case 'calendar_unreadable':
      return {
        message: 'Trader: the trading calendar could not be read. No buys; holdings are sold by the earliest time they could be due.',
        extra: HIGH,
      };
    case 'exit_records_unread':
      return {
        message: 'Trader: exit records could not be read (order-plan.json). Until they can, what was bought today is sold today, and '
          + 'the rest keeps a stop 5% under its cost.',
        extra: HIGH,
      };
    case 'no_exit_record':
      return {
        message: `Trader: ${symbol} has no exit record: it is sold the day it was bought, with a stop 5% under its cost.`,
        extra: HIGH,
      };
    case 'dust':
      return {
        message: `Trader: what is left of ${symbol} (${detail.qty} shares) is worth less than Alpaca's smallest order. It stays.`,
        extra: QUIET,
      };
    case 'suspected_split_or_bad_tick':
      return {
        message: `Trader: ${symbol} price ${detail.ref} is far below previous close ${detail.prevClose} (split or bad tick?). `
          + 'Its stop and target are suspended; time exits go on.',
        extra: HIGH,
      };
    default:
      return null;
  }
}

/**
 * @description Text that is the same for every repetition of an event.
 * @param {Object} e Event.
 * @returns {string} text
 */
function eventKey({type, symbol, detail}) {
  const rest = {...detail};
  delete rest.ref;
  return JSON.stringify([type, symbol, rest]);
}

/**
 * @description Forgets alerts about holdings of long ago.
 * @param {string} stateDir State directory.
 */
function pruneHoldingAlerts(stateDir) {
  const file = path.join(stateDir, HOLDING_ALERTS_FILE);
  try {
    const all = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')));
    const kept = all.filter(([, at]) => !(Date.parse(at) < Date.now() - KEEP_MS));
    if(kept.length < all.length) {
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(Object.fromEntries(kept))}\n`);
      fs.renameSync(`${file}.tmp`, file);
    }
  } catch(err) {
    // none yet, or unreadable: then notifyOnce says so
  }
}

/**
 * @description Why an exit fails, for the events that say so.
 * @param {Object} e Event.
 * @returns {string|null} why; null for other events
 */
function failureOf({type, detail, alertKey}) {
  if(!alertKey || (type !== 'exit_blocked' && type !== 'exit_resting')) {
    return null;
  }
  return type === 'exit_resting' ? 'its sell is still open in the last 10 minutes of its last day'
    : `${detail.reason}${detail.isResting ? ', and its sell is open' : ''}`;
}

/**
 * @description Says which holdings are past their deadline: each once a day, all of a call's in one message.
 * @param {Object} run Run state.
 * @param {Object[]} events Events of that type.
 */
function tellOverdue(run, events) {
  const {journal, stateDir, isDry, notify, today = etDate(), summary} = run;
  const name = `alerts-${today}.json`;
  let marks = {};
  try {
    marks = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8')) || {};
  } catch(err) {
    // none yet, or unreadable: said again
  }
  const fresh = events.filter(e => !marks[e.alertKey] && !run.seenEvents.has(e.alertKey));
  if(!fresh.length) {
    return;
  }
  fresh.forEach(e => run.seenEvents.add(e.alertKey));
  const message = `Trader: past the deadline, being sold now: ${fresh.map(e => e.symbol).join(', ')}.`;
  if(isDry) {
    journal.write('alert_dry_run', {key: 'overdue', message});
    return;
  }
  const opts = {title: 'Trader alert', ...HIGH};
  notify(message, opts, {id: `overdue:${summary.runId}:${fresh[0].symbol}`, durable: true});
  fresh.forEach(e => markAlertSent(stateDir, name, e.alertKey, journal));
}

/**
 * @description Journals the events of a call, each once a day, and alerts about those that need it. Called under the account
 *   lock.
 * @param {Object} run Run state {journal, logDir, stateDir, isDry, notify, today, seenEvents, summary, exitFailed (collects the
 *   exits that fail)}.
 * @param {Object[]} events From dayIntents.
 */
function noteEvents(run, events) {
  const {journal, logDir, stateDir, isDry, today = etDate(), seenEvents} = run;
  if(!seenEvents.size) {
    readJournal(today, logDir).filter(r => r.event === 'day_event').forEach(r => seenEvents.add(eventKey(r)));
    seenEvents.add('read');
    if(!isDry) {
      pruneHoldingAlerts(stateDir);
    }
  }
  for(const {type, symbol, detail, alertKey} of events) {
    const key = eventKey({type, symbol, detail});
    if(!seenEvents.has(key)) {
      seenEvents.add(key);
      journal.write('day_event', {type, symbol, detail});
    }
    const why = failureOf({type, detail, alertKey});
    if(why !== null) {
      run.exitFailed(symbol, why);
    }
    const isSplit = type === 'suspected_split_or_bad_tick';
    const said = alertKey || isSplit ? alertFor({type, symbol, detail}) : null;
    if(said) {
      const file = alertKey && !DATE_AT_END.test(alertKey) ? HOLDING_ALERTS_FILE : `alerts-${today}.json`;
      notifyOnce(run, file, alertKey || `split:${symbol}`, said.message, 'Trader alert', said.extra, true);
    }
  }
  tellOverdue(run, events.filter(e => e.type === 'holding_overdue' && e.alertKey));
}

module.exports = {HOLDING_ALERTS_FILE, alertFor, noteEvents};
