/* eslint-disable no-await-in-loop */ // requests in these tests are deliberately sequential
/*
 * Browser sign-in (POST /v1/session, the cookie), static files from server/web/ and the headers on every response.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {createApp} = require('../server/app');
const {redactBody} = require('../server/redact');
const {COOKIE_NAME, MAX_AGE_S, cookieKey, issueCookie, verifyCookie} = require('../server/web-session');
const {sessionCookieOf, sessionCookiesOf} = require('../server/web-session');
const {loadWebFiles} = require('../server/static-files');
const {allowedHostOf, allowedHostsOf, validateHostName} = require('../server/app');
const {startServer} = require('../server/index');
const {makeLimits} = require('./helpers');
const {fsWrites} = require('./server-fs-spy');

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const OTHER_TOKEN = 'other-token-0123456789abcdef0123456789abcd';
const WEB_DIR = path.join(__dirname, '..', 'server', 'web');
const T0 = Date.parse('2026-12-02T15:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-web-'));
const CSP = 'default-src \'self\'; img-src \'self\' data:; style-src \'self\'; script-src \'self\'; connect-src \'self\'; '
  + 'frame-ancestors \'none\'; base-uri \'none\'; form-action \'self\'';
const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-frame-options': 'DENY',
};

/**
 * @description Starts createApp() on an ephemeral 127.0.0.1 port.
 * @param {Object} [overrides] createApp options to replace.
 * @returns {Promise<{base: string, port: number, server: http.Server, journal: Object, clock: Object}>} the app
 */
async function listen(overrides = {}) {
  const dir = tmp();
  const events = [];
  const clock = {t: T0};
  const app = createApp({
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    devicesFile: path.join(dir, 'devices.json'),
    journal: {events, write: (event, data = {}) => events.push({event, ...data})},
    now: () => new Date(clock.t),
    sessionFailDelayMs: 0,
    bindAddress: '127.0.0.1',
    port: 0,
    routes: {plan: () => ({body: {reached: true}}), devices: () => ({body: {stored: true}})},
    ...overrides,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const {port} = server.address();
  return {base: `http://127.0.0.1:${port}`, port, server, journal: {events}, clock};
}

/**
 * @description Sends one request with the path exactly as given (no client-side normalisation).
 * @param {number} port Server port.
 * @param {Object} opts {method, path, headers, body, address (default 127.0.0.1)}.
 * @returns {Promise<{status: number, headers: Object, text: string, body: *}>} response
 */
function raw(port, {method = 'GET', path: p = '/', headers = {}, body, address = '127.0.0.1'} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: address, port, method, path: p, headers}, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch(err) {
          parsed = null;
        }
        resolve({status: res.statusCode, headers: res.headers, text, body: parsed});
      });
    });
    req.on('error', reject);
    if(body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * @description POST /v1/session with a JSON body.
 * @param {number} port Server port.
 * @param {*} token Token in the body.
 * @param {Object} [headers] More headers.
 * @returns {Promise<Object>} response
 */
const signIn = (port, token, headers = {}) => raw(port, {
  method: 'POST',
  path: '/v1/session',
  headers: {'content-type': 'application/json', ...headers},
  body: JSON.stringify({token}),
});

/**
 * @description The cookie pair (name=value) of a Set-Cookie response.
 * @param {Object} res Response.
 * @returns {string} cookie header value
 */
const cookieOf = res => String(res.headers['set-cookie'][0]).split(';')[0];

/**
 * @description Asserts the security headers are all there, exactly.
 * @param {Object} res Response.
 * @param {string} what Label.
 */
function assertSecurityHeaders(res, what) {
  for(const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(res.headers[name], value, `${what}: ${name}`);
  }
}

// ---------------------------------------------------------------- cookie

test('the cookie is v1.<expiry>.<HMAC of the expiry under a key derived from the token>', () => {
  const key = cookieKey(TOKEN);
  assert.deepEqual(key, crypto.createHmac('sha256', TOKEN).update('trader-web-cookie-key').digest());
  const {value, header} = issueCookie(key, T0);
  const expiry = Math.floor(T0 / 1000) + 30 * 86400;
  const mac = crypto.createHmac('sha256', key).update(`web-session|v1|${expiry}`).digest('base64url');
  assert.equal(value, `v1.${expiry}.${mac}`);
  assert.equal(MAX_AGE_S, 30 * 86400);
  assert.equal(header, `${COOKIE_NAME}=${value}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`);
  assert.ok(!/secure/i.test(header), 'plain HTTP over WireGuard');
  assert.equal(verifyCookie(value, key, T0), true);
  assert.equal(verifyCookie(value, key, T0 + 29 * 86400e3), true);
});

test('a cookie that is tampered with, expired, another token\'s, another version or malformed is refused', () => {
  const key = cookieKey(TOKEN);
  const {value} = issueCookie(key, T0);
  const [, expiry, mac] = value.split('.');
  const flip = c => (c === 'A' ? 'B' : 'A');
  const bad = {
    'last MAC character': `v1.${expiry}.${mac.slice(0, -1)}${flip(mac.slice(-1))}`,
    'first MAC character': `v1.${expiry}.${flip(mac[0])}${mac.slice(1)}`,
    'expiry moved': `v1.${Number(expiry) + 86400}.${mac}`,
    'other token': issueCookie(cookieKey(OTHER_TOKEN), T0).value,
    'version v2': `v2.${expiry}.${mac}`,
    'version V1': `V1.${expiry}.${mac}`,
    'no version': `${expiry}.${mac}`,
    'extra part': `${value}.x`,
    'short MAC': `v1.${expiry}.${mac.slice(0, -1)}`,
    'long MAC': `${value}A`,
    'MAC in base64': `v1.${expiry}.${Buffer.from(mac, 'base64url').toString('base64')}`,
    'negative expiry': `v1.-${expiry}.${mac}`,
    'expiry not a number': `v1.x${expiry}.${mac}`,
    'empty': '',
    'spaces': ` ${value} `,
  };
  for(const [what, v] of Object.entries(bad)) {
    assert.equal(verifyCookie(v, key, T0), false, what);
  }
  assert.equal(verifyCookie(undefined, key, T0), false);
  assert.equal(verifyCookie(value, key, Number(expiry) * 1000), false, 'expired at its expiry');
  assert.equal(verifyCookie(value, key, T0 + 31 * 86400e3), false, 'expired');
  assert.equal(verifyCookie(value, cookieKey(OTHER_TOKEN), T0), false, 'the token changed');
});

test('the cookie MAC is compared in constant time', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'web-session.js'), 'utf8');
  assert.match(src, /timingSafeEqual/);
  const calls = [];
  const orig = crypto.timingSafeEqual;
  crypto.timingSafeEqual = (a, b) => {
    calls.push([a.length, b.length]);
    return orig(a, b);
  };
  try {
    const key = cookieKey(TOKEN);
    const {value} = issueCookie(key, T0);
    verifyCookie(value, key, T0);
    verifyCookie(`${value.slice(0, -1)}A`, key, T0);
  } finally {
    crypto.timingSafeEqual = orig;
  }
  assert.deepEqual(calls, [[43, 43], [43, 43]]);
});

