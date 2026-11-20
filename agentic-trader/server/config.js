/*
 * App-server settings and secrets.
 *
 * - bindAddress / port come from the `server` block of the gitignored agentic-trader/config.json (owner-set
 *   WireGuard IP). config.example.json carries placeholders only.
 * - The bearer token comes from the login Keychain (service "trader-app-token"). It is never placed in process.env
 *   and is registered for redaction so it can never be journaled or sent back in a response.
 */

const fs = require('fs');
const {execFileSync} = require('child_process');
const {AGENT_CONFIG_PATH} = require('../src/paths');
const {registerSecret} = require('../src/journal');

const TOKEN_KEYCHAIN_SERVICE = 'trader-app-token';
const DEFAULT_PORT = 8787;
const MIN_TOKEN_LENGTH = 32;

/**
 * @description Reads the `server` block from config.json.
 * @param {Object} [opts]
 * @param {string} [opts.configPath] config.json location (tests).
 * @returns {{bindAddress: (string|null), port: number}}
 */
function loadServerConfig({configPath = AGENT_CONFIG_PATH} = {}) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const server = (cfg && cfg.server) || {};
  const port = server.port === undefined ? DEFAULT_PORT : server.port;
  if(!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`server.port in config.json must be an integer 1-65535 (got ${JSON.stringify(server.port)})`);
  }
  return {bindAddress: typeof server.bindAddress === 'string' ? server.bindAddress : null, port};
}

/**
 * @description Reads the app bearer token from the login Keychain. Returns null if absent or too short.
 * @param {Object} [opts] Injection points for tests.
 * @param {Function} [opts.execFileSyncImpl]
 * @param {string} [opts.platform]
 * @returns {string|null}
 */
function loadServerToken({execFileSyncImpl = execFileSync, platform = process.platform} = {}) {
  if(platform !== 'darwin') {
    return null;
  }
  try {
    const out = execFileSyncImpl('/usr/bin/security', ['find-generic-password', '-s', TOKEN_KEYCHAIN_SERVICE, '-w'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).toString().trim();
    if(out.length < MIN_TOKEN_LENGTH) {
      return null;
    }
    registerSecret(out);
    return out;
  } catch(err) {
    return null;
  }
}

module.exports = {loadServerConfig, loadServerToken, TOKEN_KEYCHAIN_SERVICE, DEFAULT_PORT, MIN_TOKEN_LENGTH};
