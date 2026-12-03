/* eslint-disable no-await-in-loop */ // requests in these tests are deliberately sequential
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {createApp} = require('../server/app');
const {makeLimits} = require('./helpers');
const {startServer, validateBindAddress, validateBindAddresses, addressIsOwned} = require('../server/index');
const {loadServerConfig} = require('../server/config');
const {createAlpacaRead, PAPER_TRADING_BASE_URL, MARKET_DATA_BASE_URL} = require('../server/alpaca-read');
const {registerSecret} = require('../src/journal');
const {main} = require('../cli');

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-srv-'));

/**
 * @description A journal stand-in that records events.
 * @returns {{events: Object[], write: Function}}
 */
function fakeJournal() {
  const events = [];
  return {events, write: (event, data = {}) => events.push({event, ...data})};
}

/**
 * @description Starts createApp() on an ephemeral 127.0.0.1 port.
 * @param {Object} [overrides] createApp options to replace.
 * @returns {Promise<{base: string, server: http.Server, journal: Object}>}
 */
async function listen(overrides = {}) {
  const dir = tmp();
  const journal = fakeJournal();
  const app = createApp({
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: {},
    token: TOKEN,
    devicesFile: path.join(dir, 'devices.json'),
    bindAddress: '127.0.0.1',
    port: 0,
    journal,
    ...overrides,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {base: `http://127.0.0.1:${server.address().port}`, server, journal};
}

/**
 * @description Sends a request and returns status plus parsed JSON.
 * @param {string} url
 * @param {Object} [opts] fetch options; `token` adds a bearer header.
 * @returns {Promise<{status: number, body: *, headers: Headers}>}
 */
async function call(url, {token, method = 'GET', headers = {}} = {}) {
  const h = {...headers};
  if(token) {
    h.authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {method, headers: h});
  const text = await res.text();
  return {status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers};
}

test('health needs no token', async () => {
  const {base, server} = await listen();
  try {
    const r = await call(`${base}/v1/health`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {ok: true});
  } finally {
    server.close();
  }
});

test('missing or wrong token is 401', async () => {
  const {base, server} = await listen();
  try {
    for(const opts of [{}, {token: 'wrong'}, {token: `${TOKEN}x`}, {headers: {authorization: TOKEN}}]) {
      const r = await call(`${base}/v1/plan`, opts);
      assert.equal(r.status, 401);
      assert.deepEqual(r.body, {error: 'unauthorized'});
    }
  } finally {
    server.close();
  }
});

test('right token reaches route', async () => {
  const {base, server} = await listen({routes: {plan: () => ({body: {reached: true}})}});
  try {
    const r = await call(`${base}/v1/plan`, {token: TOKEN});
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {reached: true});
    const stub = await call(`${base}/v1/holdings`, {token: TOKEN});
    assert.equal(stub.status, 501);
    const missing = await call(`${base}/v1/nope`, {token: TOKEN});
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, {error: 'not_found'});
  } finally {
    server.close();
  }
});

test('non-GET is 405 except POST /v1/devices', async () => {
  const {base, server} = await listen({routes: {devices: () => ({body: {stored: true}})}});
  try {
    for(const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call(`${base}/v1/plan`, {token: TOKEN, method});
      assert.equal(r.status, 405, method);
      assert.deepEqual(r.body, {error: 'method_not_allowed'});
    }
    assert.equal((await call(`${base}/v1/health`, {method: 'POST'})).status, 405);
    assert.equal((await call(`${base}/v1/devices`, {token: TOKEN, method: 'GET'})).status, 405);
    assert.equal((await call(`${base}/v1/devices`, {method: 'POST'})).status, 401);
    const ok = await call(`${base}/v1/devices`, {token: TOKEN, method: 'POST'});
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, {stored: true});
  } finally {
    server.close();
  }
});

