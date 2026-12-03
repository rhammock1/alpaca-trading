/*
 * App-server router and middleware (node:http, no framework). Read-only: no handler places orders, changes limits,
 * writes plan/ledger state or takes state/cycle.lock.
 *
 * Order, per request:
 *   0. a Host header other than exactly one of the allowed hosts -> 421 {error: "misdirected"}, health included (DNS
 *      rebinding). Allowed: <bind address>:<port> for each bind address and <host name>:<port> for each configured
 *      server.hostNames entry (without the port on 80; IPv6 in brackets)
 *   1. GET or HEAD /v1/health -> {ok: true}, no auth
 *   2. static files (server/static-files.js), no auth, their own 600 requests/minute per IP (-> 429): GET or HEAD / and
 *      /index.html -> the shell, /assets/<name> -> a file of the startup allowlist, looked up by the raw path; anything
 *      else under /assets -> 404
 *   3. per-IP limits on every other request, before the routes so failed attempts count -> 429: 300 requests/minute for
 *      requests with the token (Bearer) or a valid session cookie, a separate 60/minute for all others (sign-in included)
 *   4. POST /v1/session {token} and POST /v1/session/logout (browser sign-in, server/web-session.js): an Origin other
 *      than http://<one of the allowed hosts>, or a cross-site Sec-Fetch-Site -> 403; not application/json -> 415; sign-in only:
 *      10 attempts an hour per IP -> 429, a wrong token -> 401 after a fixed delay, else 204 and the cookie
 *   5. methods: GET and HEAD for reads; POST only on /v1/devices, /v1/session and /v1/session/logout; else 405
 *   6. Authorization: Bearer <token> (scheme case-insensitive), constant-time compare, or a valid session cookie
 *      (any of up to 4; not for POST /v1/devices, which takes the Bearer header only) -> 401 {error: "unauthorized"}
 *   7. routes (unknown path -> 404 {error: "not_found"}); a session cookie with less than 10 days left is renewed with
 *      the route's response (Set-Cookie)
 *   8. every JSON body passes through redact(); every response carries the security headers (server/headers.js)
 *   9. a thrown error -> 500 {error: "internal"}; the detail (redacted) goes to the journal only. Errors tagged
 *      `clientError` (body reader, router validation) keep their 400/413; errors carrying `upstreamStatus`
 *      (alpaca-read) become 502 {error: "upstream"}; a read the server's Alpaca budget of the minute did not allow, with
 *      nothing cached (`budgetSpent`, server/upstream.js), 503 {error: "busy"} with Retry-After.
 * Neither the token nor a cookie is ever journaled or sent back.
 */

const crypto = require('crypto');
const net = require('net');
const path = require('path');
const {getAgent} = require('../src/agents');
const {Journal} = require('../src/journal');
const {assertLimitsOf} = require('../src/limits');
const {registerSecret} = require('../src/journal');
const {redactBody, sendJson} = require('./redact');
const {SECURITY_HEADERS} = require('./headers');
const {loadWebFiles} = require('./static-files');
const {CLEAR_COOKIE, cookieKey, issueCookie, hasValidSession, needsRenewal} = require('./web-session');

// Requests without the token or a valid session cookie (sign-in included), per IP.
const RATE_LIMIT_PER_MINUTE = 60;
// Requests with the token or a valid session cookie, per IP: a screen loads up to 6 paths, a refresh every 60 s.
const AUTHED_LIMIT_PER_MINUTE = 300;
const RATE_WINDOW_MS = 60e3;
const MAX_BODY_BYTES = 16 * 1024;
// A read the Alpaca budget of the minute did not allow (server/upstream.js), with nothing cached: try again after this.
const BUSY_RETRY_S = 30;
const STATIC_LIMIT_PER_MINUTE = 600;
const SESSION_LIMIT_PER_HOUR = 10;
const SESSION_WINDOW_MS = 3600e3;
const MAX_SESSION_BODY_BYTES = 1024;
const SESSION_FAIL_DELAY_MS = 400;
const WEB_DIR = path.join(__dirname, 'web');
const ASSETS_PREFIX = '/assets/';
const IMMUTABLE = 'public, max-age=86400, immutable';
const READ_METHODS = 'GET, HEAD';
// The browser sign-in routes (POST only), handled by the app itself.
const SESSION_ROUTES = Object.freeze({'/v1/session': 'signIn', '/v1/session/logout': 'logout'});
const SERVER_JOURNAL_SUBDIR = 'app-server';
// Statuses an error may keep when it is tagged `clientError: true`; anything else is a 500 (or 502 upstream).
const CLIENT_ERRORS = Object.freeze({400: 'bad_request', 413: 'too_large'});

