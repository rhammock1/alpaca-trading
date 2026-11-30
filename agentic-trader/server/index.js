/*
 * App-server entry point (read-only, PAPER only). Started by `node agentic-trader/cli.js serve`.
 *
 * - Binds only to server.bindAddress from config.json (the Mac's WireGuard IP). 0.0.0.0, :: and host names are
 *   refused. Loopback is refused unless `serve --allow-loopback-for-test` is given (local checks only; never in
 *   config or the launchd plist).
 * - If the address is not on any interface yet (WireGuard down), it journals and retries every 30 s instead of
 *   exiting, so launchd does not crash-loop.
 * - Refuses to start without the Keychain token (trader-app-token) or Alpaca paper credentials.
 * - Must never load src/broker.js (guarded by test/server-core.test.js).
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const {Journal} = require('../src/journal');
const {loadAlpacaPaperCredentials} = require('../src/credentials');
const {loadLimits} = require('../src/limits');
const {STATE_DIR, LOG_DIR, REPORT_DIR, AGENT_CONFIG_PATH} = require('../src/paths');
const {loadServerConfig, loadServerToken, TOKEN_KEYCHAIN_SERVICE, MIN_TOKEN_LENGTH} = require('./config');
const {createApp} = require('./app');
const {createAlpacaRead} = require('./alpaca-read');
const {createStateRoutes, createMarketRoutes} = require('./routes');
const {createUpstream} = require('./upstream');
const {devicesFileFromNotifyConfig} = require('./devices-file');

const BIND_RETRY_MS = 30e3;
// While the address is missing (WireGuard down, the Mac asleep), the wait is journaled first and then this often.
const BIND_WAIT_LOG_EVERY_MS = 3600e3;
const DEVICES_FILE = path.join(os.homedir(), '.config', 'notify', 'apns-devices.json');

/**
 * @description True for 127.0.0.0/8, ::1 and IPv4-mapped loopback.
 * @param {string} addr
 * @returns {boolean}
 */
function isLoopback(addr) {
  const v4 = addr.replace(/^::ffff:/i, '');
  return /^127\./.test(v4) || addr === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(addr);
}

/**
 * @description True for an all-zero (wildcard) address.
 * @param {string} addr
 * @returns {boolean}
 */
function isWildcard(addr) {
  return addr === '0.0.0.0' || (net.isIPv6(addr) && /^[0:]+$/.test(addr));
}

/**
 * @description Canonical text form of an IP: IPv4 as given (net.isIPv4 already rejects leading zeros), IPv6
 *   lower-cased and compressed per WHATWG URL serialisation.
 * @param {string} addr A valid IP.
 * @returns {string}
 */
function canonicalIp(addr) {
  if(net.isIPv4(addr)) {
    return addr;
  }
  return new URL(`http://[${addr}]`).hostname.slice(1, -1);
}

/**
 * @description Throws unless `addr` is a concrete IP the server may bind to.
 * @param {*} addr Configured bind address.
 * @param {{allowLoopback?: boolean}} [opts]
 * @returns {string} the address
 */
function validateBindAddress(addr, {allowLoopback = false} = {}) {
  if(typeof addr !== 'string' || !addr) {
    throw new Error('refusing to bind: set server.bindAddress in agentic-trader/config.json to the Mac\'s WireGuard IP');
  }
  if(!net.isIP(addr)) {
    throw new Error(`refusing to bind: server.bindAddress ${JSON.stringify(addr)} is not an IP address`);
  }
  if(/^::ffff:/i.test(addr) || /^(0{1,4}:){5}ffff:/i.test(addr)) {
    throw new Error(`refusing to bind to IPv4-mapped ${addr}: write the plain IPv4 address`);
  }
  if(isWildcard(addr)) {
    throw new Error(`refusing to bind to ${addr}: the server must bind only to the WireGuard address`);
  }
  if(net.isIPv6(addr) && canonicalIp(addr) !== addr) {
    throw new Error(`refusing to bind to ${addr}: write the IPv6 address in canonical form (${canonicalIp(addr)})`);
  }
  if(isLoopback(addr) && !allowLoopback) {
    throw new Error(`refusing to bind to loopback ${addr} (only with serve --allow-loopback-for-test)`);
  }
  return addr;
}

/**
 * @description True if some local interface carries `addr`.
 * @param {string} addr
 * @param {Function} listInterfaces os.networkInterfaces-compatible.
 * @returns {boolean}
 */
function addressIsOwned(addr, listInterfaces) {
  const want = canonicalIp(addr);
  const same = (a) => {
    const text = String(a).replace(/%.*$/, ''); // drop an IPv6 zone id such as %utun4
    return net.isIP(text) !== 0 && canonicalIp(text) === want;
  };
  const lists = Object.values(listInterfaces() || {});
  return lists.some(list => (list || []).some(i => same(i.address)));
}