test('rate limit: 429 after 300/min with the token (a phone browsing every screen), 60/min without', async () => {
  let t = Date.parse('2026-11-20T15:00:00Z');
  const {base, server} = await listen({now: () => new Date(t), routes: {plan: () => ({body: {}})}});
  try {
    for(let i = 0; i < 300; i++) {
      assert.equal((await call(`${base}/v1/plan`, {token: TOKEN})).status, 200, `request ${i}`);
    }
    for(let i = 0; i < 60; i++) {
      assert.equal((await call(`${base}/v1/plan`)).status, 401, `unauthenticated ${i}: its own 60`);
    }
    assert.equal((await call(`${base}/v1/plan`)).status, 429);
    const limited = await call(`${base}/v1/plan`, {token: TOKEN});
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, {error: 'rate_limited'});
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await call(`${base}/v1/health`)).status, 200);
    t += 61e3;
    assert.equal((await call(`${base}/v1/plan`, {token: TOKEN})).status, 200);
  } finally {
    server.close();
  }
});

test('500 hides detail', async () => {
  const secret = 'PKSECRETVALUE-should-never-leak';
  const {base, server, journal} = await listen({
    routes: {
      plan: () => {
        throw new Error(`boom at /Users/x/.env ${secret}`);
      },
      holdings: async () => {
        throw new Error('async boom');
      },
    },
  });
  try {
    for(const p of ['plan', 'holdings']) {
      const r = await call(`${base}/v1/${p}`, {token: TOKEN});
      assert.equal(r.status, 500);
      assert.deepEqual(r.body, {error: 'internal'});
    }
    const errs = journal.events.filter(e => e.event === 'server_error');
    assert.equal(errs.length, 2);
    assert.match(JSON.stringify(errs[0]), /boom/);
  } finally {
    server.close();
  }
});

test('responses are redacted', async () => {
  const planted = 'planted-secret-value-9f8e7d6c';
  registerSecret(planted);
  const {base, server} = await listen({routes: {plan: () => ({body: {note: `journal text with ${planted}`, apiKey: 'abc', nested: [{token: 'x'}]}})}});
  try {
    const r = await call(`${base}/v1/plan`, {token: TOKEN});
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(planted));
    assert.ok(!text.includes(TOKEN));
    assert.equal(r.body.apiKey, '[REDACTED]');
    assert.equal(r.body.nested[0].token, '[REDACTED]');
  } finally {
    server.close();
  }
});

test('upstream errors are 502; only tagged client errors keep 400/413', async () => {
  const {base, server, journal} = await listen({
    routes: {
      plan: () => {
        const err = new Error('alpaca GET /v2/account failed with HTTP 400');
        err.upstreamStatus = 400;
        throw err;
      },
      holdings: () => {
        const err = new Error('untagged');
        err.status = 413;
        throw err;
      },
      devices: async ({req, readJsonBody}) => ({body: {got: await readJsonBody(req)}}),
    },
  });
  try {
    const up = await call(`${base}/v1/plan`, {token: TOKEN});
    assert.equal(up.status, 502);
    assert.deepEqual(up.body, {error: 'upstream'});
    assert.ok(journal.events.some(e => e.event === 'server_error' && e.error.upstreamStatus === 400));
    const untagged = await call(`${base}/v1/holdings`, {token: TOKEN});
    assert.equal(untagged.status, 500);
    assert.deepEqual(untagged.body, {error: 'internal'});
    const auth = {'authorization': `Bearer ${TOKEN}`, 'content-type': 'application/json'};
    const big = await fetch(`${base}/v1/devices`, {method: 'POST', headers: auth, body: 'x'.repeat(20 * 1024)});
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), {error: 'too_large'});
    const bad = await fetch(`${base}/v1/devices`, {method: 'POST', headers: auth, body: '{nope'});
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), {error: 'bad_request'});
    const ok = await fetch(`${base}/v1/devices`, {method: 'POST', headers: auth, body: '{"a":1}'});
    assert.deepEqual(await ok.json(), {got: {a: 1}});
  } finally {
    server.close();
  }
});