/*
 * Route table. `name` keys the handler map; `:param` segments are captured. Only /v1/devices accepts POST.
 */
const ROUTES = Object.freeze([
  {method: 'GET', pattern: '/v1/overview', name: 'overview'},
  {method: 'GET', pattern: '/v1/holdings', name: 'holdings'},
  {method: 'GET', pattern: '/v1/symbols/:symbol', name: 'symbol'},
  {method: 'GET', pattern: '/v1/bars/:symbol', name: 'bars'},
  {method: 'GET', pattern: '/v1/quotes', name: 'quotes'},
  {method: 'GET', pattern: '/v1/sparklines', name: 'sparklines'},
  {method: 'GET', pattern: '/v1/activity', name: 'activity'},
  {method: 'GET', pattern: '/v1/plan', name: 'plan'},
  {method: 'GET', pattern: '/v1/status', name: 'status'},
  {method: 'GET', pattern: '/v1/day/overview', name: 'dayOverview'},
  {method: 'GET', pattern: '/v1/day/holdings', name: 'dayHoldings'},
  {method: 'GET', pattern: '/v1/day/trades', name: 'dayTrades'},
  {method: 'GET', pattern: '/v1/day/sessions', name: 'daySessions'},
  {method: 'GET', pattern: '/v1/day/symbols/:symbol', name: 'daySymbol'},
  {method: 'POST', pattern: '/v1/devices', name: 'devices'},
]);

/**
 * @description Placeholder handler; Tasks 4-5 replace these.
 * @returns {{status: number, body: Object}}
 */
const notImplemented = () => ({status: 501, body: {error: 'not_implemented'}});

const STUB_HANDLERS = Object.freeze(Object.fromEntries(ROUTES.map(r => [r.name, notImplemented])));

/**
 * @description Matches a pathname against a route pattern.
 * @param {string} pattern e.g. '/v1/bars/:symbol'
 * @param {string} pathname
 * @returns {Object|null} captured params, or null if no match
 */
function matchPattern(pattern, pathname) {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if(want.length !== got.length) {
    return null;
  }
  const params = {};
  for(let i = 0; i < want.length; i++) {
    if(want[i].startsWith(':')) {
      if(!got[i]) {
        return null;
      }
      try {
        params[want[i].slice(1)] = decodeURIComponent(got[i]);
      } catch(err) {
        return null;
      }
    } else if(want[i] !== got[i]) {
      return null;
    }
  }
  return params;
}

/**
 * @description Finds routes whose path matches, ignoring method.
 * @param {string} pathname
 * @returns {{route: Object, params: Object}[]}
 */
function routesForPath(pathname) {
  const out = [];
  for(const route of ROUTES) {
    const params = matchPattern(route.pattern, pathname);
    if(params) {
      out.push({route, params});
    }
  }
  return out;
}

/**
 * @description Constant-time bearer token check. Both sides are hashed first so lengths always match.
 * @param {string|undefined} header Authorization header value.
 * @param {Buffer} expectedDigest sha256 of the real token.
 * @returns {boolean}
 */
function tokenMatches(header, expectedDigest) {
  const m = typeof header === 'string' ? /^Bearer (\S+)$/i.exec(header) : null;
  const presented = crypto.createHash('sha256').update(m ? m[1] : '').digest();
  return crypto.timingSafeEqual(presented, expectedDigest) && !!m;
}

/**
 * @description A fixed-window counter per key.
 * @param {number} limit Requests per window.
 * @param {number} windowMs Window.
 * @param {Function} now Clock.
 * @returns {Function} (key) => {limited, retryAfterS}
 */