/**
 * @description Starts the HTTP server on bindAddress:port once that address exists on an interface. Resolves at once
 *   with a handle; `ready` resolves when listening. Bind problems after validation are journaled and retried.
 * @param {Object} opts
 * @param {string} opts.bindAddress
 * @param {number} opts.port
 * @param {boolean} [opts.allowLoopback] Only from `serve --allow-loopback-for-test`.
 * @param {import('http').RequestListener} [opts.app] Listener; otherwise createApp(deps) is called.
 * @param {Function} [opts.listInterfaces] Defaults to os.networkInterfaces.
 * @param {number} [opts.retryMs] Defaults to 30 s.
 * @param {number} [opts.waitLogEveryMs] How often a wait is journaled after the first: every this many ms of retries
 *   (by the retry count; default 1 h).
 * @param {Object} [opts.journal] {write(event, data)}.
 * @param {string|string[]} [opts.killSwitchPath] Kill switch path(s) for the state routes (tests only).
 * @returns {Promise<{ready: Promise<void>, address: Function, close: Function}>}
 */
async function startServer({
  bindAddress, port, allowLoopback = false, app, journal, killSwitchPath,
  listInterfaces = os.networkInterfaces, retryMs = BIND_RETRY_MS, waitLogEveryMs = BIND_WAIT_LOG_EVERY_MS, ...deps
}) {
  validateBindAddress(bindAddress, {allowLoopback});
  const log = journal || new Journal({cycleId: 'app-server', dir: path.join(deps.logDir || LOG_DIR, 'app-server'), echo: true});
  // One Alpaca read cache for every route group.
  const upstream = createUpstream();
  const stateRoutes = createStateRoutes(killSwitchPath ? {killSwitchPath, upstream} : {upstream});
  const routes = {...stateRoutes, ...createMarketRoutes({upstream}), ...deps.routes};
  const server = http.createServer(app || createApp({...deps, bindAddress, port, routes, journal: log}));
  server.requestTimeout = 15e3;
  server.headersTimeout = 10e3;
  server.keepAliveTimeout = 5e3;
  let timer = null;
  let closed = false;
  let attempts = 0;
  const logEvery = Math.max(1, Math.round(waitLogEveryMs / retryMs));
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  /**
   * @description Schedules another bind attempt.
   * @param {string} reason
   */
  function retry(reason) {
    attempts += 1;
    if(attempts === 1 || (attempts - 1) % logEvery === 0) {
      log.write('server_bind_waiting', {bindAddress, port, reason, retryInS: retryMs / 1000, attempts});
    }
    timer = setTimeout(attempt, retryMs); // eslint-disable-line no-use-before-define
  }

  /**
   * @description One bind attempt.
   */
  function attempt() {
    timer = null;
    if(closed) {
      return;
    }
    if(!addressIsOwned(bindAddress, listInterfaces)) {
      retry('address not on any interface yet');
      return;
    }
    const onError = (err) => {
      server.removeListener('listening', onListening); // eslint-disable-line no-use-before-define
      if(!closed) {
        retry(`listen failed: ${err.code || err.message}`);
      }
    };
    const onListening = () => {
      server.removeListener('error', onError);
      server.on('error', err => log.write('server_error', {error: err}));
      log.write('server_listening', {bindAddress, port: server.address().port});
      resolveReady();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, bindAddress);
  }

  attempt();
  return {
    ready,
    address: () => (server.listening ? server.address() : null),
    close: () => new Promise((resolve) => {
      closed = true;
      if(timer) {
        clearTimeout(timer);
        timer = null;
      }
      if(!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/**
 * @description `cli.js serve`: loads config, token and credentials from their fixed places, then starts the server.
 * @param {{allowLoopback?: boolean}} [opts]
 * @returns {Promise<Object>} startServer handle
 */
async function runServe({allowLoopback = false} = {}) {
  const {bindAddress, port} = loadServerConfig();
  validateBindAddress(bindAddress, {allowLoopback});
  const token = loadServerToken();
  if(!token) {
    throw new Error(`refusing to start: no app token (at least ${MIN_TOKEN_LENGTH} characters) in Keychain service `
      + `"${TOKEN_KEYCHAIN_SERVICE}". Create one with: security add-generic-password -s ${TOKEN_KEYCHAIN_SERVICE} `
      + '-a "$USER" -w "$(openssl rand -hex 32)"');
  }
  const creds = loadAlpacaPaperCredentials();
  if(!creds) {
    throw new Error('refusing to start: Alpaca paper credentials not found');
  }
  const alpaca = createAlpacaRead(creds);
  // config.json read directly: cycle.js loadAgentConfig() would pull the trading modules into this graph.
  const config = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'));
  const {limits} = loadLimits();
  const handle = await startServer({
    bindAddress,
    port,
    allowLoopback,
    stateDir: STATE_DIR,
    logDir: LOG_DIR,
    reportsDir: REPORT_DIR,
    limits,
    config,
    alpaca,
    token,
    devicesFile: devicesFileFromNotifyConfig(), // APNS_DEVICES_FILE from the notify config, else DEVICES_FILE
  });
  const shutdown = () => {
    handle.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return handle;
}

module.exports = {startServer, validateBindAddress, addressIsOwned, canonicalIp, runServe, BIND_RETRY_MS, DEVICES_FILE};
