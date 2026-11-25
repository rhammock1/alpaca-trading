/*
 * Holds alerts back while the account lock is held. The notify CLI runs synchronously and may take a minute when it
 * hangs, so a few hung alerts inside the lock would use up the watchdog's time (and the other agent's wait) and stop
 * the exits that follow them. Alerts are sent, in order, as soon as the lock is free.
 *
 * Durable alerts are also written to the pending file (pending-alerts.js) first, so nothing that ends this process in
 * between can lose them: the next run sends what is left, several in one message. An alert is marked as sent only once it
 * is; one that is given up never is, so a condition that lasts raises it again.
 */

const {redact, redactClip} = require('./journal');
const {markDelivered, NO_NOTIFY} = require('./notify');
const {pidAlive} = require('./lock');
const {addPending, donePending, failPending, readOver, readPending, clearIfEmpty} = require('./pending-alerts');
const {ET_TZ} = require('./time');

// The notify CLI is probed (5 s at most) and run, the run bounded by these: an urgent flush comes before the watchdog's
// hard exit; a drain before the exits of a run, but outside the lock, and it stops at the first send that fails.
const URGENT_TIMEOUT_MS = 4000;
const DRAIN_TIMEOUT_MS = 15000;
// After this long a live process that still has not sent its alert is not going to.
const OWNER_GRACE_MS = 10 * 60e3;

// What several alerts in one message may take: all, and each when they do not fit (below notify.js MAX_MESSAGE, with room for
// the agent's name).
const MAX_JOINED = 900;
const MAX_PART = 200;
const STAMP_FORMAT = {timeZone: ET_TZ, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};
const STAMP = new Intl.DateTimeFormat('en-US', STAMP_FORMAT);
const HIGH_PRIORITY = 'high';

// Pending ids that a queue of this process still holds.
const inFlight = new Set();

/**
 * @description Pending alerts as the messages that tell them: one as it is, several together, each text once.
 * @param {Object[]} alerts Pending alerts, oldest first.
 * @returns {Object[]} {items, message, opts}
 */
function joined(alerts) {
  const byText = new Map();
  alerts.forEach(a => byText.set(a.message, [...byText.get(a.message) || [], a]));
  if(byText.size < 2) {
    return alerts.length ? [{items: alerts, message: alerts[0].message, opts: alerts[0].opts}] : [];
  }
  const partOf = ([message, [{at}]]) => {
    const when = Number.isNaN(Date.parse(at)) ? '' : `${STAMP.format(new Date(at)).replace(',', '')} ET: `;
    return `${when}${redactClip(message.replace(/^((Day|Swing) trader|Trader): /, ''), MAX_PART)}`;
  };
  const groups = [];
  for(const entry of byText) {
    const part = partOf(entry);
    const last = groups[groups.length - 1];
    if(last && [...last.parts, part].join('; ').length <= MAX_JOINED) {
      last.parts.push(part);
      last.items.push(...entry[1]);
    } else {
      groups.push({parts: [part], items: [...entry[1]]});
    }
  }
  return groups.map(({parts, items}) => {
    const isHigh = items.some(i => i.opts && i.opts.priority === HIGH_PRIORITY);
    const n = parts.length;
    return {
      items,
      message: `Trader: ${n} alert${n === 1 ? '' : 's'} that could not be sent before. ${parts.join('; ')}`,
      opts: {title: 'Trader alert', thread: 'ops', ...isHigh ? {priority: HIGH_PRIORITY} : {}},
    };
  });
}

/**
 * @description Creates a queue around a sender.
 * @param {Function} send (message, opts) => notify result. Redacts. May throw.
 * @param {Object} journal Journal.
 * @param {Object} [o] Options.
 * @param {string} [o.stateDir] State directory; without it alerts are not durable.
 * @param {boolean} [o.isDry] Dry run: writes and drains no pending alerts.
 * @returns {{notify: Function, hold: Function, release: Function, pending: Function, flushUrgent: Function,
 *   drain: Function}} queue. notify(message, opts, meta) sends at once (its result is returned) or, between hold() and
 *   release(), queues and returns {deferred: true}. meta: {id, durable, mark: {file, key}}.
 */
