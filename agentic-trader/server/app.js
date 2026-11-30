/*
 * App-server router and middleware (node:http, no framework). Read-only: no handler places orders, changes limits,
 * writes plan/ledger state or takes state/cycle.lock.
 *
 * Order, per request:
 *   1. GET /v1/health -> {ok: true}, no auth
 *   2. per-IP 60 requests/minute on every other request, before auth so failed attempts count -> 429
 *   3. any method other than GET -> 405, except POST /v1/devices
 *   4. Authorization: Bearer <token> (scheme case-insensitive), constant-time compare -> 401 {error: "unauthorized"}
 *   5. routes (unknown path -> 404 {error: "not_found"})
 *   6. every JSON body passes through redact()
 *   7. a thrown error -> 500 {error: "internal"}; the detail goes to the journal only. Errors tagged
 *      `clientError` (body reader, router validation) keep their 400/413; errors carrying `upstreamStatus`
 *      (alpaca-read) become 502 {error: "upstream"}.
 */

const crypto = require('crypto');
const path = require('path');
const {getAgent} = require('../src/agents');
const {Journal} = require('../src/journal');
const {assertLimitsOf} = require('../src/limits');
const {sendJson} = require('./redact');

const RATE_LIMIT_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60e3;
const MAX_BODY_BYTES = 16 * 1024;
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
 * @returns {import('http').RequestListener}
 */
function createApp(deps = {}) {
  const {stateDir, logDir, reportsDir, limits, config, alpaca, token, devicesFile, journal} = deps;
  const {now = () => new Date(), routes = {}} = deps;
  if(typeof token !== 'string' || !token) {
    throw new Error('createApp needs the app token');
  }
  assertLimitsOf(getAgent('swing'), limits);
  const tokenDigest = crypto.createHash('sha256').update(token).digest();
  const log = journal || new Journal({cycleId: 'app-server', dir: path.join(logDir, SERVER_JOURNAL_SUBDIR), echo: false});
  const handlers = {...STUB_HANDLERS};
  for(const [name, fn] of Object.entries(routes)) {
    if(!(name in STUB_HANDLERS)) {
      throw new Error(`unknown route handler ${name}`);
    }
    handlers[name] = fn;
  }
  const ctxBase = Object.freeze({stateDir, logDir, reportsDir, limits, config, alpaca, now, devicesFile, readJsonBody});
  const windows = new Map();

  /**
   * @description Counts a request for `ip`; true if it is over the limit.
   * @param {string} ip
   * @returns {{limited: boolean, retryAfterS: number}}
   */
  function rateLimit(ip) {
    const t = now().getTime();
    for(const [key, w] of windows) {
      if(t - w.start >= RATE_WINDOW_MS) {
        windows.delete(key);
      }
    }
    const w = windows.get(ip) || {start: t, count: 0};
    w.count += 1;
    windows.set(ip, w);
    const retryAfterS = Math.max(1, Math.ceil((w.start + RATE_WINDOW_MS - t) / 1000));
    return {limited: w.count > RATE_LIMIT_PER_MINUTE, retryAfterS};
  }

  /**
   * @description Handles one request; never throws.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://app.invalid');
    } catch(err) {
      sendJson(res, 400, {error: 'bad_request'});
      return;
    }
    const {pathname} = url;
    if(req.method === 'GET' && pathname === '/v1/health') {
      sendJson(res, 200, {ok: true});
      return;
    }
    const {limited, retryAfterS} = rateLimit(req.socket.remoteAddress || 'unknown');
    if(limited) {
      sendJson(res, 429, {error: 'rate_limited'}, {'retry-after': String(retryAfterS)});
      return;
    }
    const candidates = routesForPath(pathname);
    const isDevicesPost = req.method === 'POST' && candidates.some(c => c.route.name === 'devices');
    if(req.method !== 'GET' && !isDevicesPost) {
      sendJson(res, 405, {error: 'method_not_allowed'}, {allow: 'GET'});
      return;
    }
    if(!tokenMatches(req.headers.authorization, tokenDigest)) {
      sendJson(res, 401, {error: 'unauthorized'});
      return;
    }
    const match = candidates.find(c => c.route.method === req.method);
    if(!match) {
      sendJson(res, candidates.length ? 405 : 404, {error: candidates.length ? 'method_not_allowed' : 'not_found'});
      return;
    }
    const result = await handlers[match.route.name]({...ctxBase, req, params: match.params, query: url.searchParams});
    const {status = 200, body = null} = result || {};
    sendJson(res, status, body);
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      try {
        log.write('server_error', {
          method: req.method,
          path: String(req.url).split('?')[0].slice(0, 200),
          error: {
            name: err && err.name,
            message: String(err && err.message).slice(0, 500),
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
      } else if(err && err.upstreamStatus !== undefined) {
        sendJson(res, 502, {error: 'upstream'});
      } else {
        sendJson(res, 500, {error: 'internal'});
      }
    });
  };
}

module.exports = {createApp, readJsonBody, clientError, ROUTES, RATE_LIMIT_PER_MINUTE, MAX_BODY_BYTES};