test('the session cookie is found among others; any other name is ignored', () => {
  assert.equal(sessionCookieOf(`a=1; ${COOKIE_NAME}=v1.2.abc; b=2`), 'v1.2.abc');
  assert.deepEqual(sessionCookieOf(`x${COOKIE_NAME}=v1.2.abc`), null);
  assert.equal(sessionCookieOf(undefined), null);
  assert.equal(sessionCookieOf(''), null);
});

test('every session cookie of the header is found, up to 4, in order', () => {
  const pairs = n => Array.from({length: n}, (_, i) => `${COOKIE_NAME}=v${i}`).join('; ');
  assert.deepEqual(sessionCookiesOf(`a=1; ${COOKIE_NAME}=x; b=2; ${COOKIE_NAME}=y`), ['x', 'y']);
  assert.deepEqual(sessionCookiesOf(pairs(4)), ['v0', 'v1', 'v2', 'v3']);
  assert.deepEqual(sessionCookiesOf(pairs(6)), ['v0', 'v1', 'v2', 'v3']);
  assert.deepEqual(sessionCookiesOf(`x${COOKIE_NAME}=v1.2.abc`), []);
  assert.deepEqual(sessionCookiesOf(undefined), []);
  assert.deepEqual(sessionCookiesOf('x'.repeat(9000)), []);
});

test('auth: any of up to 4 session cookies may be the valid one (an old cookie of another path stays behind)', async () => {
  const {port, server} = await listen();
  try {
    const good = cookieOf(await signIn(port, TOKEN));
    const stale = `${COOKIE_NAME}=${issueCookie(cookieKey(OTHER_TOKEN), T0).value}`;
    const read = cookie => raw(port, {path: '/v1/plan', headers: {cookie}}).then(r => r.status);
    assert.equal(await read(`${stale}; ${good}`), 200, 'second');
    assert.equal(await read(`${stale}; ${COOKIE_NAME}=junk; ${stale}; ${good}`), 200, 'fourth');
    assert.equal(await read(`${stale}; ${stale}; ${stale}; ${stale}; ${good}`), 401, 'fifth is not looked at');
    assert.equal(await read(`${stale}; ${COOKIE_NAME}=junk`), 401, 'none valid');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- sign-in

test('a cookie in its last 10 days is renewed on an authenticated read; a younger one, a Bearer read or a 401 is not', async () => {
  const {port, server, clock} = await listen();
  try {
    const key = cookieKey(TOKEN);
    const cookieAt = t => `${COOKIE_NAME}=${issueCookie(key, t).value}`;
    const old = await raw(port, {path: '/v1/plan', headers: {cookie: cookieAt(clock.t - (21 * 86400e3))}});
    assert.equal(old.status, 200);
    const [renewed] = old.headers['set-cookie'];
    assert.match(renewed, new RegExp(`^${COOKIE_NAME}=v1\\.\\d+\\.[\\w-]{43}; Max-Age=${MAX_AGE_S}; Path=/; HttpOnly; SameSite=Strict$`));
    assert.equal(verifyCookie(renewed.split(';')[0].split('=')[1], key, clock.t + (25 * 86400e3)), true, 'good for 30 days');
    const young = await raw(port, {path: '/v1/plan', headers: {cookie: cookieAt(clock.t - (19 * 86400e3))}});
    assert.equal(young.headers['set-cookie'], undefined, '11 days left');
    const bearer = await raw(port, {path: '/v1/plan', headers: {authorization: `Bearer ${TOKEN}`}});
    assert.equal(bearer.headers['set-cookie'], undefined);
    const bad = await raw(port, {path: '/v1/plan', headers: {cookie: `${COOKIE_NAME}=${issueCookie(cookieKey(OTHER_TOKEN), clock.t - (25 * 86400e3)).value}`}});
    assert.equal(bad.status, 401);
    assert.equal(bad.headers['set-cookie'], undefined);
  } finally {
    server.close();
  }
});

test('sign-in: the right token gives a cookie that reads the API; logout clears it', async () => {
  const {port, server} = await listen();
  try {
    const ok = await signIn(port, TOKEN);
    assert.equal(ok.status, 204);
    assert.equal(ok.text, '');
    assert.equal(ok.headers['cache-control'], 'no-store');
    const [setCookie] = ok.headers['set-cookie'];
    assert.match(setCookie, new RegExp(`^${COOKIE_NAME}=v1\\.\\d+\\.[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict$`));
    const cookie = cookieOf(ok);
    const read = await raw(port, {path: '/v1/plan', headers: {cookie}});
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, {reached: true});
    const out = await raw(port, {method: 'POST', path: '/v1/session/logout', headers: {'content-type': 'application/json', cookie}});
    assert.equal(out.status, 204);
    assert.deepEqual(out.headers['set-cookie'], [`${COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`]);
    assert.equal((await raw(port, {path: '/v1/plan'})).status, 401, 'without the cookie');
  } finally {
    server.close();
  }
});

test('sign-in: a wrong token is 401 after a fixed delay, whatever its length', async () => {
  const {port, server} = await listen({sessionFailDelayMs: 400});
  try {
    const times = [];
    for(const token of ['x', TOKEN.slice(0, -1), `${TOKEN.slice(0, -1)}X`, `${TOKEN}${'y'.repeat(500)}`, '']) {
      const t = process.hrtime.bigint();
      const r = await signIn(port, token);
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
      assert.equal(r.status, 401, token);
      assert.deepEqual(r.body, {error: 'unauthorized'});
      assert.equal(r.headers['set-cookie'], undefined);
    }
    for(const ms of times) {
      assert.ok(ms >= 395 && ms < 700, `${times}`);
    }
    assert.ok(Math.max(...times) - Math.min(...times) < 150, `${times}`);
  } finally {
    server.close();
  }
});

test('sign-in: JSON only, at most 1 KB, a string token', async () => {
  const {port, server} = await listen();
  try {
    const form = await raw(port, {method: 'POST', path: '/v1/session', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: `token=${TOKEN}`});
    assert.equal(form.status, 415);
    assert.deepEqual(form.body, {error: 'unsupported_media_type'});
    const plain = await raw(port, {method: 'POST', path: '/v1/session', headers: {'content-type': 'text/plain'}, body: JSON.stringify({token: TOKEN})});
    assert.equal(plain.status, 415, 'a cross-site form or no-cors fetch can send text/plain');
    const none = await raw(port, {method: 'POST', path: '/v1/session', body: JSON.stringify({token: TOKEN})});
    assert.equal(none.status, 415);
    const charset = await signIn(port, TOKEN, {'content-type': 'application/json; charset=utf-8'});
    assert.equal(charset.status, 204);
    const big = await raw(port, {method: 'POST', path: '/v1/session', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: TOKEN, pad: 'p'.repeat(1100)})});
    assert.equal(big.status, 413);
    for(const body of ['{nope', '[]', '"x"', 'null', JSON.stringify({token: 5}), JSON.stringify({})]) {
      const r = await raw(port, {method: 'POST', path: '/v1/session', headers: {'content-type': 'application/json'}, body});
      assert.equal(r.status, 400, body);
      assert.deepEqual(r.body, {error: 'bad_request'});
    }
    const logout = await raw(port, {method: 'POST', path: '/v1/session/logout', headers: {'content-type': 'text/plain'}});
    assert.equal(logout.status, 415);
  } finally {
    server.close();
  }
});