// The client declares 1 MB but sends one byte and never ends the body; only an up-front content-length check can
// answer before the 2 s test timeout.
test('oversized content-length is refused before the body is read', {timeout: 2000}, async () => {
  const devices = async ({req, readJsonBody}) => ({body: await readJsonBody(req)});
  const {base, server} = await listen({routes: {devices}});
  try {
    const port = Number(new URL(base).port);
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/devices',
        headers: {'authorization': `Bearer ${TOKEN}`, 'content-length': String(1024 * 1024)},
      }, (res) => {
        res.resume(); resolve(res.statusCode);
      });
      req.on('error', reject);
      req.write('{');
    });
    assert.equal(status, 413);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('bearer scheme is case-insensitive', async () => {
  const {base, server} = await listen({routes: {plan: () => ({body: {ok: 1}})}});
  try {
    for(const scheme of ['bearer', 'BEARER', 'Bearer']) {
      assert.equal((await call(`${base}/v1/plan`, {headers: {authorization: `${scheme} ${TOKEN}`}})).status, 200);
    }
    assert.equal((await call(`${base}/v1/plan`, {headers: {authorization: `Basic ${TOKEN}`}})).status, 401);
  } finally {
    server.close();
  }
});

test('failed auth counts toward the rate limit', async () => {
  const {base, server} = await listen({routes: {plan: () => ({body: {}})}});
  try {
    for(let i = 0; i < 60; i++) {
      assert.equal((await call(`${base}/v1/plan`, {token: 'wrong-token'})).status, 401, `request ${i}`);
    }
    const r = await call(`${base}/v1/plan`, {token: 'wrong-token'});
    assert.equal(r.status, 429);
    assert.equal((await call(`${base}/v1/plan`)).status, 429, 'nor without a token');
    assert.equal((await call(`${base}/v1/plan`, {token: TOKEN})).status, 200, 'the token has its own 300');
    assert.equal((await call(`${base}/v1/health`)).status, 200);
  } finally {
    server.close();
  }
});

test('createApp refuses to run without a token', () => {
  assert.throws(() => createApp({token: ''}), /token/);
});

// ---------------------------------------------------------------- binding

const lister = addrs => () => ({lo0: addrs.map(address => ({address, family: address.includes(':') ? 'IPv6' : 'IPv4'}))});
const noApp = (req, res) => res.end();

test('refuses 0.0.0.0 and ::', async () => {
  for(const bindAddress of ['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '', undefined, '10.0.0.X', 'localhost']) {
    assert.throws(() => validateBindAddress(bindAddress, {allowLoopback: true}), /bind/i, String(bindAddress));
    const opts = {bindAddress, port: 0, allowLoopback: true, app: noApp, listInterfaces: lister(['0.0.0.0'])};
    await assert.rejects(startServer({...opts, journal: fakeJournal()}), /bind/i);
  }
});

test('loopback only with --allow-loopback-for-test', async () => {
  for(const bindAddress of ['127.0.0.1', '127.0.0.2', '::1']) {
    assert.throws(() => validateBindAddress(bindAddress, {allowLoopback: false}), /loopback/);
  }
  await assert.rejects(startServer({bindAddress: '127.0.0.1', port: 0, app: noApp, listInterfaces: lister(['127.0.0.1']), journal: fakeJournal()}), /loopback/);
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    app: (req, res) => res.end('hi'),
    listInterfaces: lister(['127.0.0.1']),
    journal: fakeJournal(),
  });
  try {
    await handle.ready;
    const res = await fetch(`http://127.0.0.1:${handle.address().port}/`);
    assert.equal(await res.text(), 'hi');
  } finally {
    await handle.close();
  }
  await assert.rejects(main(['review', '--allow-loopback-for-test']), /serve/);
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  const {_comment: serverComment, ...serverCfg} = cfg.server;
  assert.equal(typeof serverComment, 'string');
  assert.deepEqual(serverCfg, {bindAddresses: ['10.0.0.X', '192.168.1.X'], hostNames: ['trader.home.arpa'], port: 8787});
  const plist = fs.readFileSync(path.join(
    __dirname,
    '..',
    'launchd',
    'com.alpaca-trading.agentic-trader.app-server.plist',
  ), 'utf8');
  assert.match(plist, /<string>serve<\/string>/);
  assert.ok(!plist.includes('allow-loopback'));
});

