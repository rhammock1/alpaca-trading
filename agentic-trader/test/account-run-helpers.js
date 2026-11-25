/*
 * Shared set-up for tests that run the monitor, review or report against a fixture account. No network, Keychain or phone.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {FixtureBroker} = require('../src/fixture-broker');
const {isGateApproved} = require('../src/risk-gate');
const {StubDecisionEngine} = require('../decision-engine');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const TODAY = etDate();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shared-'));
const sleep = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
const cycleLock = dirs => path.join(dirs.stateDir, 'cycle.lock');
const reviewLock = dirs => path.join(dirs.stateDir, 'review.lock');
// Every day's: a test may start before midnight and end after it.
const events = ({logDir}, name) => {
  const days = fs.readdirSync(logDir).filter(f => f.endsWith('.jsonl')).map(f => path.basename(f, '.jsonl')).sort();
  return days.flatMap(day => readJournal(day, logDir)).filter(e => !name || e.event === name);
};
const readPlan = dirs => JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));

const CONFIG = Object.freeze({
  llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 50},
  web: {},
  universe: {maxCandidates: 40, edgarTopCandidates: 15, pinnedSymbols: []},
  checkIns: {maxPerDay: 2, maxPerWeek: 6},
  triggers: {dropFromEntryPct: 8, dropOnDayPct: 5},
  barsLookbackDays: 380,
  notify: {paths: []},
});

/**
 * @description Adds whole days to a YYYY-MM-DD date.
 * @param {string} day Date.
 * @param {number} n Days.
 * @returns {string} date
 */
function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * @description A held position row.
 * @param {string} symbol Symbol.
 * @param {number} qty Quantity.
 * @param {number} avg Average entry price.
 * @param {number} price Current price.
 * @returns {Object} position
 */
const position = (symbol, qty, avg, price) => ({
  symbol,
  qty: String(qty),
  qty_available: String(qty),
  side: 'long',
  asset_class: 'us_equity',
  market_value: String(qty * price),
  avg_entry_price: String(avg),
  current_price: String(price),
  unrealized_plpc: String((price / avg) - 1),
});

/** Fixture broker with an open market that records gate-approved submissions. */
class LiveBroker extends FixtureBroker {
  /** @param {Object} [o] FixtureBroker overrides. */
  constructor(o = {}) {
    super({clock: {is_open: true, next_close: new Date(Date.now() + (5 * 3600e3)).toISOString()}, positions: [], ...o});
    this.submitted = [];
  }

  /**
   * @param {Object} a Approved order.
   * @returns {Promise<Object>} broker order
   */
  async submitOrder(a) {
    assert.ok(isGateApproved(a), 'only gate-approved orders');
    this.submitted.push(a);
    const order = {id: `o${this.submitted.length}`, client_order_id: a.clientOrderId, symbol: a.symbol, side: a.side};
    const placed = {...order, qty: String(a.qty), limit_price: String(a.limitPrice), type: 'limit', status: 'accepted'};
    if(this.showOrders) {
      this.state.openOrders.push({...placed, filled_qty: '0'});
    }
    return placed;
  }

  /**
   * @description Sets a symbol's price everywhere the fixture shows it.
   * @param {string} symbol Symbol.
   * @param {number} price Price.
   */
  setPrice(symbol, price) {
    this.state.prices[symbol] = price;
    this.state.positions = this.state.positions.map(p => (p.symbol === symbol
      ? position(symbol, Number(p.qty), Number(p.avg_entry_price), price) : p));
  }

  /** @returns {Array} [symbol, kind] of every submission */
  get sent() {
    return this.submitted.map(o => [o.symbol, o.kind]);
  }
}

/**
 * @description A plan entry.
 * @param {Object} o Overrides.
 * @returns {Object} entry
 */
const entry = o => ({
  id: `rv1-${o.symbol}`,
  action: 'hold',
  targetUsd: null,
  entry: null,
  exitPlan: null,
  thesis: 'test thesis',
  confidence: 0.9,
  sources: [],
  createdAt: new Date().toISOString(),
  origin: 'review',
  status: 'active',
  ...o,
});
const exits = (stopPrice, targetPrice) => ({stopPrice, targetPrice, reviewBy: addDays(TODAY, 10)});
const hold = (symbol, stop, target) => entry({symbol, exitPlan: exits(stop, target)});
const buy = (symbol, max, targetUsd) => entry({
  symbol,
  action: 'buy',
  targetUsd,
  entry: {limitPriceMax: max, validUntil: addDays(TODAY, 3)},
  exitPlan: exits(max * 0.9, max * 1.2),
  sources: [{type: 'id', value: 'news:1'}],
});

/**
 * @description Writes plan.json.
 * @param {Object} dirs Directories.
 * @param {Object[]} entries Entries.
 * @param {Object} [over] Plan overrides.
 */