test('CSRF: a POST from another origin is refused; a cross-site read without the cookie is still 401', async () => {
  const {port, server} = await listen();
  try {
    const own = `http://127.0.0.1:${port}`;
    for(const origin of ['http://evil.example', 'null', `https://127.0.0.1:${port}`, 'http://127.0.0.1:1', `${own}.evil.example`]) {
      const r = await signIn(port, TOKEN, {origin});
      assert.equal(r.status, 403, origin);
      assert.deepEqual(r.body, {error: 'forbidden'});
      assert.equal(r.headers['set-cookie'], undefined);
      const out = await raw(port, {method: 'POST', path: '/v1/session/logout', headers: {'content-type': 'application/json', origin}});
      assert.equal(out.status, 403, `logout ${origin}`);
    }
    const crossSite = await signIn(port, TOKEN, {'sec-fetch-site': 'cross-site'});
    assert.equal(crossSite.status, 403);
    assert.equal((await signIn(port, TOKEN, {origin: own})).status, 204, 'its own origin');
    assert.equal((await signIn(port, TOKEN, {'origin': own, 'sec-fetch-site': 'same-origin'})).status, 204);
    assert.equal((await signIn(port, TOKEN)).status, 204, 'no Origin (not a browser)');
    // A cross-site page gets no SameSite=Strict cookie: its reads and device registrations need the token.
    assert.equal((await raw(port, {path: '/v1/plan', headers: {origin: 'http://evil.example'}})).status, 401);
    const cookie = cookieOf(await signIn(port, TOKEN));
    const device = await raw(port, {method: 'POST', path: '/v1/devices', headers: {'content-type': 'application/json', cookie}, body: '{}'});
    assert.equal(device.status, 401, 'devices take the Bearer header only');
    const bearer = await raw(port, {method: 'POST', path: '/v1/devices', headers: {authorization: `Bearer ${TOKEN}`}, body: '{}'});
    assert.equal(bearer.status, 200);
  } finally {
    server.close();
  }
});

test('auth: a tampered, expired or other token\'s cookie is 401; Bearer still works; the token changing logs out', async () => {
  const {port, server, clock} = await listen();
  try {
    const cookie = cookieOf(await signIn(port, TOKEN));
    const [, value] = cookie.split('=');
    const tampered = `${COOKIE_NAME}=${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`;
    assert.equal((await raw(port, {path: '/v1/plan', headers: {cookie: tampered}})).status, 401);
    const other = `${COOKIE_NAME}=${issueCookie(cookieKey(OTHER_TOKEN), clock.t).value}`;
    assert.equal((await raw(port, {path: '/v1/plan', headers: {cookie: other}})).status, 401);
    assert.equal((await raw(port, {path: '/v1/plan', headers: {cookie: `other=${value}`}})).status, 401, 'another name');
    assert.equal((await raw(port, {path: '/v1/plan', headers: {cookie: `junk; ${cookie}`}})).status, 200);
    assert.equal((await raw(port, {path: '/v1/plan', headers: {authorization: `Bearer ${TOKEN}`}})).status, 200, 'iOS');
    assert.equal(
      (await raw(port, {path: '/v1/plan', headers: {authorization: 'Bearer wrong', cookie}})).status, 
      200,
      'a valid cookie is enough',
    );
    clock.t += 30 * 86400e3;
    assert.equal((await raw(port, {path: '/v1/plan', headers: {cookie}})).status, 401, 'expired after 30 days');
  } finally {
    server.close();
  }
  const changed = await listen({token: OTHER_TOKEN});
  try {
    const cookie = `${COOKIE_NAME}=${issueCookie(cookieKey(TOKEN), T0).value}`;
    assert.equal((await raw(changed.port, {path: '/v1/plan', headers: {cookie}})).status, 401);
  } finally {
    changed.server.close();
  }
  const restarted = await listen();
  try {
    const cookie = `${COOKIE_NAME}=${issueCookie(cookieKey(TOKEN), T0).value}`;
    assert.equal((await raw(restarted.port, {path: '/v1/plan', headers: {cookie}})).status, 200, 'a restart keeps it');
  } finally {
    restarted.server.close();
  }
});

test('sign-in: 10 attempts an hour per address, on top of 60 requests a minute', async () => {
  const {port, server, clock} = await listen();
  try {
    for(let i = 0; i < 9; i++) {
      assert.equal((await signIn(port, 'wrong')).status, 401, `attempt ${i}`);
    }
    assert.equal((await signIn(port, TOKEN)).status, 204, 'the tenth');
    const limited = await signIn(port, TOKEN);
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, {error: 'rate_limited'});
    assert.ok(Number(limited.headers['retry-after']) > 60, limited.headers['retry-after']);
    assert.equal(
      (await raw(port, {path: '/v1/plan', headers: {authorization: `Bearer ${TOKEN}`}})).status, 
      200,
      'other requests go on',
    );
    clock.t += 59 * 60e3;
    assert.equal((await signIn(port, TOKEN)).status, 429, 'within the hour');
    clock.t += 61e3;
    assert.equal((await signIn(port, TOKEN)).status, 204, 'an hour later');
  } finally {
    server.close();
  }
  const minute = await listen();
  try {
    for(let i = 0; i < 59; i++) {
      assert.equal((await raw(minute.port, {path: '/v1/plan'})).status, 401, `request ${i}`);
    }
    assert.equal((await signIn(minute.port, TOKEN)).status, 204, 'the 60th request this minute without a token or cookie');
    assert.equal((await signIn(minute.port, TOKEN)).status, 429, 'sign-ins count toward the 60 a minute');
    assert.equal((await raw(minute.port, {path: '/v1/health'})).status, 200);
  } finally {
    minute.server.close();
  }
});