test('unowned address retries instead of exiting', async () => {
  let owned = [];
  const journal = fakeJournal();
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    retryMs: 20,
    app: (req, res) => res.end('up'),
    listInterfaces: () => lister(owned)(),
    journal,
  });
  try {
    assert.equal(handle.address(), null);
    await new Promise((resolve) => {
      setTimeout(resolve, 70);
    });
    const waits = journal.events.filter(e => e.event === 'server_bind_waiting');
    assert.equal(waits.length, 1, 'the first wait (then hourly)');
    assert.equal(waits[0].bindAddress, '127.0.0.1');
    owned = ['127.0.0.1'];
    await handle.ready;
    const res = await fetch(`http://127.0.0.1:${handle.address().port}/`);
    assert.equal(await res.text(), 'up');
    assert.ok(journal.events.some(e => e.event === 'server_listening'));
  } finally {
    await handle.close();
  }
});

test('waiting for the address journals the first wait, then once an hour (not every retry)', async () => {
  const journal = fakeJournal();
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    retryMs: 10,
    waitLogEveryMs: 50,
    app: noApp,
    listInterfaces: lister([]),
    journal,
  });
  try {
    await new Promise((resolve) => {
      setTimeout(resolve, 125);
    });
    const waits = journal.events.filter(e => e.event === 'server_bind_waiting');
    assert.ok(waits.length >= 2 && waits.length <= 3, `${waits.length} lines for about 12 retries`);
    assert.equal(waits[0].attempts, 1);
    assert.ok(waits[1].attempts >= 5, `the second after ${waits[1].attempts} attempts`);
  } finally {
    await handle.close();
  }
});

test('close() while waiting stops the retries', async () => {
  const journal = fakeJournal();
  const handle = await startServer({bindAddress: '127.0.0.1', port: 0, allowLoopback: true, retryMs: 10, app: noApp, listInterfaces: lister([]), journal});
  await handle.close();
  const n = journal.events.length;
  await new Promise((resolve) => {
    setTimeout(resolve, 40);
  });
  assert.equal(journal.events.length, n);
});

test('several bind addresses: each gets a listener; a bad, empty or repeated list is refused', async () => {
  assert.deepEqual(validateBindAddresses(['10.0.0.100', '192.168.1.208']), ['10.0.0.100', '192.168.1.208']);
  for(const list of [[], undefined, '10.0.0.100', ['10.0.0.100', '0.0.0.0'], ['10.0.0.100', 'trader.home.arpa'],
    ['10.0.0.100', '10.0.0.100'], ['10.0.0.100', ''], ['10.0.0.100', '127.0.0.1']]) {
    assert.throws(() => validateBindAddresses(list), /bind/i, JSON.stringify(list));
    await assert.rejects(
      startServer({bindAddresses: list, port: 0, app: noApp, listInterfaces: lister([]), journal: fakeJournal()}),
      /bind/i,
      JSON.stringify(list),
    );
  }
  const handle = await startServer({
    bindAddresses: ['127.0.0.1', '::1'],
    port: 0,
    allowLoopback: true,
    app: (req, res) => res.end('both'),
    listInterfaces: lister(['127.0.0.1', '::1']),
    journal: fakeJournal(),
  });
  try {
    await Promise.all(handle.listeners.map(l => l.ready));
    assert.deepEqual(handle.listeners.map(l => l.bindAddress), ['127.0.0.1', '::1']);
    const [v4, v6] = handle.listeners.map(l => l.address());
    assert.equal(await (await fetch(`http://127.0.0.1:${v4.port}/`)).text(), 'both');
    assert.equal(await (await fetch(`http://[::1]:${v6.port}/`)).text(), 'both');
    assert.deepEqual(handle.address(), v4, 'address() is the first listener\'s');
  } finally {
    await handle.close();
  }
  for(const l of handle.listeners) {
    assert.equal(l.address(), null, 'close() closes every listener');
  }
});