function writePlan(dirs, entries, over = {}) {
  const base = {version: 1, reviewId: 'rv1', createdAt: '2026-11-01T00:00:00.000Z', marketView: '', notes: '', researchNext: []};
  fs.writeFileSync(path.join(dirs.stateDir, 'plan.json'), JSON.stringify({...base, ...over, entries}));
}

/**
 * @description Writes a ledger with a started $5,000 sleeve, so buys are possible.
 * @param {Object} dirs Directories.
 * @param {Object} book {SYMBOL: {qty, avgCost}}.
 */
function writeLedger(dirs, book) {
  fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), JSON.stringify({
    book,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: '2026-11-18', startingCapitalUsd: 5000, realizedPnlUsd: 0, realizedUnknown: false},
  }));
}

/**
 * @description One model action.
 * @param {Object} o Overrides.
 * @returns {Object} action
 */
const act = o => ({target_usd: null, entry: null, exit_plan: null, thesis: 't', confidence: 0.9, sources: [], ...o});
const output = actions => ({market_view: 'm', actions, research_next: [], notes_for_next_review: ''});
const decision = actions => ({output: output(actions), retrievedUrls: [], meta: {costUsd: 0.1}});

/**
 * @description Temp dirs and injected dependencies.
 * @param {Object} [over] Dependency overrides.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function setup(over = {}) {
  const dirs = {stateDir: tmp(), logDir: tmp(), reportDir: tmp()};
  const notes = [];
  const deps = {
    broker: new LiveBroker(),
    engine: new StubDecisionEngine(),
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'limits-sha'},
    sources: {domains: ['sec.gov', 'reuters.com'], sha256: 'sources-sha'},
    config: CONFIG,
    notify: (message, opts) => notes.push({message, ...opts}),
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    accountLock: {waitMs: 0},
    ...over,
  };
  return {dirs, deps, notes};
}

/**
 * @description A monitor set up so MSFT (held, 3 at 400, now 360) fires a check-in, and one engine callback.
 * @param {Function} during Called with (ctx, s) inside the Claude call; returns the model's actions.
 * @param {Object} [o] {entries, broker, ...dependency overrides}.
 * @returns {Object} setup
 */
function checkInSetup(during, {entries, broker, ...over} = {}) {
  const calls = [];
  const engine = {
    kind: 'test',
    checkIn: async (ctx) => {
      calls.push(ctx);
      return decision(await during(ctx, s) || []); // eslint-disable-line no-use-before-define
    },
  };
  const s = setup({
    broker: broker || new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}}),
    engine,
    ...over,
  });
  s.calls = calls;
  writePlan(s.dirs, entries || [hold('MSFT', 300, 500)]);
  return s;
}

/**
 * @description Gives a broker one news item per symbol so buys have an id to cite.
 * @param {Object} broker Broker.
 * @returns {Object} the broker
 */
function withNews(broker) {
  broker.getNews = async symbols => ({news: [{id: 7, headline: 'h', created_at: new Date().toISOString(), symbols, source: 'x'}]});
  return broker;
}

/**
 * @description A review set up with one engine callback.
 * @param {Function} during Called with (ctx, s) inside the Claude call; returns the model's actions.
 * @param {Object} [over] Dependency overrides.
 * @returns {Object} setup
 */
function reviewSetup(during, over = {}) {
  const calls = [];
  const engine = {
    kind: 'test',
    review: async (ctx) => {
      calls.push(ctx);
      return decision(await during(ctx, s) || []); // eslint-disable-line no-use-before-define
    },
  };
  const s = setup({broker: new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}}), engine, ...over});
  s.calls = calls;
  return s;
}

/**
 * @description Waits until a condition holds.
 * @param {Function} cond Condition.
 * @returns {Promise<void>} Resolves when it holds.
 */
async function until(cond) {
  for(let i = 0; i < 400 && !cond(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(10);
  }
  assert.ok(cond(), 'condition never held');
}

// A check-in needs something to ask about that is not just being sold: XOM is held, down 10% (a trigger), above its stop.
const XOM_HOLD = hold('XOM', 50, 200);
const XOM_BOOK = {MSFT: {qty: 1, avgCost: 400}, XOM: {qty: 1, avgCost: 100}};

/**
 * @description A broker holding 1 MSFT (400) at a price, and XOM, which triggers a check-in of its own.
 * @param {number} price MSFT price.
 * @returns {LiveBroker} broker
 */
const withTrigger = price => new LiveBroker({
  positions: [position('MSFT', 1, 400, price), position('XOM', 1, 100, 90)],
  prices: {MSFT: price, XOM: 90, NVDA: 180, AAPL: 200},
});

module.exports = {
  XOM_HOLD,
  XOM_BOOK,
  withTrigger,
  TODAY,
  tmp,
  sleep,
  cycleLock,
  reviewLock,
  events,
  readPlan,
  addDays,
  position,
  LiveBroker,
  hold,
  buy,
  writePlan,
  writeLedger,
  act,
  decision,
  setup,
  checkInSetup,
  withNews,
  reviewSetup,
  until,
};
