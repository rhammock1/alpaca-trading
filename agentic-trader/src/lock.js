/*
 * Exclusive cycle lock. Prevents two overlapping cycles (e.g. a slow launchd run and a manual run) from
 * gating against the same cash/shares or racing the spend cap.
 *
 * Rules:
 *  - The lock is created with O_EXCL ('wx') and holds {pid, startedAt, token} and, when given, {label}.
 *  - A lock whose recorded pid is ALIVE is never broken, however old it is. (A hung holder therefore blocks cycles until a
 *    human removes the file; the cycle itself also has a deadline after which it submits nothing, see cycle.js
 *    CYCLE_DEADLINE_MS.) Unless that process cannot be the holder: it started after the lock was taken, so the pid was
 *    reused. That counts only when it is beyond doubt: the lock is older than REUSE_MIN_AGE_MS, the system says when the
 *    process started (readProcessStart), and that was more than REUSE_MARGIN_MS after the lock's startedAt. Anything
 *    unknown or unreadable means live.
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
const {execFileSync} = require('child_process');

const STALE_MS = 15 * 60 * 1000;
const BREAKER_STALE_MS = 60 * 1000;
const MAX_ATTEMPTS = 3;
// Longer than any holder of the account lock lives (the watchdog ends it), and more than a clock is ever set by.
const REUSE_MIN_AGE_MS = 5 * 60 * 1000;
const REUSE_MARGIN_MS = 60 * 1000;
const PS_TIMEOUT_MS = 2000;
// A run that waits for a lock looks at it twice a second.
const START_CACHE_MS = 30 * 1000;
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
const DAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const LSTART_RE = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) {1,2}(\d{1,2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) (\d{4})\s*$/;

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
 * @description Parses the start time that `ps -o lstart=` prints in the C locale and UTC.
 * @param {*} text Output.
 * @returns {Date|null} null when it is anything but one such time
 */
function parseProcessStart(text) {
  const m = typeof text === 'string' ? LSTART_RE.exec(text) : null;
  if(!m) {
    return null;
  }
  const [, weekday, monthName, day, ...rest] = m;
  const month = MONTHS.indexOf(monthName);
  const [hours, minutes, seconds, year] = rest.map(Number);
  const at = new Date(Date.UTC(year, month, Number(day), hours, minutes, seconds));
  // Dates that do not exist roll over, and the weekday must be that of the date.
  const isDate = month >= 0 && at.getUTCMonth() === month && at.getUTCDate() === Number(day);
  return isDate && DAYS[at.getUTCDay()] === weekday ? at : null;
}

/**
 * @description When a process started, as the system says. Never throws.
 * @param {number} pid Process id.
 * @param {Object} [opts] Options.
 * @param {Function} [opts.run] Runs a program (tests): execFileSync's signature.
 * @returns {Date|null} null when it cannot be told
 */
function readProcessStart(pid, {run = execFileSync} = {}) {
  if(!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const env = {LC_ALL: 'C', TZ: 'UTC0'};
    const stdio = ['ignore', 'pipe', 'ignore'];
    const opts = {encoding: 'utf8', timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL', env, stdio};
    return parseProcessStart(run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], opts));
  } catch(err) {
    return null;
  }
}

const startCache = new Map(); // pid -> {at, started}

/**
 * @description readProcessStart, asked at most once in START_CACHE_MS per pid.
 * @param {number} pid Process id.
 * @param {Object} [opts] {run, now (ms)}; tests only.
 * @returns {Date|null} null when it cannot be told
 */
function cachedProcessStart(pid, {run = execFileSync, now = Date.now()} = {}) {
  const known = startCache.get(pid);
  if(known && now >= known.at && now - known.at < START_CACHE_MS) {
    return known.started;
  }
  const started = readProcessStart(pid, {run});
  startCache.set(pid, {at: now, started});
  return started;
}

/**
 * @description When the process that has a lock's pid now started, if that shows that it is not the one that took the lock
 *   (see the top of this file).
 * @param {Object} holder Lock contents, with a live pid.
 * @param {number} now ms.
 * @param {Function} processStartedAt (pid) => Date or null.
 * @returns {string|null} ISO time; null: it may be the holder
 */
function reusedSince(holder, now, processStartedAt) {
  const takenAt = Date.parse(holder.startedAt);
  if(!(now - takenAt >= REUSE_MIN_AGE_MS)) {
    return null;
  }
  let startedMs;
  try {
    const started = processStartedAt(holder.pid);
    startedMs = started instanceof Date ? started.getTime() : NaN;
  } catch(err) {
    return null;
  }
  const isReused = startedMs > takenAt + REUSE_MARGIN_MS && startedMs <= now + REUSE_MARGIN_MS;
  return isReused ? new Date(startedMs).toISOString() : null;
}

/**
 * @description Decides whether an inspected lock may be broken.
 * @param {Object} seen - from inspect()
 * @param {number} now
 * @param {Function} processStartedAt (pid) => Date or null.
 * @returns {{isStale: boolean, pidReused?: string}} pidReused: when the process that has its pid now started
 */
function judge(seen, now, processStartedAt) {
  const pid = seen.holder && seen.holder.pid;
  if(Number.isInteger(pid) && pid > 0) {
    if(!pidAlive(pid)) {
      return {isStale: true};
    }
    const pidReused = reusedSince(seen.holder, now, processStartedAt);
    return pidReused === null ? {isStale: false} : {isStale: true, pidReused};
  }
  return {isStale: now - seen.mtimeMs > STALE_MS};
}

/**
 * @description Breaks `seen` under the breaker lock if it is unchanged. Returns true if it was removed.
 * @param {string} lockPath
 * @param {Object} seen
 * @param {number} now
 * @param {Function} processStartedAt (pid) => Date or null.
 * @returns {boolean}
 */
function breakStale(lockPath, seen, now, processStartedAt) {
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
    const isSame = again && again.dev === seen.dev && again.ino === seen.ino && again.raw === seen.raw;
    if(isSame && judge(again, now, processStartedAt).isStale) {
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
 * @param {Function} [opts.processStartedAt] (pid) => Date or null; tests only.
 * @returns {{acquired: boolean, release?: Function, holder?: Object, staleRemoved?: Object}} staleRemoved: the lock that was
 *   broken, with pidReused (ISO time) when its pid is another process's now
 */
function acquireLock(lockPath, {now = Date.now(), label, processStartedAt = cachedProcessStart} = {}) {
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
    const {isStale, pidReused} = judge(seen, now, processStartedAt);
    if(!isStale) {
      return {acquired: false, holder: seen.holder};
    }
    if(breakStale(lockPath, seen, now, processStartedAt)) {
      staleRemoved = seen.holder ? {...seen.holder, ...pidReused ? {pidReused} : {}} : {unreadable: true};
    } else if(fs.existsSync(`${lockPath}.break`)) {
      return {acquired: false, holder: seen.holder}; // someone else is breaking it
    }
  }
  return {acquired: false, holder: lastHolder};
}

module.exports = {
  acquireLock,
  pidAlive,
  parseProcessStart,
  readProcessStart,
  cachedProcessStart,
  STALE_MS,
  BREAKER_STALE_MS,
};