test('several bind addresses: a missing one waits on its own and comes back; the others serve meanwhile', async () => {
  let owned = ['127.0.0.1'];
  const journal = fakeJournal();
  const handle = await startServer({
    bindAddresses: ['::1', '127.0.0.1'],
    port: 0,
    allowLoopback: true,
    retryMs: 15,
    app: (req, res) => res.end('up'),
    listInterfaces: () => lister(owned)(),
    journal,
  });
  try {
    await handle.ready; // the first listener up, whichever it is
    const [v6, v4] = handle.listeners;
    await v4.ready;
    assert.equal(v6.address(), null, 'the missing address is not listening');
    assert.deepEqual(handle.address(), v4.address(), 'address() skips a listener that is not up');
    assert.equal(await (await fetch(`http://127.0.0.1:${v4.address().port}/`)).text(), 'up');
    await new Promise((resolve) => {
      setTimeout(resolve, 60);
    });
    const waits = journal.events.filter(e => e.event === 'server_bind_waiting');
    assert.ok(waits.length >= 1);
    assert.ok(waits.every(e => e.bindAddress === '::1'), 'only the missing address waits');
    assert.deepEqual(journal.events.filter(e => e.event === 'server_listening').map(e => e.bindAddress), ['127.0.0.1']);
    owned = ['127.0.0.1', '::1']; // back home
    await v6.ready;
    assert.equal(await (await fetch(`http://[::1]:${v6.address().port}/`)).text(), 'up');
    assert.deepEqual(
      journal.events.filter(e => e.event === 'server_listening').map(e => e.bindAddress).sort(),
      ['127.0.0.1', '::1'],
    );
  } finally {
    await handle.close();
  }
});

test('several bind addresses: none owned yet means every one waits, and close() stops them all', async () => {
  const journal = fakeJournal();
  const handle = await startServer({bindAddresses: ['127.0.0.1', '::1'], port: 0, allowLoopback: true, retryMs: 10, app: noApp, listInterfaces: lister([]), journal});
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  assert.equal(handle.address(), null);
  const waiting = new Set(journal.events.filter(e => e.event === 'server_bind_waiting').map(e => e.bindAddress));
  assert.deepEqual([...waiting].sort(), ['127.0.0.1', '::1']);
  await handle.close();
  const n = journal.events.length;
  await new Promise((resolve) => {
    setTimeout(resolve, 40);
  });
  assert.equal(journal.events.length, n);
});

test('close() during an in-flight listen leaves no listener open', async () => {
  const journal = fakeJournal();
  const handle = await startServer({
    bindAddresses: ['127.0.0.1', '::1'],
    port: 0,
    allowLoopback: true,
    app: noApp,
    listInterfaces: lister(['127.0.0.1', '::1']),
    journal,
  });
  await handle.close(); // listen() was called but 'listening' has not fired yet
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  for(const l of handle.listeners) {
    assert.equal(l.address(), null, l.bindAddress);
  }
  assert.equal(journal.events.filter(e => e.event === 'server_listening').length, 0);
});

test('loadServerConfig: bindAddresses and hostNames, or the old single bindAddress', () => {
  const dir = tmp();
  const load = (server) => {
    const p = path.join(dir, `c${Math.random()}.json`);
    fs.writeFileSync(p, JSON.stringify({server}));
    return loadServerConfig({configPath: p});
  };
  assert.deepEqual(
    load({bindAddress: '10.0.0.100', port: 8787}),
    {bindAddress: '10.0.0.100', bindAddresses: ['10.0.0.100'], hostNames: [], port: 8787},
  );
  assert.deepEqual(
    load({bindAddresses: ['10.0.0.100', '192.168.1.208'], hostNames: ['trader.home.arpa'], port: 8787}),
    {bindAddress: '10.0.0.100', bindAddresses: ['10.0.0.100', '192.168.1.208'], hostNames: ['trader.home.arpa'], port: 8787},
  );
  assert.deepEqual(load({}), {bindAddress: null, bindAddresses: [], hostNames: [], port: 8787});
  assert.throws(() => load({bindAddress: '10.0.0.100', bindAddresses: ['10.0.0.100']}), /not both/);
  assert.throws(() => load({bindAddresses: '10.0.0.100'}), /array/);
  assert.throws(() => load({bindAddresses: ['10.0.0.100'], hostNames: 'trader.home.arpa'}), /array/);
});

