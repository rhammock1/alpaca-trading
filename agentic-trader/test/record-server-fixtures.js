/*
 * Records server/fixtures/*.json (the iOS decoding contract) from the real state-endpoint handlers running over the
 * fake sample state in test/server-state-fixture.js, plus the bars, quotes and sparklines endpoints over its fake Alpaca. Never
 * hand-edit the fixtures: run
 *   node agentic-trader/test/record-server-fixtures.js
 * test/server-state.test.js ("fixtures match handler output") fails when they drift from the handlers.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const {createApp} = require('../server/app');
const {createStateRoutes, createMarketRoutes} = require('../server/routes');
const {createUpstream} = require('../server/upstream');
const {makeDayLimits, makeLimits} = require('./helpers');
const {NOW, alpacaPosition, fakeAlpaca, writeDayState, writeSampleState, sampleConfig} = require('./server-state-fixture');

const FIXTURE_DIR = path.join(__dirname, '..', 'server', 'fixtures');
const TOKEN = 'fixture-token-0123456789abcdef0123456789abcdef';

/**
 * @description Starts the app over a sample-state variant on an ephemeral 127.0.0.1 port.
 * @param {Object} [opts] {variant, planted, alpaca, limits, day (true: the day agent's sample is written too, and Alpaca has
 *   its shares and orders), dayLimits, now, prepare (called with the dirs, before the server starts; dirs.day are the day
 *   agent's, written or not)}
 * @returns {Promise<{get: Function, post: Function, close: Function, dirs: Object, calls: Object[], base: string}>}
 */
async function startSample({variant = 'ok', planted = '', alpaca, limits, day = false, dayLimits, now = () => NOW, prepare = () => {}} = {}) {
  const dirs = writeSampleState({variant, planted});
  dirs.day = day ? writeDayState(dirs.root) : {
    stateDir: path.join(dirs.root, 'day-state'),
    logDir: path.join(dirs.root, 'day-logs'),
    reportsDir: path.join(dirs.root, 'day-reports'),
    configPath: path.join(dirs.root, 'day-config.json'),
  };
  prepare(dirs);
  const fake = fakeAlpaca({planted, day});
  const upstream = createUpstream();
  const app = createApp({
    stateDir: dirs.stateDir,
    logDir: dirs.logDir,
    reportsDir: dirs.reportsDir,
    limits: limits || makeLimits(),
    config: sampleConfig(planted),
    alpaca: alpaca || fake.client,
    token: TOKEN,
    now,
    devicesFile: path.join(dirs.root, 'devices.json'),
    bindAddress: '127.0.0.1',
    port: 0,
    journal: {write: () => {}},
    routes: {
      ...createStateRoutes({
        killSwitchPath: dirs.killSwitchPath,
        dayKillSwitchPath: path.join(dirs.root, 'KILL_SWITCH_day'),
        dayStateDir: dirs.day.stateDir,
        dayLogDir: dirs.day.logDir,
        dayReportsDir: dirs.day.reportsDir,
        dayConfigPath: dirs.day.configPath,
        dayLimits: dayLimits || makeDayLimits(),
        upstream,
      }),
      ...createMarketRoutes({upstream}),
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, {headers: {authorization: `Bearer ${TOKEN}`}});
    const text = await res.text();
    return {status: res.status, text, body: text ? JSON.parse(text) : null};
  };
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: {'authorization': `Bearer ${TOKEN}`, 'content-type': 'application/json'},
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {status: res.status, text, body: text ? JSON.parse(text) : null};
  };
  const close = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return {get, post, close, dirs, calls: fake.calls, base};
}

/**
 * @description More for the owner to look at (status-alerts): an alert of the day trader's not sent yet, a run of its whose
 *   sync failed, and a failed report of swing's.
 * @param {Object} dirs Sample dirs.
 */
