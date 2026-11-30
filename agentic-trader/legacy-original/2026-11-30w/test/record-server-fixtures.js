/*
 * Records server/fixtures/*.json (the iOS decoding contract) from the real state-endpoint handlers running over the
 * fake sample state in test/server-state-fixture.js, plus the bars and quotes endpoints over its fake Alpaca. Never
 * hand-edit the fixtures: run
 *   node agentic-trader/test/record-server-fixtures.js
 * test/server-state.test.js ("fixtures match handler output") fails when they drift from the handlers.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const {createApp} = require('../server/app');
const {createStateRoutes, createMarketRoutes} = require('../server/routes');
const {makeLimits} = require('./helpers');
const {NOW, fakeAlpaca, writeSampleState, sampleConfig} = require('./server-state-fixture');

const FIXTURE_DIR = path.join(__dirname, '..', 'server', 'fixtures');
const TOKEN = 'fixture-token-0123456789abcdef0123456789abcdef';

/**
 * @description Starts the app over a sample-state variant on an ephemeral 127.0.0.1 port.
 * @param {Object} [opts] {variant, planted, alpaca, limits, prepare (called with the dirs, before the server starts)}
 * @returns {Promise<{get: Function, post: Function, close: Function, dirs: Object, calls: Object[]}>}
 */
async function startSample({variant = 'ok', planted = '', alpaca, limits, prepare = () => {}} = {}) {
  const dirs = writeSampleState({variant, planted});
  prepare(dirs);
  const fake = fakeAlpaca({planted});
  const app = createApp({
    stateDir: dirs.stateDir,
    logDir: dirs.logDir,
    reportsDir: dirs.reportsDir,
    limits: limits || makeLimits(),
    config: sampleConfig(planted),
    alpaca: alpaca || fake.client,
    token: TOKEN,
    now: () => NOW,
    devicesFile: path.join(dirs.root, 'devices.json'),
    journal: {write: () => {}},
    routes: {
      ...createStateRoutes({
        killSwitchPath: dirs.killSwitchPath,
        dayKillSwitchPath: path.join(dirs.root, 'KILL_SWITCH_day'),
        dayStateDir: path.join(dirs.root, 'day-state'),
      }),
      ...createMarketRoutes(),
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
  return {get, post, close, dirs, calls: fake.calls};
}

const RECORDINGS = Object.freeze([
  {name: 'overview', variant: 'ok', path: '/v1/overview'},
  {name: 'overview-unknown', variant: 'unknown', path: '/v1/overview'},
  {name: 'overview-no-baseline', variant: 'no-baseline', path: '/v1/overview'},
  {name: 'holdings', variant: 'ok', path: '/v1/holdings'},
  {name: 'symbol-MSFT', variant: 'ok', path: '/v1/symbols/MSFT'},
  {name: 'plan', variant: 'ok', path: '/v1/plan'},
  {name: 'activity', variant: 'ok', path: '/v1/activity?days=7'},
  {name: 'bars-MSFT-1M', variant: 'ok', path: '/v1/bars/MSFT?range=1M'},
  {name: 'bars-MSFT-1D', variant: 'ok', path: '/v1/bars/MSFT?range=1D'},
  {name: 'quotes', variant: 'ok', path: '/v1/quotes?symbols=MSFT,NVDA,SPY,ZZZZ'},
]);

/**
 * @description Runs every recording and returns the response bodies.
 * @returns {Promise<Object<string, Object>>} fixture name -> body
 */
async function recordFixtures() {
  const out = {};
  for(const r of RECORDINGS) {
    // eslint-disable-next-line no-await-in-loop
    const s = await startSample({variant: r.variant});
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

module.exports = {recordFixtures, startSample, fixtureText, FIXTURE_DIR, RECORDINGS, TOKEN};