function createAlertQueue(send, journal, {stateDir = null, isDry = false} = {}) {
  const canPersist = stateDir !== null && !isDry;
  let held = false;
  let queue = [];
  // Ids this run's drain tried to send: a hung or failing phone is not tried twice for one alert in one run.
  const tried = new Set();

  /**
   * @description Runs a pending-file or mark write; a failure is journaled, and never stops the alert or the run.
   * @param {Function} fn Write.
   * @returns {void}
   */
  const tryWrite = (fn) => {
    try {
      fn();
    } catch(err) {
      journal.write('alert_state_write_failed', {file: 'pending-alerts.jsonl', error: redactClip(err.message, 200)});
    }
  };

  /**
   * @description Takes the alerts that are given up out of the file, and journals each.
   */
  const settle = () => tryWrite(() => readOver(stateDir).forEach(({id, message, failures, reason}) => {
    const text = redactClip(message, 200);
    journal.write('alert_given_up', {id, failures, message: text, reason: `${reason}: ${text}`});
    donePending(stateDir, id);
  }));

  /**
   * @description Sends one message and records the outcome for the alerts it tells. Never throws. A send that timed out may have
   *   been delivered: it is recorded as sent, except that for a durable alert it is a failure (a duplicate is better than a
   *   loss), as is one that ran out of the little time it was given. A muted sender (--no-notify) is no attempt: nothing is
   *   recorded, a durable alert stays pending.
   * @param {{items: Object[], message: string, opts: Object}} what items: {id, durable, mark}, all durable when there are
   *   several.
   * @param {Object} [extra] Extra send options.
   * @returns {string} 'sent', 'timedOut', 'failed', 'cut' or 'muted'
   */
  const deliver = ({items, message, opts}, extra = {}) => {
    const [{durable}] = items;
    let res;
    let error = null;
    try {
      res = send(message, {...opts, ...extra});
      if(res && res.sent === false) {
        error = res.reason || 'not sent';
      }
    } catch(err) {
      error = err.message;
    }
    items.forEach(i => inFlight.delete(i.id));
    const timedOut = !!res && res.timedOut === true;
    const isMuted = error === NO_NOTIFY.reason;
    if(isMuted && !timedOut) {
      return 'muted';
    }
    const isSent = error === null || (timedOut && !durable && !isMuted);
    if(res && res.flagsUnsupported) {
      journal.write('notify_flags_unsupported', {title: opts && opts.title});
    }
    if(error !== null && !isMuted && (durable || !res || timedOut)) {
      journal.write('notify_failed', {title: opts && opts.title, error: redactClip(error, 200)});
    }
    if(durable) {
      const record = id => (isSent ? donePending(stateDir, id) : failPending(stateDir, id, {isLate: timedOut}));
      items.forEach(i => tryWrite(() => record(i.id)));
      settle();
    }
    if(isSent && stateDir !== null && !isDry) {
      items.filter(i => i.mark).forEach(i => tryWrite(() => markDelivered(stateDir, i.mark, journal)));
    }
    if(error === null) {
      return 'sent';
    }
    if(isMuted) {
      return 'cut';
    }
    return timedOut ? 'timedOut' : 'failed';
  };
  const one = item => ({items: [item], message: item.message, opts: item.opts});

  /**
   * @description Whether an alert may have arrived a short time ago, so that it is not sent again yet.
   * @param {Object} item {id, durable}.
   * @returns {boolean} whether it may have
   */
  const isResting = ({id, durable}) => durable && readPending(stateDir).some(p => p.id === id && p.isResting);

  return {
    pending: () => queue.map(({message, opts}) => ({message, opts})),
    hold: () => {
      held = true;
      if(canPersist) {
        settle();
        tryWrite(() => clearIfEmpty(stateDir));
      }
    },
    notify: (message, opts, meta = {}) => {
      const {id, mark = null} = meta;
      const durable = canPersist && meta.durable === true && typeof id === 'string';
      if(id !== undefined && queue.some(q => q.id === id)) {
        return {deferred: true};
      }
      // A NUL cannot be passed to a program.
      const item = {message: redact(String(message)).replaceAll('\u0000', ''), opts, id, durable, mark};
      if(durable) {
        inFlight.add(id);
        settle();
        tryWrite(() => {
          // What the drain tried is still pending, or it was sent: raised again, it would go out twice.
          if(!tried.has(id) && !readPending(stateDir).some(p => p.id === id)) {
            addPending(stateDir, item);
          }
        });
      }
      if(held) {
        queue.push(item);
        return {deferred: true};
      }
      if(!durable) {
        return send(message, opts);
      }
      if(isResting(item)) {
        inFlight.delete(id);
        return {sent: false, reason: 'it may have arrived'};
      }
      return {sent: deliver(one(item)) === 'sent'};
    },
    release: () => {
      held = false;
      const toSend = queue;
      queue = [];
      const isLeft = item => item.durable && (tried.has(item.id) || isResting(item));
      toSend.forEach(item => (isLeft(item) ? inFlight.delete(item.id) : deliver(one(item))));
    },
    /**
     * @description Sends what is queued, each send bounded, when this process is about to be ended. What does not get out
     *   stays pending.
     * @param {Object} first An alert to send before them.
     */
    flushUrgent: (first) => {
      const toSend = [first, ...queue];
      queue = [];
      toSend.forEach(item => deliver(one(item), {timeoutMs: URGENT_TIMEOUT_MS}));
    },
    /**
     * @description Sends what an earlier run could not. Call it when a run starts: each send is bounded, and the first
     *   one that does not get through ends it, so it cannot hold up the exits. What it tried is not sent again by this
     *   queue's release. Skips alerts a live process is about to send itself, and those that may have arrived a short time ago.
     * @param {{isLast?: boolean}} [o] isLast: no run comes after this one today, so those are sent, too.
     */
    drain: ({isLast = false} = {}) => {
      if(!canPersist) {
        return;
      }
      settle();
      const mine = p => p.pid === process.pid;
      const young = p => Date.now() - Date.parse(p.at) < OWNER_GRACE_MS;
      const owned = p => (mine(p) ? inFlight.has(p.id) : pidAlive(p.pid) && young(p));
      const due = readPending(stateDir).filter(p => !owned(p) && (isLast || !p.isResting));
      for(const group of joined(due.map(p => ({...p, durable: true})))) {
        const outcome = deliver(group, {timeoutMs: DRAIN_TIMEOUT_MS});
        if(outcome !== 'muted') {
          group.items.forEach(i => tried.add(i.id));
        }
        if(outcome !== 'sent') {
          break;
        }
      }
    },
  };
}

module.exports = {createAlertQueue};
