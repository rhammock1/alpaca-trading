/*
 * Phone notification via the shared `notify` CLI, if present. Missing CLI => skipped, never an error.
 */

const fs = require('fs');
const {execFileSync} = require('child_process');

const DEFAULT_PATHS = [
  '/Users/smokeybear/side_projects/notify/bin/notify',
  '/Users/smokeybear/side_projects/notify/notify',
];

/**
 * @description Sends a message if an executable notify CLI exists.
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
  try {
    execFileSync(bin, ['--title', title, '--', message], {stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000});
    return {sent: true, path: bin};
  } catch(err) {
    return {sent: false, path: bin, reason: `notify failed: ${String(err.message).slice(0, 200)}`};
  }
}

module.exports = {sendNotification};