test('the token and the cookie are never journaled or sent back', async () => {
  const {port, server, journal} = await listen({
    routes: {
      plan: ({req}) => ({body: {echo: req.headers.cookie, Cookie: 'x', session: 'kept'}}),
      holdings: ({req}) => {
        throw new Error(`boom ${req.headers.cookie} ${TOKEN}`);
      },
    },
  });
  try {
    const cookie = cookieOf(await signIn(port, TOKEN));
    const [, value] = cookie.split('=');
    const r = await raw(port, {path: '/v1/plan', headers: {cookie}});
    assert.ok(!r.text.includes(value), r.text);
    assert.equal(r.body.Cookie, '[REDACTED]');
    assert.equal(r.body.session, 'kept');
    assert.equal((await raw(port, {path: '/v1/holdings', headers: {cookie}})).status, 500);
    await signIn(port, 'wrong-token-attempt');
    const text = JSON.stringify(journal.events);
    assert.ok(journal.events.length > 0);
    assert.ok(!text.includes(value) && !text.includes(value.split('.')[2]), text);
    assert.ok(!text.includes(TOKEN), text);
    assert.ok(!text.includes('wrong-token-attempt'), text);
  } finally {
    server.close();
  }
  assert.equal(redactBody({a: ['see v1.1795000000.abcdefghijABCDEFGHIJ0123456789_-abcdefghijk now']}).a[0], 'see [REDACTED] now');
});

// ---------------------------------------------------------------- static files

test('static: / and /index.html serve the shell without auth; assets with their version are cached a day', async () => {
  const {port, server} = await listen();
  const files = loadWebFiles(WEB_DIR);
  try {
    for(const p of ['/', '/index.html']) {
      const r = await raw(port, {path: p});
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.match(r.headers.etag, /^"[0-9a-f]{64}"$/);
      assert.match(r.text, /<!doctype html>/i);
      assert.ok(!/\{\{/.test(r.text), 'every placeholder filled');
      assert.ok(!/<script>|<style|\sstyle=|\son[a-z]+=/i.test(r.text), 'no inline scripts or styles');
      assertSecurityHeaders(r, p);
    }
    const shell = (await raw(port, {path: '/'})).text;
    const touch = files.asset('apple-touch-icon.png');
    assert.ok(shell.includes(`<link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png?v=${touch.version}">`));
    const png = await new Promise((resolve, reject) => {
      http.get({host: '127.0.0.1', port, path: `/assets/apple-touch-icon.png?v=${touch.version}`}, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({headers: res.headers, body: Buffer.concat(chunks)}));
      }).on('error', reject);
    });
    assert.equal(png.headers['content-type'], 'image/png');
    assert.deepEqual(png.body, touch.body);
    assert.equal(png.body.subarray(1, 4).toString(), 'PNG');
    assert.deepEqual([png.body.readUInt32BE(16), png.body.readUInt32BE(20)], [180, 180], 'a 180 px square (IHDR)');
    const types = {
      'app.css': 'text/css; charset=utf-8',
      'app.js': 'text/javascript; charset=utf-8',
      'icon.svg': 'image/svg+xml',
      'manifest.webmanifest': 'application/manifest+json',
    };
    for(const [name, type] of Object.entries(types)) {
      const {version, etag} = files.asset(name);
      assert.match(version, /^[0-9a-f]{16}$/);
      assert.ok(shell.includes(`/assets/${name}?v=${version}`), `the shell references ${name} with its version`);
      const r = await raw(port, {path: `/assets/${name}?v=${version}`});
      assert.equal(r.status, 200, name);
      assert.equal(r.headers['content-type'], type);
      assert.equal(r.headers['cache-control'], 'public, max-age=86400, immutable');
      assert.equal(r.headers.etag, etag);
      assert.equal(r.text, files.asset(name).body.toString('utf8'));
      assert.equal(etag, `"${crypto.createHash('sha256').update(r.text).digest('hex')}"`);
      assertSecurityHeaders(r, name);
      for(const q of ['', '?v=0000000000000000', `?v=${version}x`, '?x=1']) {
        assert.equal((await raw(port, {path: `/assets/${name}${q}`})).headers['cache-control'], 'no-store', `${name}${q}`);
      }
      const again = await raw(port, {path: `/assets/${name}?v=${version}`, headers: {'if-none-match': etag}});
      assert.equal(again.status, 304);
      assert.equal(again.text, '');
      assertSecurityHeaders(again, `${name} 304`);
    }
    assert.equal(files.asset('index.html'), null, 'the shell is not an asset');
  } finally {
    server.close();
  }
});

test('static: HEAD gives the headers without a body; API reads take HEAD too', async () => {
  const {port, server} = await listen();
  try {
    const get = await raw(port, {path: '/assets/app.js'});
    const head = await raw(port, {method: 'HEAD', path: '/assets/app.js'});
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
    assert.equal(head.headers.etag, get.headers.etag);
    assert.equal((await raw(port, {method: 'HEAD', path: '/'})).status, 200);
    const api = await raw(port, {method: 'HEAD', path: '/v1/plan', headers: {authorization: `Bearer ${TOKEN}`}});
    assert.equal(api.status, 200);
    assert.equal(api.text, '');
    assert.equal((await raw(port, {method: 'HEAD', path: '/v1/plan'})).status, 401);
    assert.equal((await raw(port, {method: 'HEAD', path: '/v1/health'})).status, 200);
  } finally {
    server.close();
  }
});