function makeLimiter(limit, windowMs, now) {
  const windows = new Map();
  return (key) => {
    const t = now().getTime();
    for(const [k, w] of windows) {
      if(t - w.start >= windowMs) {
        windows.delete(k);
      }
    }
    const w = windows.get(key) || {start: t, count: 0};
    w.count += 1;
    windows.set(key, w);
    const retryAfterS = Math.max(1, Math.ceil((w.start + windowMs - t) / 1000));
    return {limited: w.count > limit, retryAfterS};
  };
}

/**
 * @description Writes a response without a body (204, 304), with no caching unless headers say otherwise.
 * @param {import('http').ServerResponse} res
 * @param {number} status
 * @param {Object} [headers]
 */
function sendEmpty(res, status, headers = {}) {
  res.writeHead(status, {'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers});
  res.end();
}

/**
 * @description Writes a static file (or 304 when the client has it).
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {Object} file static-files entry.
 * @param {boolean} isImmutable Whether the request names the file's current version.
 */
function sendFile(req, res, file, isImmutable) {
  const headers = {
    'content-type': file.type,
    'cache-control': isImmutable ? IMMUTABLE : 'no-store',
    'etag': file.etag,
    ...SECURITY_HEADERS,
  };
  const match = String(req.headers['if-none-match'] || '').split(',').map(t => t.trim());
  if(match.includes(file.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, {...headers, 'content-length': file.body.length});
  res.end(file.body);
}

/**
 * @description The one Host header the server answers: <bindAddress>:<port>, without the port on 80, IPv6 in brackets.
 * @param {string} bindAddress IP the server binds to.
 * @param {number} port Its port.
 * @returns {string} host
 */
function allowedHostOf(bindAddress, port) {
  const host = net.isIPv6(bindAddress) ? `[${bindAddress}]` : bindAddress;
  return port === 80 ? host : `${host}:${port}`;
}

/**
 * @description Throws unless `name` is a plain lower-case DNS name the Host allowlist may carry: at least two labels of
 *   a-z, 0-9 and inner hyphens (1-63 characters each, 253 in all), a top label that is not all digits, no wildcard,
 *   port, trailing dot or IP address.
 * @param {*} name A server.hostNames entry.
 * @returns {string} the name
 */
function validateHostName(name) {
  const bad = why => new Error(`refusing server.hostNames entry ${JSON.stringify(name)}: ${why}`);
  if(typeof name !== 'string' || !name) {
    throw bad('it must be a non-empty string');
  }
  if(net.isIP(name) || net.isIP(name.replace(/^\[|\]$/g, ''))) {
    throw bad('it is an IP address (list bind addresses in server.bindAddresses)');
  }
  if(name.length > 253) {
    throw bad('longer than 253 characters');
  }
  const labels = name.split('.');
  if(labels.length < 2) {
    throw bad('write a full DNS name such as trader.home.arpa');
  }
  if(!labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    throw bad('only lower-case letters, digits, inner hyphens and dots (no wildcard, port or trailing dot)');
  }
  if(/^[0-9]+$/.test(labels[labels.length - 1])) {
    throw bad('the last label must not be all digits');
  }
  return name;
}

/**
 * @description Every Host header the server answers: allowedHostOf() of each bind address and each host name.
 * @param {string[]} bindAddresses IPs the server binds to.
 * @param {string[]} hostNames DNS names that resolve to them.
 * @param {number} port Their port.
 * @returns {Set<string>} hosts
 */
function allowedHostsOf(bindAddresses, hostNames, port) {
  const hostOf = name => (port === 80 ? name : `${name}:${port}`);
  return new Set([...bindAddresses.map(a => allowedHostOf(a, port)), ...hostNames.map(hostOf)]);
}

/**
 * @description Whether a browser says the request comes from another site: an Origin other than an allowed one, or a
 *   Sec-Fetch-Site other than same-origin. Requests without either (not a browser) pass.
 * @param {import('http').IncomingMessage} req
 * @param {Set<string>} allowedHosts Hosts whose http://<host> origins are the server's own.
 * @returns {boolean}
 */
function isCrossOrigin(req, allowedHosts) {
  const {origin} = req.headers;
  const site = req.headers['sec-fetch-site'];
  if(site !== undefined && site !== 'same-origin') {
    return true;
  }
  return origin !== undefined && !(origin.startsWith('http://') && allowedHosts.has(origin.slice('http://'.length)));
}

/**
 * @description Whether the request body is declared as JSON.
 * @param {import('http').IncomingMessage} req
 * @returns {boolean}
 */
const isJson = req => /^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || ''));

/**
 * @description Resolves after ms.
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * @description An error the client caused; the response keeps its status (400 or 413).
 * @param {number} status
 * @param {string} message
 * @returns {Error}
 */
function clientError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.clientError = true;
  return err;
}

