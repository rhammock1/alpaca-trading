const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {runMonitor, sessionFor} = require('./swing-fixture');
const {detectTriggers} = require('../src/triggers');
const {FixtureBroker} = require('../src/fixture-broker');
const {isGateApproved} = require('../src/risk-gate');
const {StubDecisionEngine} = require('../decision-engine');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-'));

const TEST_CONFIG = Object.freeze({
  llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 50},
  web: {reviewSearchMaxUses: 8, reviewFetchMaxUses: 3, checkInSearchMaxUses: 3},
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

const TODAY = etDate();

/**
 * @description Fixture broker with an open market, programmable prices, previous closes and asset flags, that
 *   records gate-approved submissions instead of refusing them. No network.
 */
class TestBroker extends FixtureBroker {
  /**
   * @param {Object} o Options: positions, prices, prevClose {sym: n}, assets {sym: partial asset}, account overrides.
   */
  constructor({positions = [], prices = {}, prevClose = {}, assets = {}, account = {}} = {}) {
    super({
      positions,
      prices,
      account,
      clock: {is_open: true, next_close: new Date(Date.now() + (5 * 3600e3)).toISOString()},
    });
    this.prevClose = prevClose;
    this.assetOverrides = assets;
    this.submitted = [];
  }

  /**
   * @description Fixture asset with per-symbol overrides.
   * @param {string} symbol Symbol.
   * @returns {Promise<Object>} asset
   */
  async getAsset(symbol) {
    return {...await super.getAsset(symbol), ...this.assetOverrides[symbol] || {}};
  }

  /**
   * @description Fixture snapshots with per-symbol previous closes.
   * @param {string[]} symbols Symbols.
   * @returns {Promise<Object>} snapshots
   */
  async getSnapshots(symbols) {
    const out = await super.getSnapshots(symbols);
    for(const [s, c] of Object.entries(this.prevClose)) {
      if(out[s]) {
        out[s].prevDailyBar = {c};
      }
    }
    return out;
  }

  /**
   * @description Records a gate-approved order (refuses anything else).
   * @param {Object} a Approved order.
   * @returns {Promise<Object>} broker order
   */
  async submitOrder(a) {
    if(!isGateApproved(a)) {
      throw new Error('refusing to submit an order that did not come from the risk gate');
    }
    this.submitted.push(a);
    return {
      id: `o${this.submitted.length}`,
      client_order_id: a.clientOrderId,
      symbol: a.symbol,
      side: a.side,
      qty: String(a.qty),
      limit_price: String(a.limitPrice),
      type: 'limit',
      status: 'accepted',
    };
  }
}

/**
 * @description A held long position row.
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

/**
 * @description A plan entry with overrides.
 * @param {Object} o Overrides.
 * @returns {Object} entry
 */
const planEntry = o => ({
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

/**
 * @description A hold with an exit plan.
 * @param {string} symbol Symbol.
 * @param {number} stopPrice Stop.
 * @param {number} targetPrice Target.
 * @returns {Object} entry
 */
const hold = (symbol, stopPrice, targetPrice) => planEntry({
  symbol,
  exitPlan: {stopPrice, targetPrice, reviewBy: addDays(TODAY, 10)},
});

/**
 * @description A buy entry.
 * @param {string} symbol Symbol.
 * @param {number} limitPriceMax Max entry price.
 * @param {number} targetUsd Target size.
 * @returns {Object} entry
 */
const buy = (symbol, limitPriceMax, targetUsd) => planEntry({
  symbol,
  action: 'buy',
  targetUsd,
  entry: {limitPriceMax, validUntil: addDays(TODAY, 3)},
  exitPlan: {stopPrice: limitPriceMax * 0.9, targetPrice: limitPriceMax * 1.2, reviewBy: addDays(TODAY, 10)},
  sources: [{type: 'id', value: 'news:1'}],
});

/**
 * @description Writes a valid plan.json.
 * @param {string} stateDir State directory.
 * @param {Object[]} entries Entries.
 * @returns {string} plan path
 */
function writePlan(stateDir, entries) {
  const p = path.join(stateDir, 'plan.json');
  fs.writeFileSync(p, JSON.stringify({version: 1, reviewId: 'rv1', createdAt: new Date().toISOString(), marketView: '', notes: '', researchNext: [], entries}));
  return p;
}

/**
 * @description Temp dirs plus injected dependencies (no Keychain, no .env, no network, no phone).
 * @param {Object} [over] Dependency overrides.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function setup(over = {}) {
  const dirs = {stateDir: tmp(), logDir: tmp()};
  const notes = [];
  const deps = {
    broker: new TestBroker(),
    engine: new StubDecisionEngine(),
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'limits-test-sha'},
    sources: {domains: ['sec.gov', 'reuters.com'], sha256: 'sources-test-sha'},
    config: TEST_CONFIG,
    notify: (message, opts) => notes.push({message, ...opts}),
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    ...over,
  };
  return {dirs, deps, notes};
}

/**
 * @description Journal events of today.
 * @param {string} logDir Directory.
 * @returns {Object[]} records
 */
const events = logDir => readJournal(etDate(), logDir);

/**
 * @description Wraps an engine to count check-in calls.
 * @param {Object} inner Engine.
 * @returns {Object} engine with .calls
 */
function counting(inner) {
  const e = {
    kind: inner.kind,
    calls: [],
    checkIn: async (ctx) => {
      e.calls.push(ctx);
      return inner.checkIn(ctx);
    },
  };
  return e;
}

test('monitor with no plan journals no_plan and submits nothing', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, undefined);
  assert.match(res.runId, /^mn\d{14}[0-9a-f]{4}$/);
  assert.equal(res.submitted, 0);
  assert.equal(broker.submitted.length, 0);
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'no_plan'));
  assert.ok(ev.some(e => e.event === 'monitor_end'));
  const start = ev.find(e => e.event === 'monitor_start');
  assert.equal(start.limitsSha256, 'limits-test-sha');
  assert.equal(start.sourcesSha256, 'sources-test-sha');
});