test('bind addresses are canonical; ownership compares normalised forms', () => {
  for(const addr of ['::ffff:10.0.0.5', '::FFFF:127.0.0.1', '0:0:0:0:0:ffff:a00:5']) {
    assert.throws(() => validateBindAddress(addr, {allowLoopback: true}), /IPv4-mapped/, addr);
  }
  for(const addr of ['FD00::5', 'fd00:0:0::5', 'fd00:0000::5']) {
    assert.throws(() => validateBindAddress(addr), /canonical form \(fd00::5\)/, addr);
  }
  assert.equal(validateBindAddress('fd00::5'), 'fd00::5');
  assert.equal(validateBindAddress('10.0.0.5'), '10.0.0.5');
  assert.throws(() => validateBindAddress('010.0.0.5'), /not an IP/);
  const ifaces = () => ({utun4: [{address: 'FD00:0:0::5%utun4'}, {address: '10.0.0.5'}]});
  assert.equal(addressIsOwned('fd00::5', ifaces), true);
  assert.equal(addressIsOwned('10.0.0.5', ifaces), true);
  assert.equal(addressIsOwned('10.0.0.6', ifaces), false);
  assert.equal(addressIsOwned('fd00::6', () => ({x: [{address: 'garbage'}]})), false);
});

// ---------------------------------------------------------------- module graph

test('no server source requires a trading module (static, catches lazy requires)', () => {
  const dir = path.join(__dirname, '..', 'server');
  const trading = 'cycle|monitor|review|report|executor|broker|agent-view|ledger-cli';
  const day = 'day-session|day-executor|day-report|day-pass|day-run|day-runner|day-planning|day-cancels';
  // What sends, marks or gives up alerts, and what takes the account lock.
  const alerting = 'alert-queue|group-alerts|loss-alerts|day-failures|day-overdue|day-events|account-session|account-phase|lock|run-lock';
  const banned = new RegExp(`(^|/)(${trading}|${day}|${alerting})(\\.js)?$`);
  const files = fs.readdirSync(dir, {recursive: true}).filter(f => f.endsWith('.js'));
  assert.ok(files.length >= 12);
  assert.ok(files.includes(path.join('routes', 'overview.js')), 'subdirectories are scanned');
  assert.ok(files.includes(path.join('routes', 'sparklines.js')), 'the market-data routes are scanned');
  assert.ok(files.includes('day-state.js') && files.includes(path.join('routes', 'day.js')), 'the day trader\'s modules are scanned');
  assert.ok(['alerts.js', 'run-times.js', path.join('routes', 'status.js')].every(f => files.includes(f)), 'status modules are scanned');
  assert.ok(['web-session.js', 'static-files.js', 'headers.js'].every(f => files.includes(f)), 'sign-in and static modules are scanned');
  for(const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const specs = [...src.matchAll(/\b(?:require|import)\s*\(\s*([^)]*?)\s*\)/g)].map(m => m[1]);
    for(const spec of specs) {
      assert.match(spec, /^'[^']+'$/, `${f}: require argument must be a string literal, got ${spec}`);
      assert.ok(!banned.test(spec.slice(1, -1)), `${f} requires ${spec}`);
    }
    assert.ok(!/from\s+'[^']*(cycle|monitor|review|report|executor|broker)'/.test(src), `${f} imports a trading module`);
  }
});