test('static: only the allowlist; traversal, encodings and odd names are 404', async () => {
  const {port, server} = await listen();
  try {
    const attempts = [
      '/assets/../app.js', '/assets/../index.html', '/assets/..%2fapp.js', '/assets/%2e%2e/app.js', '/assets/%2e%2e%2fapp.js',
      '/assets/%252e%252e%252fapp.js', '/assets/app%2ejs', '/assets/%61pp.js', '/assets/..\\app.js', '/assets/.\\app.js',
      '/assets/app.js%00', '/assets/app.js%00.css', '/assets/app.js/', '/assets/./app.js', '/assets//app.js', '/assets/APP.JS',
      `/assets/${'a'.repeat(300)}.js`, `/assets/${'a/'.repeat(100)}app.js`, '/assets/', '/assets', '/assets/index.html',
      '/assets/../../../../etc/passwd', '/assets/%2e%2e/%2e%2e/etc/passwd', '/assets/web/app.js', '/assets/views/../app.js',
      '/app.js', '/app.css', '/index.htm', '/index.html/', '//index.html', '/assets/.app.js', '/assets/app.js~',
    ];
    for(const p of attempts) {
      const r = await raw(port, {path: p});
      assert.ok(r.status === 404 || r.status === 401, `${p}: ${r.status}`);
      assert.ok(!r.text.includes('Placeholder'), p);
      if(p.startsWith('/assets')) {
        assert.equal(r.status, 404, p);
        assert.deepEqual(r.body, {error: 'not_found'}, p);
      }
      assertSecurityHeaders(r, p);
    }
    const authed = {authorization: `Bearer ${TOKEN}`};
    for(const p of ['/app.js', '/index.htm', '//index.html', '/v1/../app.js', '/%2e%2e/server/app.js']) {
      assert.equal((await raw(port, {path: p, headers: authed})).status, 404, p);
    }
  } finally {
    server.close();
  }
});

test('static: the allowlist is listed once at startup; symlinks, subfolders not listed and other types are left out', async () => {
  const web = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'secret.js'), 'secret');
  fs.mkdirSync(path.join(outside, 'lib'));
  fs.writeFileSync(path.join(outside, 'lib', 'linked.js'), 'linked');
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><link rel="stylesheet" href="{{asset:app.css}}">'
    + '<script type="module" src="{{asset:views/home.js}}"></script>');
  fs.writeFileSync(path.join(web, 'app.css'), 'body{}');
  fs.writeFileSync(path.join(web, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(web, 'notes.txt'), 'not served');
  fs.writeFileSync(path.join(web, 'data.json'), '{}');
  fs.writeFileSync(path.join(web, '.hidden.js'), 'hidden');
  fs.symlinkSync(path.join(outside, 'secret.js'), path.join(web, 'link.js'));
  fs.mkdirSync(path.join(web, 'views'));
  fs.writeFileSync(path.join(web, 'views', 'home.js'), 'export default 1;');
  fs.mkdirSync(path.join(web, 'views', 'deeper'));
  fs.writeFileSync(path.join(web, 'views', 'deeper', 'x.js'), 'deep');
  fs.symlinkSync(path.join(outside, 'secret.js'), path.join(web, 'views', 'link.js'));
  fs.symlinkSync(path.join(outside, 'lib'), path.join(web, 'lib'));
  fs.mkdirSync(path.join(web, 'other'));
  fs.writeFileSync(path.join(web, 'other', 'y.js'), 'other');
  const {port, server} = await listen({webDir: web});
  try {
    const files = loadWebFiles(web);
    assert.deepEqual(files.names(), ['app.css', 'logo.png', 'views/home.js']);
    const home = await raw(port, {path: `/assets/views/home.js?v=${files.asset('views/home.js').version}`});
    assert.equal(home.status, 200);
    assert.equal(home.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(home.headers['cache-control'], 'public, max-age=86400, immutable');
    assert.equal((await raw(port, {path: '/assets/logo.png'})).headers['content-type'], 'image/png');
    for(const p of ['/assets/link.js', '/assets/views/link.js', '/assets/lib/linked.js', '/assets/notes.txt',
      '/assets/data.json', '/assets/.hidden.js', '/assets/views/deeper/x.js', '/assets/other/y.js', '/assets/views%2fhome.js']) {
      const r = await raw(port, {path: p});
      assert.equal(r.status, 404, p);
      assert.ok(!/secret|linked|deep|other|hidden/.test(r.text), p);
    }
    fs.writeFileSync(path.join(web, 'app.css'), 'changed{}');
    fs.writeFileSync(path.join(web, 'late.js'), 'late');
    assert.equal((await raw(port, {path: '/assets/app.css'})).text, 'body{}', 'read once at startup');
    assert.equal((await raw(port, {path: '/assets/late.js'})).status, 404, 'listed once at startup');
  } finally {
    server.close();
  }
  fs.writeFileSync(path.join(web, 'index.html'), '<link href="{{asset:missing.css}}">');
  assert.throws(() => loadWebFiles(web), /missing\.css/);
  fs.rmSync(path.join(web, 'index.html'));
  fs.symlinkSync(path.join(outside, 'secret.js'), path.join(web, 'index.html'));
  assert.throws(() => loadWebFiles(web), /index\.html/);
});

// ---------------------------------------------------------------- methods and headers

test('methods: GET and HEAD only, but for POST on devices, session and logout', async () => {
  const {port, server} = await listen();
  try {
    const auth = {authorization: `Bearer ${TOKEN}`};
    for(const [method, p] of [['POST', '/'], ['PUT', '/index.html'], ['DELETE', '/assets/app.css'], ['POST', '/assets/app.js'],
      ['POST', '/v1/plan'], ['OPTIONS', '/v1/plan'], ['GET', '/v1/session'], ['HEAD', '/v1/session/logout'],
      ['PUT', '/v1/session'], ['GET', '/v1/devices'], ['PATCH', '/v1/devices'], ['POST', '/v1/health']]) {
      const r = await raw(port, {method, path: p, headers: auth});
      assert.equal(r.status, 405, `${method} ${p}`);
      assertSecurityHeaders(r, `${method} ${p}`);
      assert.ok(r.headers.allow, `${method} ${p} allow`);
    }
    assert.equal((await raw(port, {method: 'POST', path: '/v1/plan', headers: auth})).headers.allow, 'GET, HEAD');
    assert.equal((await raw(port, {method: 'GET', path: '/v1/session'})).headers.allow, 'POST');
  } finally {
    server.close();
  }
});