test('stop hit submits a sell through the gate in paper mode', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500)]);
  const res = await runMonitor({dirs, deps});
  assert.equal(res.mode, 'paper');
  assert.equal(broker.submitted.length, 1);
  const [o] = broker.submitted;
  assert.equal(o.kind, 'stop');
  assert.equal(o.side, 'sell');
  assert.equal(o.symbol, 'MSFT');
  assert.equal(o.qty, 3);
  assert.ok(isGateApproved(o));
  assert.match(o.clientOrderId, new RegExp(`^swg-${res.runId}-stop-0$`));
  assert.ok(o.clientOrderId.length <= 48);
  assert.equal(res.submitted, 1);
  assert.ok(events(dirs.logDir).some(e => e.event === 'order_submitted' && e.symbol === 'MSFT'));
});

test('entry within band submits fractional buy', async () => {
  const broker = new TestBroker({prices: {NVDA: 180}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs.stateDir, [buy('NVDA', 185, 300)]);
  const res = await runMonitor({dirs, deps});
  const gateEvents = events(dirs.logDir).filter(e => /gate|plan_event/.test(e.event));
  assert.equal(broker.submitted.length, 1, JSON.stringify(gateEvents));
  const [o] = broker.submitted;
  assert.equal(o.side, 'buy');
  assert.equal(o.kind, 'entry');
  assert.ok(!Number.isInteger(o.qty), `fractional qty, got ${o.qty}`);
  assert.ok(o.limitPrice <= 185);
  assert.ok(o.notional <= 300);
  assert.equal(res.submitted, 1);
});

test('trigger fires one combined check-in and respects daily cap', async () => {
  const positions = [position('MSFT', 1, 400, 360), position('AAPL', 1, 230, 207), position('NVDA', 1, 180, 162)];
  const prices = {MSFT: 360, AAPL: 207, NVDA: 162};
  const engine = counting(new StubDecisionEngine());
  const {dirs, deps, notes} = setup({broker: new TestBroker({positions, prices}), engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500), hold('AAPL', 180, 300), hold('NVDA', 140, 250)]);

  const r1 = await runMonitor({dirs, deps});
  assert.equal(r1.checkIns, 1);
  assert.equal(engine.calls.length, 1, 'three triggers, one engine call');
  assert.deepEqual([...engine.calls[0].symbols].sort(), ['AAPL', 'MSFT', 'NVDA']);
  assert.ok(Array.isArray(engine.calls[0].sourceIds));
  assert.ok(notes.some(n => /^Check-in: .*AAPL.*: 3 accepted, 0 rejected$/.test(n.message)), JSON.stringify(notes));
  const ev1 = events(dirs.logDir);
  assert.equal(ev1.filter(e => e.event === 'trigger').length, 3);

  // Distinct new triggers on later runs (JPM, then XOM drop) still respect the daily cap of 2.
  const jpm = [...positions, position('JPM', 1, 250, 225)];
  deps.broker = new TestBroker({positions: jpm, prices: {...prices, JPM: 225}});
  const r2 = await runMonitor({dirs, deps});
  assert.equal(r2.checkIns, 1);
  assert.equal(engine.calls.length, 2);
  assert.deepEqual(engine.calls[1].symbols, ['JPM'], 'already-seen triggers are not re-sent');

  const xom = [...jpm, position('XOM', 1, 110, 99)];
  deps.broker = new TestBroker({positions: xom, prices: {...prices, JPM: 225, XOM: 99}});
  const r3 = await runMonitor({dirs, deps});
  assert.equal(r3.checkIns, 0);
  assert.equal(engine.calls.length, 2, 'daily cap of 2 reached');
  assert.ok(events(dirs.logDir).some(e => e.event === 'checkin_deferred' && e.cycleId === r3.runId));
});

test('the same persistent drop fires only one check-in per ET day', async () => {
  const positions = [position('MSFT', 1, 400, 360)];
  const engine = counting(new StubDecisionEngine());
  const {dirs, deps} = setup({broker: new TestBroker({positions, prices: {MSFT: 360}}), engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  const r1 = await runMonitor({dirs, deps});
  deps.broker = new TestBroker({positions, prices: {MSFT: 360}});
  const r2 = await runMonitor({dirs, deps});
  assert.equal(engine.calls.length, 1);
  assert.equal(r1.checkIns + r2.checkIns, 1);
  const ev = events(dirs.logDir);
  assert.ok(ev.some(e => e.event === 'trigger_suppressed' && e.cycleId === r2.runId && e.type === 'drop_from_entry'));
  assert.ok(fs.existsSync(path.join(dirs.stateDir, `triggers-seen-${TODAY}.json`)));
});

test('dry-run does not persist seen triggers', async () => {
  const positions = [position('MSFT', 1, 400, 360)];
  const engine = counting(new StubDecisionEngine());
  const {dirs, deps} = setup({broker: new TestBroker({positions, prices: {MSFT: 360}}), engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  await runMonitor({dryRun: true, dirs, deps});
  assert.equal(engine.calls.length, 1);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, `triggers-seen-${TODAY}.json`)));
});

test('expired, partly filled buy becomes an active hold and its stop still fires', async () => {
  // Probe from review: targetUsd 200, $90 held, validUntil yesterday; next run price falls below the stop.
  const expiredBuy = planEntry({
    symbol: 'NVDA',
    action: 'buy',
    targetUsd: 200,
    entry: {limitPriceMax: 185, validUntil: addDays(TODAY, -1)},
    exitPlan: {stopPrice: 170, targetPrice: 220, reviewBy: addDays(TODAY, 10)},
    sources: [{type: 'id', value: 'news:1'}],
  });
  // Average entry 175 so the 165 price is not a drop_from_entry trigger (a check-in would replace the plan entry).
  const mk = price => new TestBroker({positions: [position('NVDA', 0.5, 175, price)], prices: {NVDA: price}});
  const {dirs, deps} = setup({broker: mk(180)});
  writePlan(dirs.stateDir, [expiredBuy]);
  await runMonitor({dirs, deps});
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.entries.length, 1);
  assert.deepEqual([plan.entries[0].action, plan.entries[0].status, plan.entries[0].entry], ['hold', 'active', null]);
  assert.deepEqual(plan.entries[0].exitPlan, expiredBuy.exitPlan);
  assert.equal(deps.broker.submitted.length, 0, 'no buy after the window closed');

  deps.broker = mk(165);
  await runMonitor({dirs, deps});
  assert.deepEqual(deps.broker.submitted.map(o => [o.symbol, o.kind]), [['NVDA', 'stop']]);
});

