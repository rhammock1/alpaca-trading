/*
 * Exclusive cycle lock. Prevents two overlapping cycles (e.g. a slow launchd run and a manual run) from
 * gating against the same cash/shares or racing the spend cap.
 *
 * Rules:
 *  - The lock is created with O_EXCL ('wx') and holds {pid, startedAt, token} and, when given, {label}.
 *  - A lock whose recorded pid is ALIVE is never broken, however old it is. (A hung or pid-reused holder
 *    therefore blocks cycles until a human removes the file; the cycle itself also has a deadline after
 *    which it submits nothing, see cycle.js CYCLE_DEADLINE_MS.)
 *  - A lock whose pid is dead is stale. A lock with no readable pid is stale only if its mtime is older
 *    than STALE_MS (protects a lock that was just created and not yet written).
 *  - Breaking is serialised by a second O_EXCL lock (<lock>.break). While holding it, the breaker re-stats
 *    the lock and unlinks it only if it is still the same file (dev+inode) with the same content it judged
 *    stale. Then it removes the breaker lock and retries acquisition.
 *  - A breaker lock older than BREAKER_STALE_MS is left over from a crash mid-break (breaking takes
 *    microseconds) and is removed; acquisition then retries (still bounded by MAX_ATTEMPTS).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STALE_MS = 15 * 60 * 1000;
const BREAKER_STALE_MS = 60 * 1000;
const MAX_ATTEMPTS = 3;

/**
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if(!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch(err) {
    return err.code === 'EPERM';
  }
}

/**
 * @description Reads the lock file's identity and content, or null if it does not exist.
 * @param {string} lockPath
 * @returns {{dev: number, ino: number, mtimeMs: number, raw: string, holder: Object|null}|null}
 */
function inspect(lockPath) {
  let st;
  let raw;
  try {
    st = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch(err) {
    holder = null;
  }
  return {dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, raw, holder};
}

/**
 * @description Decides whether an inspected lock may be broken.
 * @param {Object} seen - from inspect()
 * @param {number} now
 * @returns {boolean}
 */
function isStale(seen, now) {
  const pid = seen.holder && seen.holder.pid;
  if(Number.isInteger(pid) && pid > 0) {
    return !pidAlive(pid); // live pid: never stale, regardless of age
  }
  return now - seen.mtimeMs > STALE_MS;
}

/**
 * @description Breaks `seen` under the breaker lock if it is unchanged. Returns true if it was removed.
 * @param {string} lockPath
 * @param {Object} seen
 * @param {number} now
 * @returns {boolean}
 */
function breakStale(lockPath, seen, now) {
  const breakPath = `${lockPath}.break`;
  let fd;
  try {
    fd = fs.openSync(breakPath, 'wx');
  } catch(err) {
    if(err.code !== 'EEXIST') {
      throw err;
    }
    try {
      if(now - fs.statSync(breakPath).mtimeMs > BREAKER_STALE_MS) {
        fs.unlinkSync(breakPath);
      }
    } catch(e) {
      // gone already
    }
    return false;
  }
  try {
    fs.writeSync(fd, JSON.stringify({pid: process.pid, at: new Date(now).toISOString()}));
    fs.closeSync(fd);
    const again = inspect(lockPath);
    if(again && again.dev === seen.dev && again.ino === seen.ino && again.raw === seen.raw && isStale(again, now)) {
      try {
        fs.unlinkSync(lockPath);
      } catch(err) {
        if(err.code === 'ENOENT') {
          return false; // already gone: not broken by us
        }
        throw err;
      }
      return true;
    }
    return false;
  } finally {
    try {
      fs.unlinkSync(breakPath);
    } catch(e) {
      // ignore
    }
  }
}

/**
 * @description Tries to take the lock.
 * @param {string} lockPath
 * @param {Object} [opts]
 * @param {number} [opts.now]
 * @param {string} [opts.label] Who holds it, for people and messages.
 * @returns {{acquired: boolean, release?: Function, holder?: Object, staleRemoved?: Object}}
 */
function acquireLock(lockPath, {now = Date.now(), label} = {}) {
  fs.mkdirSync(path.dirname(lockPath), {recursive: true});
  let staleRemoved = null;
  let lastHolder = null;
  for(let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const info = {
        pid: process.pid,
        startedAt: new Date(now).toISOString(),
        token: crypto.randomBytes(8).toString('hex'),
        ...label ? {label: String(label)} : {},
      };
      fs.writeSync(fd, JSON.stringify(info));
      fs.closeSync(fd);
      const mine = JSON.stringify(info);
      let released = false;
      const release = () => {
        if(released) {
          return;
        }
        released = true;
        try {
          if(fs.readFileSync(lockPath, 'utf8') === mine) {
            fs.unlinkSync(lockPath);
          }
        } catch(err) {
          // already gone
        }
      };
      return {acquired: true, release, staleRemoved};
    } catch(err) {
      if(err.code !== 'EEXIST') {
        throw err;
      }
    }
    const seen = inspect(lockPath);
    if(!seen) {
      continue; // released between our open and inspect: retry
    }
    lastHolder = seen.holder;
    if(!isStale(seen, now)) {
      return {acquired: false, holder: seen.holder};
    }
    if(breakStale(lockPath, seen, now)) {
      staleRemoved = seen.holder || {unreadable: true};
    } else if(fs.existsSync(`${lockPath}.break`)) {
      return {acquired: false, holder: seen.holder}; // someone else is breaking it
    }
  }
  return {acquired: false, holder: lastHolder};
}

module.exports = {acquireLock, pidAlive, STALE_MS, BREAKER_STALE_MS};
