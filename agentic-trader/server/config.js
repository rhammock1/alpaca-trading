/*
 * App-server settings and secrets.
 *
 * - The bind address(es), host names and port come from the `server` block of the gitignored agentic-trader/config.json
 *   (owner-set): `bindAddress` (one IP, the original form) or `bindAddresses` (several, e.g. the WireGuard IP and the
 *   home-LAN IP), `hostNames` (DNS names also allowed as Host, e.g. trader.home.arpa) and `port`. Only the shapes are
 *   checked here; server/index.js and server/app.js validate the values. config.example.json carries placeholders only.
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
 * @returns {{bindAddress: (string|null), bindAddresses: Array<*>, hostNames: Array<*>, port: number}} bindAddress is the
 *   first of bindAddresses (or null), kept for older callers.
 */
function loadServerConfig({configPath = AGENT_CONFIG_PATH} = {}) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const server = (cfg && cfg.server) || {};
  const port = server.port === undefined ? DEFAULT_PORT : server.port;
  if(!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`server.port in config.json must be an integer 1-65535 (got ${JSON.stringify(server.port)})`);
  }
  if(server.bindAddress !== undefined && server.bindAddresses !== undefined) {
    throw new Error('config.json server block: set server.bindAddresses or server.bindAddress, not both');
  }
  let bindAddresses = [];
  if(server.bindAddresses !== undefined) {
    if(!Array.isArray(server.bindAddresses)) {
      throw new Error('server.bindAddresses in config.json must be an array of IP addresses');
    }
    bindAddresses = server.bindAddresses.slice();
  } else if(typeof server.bindAddress === 'string') {
    bindAddresses = [server.bindAddress];
  }
  const hostNames = server.hostNames === undefined ? [] : server.hostNames;
  if(!Array.isArray(hostNames)) {
    throw new Error('server.hostNames in config.json must be an array of DNS names');
  }
  const bindAddress = bindAddresses.length ? bindAddresses[0] : null;
  return {bindAddress, bindAddresses, hostNames: hostNames.slice(), port};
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