test('expired buy of an unheld symbol is marked expired', async () => {
  const {dirs, deps} = setup({broker: new TestBroker({prices: {NVDA: 180}})});
  const e = buy('NVDA', 185, 200);
  e.entry.validUntil = addDays(TODAY, -1);
  writePlan(dirs.stateDir, [e]);
  await runMonitor({dirs, deps});
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.entries[0].status, 'expired');
});

test('a check-in that throws does not stop exits from being submitted', async () => {
  const engine = {
    kind: 'test',
    checkIn: async () => {
      throw new Error('engine exploded sk-test-not-a-real-key');
    },
  };
  // MSFT is below its stop; XOM, down 10% from entry and above its stop, is the trigger (a position being sold is not).
  const positions = [position('MSFT', 3, 400, 360), position('XOM', 1, 100, 90)];
  const broker = new TestBroker({positions, prices: {MSFT: 360, XOM: 90}});
  const {dirs, deps, notes} = setup({broker, engine});
  writePlan(dirs.stateDir, [hold('MSFT', 370, 500), hold('XOM', 50, 200)]);
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, undefined);
  assert.deepEqual(broker.submitted.map(o => [o.symbol, o.kind]), [['MSFT', 'stop']]);
  assert.ok(events(dirs.logDir).some(e => e.event === 'checkin_error'));
  assert.ok(notes.some(n => /Check-in failed/.test(n.message)), JSON.stringify(notes));
});

test('an entry marked filled this run places no buy in the same run', async () => {
  // minOrderNotionalUsd 5 so the $10 remainder (300 target - 290 held) would otherwise be bought.
  const broker = new TestBroker({positions: [position('NVDA', 1, 290, 290)], prices: {NVDA: 290}});
  const {dirs, deps} = setup({broker, limits: {limits: makeLimits({minOrderNotionalUsd: 5}), sha256: 'x'}});
  writePlan(dirs.stateDir, [buy('NVDA', 295, 300)]);
  await runMonitor({dirs, deps});
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.entries[0].status, 'filled');
  assert.equal(broker.submitted.length, 0);
});

test('readDrawdownState fails closed on non-numeric equity when a high-water mark exists', () => {
  const {readDrawdownState} = require('../src/cycle'); // eslint-disable-line global-require
  const dir = tmp();
  const limits = makeLimits();
  assert.equal(readDrawdownState(dir, 'garbage', limits), false, 'no hwm yet: nothing to compare');
  fs.writeFileSync(path.join(dir, 'equity-hwm.json'), JSON.stringify({hwm: 1000}));
  assert.equal(readDrawdownState(dir, 'garbage', limits), true);
  assert.equal(readDrawdownState(dir, '', limits), true);
  assert.equal(readDrawdownState(dir, '990', limits), false);
  assert.equal(readDrawdownState(dir, '800', limits), true);
});

test('check-in result is grounded-validated before merging', async () => {
  const positions = [position('MSFT', 1, 400, 360)];
  const engine = {
    kind: 'test',
    checkIn: async () => ({
      output: {
        market_view: 'x',
        actions: [{
          symbol: 'MSFT',
          action: 'add',
          target_usd: 300,
          entry: {limit_price_max: 365, valid_until: addDays(TODAY, 3)},
          exit_plan: {stop_price: 330, target_price: 420, review_by: addDays(TODAY, 20)},
          thesis: 'ungrounded add',
          confidence: 0.9,
          sources: [{type: 'url', value: 'https://example.com/x'}],
        }],
        research_next: [],
        notes_for_next_review: '',
      },
      retrievedUrls: [],
      meta: {model: 'test', costUsd: 0},
    }),
  };
  const {dirs, deps, notes} = setup({broker: new TestBroker({positions, prices: {MSFT: 360}}), engine});
  const planPath = writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  const before = fs.readFileSync(planPath, 'utf8');
  const res = await runMonitor({dirs, deps});
  assert.equal(res.checkIns, 1);
  const rejected = events(dirs.logDir).filter(e => e.event === 'plan_rejected');
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reasons.some(r => /approved source list|not retrieved/.test(r)), JSON.stringify(rejected));
  assert.equal(fs.readFileSync(planPath, 'utf8'), before, 'plan unchanged');
  assert.equal(deps.broker.submitted.length, 0);
  assert.ok(notes.some(n => n.message === 'Check-in: MSFT: 0 accepted, 1 rejected'));
});