test('headers: the security headers are on every response, JSON, static, errors and health alike', async () => {
  const {port, server, clock} = await listen({
    routes: {
      plan: () => ({body: {}}),
      holdings: () => {
        throw new Error('boom');
      },
    },
  });
  try {
    const auth = {authorization: `Bearer ${TOKEN}`};
    const cookie = cookieOf(await signIn(port, TOKEN));
    const cases = [
      ['GET', '/v1/health', {}, 200],
      ['GET', '/', {}, 200],
      ['GET', '/assets/app.css', {}, 200],
      ['GET', '/assets/nope.css', {}, 404],
      ['GET', '/v1/plan', auth, 200],
      ['GET', '/v1/plan', {cookie}, 200],
      ['GET', '/v1/plan', {}, 401],
      ['GET', '/v1/holdings', auth, 500],
      ['GET', '/v1/overview', auth, 501],
      ['GET', '/v1/nope', auth, 404],
      ['POST', '/v1/plan', auth, 405],
      ['POST', '/v1/session/logout', {'content-type': 'application/json'}, 204],
      ['POST', '/v1/session', {'content-type': 'application/json', 'origin': 'http://evil.example'}, 403],
      ['POST', '/v1/session', {'content-type': 'text/plain'}, 415],
    ];
    for(const [method, p, headers, status] of cases) {
      const r = await raw(port, {method, path: p, headers});
      assert.equal(r.status, status, `${method} ${p}`);
      assertSecurityHeaders(r, `${method} ${p}`);
      if(!p.startsWith('/assets/app')) {
        assert.equal(r.headers['cache-control'], 'no-store', `${method} ${p}`);
      }
    }
    clock.t += 1;
    for(let i = 0; i < 300; i++) {
      await raw(port, {path: '/v1/plan', headers: auth});
    }
    const limited = await raw(port, {path: '/v1/plan', headers: auth});
    assert.equal(limited.status, 429);
    assertSecurityHeaders(limited, '429');
  } finally {
    server.close();
  }
});

