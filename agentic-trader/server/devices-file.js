/*
 * The APNs devices file shared with the notify CLI (~/side_projects/notify). This is the only file the app server
 * writes.
 *
 * Shape: {"devices": [{"token": "<hex>", "environment": "sandbox"|"production", "addedAt": "<iso>",
 * "lastOkAt": "<iso>"|null}]}, mode 600, written atomically (temp file in the same directory, fsync, chmod 600,
 * rename). Unknown fields are kept.
 *
 * Locking: notify takes an exclusive advisory fcntl.flock() on the sibling `<devicesFile>.lock` (mode 600), polling a
 * non-blocking attempt for up to 2 s. Node has no flock(2) binding, so the lock is held by /usr/bin/lockf (macOS,
 * BSD flock(2) semantics, the same lock Python's fcntl.flock takes): `lockf -k -s -t 2 <lock> /bin/sh -c ...` starts
 * a child that prints "locked" and then waits for its stdin to close. The read-modify-write happens in this process
 * while the child holds the lock; closing stdin ends the child and releases it. If this process dies, the pipe closes
 * and the lock is released too. Interop with a real Python flock holder is tested in test/server-market.test.js.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');

const LOCKF_PATH = '/usr/bin/lockf';
const LOCK_WAIT_S = 2;
const LOCKF_TIMEOUT_EXIT = 75; // EX_TEMPFAIL: lockf -t expired
const HOLD_SCRIPT = 'echo locked && exec /bin/cat >/dev/null';
const KILL_GRACE_MS = 3000;

/**
 * @description The lock-busy error (the route answers 503 {error: "busy"}).
 * @returns {Error}
 */
function busyError() {
  const err = new Error('devices file is locked by another process');
  err.busy = true;
  return err;
}

/**
 * @description Runs fn() while holding the exclusive flock on `<file>.lock`. The lock file is created with mode 600
 *   if missing (with its directory, mode 700).
 * @param {string} file Devices file path.
 * @param {Function} fn async () => value, called with the lock held.
 * @param {{lockfPath?: string, waitS?: number}} [opts]
 * @returns {Promise<*>} fn's result; rejects with err.busy when the lock is not free within waitS seconds
 */
async function withDevicesLock(file, fn, {lockfPath = LOCKF_PATH, waitS = LOCK_WAIT_S} = {}) {
  const lockPath = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.closeSync(fs.openSync(lockPath, 'a', 0o600)); // create if missing (never truncates); notify uses the same mode
  const args = ['-k', '-s', '-t', String(waitS), lockPath, '/bin/sh', '-c', HOLD_SCRIPT];
  const child = spawn(lockfPath, args, {stdio: ['pipe', 'pipe', 'ignore']});
  const exited = new Promise((resolve) => {
    child.once('exit', code => resolve(code));
    child.once('error', () => resolve(null));
  });
  const killer = setTimeout(() => child.kill('SIGKILL'), (waitS * 1000) + KILL_GRACE_MS);
  try {
    const locked = await new Promise((resolve) => {
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if(out.includes('locked')) {
          resolve(true);
        }
      });
      exited.then(() => resolve(false));
    });
    if(!locked) {
      const code = await exited;
      if(code === LOCKF_TIMEOUT_EXIT || code === null) {
        throw busyError();
      }
      throw new Error(`lockf exited with ${code}`);
    }
    clearTimeout(killer);
    return await fn();
  } finally {
    clearTimeout(killer);
    child.stdin.end();
    await exited;
  }
}

/**
 * @description Writes JSON atomically with mode 600.
 * @param {string} file
 * @param {Object} data
 */
function writePrivateJson(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch(err) {
    fs.rmSync(tmp, {force: true});
    throw err;
  }
}

/**
 * @description Reads the devices file; a missing file is an empty list. Anything unreadable throws (never clobbered).
 * @param {string} file
 * @returns {Object} {devices: [...], ...other top-level fields}
 */
function readDevicesFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return {devices: []};
    }
    throw err;
  }
  const data = JSON.parse(text);
  if(!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.devices)) {
    throw new Error('devices file has no "devices" list');
  }
  return data;
}

/**
 * @description UTC time without milliseconds, as notify writes it.
 * @param {Date} d
 * @returns {string}
 */
const isoSeconds = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * @description Upserts a device by token under the lock. A new token is appended with addedAt now and lastOkAt null;
 *   a known token keeps addedAt, and an environment change resets lastOkAt to null. Nothing is written when nothing
 *   changes.
 * @param {string} file Devices file.
 * @param {{token: string, environment: string}} device Token is lower-case hex.
 * @param {{now?: Function, lockfPath?: string, waitS?: number}} [opts]
 * @returns {Promise<{changed: boolean}>}
 */
async function upsertDevice(file, {token, environment}, {now = () => new Date(), ...lockOpts} = {}) {
  return withDevicesLock(file, async () => {
    const data = readDevicesFile(file);
    const existing = data.devices.find(d => d && typeof d === 'object' && String(d.token).toLowerCase() === token);
    if(existing) {
      if(existing.environment === environment) {
        return {changed: false};
      }
      existing.environment = environment;
      existing.lastOkAt = null;
    } else {
      data.devices.push({token, environment, addedAt: isoSeconds(now()), lastOkAt: null});
    }
    writePrivateJson(file, data);
    return {changed: true};
  }, lockOpts);
}

/**
 * @description The devices file notify uses: APNS_DEVICES_FILE from the notify config (only that line is read; the
 *   rest of the file, which holds other settings, is ignored), else ~/.config/notify/apns-devices.json.
 * @param {{configPath?: string, home?: string}} [opts]
 * @returns {string}
 */
function devicesFileFromNotifyConfig({home = os.homedir(), configPath} = {}) {
  const fallback = path.join(home, '.config', 'notify', 'apns-devices.json');
  const cfg = configPath || process.env.NOTIFY_CONFIG || path.join(home, '.config', 'notify', 'config');
  let text;
  try {
    text = fs.readFileSync(cfg, 'utf8');
  } catch(err) {
    return fallback;
  }
  let value = '';
  for(const line of text.split('\n')) {
    const m = /^\s*APNS_DEVICES_FILE\s*=(.*)$/.exec(line);
    if(m) {
      value = m[1].trim();
      if(value.length >= 2 && value[0] === value[value.length - 1] && /^["']$/.test(value[0])) {
        value = value.slice(1, -1);
      }
    }
  }
  if(!value.trim()) {
    return fallback;
  }
  value = value.trim();
  return value === '~' || value.startsWith('~/') ? path.join(home, value.slice(1)) : value;
}

module.exports = {withDevicesLock, upsertDevice, readDevicesFile, devicesFileFromNotifyConfig, LOCK_WAIT_S, LOCKF_PATH};