test('rejected exit raises alert once per day', async () => {
  const mk = () => new TestBroker({
    positions: [position('MSFT', 3, 400, 390)],
    prices: {MSFT: 390},
    assets: {MSFT: {tradable: false}},
  });
  const {dirs, deps, notes} = setup({broker: mk()});
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  deps.broker = mk();
  await runMonitor({dirs, deps});
  const alerts = notes.filter(n => /^Couldn't sell MSFT: /.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
  assert.equal(alerts[0].message, 'Couldn\'t sell MSFT: asset is not tradable');
  assert.equal(deps.broker.submitted.length, 0);
  assert.ok(fs.existsSync(path.join(dirs.stateDir, `exit-alerts-${TODAY}.json`)));
});

test('drawdown halt: buys rejected, stop exit still submitted', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  const {dirs, deps} = setup({broker});
  fs.writeFileSync(path.join(dirs.stateDir, 'drawdown-halt.json'), JSON.stringify({at: new Date().toISOString()}));
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500), buy('NVDA', 185, 300)]);
  const res = await runMonitor({dirs, deps});
  assert.deepEqual(broker.submitted.map(o => [o.symbol, o.kind]), [['MSFT', 'stop']]);
  assert.equal(res.submitted, 1);
  const rej = events(dirs.logDir).filter(e => e.event === 'gate_rejected');
  assert.ok(rej.some(e => e.intent.symbol === 'NVDA' && e.reasons.some(r => /drawdown halt/.test(r))), JSON.stringify(rej));
});

/**
 * @description Writes a ledger (cost-basis.json) with a started sleeve and the given book.
 * @param {string} stateDir State directory.
 * @param {Object} book {SYMBOL: {qty, avgCost}}.
 * @param {Object} [sleeve] Sleeve overrides.
 */
function writeLedger(stateDir, book, sleeve = {}) {
  fs.writeFileSync(path.join(stateDir, 'cost-basis.json'), JSON.stringify({
    book,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: TODAY, startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false, ...sleeve},
  }));
}

test('drawdown measured on sleeve', async () => {
  const account = {equity: '418000', last_equity: '418000', cash: '400000'};
  const mk = price => new TestBroker({positions: [position('NVDA', 5, 180, price)], prices: {NVDA: price, XOM: 110}, account});
  const {dirs, deps, notes} = setup({broker: mk(180)});
  writeLedger(dirs.stateDir, {NVDA: {qty: 5, avgCost: 180}});
  await runMonitor({dirs, deps});
  const hwmFile = path.join(dirs.stateDir, 'equity-hwm.json');
  assert.equal(JSON.parse(fs.readFileSync(hwmFile, 'utf8')).hwm, 1000, 'hwm is sleeve equity, not account equity');
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'drawdown-halt.json')));

  deps.broker = mk(148); // sleeve equity 100 cash + 740 = 840: a 16% drop; account equity unchanged
  await runMonitor({dirs, deps});
  assert.ok(fs.existsSync(path.join(dirs.stateDir, 'drawdown-halt.json')), 'drawdown halt is active');
  assert.equal(JSON.parse(fs.readFileSync(hwmFile, 'utf8')).hwm, 1000);
  const halt = events(dirs.logDir).find(e => e.event === 'drawdown_halt');
  assert.equal(halt.equity, 840);

  deps.broker = mk(148);
  writePlan(dirs.stateDir, [hold('NVDA', 100, 300), buy('XOM', 111, 50)]);
  await runMonitor({dirs, deps});
  assert.equal(notes.filter(n => /^Drawdown halt/.test(n.message)).length, 1, JSON.stringify(notes));
  assert.equal(deps.broker.submitted.length, 0);
  const rej = events(dirs.logDir).filter(e => e.event === 'gate_rejected');
  assert.ok(rej.some(e => e.intent.symbol === 'XOM' && e.reasons.some(r => /drawdown halt/.test(r))), JSON.stringify(rej));
});

test('position without book entry blocks buys only', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500), buy('NVDA', 185, 300)]);
  const res = await runMonitor({dirs, deps});
  assert.deepEqual(broker.submitted.map(o => [o.symbol, o.side, o.kind]), [['MSFT', 'sell', 'stop']]);
  assert.equal(res.submitted, 1);
  const ev = events(dirs.logDir);
  const rej = ev.filter(e => e.event === 'gate_rejected');
  assert.ok(rej.some(e => e.intent.symbol === 'NVDA' && e.reasons.some(r => /sleeve unknown/.test(r))), JSON.stringify(rej));
  const skipped = ev.filter(e => e.event === 'hwm_skipped_sleeve_unknown');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reasons.join(' '), /MSFT has no cost-basis entry/);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'equity-hwm.json')), 'an unknown sleeve never seeds the hwm');
});

test('unknown sleeve with an existing high-water mark halts buys without moving the mark', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  const {dirs, deps} = setup({broker});
  fs.writeFileSync(path.join(dirs.stateDir, 'equity-hwm.json'), JSON.stringify({hwm: 1000}));
  writePlan(dirs.stateDir, [buy('NVDA', 185, 300)]);
  await runMonitor({dirs, deps});
  assert.equal(broker.submitted.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'equity-hwm.json'), 'utf8')).hwm, 1000);
  const rej = events(dirs.logDir).filter(e => e.event === 'gate_rejected');
  assert.ok(rej.some(e => e.reasons.some(r => /drawdown halt active/.test(r))), JSON.stringify(rej));
  assert.ok(rej.some(e => e.reasons.some(r => /sleeve unknown/.test(r))), JSON.stringify(rej));
});

test('buildSnapshot attaches the sleeve; unreadable ledger state makes it unknown', async () => {
  const {buildSnapshot} = require('../src/cycle'); // eslint-disable-line global-require
  const limits = makeLimits();
  const stateDir = tmp();
  const logDir = tmp();
  const broker = new TestBroker({positions: [position('MSFT', 3, 400, 420)], prices: {MSFT: 420}});
  const journal = {write: () => {}};
  const opts = {symbols: [], accountGuard: {reasons: []}, journal, stateDir, logDir, persistHalt: false};
  const session = () => sessionFor(broker, {stateDir, logDir});
  let snap = await buildSnapshot(await session(), limits, opts);
  assert.equal(snap.sleeve.known, false);
  assert.match(snap.sleeve.reasons.join(' '), /sleeve not started/);
  writeLedger(stateDir, {MSFT: {qty: 3, avgCost: 400}}, {realizedPnlUsd: 25});
  snap = await buildSnapshot(await session(), limits, opts);
  assert.deepEqual(snap.sleeve, {known: true, reasons: [], cashUsd: -175, equityUsd: 1085});
  assert.equal(snap.drawdownHaltActive, false);
  fs.writeFileSync(path.join(stateDir, 'cost-basis.json'), '{not json');
  snap = await buildSnapshot(await session(), limits, opts);
  assert.deepEqual(snap.sleeve, {known: false, reasons: ['sleeve state unreadable'], cashUsd: null, equityUsd: null});
});

