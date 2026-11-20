/*
 * Phone notification via the shared `notify` CLI, if present. Missing CLI => skipped, never an error.
 * Every message is redacted in full (journal redact()) BEFORE it is cut to MAX_MESSAGE characters.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');
const {redact, redactClip} = require('./journal');
const {etDate} = require('./time');

const DEFAULT_PATHS = [
  '/Users/smokeybear/side_projects/notify/bin/notify',
  '/Users/smokeybear/side_projects/notify/notify',
];
const MAX_MESSAGE = 1000;

/**
 * @description Sends a message if an executable notify CLI exists. The message is redacted, then shortened.
 * @param {string} message
 * @param {Object} [opts]
 * @param {string} [opts.title]
 * @param {string[]} [opts.paths]
 * @returns {{sent: boolean, path?: string, reason?: string}}
 */
function sendNotification(message, {title = 'Agentic trader', paths = DEFAULT_PATHS} = {}) {
  const bin = (paths || DEFAULT_PATHS).find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch(err) {
      return false;
    }
  });
  if(!bin) {
    return {sent: false, reason: 'notify CLI not found; skipped'};
  }
  const text = redactClip(message, MAX_MESSAGE);
  try {
    execFileSync(bin, ['--title', redact(String(title)), '--', text], {stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000});
    return {sent: true, path: bin};
  } catch(err) {
    return {sent: false, path: bin, reason: `notify failed: ${redactClip(err.message, 200)}`};
  }
}

/**
 * @description Reads a JSON object state file. Missing -> {}; unreadable or not an object -> throws.
 * @param {string} file Path.
 * @returns {Object} value
 */
function readAlertState(file) {
  if(!fs.existsSync(file)) {
    return {};
  }
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  if(!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`${path.basename(file)} is not an object`);
  }
  return v;
}

/**
 * @description Notifies once per key per state file (callers name the file per ET date, e.g. alerts-<date>.json).
 *   The message is redacted. Dry runs journal alert_dry_run instead of sending. An unreadable state file is
 *   journaled and treated as empty (the alert is sent, at worst twice); a failed state write is journaled.
 * @param {Object} ctx {stateDir, journal, isDry, notify}.
 * @param {string} fileName State file name.
 * @param {string} key Dedupe key.
 * @param {string} message Message.
 * @param {string} title Title.
 * @returns {boolean} whether the alert was sent now
 */
function notifyOnce({stateDir, journal, isDry, notify}, fileName, key, message, title) {
  const text = redact(String(message));
  if(isDry) {
    journal.write('alert_dry_run', {key, message: text});
    return false;
  }
  const file = path.join(stateDir, fileName);
  let state;
  try {
    state = readAlertState(file);
  } catch(err) {
    journal.write('alert_state_unreadable', {file: fileName, error: err.message});
    state = {};
  }
  if(state[key]) {
    return false;
  }
  try {
    notify(text, {title});
  } catch(err) {
    journal.write('notify_failed', {key, error: redactClip(err.message, 200)});
  }
  try {
    fs.mkdirSync(stateDir, {recursive: true});
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({...state, [key]: new Date().toISOString()})}\n`);
    fs.renameSync(tmp, file);
  } catch(err) {
    journal.write('alert_state_write_failed', {file: fileName, error: err.message});
  }
  return true;
}

/**
 * @description Once-per-ET-day alert (alerts-<date>.json in the state dir, shared by monitor, review and ledger) for a
 *   run that stopped trading or a failure that needs a person. Redacted; dry runs journal alert_dry_run instead.
 * @param {Object} ctx {stateDir, journal, isDry, notify, today?, now?}.
 * @param {string} key Dedupe key.
 * @param {string} message Message.
 * @returns {boolean} whether the alert was sent now
 */
function alertDaily(ctx, key, message) {
  const today = ctx.today || etDate(ctx.now ? ctx.now() : new Date());
  return notifyOnce(ctx, `alerts-${today}.json`, key, message, 'Trader alert');
}

module.exports = {sendNotification, notifyOnce, alertDaily, MAX_MESSAGE};