/**
 * @description Reads a JSON request body, capped at MAX_BODY_BYTES (or a smaller maxBytes). For handlers
 *   (POST /v1/devices).
 * @param {import('http').IncomingMessage} req
 * @param {{maxBytes?: number}} [opts] A lower cap; never above MAX_BODY_BYTES.
 * @returns {Promise<*>} parsed body; rejects with err.status 413 or 400 and err.clientError = true
 */
function readJsonBody(req, {maxBytes = MAX_BODY_BYTES} = {}) {
  const cap = Math.min(maxBytes, MAX_BODY_BYTES);
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if(Number.isFinite(declared) && declared > cap) {
      req.resume();
      reject(clientError(413, 'body too large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if(size > cap && !failed) {
        failed = true;
        reject(clientError(413, 'body too large'));
        req.resume();
      } else if(!failed) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if(failed) {
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch(e) {
        reject(clientError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @description Builds the request listener. Everything it touches is injected so tests can run it on 127.0.0.1.
 * @param {Object} deps
 * @param {string} deps.stateDir Trader state directory (read-only).
 * @param {string} deps.logDir Trader journal directory (read-only; server events go to its app-server/ subdir).
 * @param {string} deps.reportsDir Daily reports directory (read-only).
 * @param {Object} deps.limits Swing's validated risk limits.
 * @param {Object} deps.config Agent config.json contents.
 * @param {Object} deps.alpaca GET-only client from createAlpacaRead().
 * @param {string} deps.token Bearer token (from Keychain).
 * @param {Function} [deps.now] Clock.
 * @param {string} deps.devicesFile APNs devices file (the only file the server writes, Task 5).
 * @param {Object} [deps.journal] {write(event, data)}; defaults to a Journal in logDir/app-server.
 * @param {Object<string, Function>} [deps.routes] Handlers by route name, overriding the stubs.
 * @param {string} [deps.bindAddress] The IP the server binds to (for the Host allowlist).
 * @param {string[]} [deps.bindAddresses] Or every IP it binds to (one listener each, sharing this app).
 * @param {string[]} [deps.hostNames] DNS names that resolve to those IPs, also allowed as Host (validateHostName).
 * @param {number} deps.port Its port; 0 (tests on an ephemeral port) means the port the request came in on.
 * @param {string} [deps.webDir] Static files (default server/web), listed and read once here.
 * @param {number} [deps.sessionFailDelayMs] How long a wrong sign-in takes (default 400 ms; tests).
 * @returns {import('http').RequestListener}
 */
function createApp(deps = {}) {
  const {stateDir, logDir, reportsDir, limits, config, alpaca, token, devicesFile, journal} = deps;
  const {now = () => new Date(), routes = {}, webDir = WEB_DIR, sessionFailDelayMs = SESSION_FAIL_DELAY_MS} = deps;
  if(typeof token !== 'string' || !token) {
    throw new Error('createApp needs the app token');
  }
  assertLimitsOf(getAgent('swing'), limits);
  const {port} = deps;
  const bindAddresses = [
    ...Array.isArray(deps.bindAddresses) ? deps.bindAddresses : [],
    ...deps.bindAddress === undefined ? [] : [deps.bindAddress],
  ];
  if(!bindAddresses.length || !bindAddresses.every(a => typeof a === 'string' && net.isIP(a))) {
    throw new Error('createApp needs the bind address (an IP) for its Host allowlist');
  }
  if(deps.hostNames !== undefined && !Array.isArray(deps.hostNames)) {
    throw new Error('createApp: hostNames must be an array of DNS names');
  }
  const hostNames = (deps.hostNames || []).map(validateHostName);
  // Port 0 (tests on an ephemeral port): the set is built per request from the port it came in on.
  const fixedHosts = port ? allowedHostsOf(bindAddresses, hostNames, port) : null;
  if(!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('createApp needs the port (0-65535) for its Host allowlist');
  }
  registerSecret(token);
  const tokenDigest = crypto.createHash('sha256').update(token).digest();
  const key = cookieKey(token);
  const files = loadWebFiles(webDir);
  const log = journal || new Journal({cycleId: 'app-server', dir: path.join(logDir, SERVER_JOURNAL_SUBDIR), echo: false});
  const handlers = {...STUB_HANDLERS};
  for(const [name, fn] of Object.entries(routes)) {
    if(!(name in STUB_HANDLERS)) {
      throw new Error(`unknown route handler ${name}`);
    }
    handlers[name] = fn;
  }
  const ctxBase = Object.freeze({stateDir, logDir, reportsDir, limits, config, alpaca, now, devicesFile, readJsonBody});
  const rateLimit = makeLimiter(RATE_LIMIT_PER_MINUTE, RATE_WINDOW_MS, now);
  const authedLimit = makeLimiter(AUTHED_LIMIT_PER_MINUTE, RATE_WINDOW_MS, now);
  const staticLimit = makeLimiter(STATIC_LIMIT_PER_MINUTE, RATE_WINDOW_MS, now);
  const sessionLimit = makeLimiter(SESSION_LIMIT_PER_HOUR, SESSION_WINDOW_MS, now);

  /**
   * @description Whether the request carries the token (Bearer) or, unless bearerOnly, a valid session cookie.
   * @param {import('http').IncomingMessage} req
   * @param {boolean} bearerOnly
   * @returns {boolean}
   */
  function isAuthorized(req, bearerOnly) {
    if(tokenMatches(req.headers.authorization, tokenDigest)) {
      return true;
    }
    return !bearerOnly && hasValidSession(req.headers.cookie, key, now().getTime());
  }

  /**
   * @description Serves the shell or an asset of the allowlist; anything else under /assets is 404.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} rawPath The path as sent (never normalised or decoded).
   * @param {URL} url
   */
  function serveStatic(req, res, rawPath, url) {
    if(req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, {error: 'method_not_allowed'}, {allow: READ_METHODS});
      return;
    }
    if(rawPath === '/' || rawPath === '/index.html') {
      sendFile(req, res, files.shell, false);
      return;
    }
    const file = rawPath.startsWith(ASSETS_PREFIX) ? files.asset(rawPath.slice(ASSETS_PREFIX.length)) : null;
    if(!file) {
      sendJson(res, 404, {error: 'not_found'});
      return;
    }
    sendFile(req, res, file, url.searchParams.get('v') === file.version);
  }

  /**
   * @description POST /v1/session and /v1/session/logout.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} which 'signIn' or 'logout'.
   * @param {bigint} startedNs When the request came in (hrtime).
   * @param {Set<string>} hosts The allowed hosts.
   * @returns {Promise<void>}
   */
  async function session(req, res, which, startedNs, hosts) {
    if(req.method !== 'POST') {
      sendJson(res, 405, {error: 'method_not_allowed'}, {allow: 'POST'});
      return;
    }
    if(isCrossOrigin(req, hosts)) {
      req.resume();
      sendJson(res, 403, {error: 'forbidden'});
      return;
    }
    if(!isJson(req)) {
      req.resume();
      sendJson(res, 415, {error: 'unsupported_media_type'});
      return;
    }
    if(which === 'logout') {
      req.resume();
      sendEmpty(res, 204, {'set-cookie': CLEAR_COOKIE});
      return;
    }
    const {limited, retryAfterS} = sessionLimit(req.socket.remoteAddress || 'unknown');
    if(limited) {
      req.resume();
      sendJson(res, 429, {error: 'rate_limited'}, {'retry-after': String(retryAfterS)});
      return;
    }
    const body = await readJsonBody(req, {maxBytes: MAX_SESSION_BODY_BYTES});
    if(!body || typeof body !== 'object' || Array.isArray(body) || typeof body.token !== 'string') {
      throw clientError(400, 'sign-in needs {token}');
    }
    // Both sides hashed, so every length compares alike; a wrong token always answers at the same time after arrival.
    if(!tokenMatches(`Bearer ${body.token}`, tokenDigest) || !body.token) {
      const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
      await sleep(Math.max(0, sessionFailDelayMs - elapsedMs));
      sendJson(res, 401, {error: 'unauthorized'});
      return;
    }
    sendEmpty(res, 204, {'set-cookie': issueCookie(key, now().getTime()).header});
  }

  /**
   * @description Handles one request; never throws.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async function handle(req, res) {
    const startedNs = process.hrtime.bigint();
    const hosts = fixedHosts || allowedHostsOf(bindAddresses, hostNames, req.socket.localPort);
    if(typeof req.headers.host !== 'string' || !hosts.has(req.headers.host)) {
      req.resume();
      sendJson(res, 421, {error: 'misdirected'});
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://app.invalid');
    } catch(err) {
      sendJson(res, 400, {error: 'bad_request'});
      return;
    }
    const {pathname} = url;
    const [rawPath] = String(req.url).split('?');
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if(isRead && pathname === '/v1/health') {
      sendJson(res, 200, {ok: true});
      return;
    }
    const ip = req.socket.remoteAddress || 'unknown';
    const isStatic = rawPath === '/' || rawPath === '/index.html' || rawPath === '/assets' || rawPath.startsWith(ASSETS_PREFIX)
      || pathname.startsWith(ASSETS_PREFIX);
    let limiter = staticLimit;
    if(!isStatic) {
      limiter = isAuthorized(req, false) ? authedLimit : rateLimit;
    }
    const {limited, retryAfterS} = limiter(ip);
    if(limited) {
      sendJson(res, 429, {error: 'rate_limited'}, {'retry-after': String(retryAfterS)});
      return;
    }
    if(isStatic) {
      serveStatic(req, res, rawPath, url);
      return;
    }
    if(Object.hasOwn(SESSION_ROUTES, pathname)) {
      await session(req, res, SESSION_ROUTES[pathname], startedNs, hosts);
      return;
    }
    const candidates = routesForPath(pathname);
    const isDevices = candidates.some(c => c.route.name === 'devices');
    const allow = isDevices ? 'POST' : READ_METHODS;
    if(!isRead && !(req.method === 'POST' && isDevices)) {
      sendJson(res, 405, {error: 'method_not_allowed'}, {allow});
      return;
    }
    if(!isAuthorized(req, isDevices)) {
      sendJson(res, 401, {error: 'unauthorized'});
      return;
    }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const match = candidates.find(c => c.route.method === method);
    if(!match) {
      const known = candidates.length > 0;
      sendJson(res, known ? 405 : 404, {error: known ? 'method_not_allowed' : 'not_found'}, known ? {allow} : {});
      return;
    }
    const result = await handlers[match.route.name]({...ctxBase, req, params: match.params, query: url.searchParams});
    const {status = 200, body = null} = result || {};
    const nowMs = now().getTime();
    const renew = !isDevices && needsRenewal(req.headers.cookie, key, nowMs);
    sendJson(res, status, body, renew ? {'set-cookie': issueCookie(key, nowMs).header} : {});
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      try {
        log.write('server_error', {
          method: req.method,
          path: String(req.url).split('?')[0].slice(0, 200),
          error: {
            name: err && err.name,
            message: redactBody(String(err && err.message)).slice(0, 500),
            status: err && err.status,
            upstreamStatus: err && err.upstreamStatus,
          },
        });
      } catch(e) {
        // journal unavailable; the response below still hides the detail
      }
      if(res.headersSent) {
        res.destroy();
        return;
      }
      const client = err && err.clientError === true ? CLIENT_ERRORS[err.status] : undefined;
      if(client) {
        sendJson(res, err.status, {error: client});
      } else if(err && err.budgetSpent === true) {
        sendJson(res, 503, {error: 'busy'}, {'retry-after': String(BUSY_RETRY_S)});
      } else if(err && err.upstreamStatus !== undefined) {
        sendJson(res, 502, {error: 'upstream'});
      } else {
        sendJson(res, 500, {error: 'internal'});
      }
    });
  };
}

module.exports = {
  createApp,
  allowedHostOf,
  allowedHostsOf,
  validateHostName,
  readJsonBody,
  clientError,
  ROUTES,
  RATE_LIMIT_PER_MINUTE,
  AUTHED_LIMIT_PER_MINUTE,
  MAX_BODY_BYTES,
  SESSION_LIMIT_PER_HOUR,
  STATIC_LIMIT_PER_MINUTE,
  SESSION_FAIL_DELAY_MS,
};
