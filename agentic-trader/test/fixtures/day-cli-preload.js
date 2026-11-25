/*
 * Loaded before the real cli.js in a process that the runner started (day-processes.test.js): the whole program is moved to a temp
 * directory, the broker is a fixture exchange in a file, the engine answers with a plan, there are no keys and no network.
 * DAY_CHILD: a JSON file {root, market, now, done}.
 */
const fs = require('fs');
const Module = require('module');
const net = require('net');
const path = require('path');
const {mock} = require('node:test');

const o = JSON.parse(fs.readFileSync(process.env.DAY_CHILD, 'utf8'));
const refuse = () => {
  process.exit(9);
};
net.connect = refuse;
net.Socket.prototype.connect = refuse;
mock.timers.enable({apis: ['Date'], now: o.now});
const at = (...parts) => path.join(o.root, ...parts);
const SRC = path.join(__dirname, '..', '..', 'src');
const real = name => require(path.join(SRC, name)); // eslint-disable-line global-require, import/no-dynamic-require

/**
 * @description Puts a module in the place of another.
 * @param {string} file Its path without extension.
 * @param {Object} exports Its exports.
 */
function put(file, exports) {
  const id = require.resolve(file);
  require.cache[id] = Object.assign(new Module(id), {filename: id, loaded: true, exports});
}

put(path.join(SRC, 'paths'), Object.freeze({
  AGENT_DIR: o.root,
  PROJECT_ROOT: at('project'),
  AGENTS_DIR: at('agents'),
  RISK_LIMITS_PATH: at('risk-limits.json'),
  SOURCES_PATH: at('sources.json'),
  AGENT_CONFIG_PATH: at('config.json'),
  KILL_SWITCH_PATH: at('KILL_SWITCH'),
  LOG_DIR: at('logs'),
  STATE_DIR: at('state'),
  ACCOUNT_LOCK_PATH: at('state', 'cycle.lock'),
  REPORT_DIR: at('reports'),
  DOTENV_PATH: at('.env'),
}));
globalThis.DAY_PRELOADED = true;
if(/cli\.js$/.test(process.argv[1] || '')) {
  put(path.join(SRC, 'credentials'), {
    loadAlpacaPaperCredentials: () => ({keyId: 'PKTEST', secretKey: 'test'}),
    loadAnthropicKeyFromKeychain: () => 'sk-test-not-a-real-key',
    loadDataSourceConfig: () => ({secUserAgent: null, fredApiKey: null}),
  });
  // First of all: whoever is loaded after this has no other broker and no other engine.
  const market = {ex: null, buyOf: null};
  real('broker').PaperBroker = function FixtureClient() {
    return market.ex; // a constructor's object is what it is said to be
  };
  real('../decision-engine').DecisionEngine = class {
    /** @param {Object} p {apiKey}. */
    constructor({apiKey}) {
      this.kind = 'claude';
      this.apiKey = apiKey;
    }

    /** @returns {Promise<Object>} an answer */
    async planDay() {
      const actions = [market.buyOf(market.ex, 'NVDA')];
      const output = {market_view: this.apiKey.slice(0, 2), actions, research_next: [], notes_for_next_review: ''};
      return {output, retrievedUrls: [], meta: {model: 'claude-opus-5-5', costUsd: 0.2}};
    }
  };
  const {DayMarket, buyOf, loadMarket} = require('../day-market'); // eslint-disable-line global-require
  const ex = loadMarket(new DayMarket(), fs.readFileSync(o.market, 'utf8'));
  Object.assign(market, {ex, buyOf});
  process.on('exit', (code) => {
    const sent = ex.submitted.map(a => [a.symbol, a.side]);
    fs.writeFileSync(o.done, JSON.stringify({code, argv: process.argv.slice(1), sent}));
  });
}