test('dry-run never calls submitOrder', async () => {
  const broker = new TestBroker({positions: [position('MSFT', 1, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  broker.submitOrder = async () => {
    throw new Error('submitOrder must not be called in dry-run');
  };
  const {dirs, deps} = setup({broker});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 400}}); // dry runs don't reconcile, so the sleeve is seeded
  const planPath = writePlan(dirs.stateDir, [hold('MSFT', 395, 500), buy('NVDA', 185, 300)]);
  const before = fs.readFileSync(planPath, 'utf8');
  const res = await runMonitor({dryRun: true, dirs, deps});
  assert.equal(res.mode, 'dry-run');
  assert.equal(res.submitted, 0);
  assert.equal(res.approved, 2);
  const ev = events(dirs.logDir);
  assert.equal(ev.filter(e => e.event === 'dry_run_not_submitted').length, 2);
  assert.ok(!ev.some(e => e.event === 'order_error'));
  assert.equal(fs.readFileSync(planPath, 'utf8'), before, 'plan unchanged in dry-run');
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'equity-hwm.json')), 'no hwm state written in dry-run');
});

test('without an Anthropic key the monitor stays in paper mode: exits submit, check-ins skipped', async () => {
  const engine = counting(new StubDecisionEngine());
  // MSFT is below its stop; XOM, down 10% from entry and above its stop, is the trigger (a position being sold is not).
  const positions = [position('MSFT', 3, 400, 360), position('XOM', 1, 100, 90)];
  const mk = () => new TestBroker({positions, prices: {MSFT: 360, XOM: 90}});
  const {dirs, deps, notes} = setup({broker: mk(), anthropicKey: null, engine});
  const planPath = writePlan(dirs.stateDir, [hold('MSFT', 370, 500), hold('XOM', 50, 200)]);
  const before = fs.readFileSync(planPath, 'utf8');
  const res = await runMonitor({dirs, deps});
  assert.equal(res.mode, 'paper');
  assert.deepEqual(deps.broker.submitted.map(o => [o.symbol, o.kind]), [['MSFT', 'stop']]);
  assert.equal(engine.calls.length, 0, 'no check-in, not even the stub, in paper mode without a key');
  assert.equal(res.checkIns, 0);
  assert.equal(fs.readFileSync(planPath, 'utf8'), before, 'no stub data merged into the real plan');
  assert.ok(events(dirs.logDir).some(e => e.event === 'checkin_skipped_no_key'));
  assert.ok(!events(dirs.logDir).some(e => e.event === 'degrade_to_dry_run'));
  deps.broker = mk();
  await runMonitor({dirs, deps});
  const alerts = notes.filter(n => n.message === 'Trader: no Anthropic key — check-ins disabled, plan exits still running');
  assert.equal(alerts.length, 1, JSON.stringify(notes));
});

test('dry-run without an Anthropic key still uses the stub check-in', async () => {
  const engine = counting(new StubDecisionEngine());
  const broker = new TestBroker({positions: [position('MSFT', 1, 400, 360)], prices: {MSFT: 360}});
  const {dirs, deps} = setup({broker, anthropicKey: null, engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  const res = await runMonitor({dryRun: true, dirs, deps});
  assert.equal(res.mode, 'dry-run');
  assert.equal(engine.calls.length, 1);
});

test('kill switch stops the monitor before any network call', async () => {
  const calls = [];
  const broker = new Proxy({}, {
    get: (t, prop) => (...args) => {
      calls.push({prop, args});
      throw new Error('network');
    },
  });
  const {dirs, deps} = setup({broker});
  fs.writeFileSync(deps.killSwitchPath, '');
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, 'kill switch');
  assert.equal(calls.length, 0);
});

test('two concurrent runMonitor calls that do not wait produce exactly one run and release the lock', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 0}});
  const [a, b] = await Promise.all([runMonitor({dirs, deps}), runMonitor({dirs, deps})]);
  const locked = [a, b].filter(r => r.halted === 'locked');
  assert.equal(locked.length, 1, JSON.stringify([a, b]));
  const ev = events(dirs.logDir);
  assert.equal(ev.filter(e => e.event === 'monitor_end').length, 1);
  assert.equal(ev.filter(e => e.event === 'skip_locked').length, 1);
  assert.equal(fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')), false, 'lock released');
  const c = await runMonitor({dirs, deps});
  assert.notEqual(c.halted, 'locked');
});

test('corrupt plan: plan_unreadable journaled, one alert per day, nothing submitted', async () => {
  const {dirs, deps, notes} = setup({broker: new TestBroker({prices: {NVDA: 180}})});
  fs.writeFileSync(path.join(dirs.stateDir, 'plan.json'), '{not json');
  await runMonitor({dirs, deps});
  await runMonitor({dirs, deps});
  assert.equal(events(dirs.logDir).filter(e => e.event === 'plan_unreadable').length, 2);
  assert.equal(notes.filter(n => /plan\.json unreadable/.test(n.message)).length, 1, JSON.stringify(notes));
  assert.equal(deps.broker.submitted.length, 0);
});

test('unexpected error is journaled as monitor_error, notified, and the lock released', async () => {
  const {dirs, deps, notes} = setup();
  Object.defineProperty(deps, 'config', {
    get: () => {
      throw new Error('config exploded');
    },
  });
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, 'error');
  assert.ok(events(dirs.logDir).some(e => e.event === 'monitor_error' && /config exploded/.test(e.error)));
  assert.ok(notes.some(n => /^Monitor failed: config exploded/.test(n.message)), JSON.stringify(notes));
  assert.equal(fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')), false);
});