test('server module graph never loads broker.js', () => {
  const agentDir = path.join(__dirname, '..');
  const hook = path.join(tmp(), 'no-broker.js');
  fs.writeFileSync(hook, `
const Module = require('module');
const path = require('path');
const broker = ${JSON.stringify(path.join(agentDir, 'src', 'broker.js'))};
const orig = Module._resolveFilename;
Module._resolveFilename = function resolve(...args) {
  const out = orig.apply(this, args);
  if(path.resolve(out) === broker) { throw new Error('BROKER_LOADED by ' + (args[1] && args[1].filename)); }
  return out;
};
`);
  const script = `
require(${JSON.stringify(path.join(agentDir, 'server', 'index.js'))});
require(${JSON.stringify(path.join(agentDir, 'cli.js'))});
const loaded = Object.keys(require.cache).filter(f => f === ${JSON.stringify(path.join(agentDir, 'src', 'broker.js'))});
if(loaded.length) { throw new Error('in cache: ' + loaded.join(',')); }
console.log('CLEAN');
`;
  const r = spawnSync(process.execPath, ['--require', hook, '-e', script], {encoding: 'utf8', timeout: 15000});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /CLEAN/);
});

// ---------------------------------------------------------------- alpaca-read

test('alpaca-read exposes GET only and refuses AK keys', async () => {
  assert.throws(() => createAlpacaRead({keyId: 'AKLIVE123', secretKey: 's'}), /LIVE/);
  assert.throws(() => createAlpacaRead({keyId: 'ak123', secretKey: 's'}), /LIVE/);
  assert.throws(() => createAlpacaRead({keyId: '', secretKey: 's'}), /credentials/);
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({url, opts});
    return {ok: true, status: 200, json: async () => (url.includes('/bars') ? {bars: {SPY: [{c: 1}]}} : {})};
  };
  const client = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl});
  assert.deepEqual(Object.keys(client).sort(), ['getAccount', 'getActivities', 'getAsset', 'getBars', 'getLatestTrades',
    'getNews', 'getOpenOrders', 'getPortfolioHistory', 'getPositions', 'getSnapshots']);
  assert.ok(Object.isFrozen(client));
  await client.getAccount();
  await client.getPositions();
  await client.getOpenOrders();
  await client.getPortfolioHistory({period: '1M', timeframe: '1D'});
  await client.getActivities({activity_types: 'FILL'});
  const bars = await client.getBars(['SPY'], {timeframe: '5Min', start: '2026-11-19T00:00:00Z', feed: 'iex'});
  assert.deepEqual(bars, {SPY: [{c: 1}]});
  await client.getLatestTrades(['SPY', 'BRK.B']);
  await client.getSnapshots(['SPY']);
  await client.getAsset('BRK.B');
  await client.getNews({symbols: ['MSFT'], start: '2026-11-20T00:00:00Z', limit: 50});
  await assert.rejects(client.getAsset('../orders'), /symbol/);
  await assert.rejects(client.getNews({symbols: ['MSFT'], limit: 50, sort: 'x', extra: 'y'}), /news parameter/);
  assert.equal(calls.length, 10);
  assert.equal(calls[8].url, `${PAPER_TRADING_BASE_URL}/v2/assets/BRK.B`);
  assert.equal(calls[9].url, `${MARKET_DATA_BASE_URL}/v1beta1/news?symbols=MSFT&start=2026-11-20T00%3A00%3A00Z&limit=50`);
  for(const c of calls) {
    assert.equal(c.opts.method, 'GET');
    assert.equal(c.opts.body, undefined);
    assert.ok(c.url.startsWith(`${PAPER_TRADING_BASE_URL}/`) || c.url.startsWith(`${MARKET_DATA_BASE_URL}/`), c.url);
  }
  assert.equal(PAPER_TRADING_BASE_URL, 'https://paper-api.alpaca.markets');
  assert.ok(calls[0].url.startsWith(PAPER_TRADING_BASE_URL));
  assert.ok(calls[5].url.startsWith(MARKET_DATA_BASE_URL));
  await assert.rejects(client.getSnapshots(['SPY&x=1']), /symbol/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'alpaca-read.js'), 'utf8');
  assert.ok(!/\b(POST|PUT|PATCH|DELETE)\b/i.test(src), 'no write verbs in alpaca-read.js');
  assert.ok(!/require\([^)]*broker/.test(src));
  const failing = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl: async () => ({ok: false, status: 503, json: async () => ({})})});
  await assert.rejects(failing.getAccount(), (err) => {
    assert.equal(err.upstreamStatus, 503);
    assert.equal(err.status, undefined);
    return true;
  });
});