test('read-only: loading the web files, signing in and serving them write, create or lock nothing (fs spy)', async () => {
  const dir = tmp();
  const deps = {
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    devicesFile: path.join(dir, 'devices.json'),
    journal: {write: () => {}},
    sessionFailDelayMs: 0,
    bindAddress: '127.0.0.1',
    port: 0,
  };
  const server = http.createServer();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const {port} = server.address();
    const writes = await fsWrites(async () => {
      server.on('request', createApp(deps));
      const cookie = cookieOf(await signIn(port, TOKEN));
      await signIn(port, 'wrong');
      for(const p of ['/', '/index.html', '/assets/app.js', '/assets/nope.js', '/v1/plan']) {
        await raw(port, {path: p, headers: {cookie}});
      }
      await raw(port, {method: 'POST', path: '/v1/session/logout', headers: {'content-type': 'application/json'}});
    });
    assert.deepEqual(writes, []);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- static limit, module versions, Host allowlist

test('static requests have their own limit of 600 a minute and leave the 300 a minute to the API', async () => {
  const {port, server, clock} = await listen();
  try {
    const auth = {authorization: `Bearer ${TOKEN}`};
    for(let i = 0; i < 600; i++) {
      const p = ['/', '/index.html', '/assets/app.js', '/assets/nope.js'][i % 4];
      assert.notEqual((await raw(port, {path: p})).status, 429, `static ${i}`);
    }
    const limited = await raw(port, {path: '/assets/app.css'});
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, {error: 'rate_limited'});
    assertSecurityHeaders(limited, 'static 429');
    for(let i = 0; i < 300; i++) {
      assert.equal((await raw(port, {path: '/v1/plan', headers: auth})).status, 200, `api ${i}: static requests do not count`);
    }
    assert.equal((await raw(port, {path: '/v1/plan', headers: auth})).status, 429);
    clock.t += 61e3;
    assert.equal((await raw(port, {path: '/'})).status, 200, 'a minute later');
  } finally {
    server.close();
  }
});

test('static: {{asset:name}} in html, css, js and the manifest gives the name with its version; versions cascade', () => {
  const web = tmp();
  fs.writeFileSync(path.join(web, 'index.html'), '<html data-x="1"><script type="module" src="{{asset:app.js}}"></script>');
  fs.writeFileSync(path.join(web, 'app.js'), 'import home from \'{{asset:views/home.js}}\';\nexport default home;\n');
  fs.mkdirSync(path.join(web, 'views'));
  fs.mkdirSync(path.join(web, 'lib'));
  fs.writeFileSync(path.join(web, 'views', 'home.js'), 'import {fmt} from \'{{asset:lib/format.js}}\';\nexport default fmt;\n');
  fs.writeFileSync(path.join(web, 'lib', 'format.js'), 'export const fmt = v => String(v);\n');
  fs.writeFileSync(path.join(web, 'app.css'), '.x { background: url("{{asset:icon.svg}}"); }');
  fs.writeFileSync(path.join(web, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(web, 'manifest.webmanifest'), '{"icons": [{"src": "{{asset:icon.svg}}"}]}');
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const first = loadWebFiles(web);
  const format = first.asset('lib/format.js');
  const home = first.asset('views/home.js');
  const app = first.asset('app.js');
  assert.equal(home.body.toString(), `import {fmt} from '/assets/lib/format.js?v=${format.version}';\nexport default fmt;\n`);
  assert.equal(home.etag, `"${sha(home.body)}"`, 'the version is of what is served');
  assert.equal(app.body.toString(), `import home from '/assets/views/home.js?v=${home.version}';\nexport default home;\n`);
  assert.match(first.shell.body.toString(), new RegExp(`/assets/app\\.js\\?v=${app.version}`));
  const icon = first.asset('icon.svg').version;
  assert.equal(first.asset('app.css').body.toString(), `.x { background: url("/assets/icon.svg?v=${icon}"); }`);
  assert.equal(first.asset('manifest.webmanifest').body.toString(), `{"icons": [{"src": "/assets/icon.svg?v=${icon}"}]}`);
  fs.writeFileSync(path.join(web, 'lib', 'format.js'), 'export const fmt = v => String(v).trim();\n');
  const second = loadWebFiles(web);
  assert.notEqual(second.asset('views/home.js').version, home.version, 'a changed import changes its importer');
  assert.notEqual(second.asset('app.js').version, app.version, 'and so on up');
  fs.writeFileSync(path.join(web, 'lib', 'format.js'), 'import \'{{asset:views/home.js}}\';\n');
  assert.throws(() => loadWebFiles(web), /cycle/);
  fs.writeFileSync(path.join(web, 'lib', 'format.js'), 'import \'{{asset:lib/nope.js}}\';\n');
  assert.throws(() => loadWebFiles(web), /lib\/nope\.js/);
});

test('the real web files: every reference to an asset carries its version', async () => {
  const files = loadWebFiles(WEB_DIR);
  for(const file of [files.shell, ...files.names().filter(n => !n.endsWith('.png')).map(n => files.asset(n))]) {
    const {name} = file;
    const text = file.body.toString();
    assert.ok(!/\{\{/.test(text), `${name}: every placeholder filled`);
    for(const m of text.matchAll(/\/assets\/[^"'\s)?]+(\?v=[0-9a-f]{16})?/g)) {
      assert.ok(m[1], `${name}: ${m[0]} has its version`);
    }
  }
  assert.match(files.asset('manifest.webmanifest').body.toString(), /\/assets\/icon\.svg\?v=/);
});

test('Host: only <bindAddress>:<port> is served; anything else is 421 before anything, health included', async () => {
  assert.equal(allowedHostOf('10.0.0.5', 8787), '10.0.0.5:8787');
  assert.equal(allowedHostOf('10.0.0.5', 80), '10.0.0.5');
  assert.equal(allowedHostOf('fd00::5', 8787), '[fd00::5]:8787');
  assert.equal(allowedHostOf('fd00::5', 80), '[fd00::5]');
  const base = {token: TOKEN, limits: makeLimits(), logDir: tmp(), journal: {write: () => {}}};
  assert.throws(() => createApp({...base, port: 8787}), /bind address/);
  assert.throws(() => createApp({...base, bindAddress: 'localhost', port: 8787}), /bind address/);
  assert.throws(() => createApp({...base, bindAddress: '10.0.0.5', port: 70000}), /port/);
  assert.throws(() => createApp({...base, bindAddress: '10.0.0.5'}), /port/);
  const {port, server, journal} = await listen();
  try {
    const own = `127.0.0.1:${port}`;
    for(const host of ['evil.example', '127.0.0.1', `127.0.0.1:${port + 1}`, `localhost:${port}`, `${own}.evil.example`,
      `127.0.0.2:${port}`, `${own}:1`, `${own}/`, `[::1]:${port}`]) {
      for(const [method, p] of [['GET', '/v1/health'], ['GET', '/'], ['GET', '/assets/app.js'], ['GET', '/v1/plan'],
        ['POST', '/v1/session']]) {
        const r = await raw(port, {
          method,
          path: p,
          headers: {'host': host, 'authorization': `Bearer ${TOKEN}`, 'content-type': 'application/json'},
          body: method === 'POST' ? JSON.stringify({token: TOKEN}) : undefined,
        });
        assert.equal(r.status, 421, `${JSON.stringify(host)} ${p}`);
        assert.deepEqual(r.body, {error: 'misdirected'});
        assert.equal(r.headers['set-cookie'], undefined);
        assertSecurityHeaders(r, `421 ${host}`);
        assert.equal(r.headers['cache-control'], 'no-store');
      }
    }
    assert.equal(journal.events.length, 0, 'nothing is journaled');
    assert.equal((await raw(port, {path: '/v1/health', headers: {host: own}})).status, 200);
    assert.equal((await signIn(port, TOKEN, {origin: `http://${own}`})).status, 204, 'the allowed origin');
  } finally {
    server.close();
  }
});

test('Host: the Origin of a sign-in must be the allowed host\'s, whatever Host says', async () => {
  const app = createApp({
    stateDir: tmp(),
    logDir: tmp(),
    reportsDir: tmp(),
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    journal: {write: () => {}},
    sessionFailDelayMs: 0,
    bindAddress: '10.0.0.5',
    port: 8787,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const {port} = server.address();
    const headers = {'host': '10.0.0.5:8787', 'content-type': 'application/json'};
    assert.equal((await raw(port, {path: '/v1/health', headers: {host: '10.0.0.5:8787'}})).status, 200);
    assert.equal((await raw(port, {path: '/v1/health'})).status, 421, 'its own loopback address is not its host');
    const ok = await raw(port, {method: 'POST', path: '/v1/session', headers: {...headers, origin: 'http://10.0.0.5:8787'}, body: JSON.stringify({token: TOKEN})});
    assert.equal(ok.status, 204);
    const other = await raw(port, {method: 'POST', path: '/v1/session', headers: {...headers, origin: `http://127.0.0.1:${port}`}, body: JSON.stringify({token: TOKEN})});
    assert.equal(other.status, 403);
  } finally {
    server.close();
  }
});

test('Host: startServer on the loopback test path allows its own host and port', async () => {
  const dir = tmp();
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    listInterfaces: () => ({lo0: [{address: '127.0.0.1'}]}),
    journal: {write: () => {}},
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    devicesFile: path.join(dir, 'devices.json'),
    routes: {plan: () => ({body: {reached: true}})},
  });
  try {
    await handle.ready;
    const {port} = handle.address();
    const r = await raw(port, {path: '/v1/plan', headers: {authorization: `Bearer ${TOKEN}`}});
    assert.equal(r.status, 200);
    assert.equal((await raw(port, {path: '/v1/health', headers: {host: `localhost:${port}`}})).status, 421);
  } finally {
    await handle.close();
  }
});

// ---------------------------------------------------------------- several bind addresses and host names

/**
 * @description createApp() options for the host-name tests, on a fixed port 8787 (the test listens elsewhere).
 * @param {Object} [overrides]
 * @returns {Object} options
 */
const namedApp = (overrides = {}) => ({
  stateDir: tmp(),
  logDir: tmp(),
  reportsDir: tmp(),
  limits: makeLimits(),
  config: {},
  alpaca: {},
  token: TOKEN,
  journal: {write: () => {}},
  sessionFailDelayMs: 0,
  bindAddresses: ['10.0.0.100', '192.168.1.208'],
  hostNames: ['trader.home.arpa'],
  port: 8787,
  ...overrides,
});

test('Host: every bind address and every host name with the port is allowed; nothing else', async () => {
  assert.deepEqual(
    [...allowedHostsOf(['10.0.0.100', 'fd00::5'], ['trader.home.arpa'], 8787)],
    ['10.0.0.100:8787', '[fd00::5]:8787', 'trader.home.arpa:8787'],
  );
  assert.deepEqual([...allowedHostsOf(['10.0.0.100'], ['trader.home.arpa'], 80)], ['10.0.0.100', 'trader.home.arpa']);
  const server = http.createServer(createApp(namedApp()));
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const {port} = server.address();
    for(const host of ['10.0.0.100:8787', '192.168.1.208:8787', 'trader.home.arpa:8787']) {
      assert.equal((await raw(port, {path: '/v1/health', headers: {host}})).status, 200, host);
      const r = await raw(port, {path: '/v1/plan', headers: {host, authorization: `Bearer ${TOKEN}`}});
      assert.notEqual(r.status, 421, host);
    }
    for(const host of ['trader.home.arpa', 'trader.home.arpa:8788', 'TRADER.home.arpa:8787', 'trader.home.arpa.:8787',
      'evil.trader.home.arpa:8787', 'trader.home.arpa.evil.example:8787', 'evil.example:8787', '10.0.0.101:8787',
      `127.0.0.1:${port}`]) {
      for(const [method, p] of [['GET', '/v1/health'], ['GET', '/'], ['POST', '/v1/session']]) {
        const r = await raw(port, {
          method,
          path: p,
          headers: {'host': host, 'content-type': 'application/json'},
          body: method === 'POST' ? JSON.stringify({token: TOKEN}) : undefined,
        });
        assert.equal(r.status, 421, `${JSON.stringify(host)} ${p}`);
        assert.deepEqual(r.body, {error: 'misdirected'});
      }
    }
    // The single-address form still works alongside a host name.
    const single = createApp(namedApp({bindAddresses: undefined, bindAddress: '10.0.0.100'}));
    assert.equal(typeof single, 'function');
  } finally {
    server.close();
  }
});

test('Origin: a sign-in from any allowed host\'s http origin passes; any other origin is 403', async () => {
  const server = http.createServer(createApp(namedApp()));
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const {port} = server.address();
    const post = (host, origin) => raw(port, {
      method: 'POST',
      path: '/v1/session',
      headers: {'host': host, 'content-type': 'application/json', origin},
      body: JSON.stringify({token: TOKEN}),
    });
    assert.equal((await post('trader.home.arpa:8787', 'http://trader.home.arpa:8787')).status, 204);
    assert.equal((await post('10.0.0.100:8787', 'http://10.0.0.100:8787')).status, 204);
    assert.equal((await post('192.168.1.208:8787', 'http://192.168.1.208:8787')).status, 204);
    assert.equal((await post('trader.home.arpa:8787', 'http://10.0.0.100:8787')).status, 204, 'another of its own hosts');
    for(const origin of ['https://trader.home.arpa:8787', 'http://trader.home.arpa', 'http://trader.home.arpa:8788',
      'http://evil.trader.home.arpa:8787', 'http://TRADER.home.arpa:8787', 'http://trader.home.arpa:8787/', 'null',
      'http://evil.example', `http://127.0.0.1:${port}`, 'trader.home.arpa:8787']) {
      assert.equal((await post('trader.home.arpa:8787', origin)).status, 403, origin);
    }
    const crossSite = await raw(port, {
      method: 'POST',
      path: '/v1/session',
      headers: {
        'host': 'trader.home.arpa:8787',
        'content-type': 'application/json',
        'origin': 'http://trader.home.arpa:8787',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({token: TOKEN}),
    });
    assert.equal(crossSite.status, 403);
  } finally {
    server.close();
  }
});

test('host names: only plain lower-case DNS names; anything else is refused by createApp and startServer', async () => {
  assert.equal(validateHostName('trader.home.arpa'), 'trader.home.arpa');
  assert.equal(validateHostName('mac-1.home.arpa'), 'mac-1.home.arpa');
  const bad = ['*.home.arpa', 'trader.home.arpa:8787', 'Trader.home.arpa', 'trader', 'trader.home.arpa.', '.home.arpa',
    'trader..arpa', '-trader.home.arpa', 'trader-.home.arpa', 'trader_x.home.arpa', 'trader.home.arpa/x',
    'http://trader.home.arpa', 'trader home.arpa', '10.0.0.5', '[::1]', 'fd00::5', 'trader.123', `${'a'.repeat(64)}.arpa`,
    `${'a.'.repeat(127)}arpa`, '', 5, null, undefined, ['trader.home.arpa']];
  for(const name of bad) {
    assert.throws(() => validateHostName(name), /server\.hostNames/, JSON.stringify(name));
    assert.throws(() => createApp(namedApp({hostNames: [name]})), /server\.hostNames/, JSON.stringify(name));
    await assert.rejects(startServer({
      bindAddress: '127.0.0.1',
      hostNames: [name],
      port: 0,
      allowLoopback: true,
      app: (req, res) => res.end(),
      listInterfaces: () => ({}),
      journal: {write: () => {}},
    }), /server\.hostNames/, JSON.stringify(name));
  }
  assert.throws(() => createApp(namedApp({hostNames: 'trader.home.arpa'})), /hostNames/);
  await assert.rejects(startServer({
    bindAddress: '127.0.0.1',
    hostNames: 'trader.home.arpa',
    port: 0,
    allowLoopback: true,
    app: (req, res) => res.end(),
    listInterfaces: () => ({}),
    journal: {write: () => {}},
  }), /hostNames/);
  assert.throws(() => createApp(namedApp({bindAddresses: ['10.0.0.100', 'trader.home.arpa']})), /bind address/);
  assert.throws(() => createApp(namedApp({bindAddresses: []})), /bind address/);
});

test('startServer: one app across listeners on every bind address, each answering every allowed host', async () => {
  const dir = tmp();
  const handle = await startServer({
    bindAddresses: ['127.0.0.1', '::1'],
    hostNames: ['trader.home.arpa'],
    port: 0,
    allowLoopback: true,
    listInterfaces: () => ({lo0: [{address: '127.0.0.1'}, {address: '::1'}]}),
    journal: {write: () => {}},
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    devicesFile: path.join(dir, 'devices.json'),
    routes: {plan: () => ({body: {reached: true}})},
  });
  try {
    await Promise.all(handle.listeners.map(l => l.ready));
    const [v4, v6] = handle.listeners.map(l => l.address());
    assert.equal(v4.address, '127.0.0.1');
    assert.equal(v6.address, '::1');
    const auth = {authorization: `Bearer ${TOKEN}`};
    assert.equal((await raw(v4.port, {path: '/v1/plan', headers: auth})).status, 200);
    assert.equal((await raw(v6.port, {address: '::1', path: '/v1/plan', headers: auth})).status, 200);
    assert.equal((await raw(v4.port, {path: '/v1/plan', headers: {...auth, host: `trader.home.arpa:${v4.port}`}})).status, 200);
    assert.equal((await raw(v6.port, {address: '::1', path: '/v1/plan', headers: {...auth, host: `[::1]:${v6.port}`}})).status, 200);
    assert.equal((await raw(v6.port, {address: '::1', path: '/v1/plan', headers: {...auth, host: `trader.home.arpa:${v6.port}`}})).status, 200);
    assert.equal((await raw(v4.port, {path: '/v1/health', headers: {host: `localhost:${v4.port}`}})).status, 421);
  } finally {
    await handle.close();
  }
});