test('filled buy entry is marked filled and its stop still protects the position', async () => {
  // Position value 300 >= 95% of min(targetUsd 300, max at confidence 0.9 = 350); stop 166.5 > price 150.
  const broker = new TestBroker({positions: [position('NVDA', 2, 155, 150)], prices: {NVDA: 150}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs.stateDir, [buy('NVDA', 185, 300)]);
  await runMonitor({dirs, deps});
  const plan = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  assert.equal(plan.entries[0].status, 'filled');
  assert.deepEqual(broker.submitted.map(o => [o.symbol, o.kind]), [['NVDA', 'stop']]);
});

test('detectTriggers: drops, filings, review due, entry with fresh news, split', () => {
  const snapshot = {
    positions: [position('MSFT', 1, 400, 360), position('AAPL', 1, 230, 228)],
    quotes: {MSFT: {price: 360}, AAPL: {price: 228}, NVDA: {price: 180}},
    snapshots: {MSFT: {prevDailyBar: {c: 365}}, AAPL: {prevDailyBar: {c: 245}}},
  };
  const createdAt = '2026-11-18T12:00:00.000Z';
  const plan = {entries: [planEntry({symbol: 'NVDA', id: 'rv1-NVDA', createdAt})]};
  const triggers = detectTriggers({
    snapshot,
    plan,
    events: [
      {type: 'review_due', symbol: 'MSFT', detail: {}},
      {type: 'suspected_split_or_bad_tick', symbol: 'AAPL', detail: {}},
    ],
    intents: [{symbol: 'NVDA', kind: 'entry', plan_entry_id: 'rv1-NVDA'}],
    news: {NVDA: [{id: 'news:1', createdAt: '2026-11-19T12:00:00.000Z'}]},
    edgarNew: {MSFT: [{id: 'edgar:1', form: '8-K'}]},
    config: TEST_CONFIG,
    today: '2026-11-20',
  });
  const got = triggers.map(t => `${t.type}:${t.symbols.join(',')}`).sort();
  assert.deepEqual(got, [
    'drop_from_entry:MSFT',
    'drop_on_day:AAPL',
    'entry_reached_with_news:NVDA',
    'new_filing:MSFT',
    'review_due:MSFT',
    'suspected_split_or_bad_tick:AAPL',
  ]);
  const old = detectTriggers({
    snapshot,
    plan,
    events: [],
    intents: [{symbol: 'NVDA', kind: 'entry', plan_entry_id: 'rv1-NVDA'}],
    news: {NVDA: [{id: 'news:1', createdAt: '2026-11-17T12:00:00.000Z'}]},
    edgarNew: {},
    config: TEST_CONFIG,
    today: '2026-11-20',
  });
  assert.ok(!old.some(t => t.type === 'entry_reached_with_news'), 'news older than the plan entry does not trigger');
});

test('cycle command prints replacement message', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'cycle'], {encoding: 'utf8', timeout: 15000});
  assert.equal(r.status, 2);
  assert.match(r.stdout, /cycle was replaced by monitor/);
});

test('a held symbol with no stop/target in the plan alerts once per ET day', async () => {
  const mk = () => new TestBroker({positions: [position('MSFT', 3, 400, 420), position('AAPL', 1, 200, 230)], prices: {MSFT: 420, AAPL: 230}});
  const {dirs, deps, notes} = setup({broker: mk()});
  writePlan(dirs.stateDir, [planEntry({symbol: 'MSFT'}), hold('AAPL', 150, 300)]);
  await runMonitor({dirs, deps});
  deps.broker = mk();
  await runMonitor({dirs, deps});
  const alerts = notes.filter(n => /no stop\/target/.test(n.message));
  assert.deepEqual(alerts.map(a => a.message), ['Trader: MSFT has no stop/target in the plan'], JSON.stringify(notes));
});

test('a check-in hold with a null exit_plan inherits the stop, so no alert fires', async () => {
  const positions = [position('MSFT', 1, 400, 360)];
  const engine = {
    kind: 'nulls',
    checkIn: async () => ({
      output: {
        market_view: 'm',
        actions: [{symbol: 'MSFT', action: 'hold', target_usd: null, entry: null, exit_plan: null, thesis: 'keep', confidence: 0.6, sources: []}],
        research_next: [],
        notes_for_next_review: '',
      },
      retrievedUrls: [],
      meta: {},
    }),
  };
  const {dirs, deps, notes} = setup({broker: new TestBroker({positions, prices: {MSFT: 360}}), engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  await runMonitor({dirs, deps});
  const saved = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'plan.json'), 'utf8'));
  const msft = saved.entries.find(e => e.symbol === 'MSFT');
  assert.equal(msft.thesis, 'keep', 'check-in merged');
  assert.equal(msft.exitPlan.stopPrice, 300);
  assert.ok(!notes.some(n => /no stop\/target/.test(n.message)), JSON.stringify(notes));
});

