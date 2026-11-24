/*
 * Holds alerts back while the account lock is held. The notify CLI runs synchronously and may take a minute when it
 * hangs, so a few hung alerts inside the lock would use up the watchdog's time (and the other agent's wait) and stop
 * the exits that follow them. Alerts are sent, in order, as soon as the lock is free.
 */

const {redactClip} = require('./journal');

/**
 * @description Creates a queue around a sender.
 * @param {Function} send (message, opts) => notify result. Redacts. May throw.
 * @param {Object} journal Journal.
 * @returns {{notify: Function, send: Function, hold: Function, release: Function, pending: Function}} queue. `notify`
 *   sends at once (its result is returned) or, between hold() and release(), queues (returns undefined).
 */
function createAlertQueue(send, journal) {
  let held = false;
  let queue = [];
  return {
    send,
    notify: (message, opts) => {
      if(!held) {
        return send(message, opts);
      }
      queue.push({message, opts});
      return undefined;
    },
    hold: () => {
      held = true;
    },
    pending: () => [...queue],
    release: () => {
      held = false;
      const toSend = queue;
      queue = [];
      for(const {message, opts} of toSend) {
        try {
          const res = send(message, opts);
          if(res && res.flagsUnsupported) {
            journal.write('notify_flags_unsupported', {title: opts && opts.title});
          }
        } catch(err) {
          journal.write('notify_failed', {title: opts && opts.title, error: redactClip(err.message, 200)});
        }
      }
    },
  };
}

module.exports = {createAlertQueue};