function withAlerts(dirs) {
  const add = {
    id: 'at_risk',
    at: '2026-12-02T15:30:00.000Z',
    message: 'Trader: no exits could be sent for NVDA: the sync of fills failed. The next run tries again.',
    opts: {priority: 'high'},
  };
  fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), `\n${JSON.stringify({add})}\n`);
  const line = r => `${JSON.stringify({cycleId: 'fixture', ...r})}\n`;
  fs.appendFileSync(
    path.join(dirs.day.logDir, '2026-12-02.jsonl'),
    [
      {ts: '2026-12-02T15:46:00.000Z', cycleId: 'dr20261202154600', event: 'day_run_start', job: 'run', mode: 'paper', offline: false},
      {ts: '2026-12-02T15:46:10.000Z', event: 'attribution_sync_failed', error: 'Alpaca answered 503', sells: 'from proven positions'},
      {ts: '2026-12-02T15:46:20.000Z', cycleId: 'dr20261202154600', event: 'day_run_end', job: 'run', mode: 'paper', errors: []},
    ].map(line).join(''),
  );
  fs.appendFileSync(
    path.join(dirs.logDir, '2026-12-02.jsonl'),
    line({ts: '2026-12-02T15:46:50.000Z', event: 'report_error', error: 'reports/ is not writable'}),
  );
}

/**
 * @description Swing hit its daily loss limit today (overview-daily-loss): today's halt file.
 * @param {Object} dirs Sample dirs.
 */
function withDailyLossHalt(dirs) {
  fs.writeFileSync(
    path.join(dirs.stateDir, 'halt-2026-12-02.json'),
    JSON.stringify({at: '2026-12-02T15:20:00.000Z', reason: 'daily loss limit reached: -$31.20 of -$30.00'}),
  );
}

/**
 * @description Each agent bought MU a minute ago, after its last finished run (day-overview-booking and the others named
 *   -booking): the day trader's planning session at 10:46:00 ET (its runner last ran at 10:45), swing at 10:46:50 (its
 *   monitor ended at 10:46:40). Neither fill is in a ledger yet; each agent's next run books it.
 * @param {Object} dirs Sample dirs.
 */
function withFreshFills(dirs) {
  const line = r => `${JSON.stringify(r)}\n`;
  fs.appendFileSync(path.join(dirs.day.logDir, '2026-12-02.jsonl'), line({
    ts: '2026-12-02T15:46:00.000Z',
    cycleId: 'dp20261202154500',
    event: 'order_submitted',
    orderId: 'od-mu',
    clientOrderId: 'day-dp20261202154500-entry-1',
    symbol: 'MU',
    side: 'buy',
    qty: '1',
    limitPrice: '101.3',
    type: 'limit',
    status: 'accepted',
  }));
  fs.appendFileSync(path.join(dirs.logDir, '2026-12-02.jsonl'), line({
    ts: '2026-12-02T15:46:50.000Z',
    cycleId: 'mon20261202154650',
    event: 'order_submitted',
    orderId: 'o-mu',
    clientOrderId: 'swg-mon20261202154650-entry-1',
    symbol: 'MU',
    side: 'buy',
    qty: '1',
    limitPrice: '101.3',
    type: 'limit',
    status: 'accepted',
  }));
}

/**
 * @description Each agent's last sync knew of a filled buy of MU from before its last finished run that its ledger still
 *   does not have: a real gap.
 * @param {Object} dirs Sample dirs.
 */
function withOldFills(dirs) {
  const lag = (stateDir, order) => {
    const file = path.join(stateDir, 'order-agent.json');
    const sync = JSON.parse(fs.readFileSync(file, 'utf8'));
    sync.laggingOrders = [{symbol: 'MU', side: 'buy', qty: '1', filled_qty: '1', status: 'filled', ...order}];
    fs.writeFileSync(file, JSON.stringify(sync));
  };
  lag(dirs.day.stateDir, {id: 'od-mu', client_order_id: 'day-dr20261202154000-entry-3', submitted_at: '2026-12-02T15:40:01Z'});
  lag(dirs.stateDir, {id: 'o-mu', client_order_id: 'swg-mon20261202151500-entry-2', submitted_at: '2026-12-02T15:15:01Z'});
}