test('a stop blocked by a resting sell alerts once per day per symbol', async () => {
  const mk = () => {
    const b = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
    const own = {id: 'r1', client_order_id: 'swg-x-target-0'};
    b.getOpenOrders = async () => [{...own, symbol: 'MSFT', side: 'sell', qty: '3', filled_qty: '0', limit_price: '480', status: 'new'}];
    return b;
  };
  const {dirs, deps, notes} = setup({broker: mk()});
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  deps.broker = mk();
  await runMonitor({dirs, deps});
  assert.equal(deps.broker.submitted.length, 0);
  assert.ok(events(dirs.logDir).some(e => e.event === 'plan_event' && e.type === 'stop_suppressed_open_order' && e.symbol === 'MSFT'));
  const alerts = notes.filter(n => /open sell/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
  assert.match(alerts[0].message, /^Trader: MSFT stop not sent: an open sell of it is resting/);
});

/**
 * @description A risk-limits file the monitor must refuse (mode 644: writable).
 * @returns {string} path
 */
function writableLimitsFile() {
  const file = path.join(tmp(), 'risk-limits.json');
  fs.copyFileSync(path.join(__dirname, '..', 'limit-presets', 'standard.json'), file);
  fs.chmodSync(file, 0o644);
  return file;
}

test('a writable limits file stops the monitor with a journaled abort and one alert per day', async () => {
  const {dirs, deps, notes} = setup({limits: undefined, limitsPath: writableLimitsFile()});
  delete deps.limits;
  const r1 = await runMonitor({dirs, deps});
  const r2 = await runMonitor({dirs, deps});
  assert.equal(r1.halted, 'limits or sources unreadable');
  assert.equal(r2.halted, 'limits or sources unreadable');
  assert.equal(deps.broker.submitted.length, 0);
  const ev = events(dirs.logDir);
  assert.equal(ev.filter(e => e.event === 'abort' && /limits/.test(e.reason)).length, 2);
  const alerts = notes.filter(n => /^Trader: monitor stopped/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
  assert.match(alerts[0].message, /writable/);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')));
});

test('an order_error on a stop sends an alert every time', async () => {
  const mk = () => {
    const b = new TestBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
    b.submitOrder = async () => {
      throw new Error('broker said no');
    };
    return b;
  };
  const {dirs, deps, notes} = setup({broker: mk()});
  writePlan(dirs.stateDir, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  deps.broker = mk();
  await runMonitor({dirs, deps});
  assert.equal(events(dirs.logDir).filter(e => e.event === 'order_error').length, 2);
  const alerts = notes.filter(n => /^Trader: stop sell of MSFT failed/.test(n.message));
  assert.equal(alerts.length, 2, JSON.stringify(notes));
  assert.match(alerts[0].message, /broker said no/);
});

test('account config check failure and no_plan each alert once per day', async () => {
  const bad = () => {
    const b = new TestBroker();
    b.getAccountConfigurations = async () => {
      throw new Error('config endpoint down');
    };
    return b;
  };
  const {dirs, deps, notes} = setup({broker: bad()});
  await runMonitor({dirs, deps});
  deps.broker = bad();
  await runMonitor({dirs, deps});
  const configAlerts = notes.filter(n => /account configuration check failed/.test(n.message));
  assert.equal(configAlerts.length, 1, JSON.stringify(notes));
  deps.broker = new TestBroker();
  await runMonitor({dirs, deps});
  deps.broker = new TestBroker();
  await runMonitor({dirs, deps});
  assert.equal(notes.filter(n => /no plan/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('snapshot failure alerts once per day', async () => {
  const bad = () => {
    const b = new TestBroker();
    b.getPositions = async () => {
      throw new Error('positions down');
    };
    return b;
  };
  const {dirs, deps, notes} = setup({broker: bad()});
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, 'snapshot failed');
  deps.broker = bad();
  await runMonitor({dirs, deps});
  assert.equal(notes.filter(n => /snapshot failed/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('skip_locked alerts once per day', async () => {
  const {acquireLock} = require('../src/lock'); // eslint-disable-line global-require
  const {dirs, deps, notes} = setup({accountLock: {waitMs: 0}});
  const lock = acquireLock(path.join(dirs.stateDir, 'cycle.lock'));
  try {
    assert.equal((await runMonitor({dirs, deps})).halted, 'locked');
    assert.equal((await runMonitor({dirs, deps})).halted, 'locked');
  } finally {
    lock.release();
  }
  const alerts = notes.filter(n => /lock/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(notes));
  assert.match(alerts[0].message, /^Trader: monitor skipped/);
});

test('checkin_error alerts once per day', async () => {
  const engine = {
    kind: 'test',
    checkIn: async () => {
      throw new Error('engine exploded');
    },
  };
  const mk = () => new TestBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
  const {dirs, deps, notes} = setup({broker: mk(), engine});
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  await runMonitor({dirs, deps});
  // A second distinct trigger (new symbol) so the check-in runs again the same day.
  deps.broker = new TestBroker({positions: [position('MSFT', 3, 400, 360), position('AAPL', 1, 230, 200)], prices: {MSFT: 360, AAPL: 200}});
  await runMonitor({dirs, deps});
  assert.equal(events(dirs.logDir).filter(e => e.event === 'checkin_error').length, 2);
  assert.equal(notes.filter(n => /Check-in failed/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('monitor reconcile_error alerts once per day', async () => {
  const {dirs, deps, notes} = setup();
  writePlan(dirs.stateDir, []);
  fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '[1, 2]'); // corrupt ledger: reconcile throws
  await runMonitor({dirs, deps});
  deps.broker = new TestBroker();
  await runMonitor({dirs, deps});
  assert.equal(events(dirs.logDir).filter(e => e.event === 'reconcile_error').length, 2);
  assert.equal(notes.filter(n => /reconcile failed/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('check-in context carries sleeve figures, never the account equity', async () => {
  const broker = new TestBroker({
    positions: [position('MSFT', 1, 400, 360)],
    prices: {MSFT: 360},
    account: {equity: '418205.31', last_equity: '418000', cash: '400000'},
  });
  const engine = counting(new StubDecisionEngine());
  const {dirs, deps} = setup({broker, engine});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 400}}); // sleeve cash 600, equity 960
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  await runMonitor({dirs, deps});
  assert.equal(engine.calls.length, 1);
  const [{sleeve}] = engine.calls;
  const {limits} = deps.limits;
  assert.equal(sleeve.sleeveKnown, true);
  assert.equal(sleeve.sleeveEquityUsd, 960);
  assert.equal(sleeve.sleeveStartingCapitalUsd, limits.sleeveStartingCapitalUsd);
  assert.ok(sleeve.sleeveCashAvailableUsd <= 600 - limits.cashReserveUsd + 1e-9);
  assert.ok(sleeve.sleeveCashAvailableUsd >= 0);
  assert.equal(engine.calls[0].account, undefined);
  assert.doesNotMatch(JSON.stringify(engine.calls[0]), /418205|418000|400000/);
});

test('check-in context with an unknown sleeve says so and offers no cash', async () => {
  const broker = new TestBroker({
    positions: [position('MSFT', 1, 400, 360)],
    prices: {MSFT: 360},
    account: {equity: '418205.31', last_equity: '418000', cash: '400000'},
  });
  const engine = counting(new StubDecisionEngine());
  const {dirs, deps} = setup({broker, engine});
  writeLedger(dirs.stateDir, {}); // MSFT held without a cost-basis entry
  writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
  await runMonitor({dirs, deps});
  assert.equal(engine.calls.length, 1);
  const [{sleeve}] = engine.calls;
  assert.equal(sleeve.sleeveKnown, false);
  assert.match(sleeve.reasons.join(' '), /MSFT has no cost-basis entry/);
  assert.equal(sleeve.sleeveCashAvailableUsd, 0);
  assert.doesNotMatch(JSON.stringify(engine.calls[0]), /418205|418000|400000/);
});

test('check-in context carries owner guidance when set and omits it otherwise', async () => {
  const positions = [position('MSFT', 1, 400, 360)];
  for(const guidance of ['Be patient with MSFT.', undefined, 7]) {
    const engine = counting(new StubDecisionEngine());
    const llm = {...TEST_CONFIG.llm, ...guidance === undefined ? {} : {ownerGuidance: guidance}};
    const broker = new TestBroker({positions, prices: {MSFT: 360}});
    const {dirs, deps} = setup({broker, engine, config: {...TEST_CONFIG, llm}});
    writePlan(dirs.stateDir, [hold('MSFT', 300, 500)]);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor({dirs, deps});
    assert.equal(engine.calls.length, 1);
    if(typeof guidance === 'string') {
      assert.equal(engine.calls[0].ownerGuidance, guidance);
    } else {
      assert.ok(!('ownerGuidance' in engine.calls[0]));
    }
    assert.equal(events(dirs.logDir).some(e => e.event === 'owner_guidance_invalid'), guidance === 7);
  }
});

test('check-ins never show Claude a denied symbol or name unless it is held', async () => {
  const old = new Date(Date.now() - (3 * 86400e3)).toISOString();
  const stale = entry => ({...entry, createdAt: old});
  const plan = [stale(buy('TSLA', 300, 100)), stale(buy('NEWD', 50, 100)), stale(buy('NVDA', 185, 100))];
  const assets = {NEWD: {name: 'T3 Defense Inc. Common Stock'}, TSLA: {name: 'Plain Name Inc'}};
  const prices = {TSLA: 250, NEWD: 40, NVDA: 180};

  const engine = counting(new StubDecisionEngine());
  const {dirs, deps} = setup({broker: new TestBroker({prices, assets}), engine});
  writePlan(dirs.stateDir, plan);
  await runMonitor({dirs, deps});
  assert.equal(engine.calls.length, 1);
  assert.deepEqual(engine.calls[0].symbols, ['NVDA']);
  assert.ok(!/TSLA|NEWD|Defense/.test(JSON.stringify(engine.calls[0])), JSON.stringify(engine.calls[0]));
  const ev = events(dirs.logDir).filter(e => e.event === 'trigger_suppressed' && /denied/.test(e.reason));
  assert.deepEqual(ev.map(e => e.symbols[0]).sort(), ['NEWD', 'TSLA']);

  const engine2 = counting(new StubDecisionEngine());
  const positions = [position('TSLA', 0.1, 300, 250), position('NEWD', 1, 50, 40)];
  const second = setup({broker: new TestBroker({positions, prices, assets}), engine: engine2});
  writePlan(second.dirs.stateDir, []);
  await runMonitor(second);
  assert.equal(engine2.calls.length, 1);
  assert.deepEqual([...engine2.calls[0].symbols].sort(), ['NEWD', 'TSLA']);
});

test('a check-in cannot add to a held excluded symbol or name, but can still exit it', async () => {
  const positions = [position('TSLA', 0.1, 300, 250), position('NEWD', 1, 50, 40)];
  const assets = {NEWD: {name: 'T3 Defense Inc. Common Stock'}, TSLA: {name: 'Plain Name Inc'}};
  const run = async (action) => {
    const engine = {
      kind: 'x',
      checkIn: async ctx => ({
        output: {
          market_view: 'm',
          actions: ['TSLA', 'NEWD'].map(symbol => ({
            symbol,
            action,
            target_usd: action === 'add' ? 100 : null,
            entry: action === 'add' ? {limit_price_max: 260, valid_until: addDays(TODAY, 3)} : null,
            exit_plan: action === 'add' ? {stop_price: 200, target_price: 400, review_by: addDays(TODAY, 10)} : null,
            thesis: 't',
            confidence: 0.9,
            sources: [{type: 'id', value: ctx.sourceIds[0]}],
          })),
          research_next: [],
          notes_for_next_review: '',
        },
        retrievedUrls: [],
        meta: {},
      }),
    };
    const {dirs, deps} = setup({broker: new TestBroker({positions, prices: {TSLA: 250, NEWD: 40}, assets}), engine});
    writePlan(dirs.stateDir, []);
    await runMonitor({dirs, deps});
    return events(dirs.logDir);
  };
  const add = await run('add');
  assert.equal(add.filter(e => e.event === 'plan_accepted').length, 0);
  const reasons = add.filter(e => e.event === 'plan_rejected').map(e => e.reasons.join('; '));
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /excluded by the owner: symbol is on the denylist/);
  assert.match(reasons[1], /excluded by the owner: name matches denied term "defense"/);
  const exit = await run('exit');
  assert.deepEqual(exit.filter(e => e.event === 'plan_accepted').map(e => e.entry.symbol), ['TSLA', 'NEWD']);
});
