/*
 * review.lock: one planning call (weekly review, manual review, check-in) at a time per agent. It is in the agent's own
 * state directory and is held from before the call until its result is saved, so it also keeps the agent's monthly
 * Claude cap (checked before, recorded after each call) and its check-in state to one writer.
 *
 * Same rules as every lock (lock.js): a live process's lock is never broken. Nobody ever waits for it, so it cannot
 * deadlock with the account lock: the monitor tries it while holding that lock, a review before taking it.
 */

const path = require('path');
const {acquireLock} = require('./lock');

const REVIEW_LOCK_FILE = 'review.lock';

/**
 * @description Tries to take an agent's review.lock.
 * @param {string} stateDir The agent's state directory.
 * @param {string} label Who is taking it.
 * @param {Object} [journal] Receives stale_lock_removed when a dead process's lock was cleared.
 * @returns {{acquired: boolean, release?: Function, holder?: Object}} lock (see acquireLock)
 */
function acquireReviewLock(stateDir, label, journal = null) {
  const lock = acquireLock(path.join(stateDir, REVIEW_LOCK_FILE), {label});
  if(lock.staleRemoved && journal) {
    journal.write('stale_lock_removed', {holder: lock.staleRemoved, lock: REVIEW_LOCK_FILE});
  }
  return lock;
}

module.exports = {acquireReviewLock, REVIEW_LOCK_FILE};