/**
 * @description A fake Alpaca whose account also holds MU (what the agents bought in withFreshFills).
 * @param {Object} [client] The client to add it to (the day sample's by default).
 * @returns {Object} client
 */
function alpacaWithMu(client = fakeAlpaca({day: true}).client) {
  const mu = alpacaPosition({symbol: 'MU', qty: 2, avg: 101.2, price: 101.5, lastday: 100.4});
  return {...client, getPositions: async () => [...await client.getPositions(), mu]};
}

// Every holding of both agents in the sample, as the web app asks for their quotes (sorted, so every screen shares one).
const BOTH_AGENTS_SYMBOLS = 'COST,KO,MSFT,NVDA,SPY,XLE,XLV';

/**
 * @description A recording served from the cache after Alpaca failed (quotes-stale): the fake answers the first
 *   market-data call, then fails; the second request comes a minute later.
 * @param {Object} r Recording.
 * @returns {Promise<Object>} the second response's body
 */
async function recordStale(r) {
  const clock = {t: NOW.getTime()};
  const {client} = fakeAlpaca({day: r.day === true});
  let failing = false;
  const alpaca = {
    ...client,
    getSnapshots: async (...args) => {
      if(failing) {
        const err = new Error('HTTP 503');
        err.upstreamStatus = 503;
        throw err;
      }
      return client.getSnapshots(...args);
    },
  };
  const s = await startSample({variant: r.variant, day: r.day === true, alpaca, now: () => new Date(clock.t)});
  try {
    await s.get(r.path);
    failing = true;
    clock.t += 60e3;
    const res = await s.get(r.path);
    if(res.status !== 200 || res.body.stale !== true) {
      throw new Error(`${r.path} (stale) returned ${res.status}: ${res.text}`);
    }
    return res.body;
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
}

const RECORDINGS = Object.freeze([
  {name: 'overview', variant: 'ok', path: '/v1/overview'},
  {name: 'overview-unknown', variant: 'unknown', path: '/v1/overview'},
  {name: 'overview-no-baseline', variant: 'no-baseline', path: '/v1/overview'},
  {name: 'overview-daily-loss', variant: 'ok', path: '/v1/overview', prepare: withDailyLossHalt},
  {name: 'holdings', variant: 'ok', path: '/v1/holdings'},
  {name: 'symbol-MSFT', variant: 'ok', path: '/v1/symbols/MSFT'},
  {name: 'plan', variant: 'ok', path: '/v1/plan'},
  {name: 'activity', variant: 'ok', path: '/v1/activity?days=7'},
  {name: 'bars-MSFT-1M', variant: 'ok', path: '/v1/bars/MSFT?range=1M'},
  {name: 'bars-MSFT-1D', variant: 'ok', path: '/v1/bars/MSFT?range=1D'},
  {name: 'quotes', variant: 'ok', path: '/v1/quotes?symbols=MSFT,NVDA,SPY,ZZZZ'},
  {name: 'quotes-both', variant: 'ok', day: true, path: `/v1/quotes?symbols=${BOTH_AGENTS_SYMBOLS}`},
  {name: 'quotes-stale', variant: 'ok', day: true, stale: true, path: `/v1/quotes?symbols=${BOTH_AGENTS_SYMBOLS}`},
  {name: 'sparklines-1D', variant: 'ok', day: true, path: '/v1/sparklines?symbols=NVDA,KO,SPY,XLV,ZZZZ&range=1D'},
  {name: 'sparklines-1M', variant: 'ok', path: '/v1/sparklines?symbols=XLE,COST,SPY,MSFT,NVDA,ZZZZ&range=1M'},
  {name: 'day-overview', variant: 'ok', day: true, path: '/v1/day/overview'},
  {name: 'day-overview-not-started', variant: 'ok', path: '/v1/day/overview'},
  {name: 'day-holdings', variant: 'ok', day: true, path: '/v1/day/holdings'},
  {name: 'day-trades', variant: 'ok', day: true, path: '/v1/day/trades'},
  {name: 'day-sessions', variant: 'ok', day: true, path: '/v1/day/sessions'},
  {name: 'day-sessions-2026-11-27', variant: 'ok', day: true, path: '/v1/day/sessions?date=2026-11-27'},
  {name: 'day-symbol-NVDA', variant: 'ok', day: true, path: '/v1/day/symbols/NVDA'},
  {name: 'day-symbol-XOM', variant: 'ok', day: true, path: '/v1/day/symbols/XOM'},
  {name: 'status', variant: 'ok', day: true, path: '/v1/status'},
  {name: 'status-not-started', variant: 'ok', path: '/v1/status'},
  {name: 'status-alerts', variant: 'ok', day: true, path: '/v1/status', prepare: withAlerts},
  {name: 'activity-day', variant: 'ok', day: true, path: '/v1/activity?days=7&agent=day'},
  {name: 'activity-all', variant: 'ok', day: true, path: '/v1/activity?days=7&agent=all'},
  {name: 'activity-all-alerts', variant: 'ok', day: true, path: '/v1/activity?days=7&agent=all&kind=alerts'},
  {name: 'overview-booking', variant: 'ok', day: true, path: '/v1/overview', prepare: withFreshFills, mu: true},
  {name: 'holdings-booking', variant: 'ok', day: true, path: '/v1/holdings', prepare: withFreshFills, mu: true},
  {name: 'day-overview-booking', variant: 'ok', day: true, path: '/v1/day/overview', prepare: withFreshFills, mu: true},
  {name: 'day-holdings-booking', variant: 'ok', day: true, path: '/v1/day/holdings', prepare: withFreshFills, mu: true},
]);

/**
 * @description Runs every recording and returns the response bodies.
 * @returns {Promise<Object<string, Object>>} fixture name -> body
 */
async function recordFixtures() {
  const out = {};
  for(const r of RECORDINGS) {
    if(r.stale) {
      // eslint-disable-next-line no-await-in-loop
      out[r.name] = await recordStale(r);
      continue; // eslint-disable-line no-continue
    }
    const alpaca = r.mu ? alpacaWithMu() : undefined;
    // eslint-disable-next-line no-await-in-loop
    const s = await startSample({variant: r.variant, day: r.day === true, prepare: r.prepare, alpaca});
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await s.get(r.path);
      if(res.status !== 200) {
        throw new Error(`${r.path} (${r.variant}) returned ${res.status}: ${res.text}`);
      }
      out[r.name] = res.body;
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await s.close();
      fs.rmSync(s.dirs.root, {recursive: true, force: true});
    }
  }
  return out;
}

/**
 * @description Text written for one fixture.
 * @param {Object} body
 * @returns {string}
 */
const fixtureText = body => `${JSON.stringify(body, null, 2)}\n`;

if(require.main === module) {
  recordFixtures().then((all) => {
    fs.mkdirSync(FIXTURE_DIR, {recursive: true});
    for(const [name, body] of Object.entries(all)) {
      fs.writeFileSync(path.join(FIXTURE_DIR, `${name}.json`), fixtureText(body));
      console.log(`wrote server/fixtures/${name}.json`);
    }
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  recordFixtures,
  startSample,
  withAlerts,
  withDailyLossHalt,
  withFreshFills,
  withOldFills,
  alpacaWithMu,
  fixtureText,
  FIXTURE_DIR,
  RECORDINGS,
  BOTH_AGENTS_SYMBOLS,
  TOKEN,
};
