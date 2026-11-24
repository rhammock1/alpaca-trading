/*
 * The account lock, review.lock and watchdog inside the real runs: what happens while the lock is released for a Claude
 * call, and that the gate only ever sees what was read after it. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runWeeklyReview} = require('../src/review');
const {runReport} = require('../src/report');
const {acquireLock} = require('../src/lock');
const {FixtureBroker} = require('../src/fixture-broker');
const {isGateApproved} = require('../src/risk-gate');
const {StubDecisionEngine} = require('../decision-engine');
const {SpendTracker} = require('../src/spend');
const {WATCHDOG_EXIT_CODE} = require('../src/watchdog');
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
const events = (dirs, name) => readJournal(etDate(), dirs.logDir).filter(e => !name || e.event === name);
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
    return {...order, qty: String(a.qty), limit_price: String(a.limitPrice), type: 'limit', status: 'accepted'};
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

// ---------------------------------------------------------------- the lock around a run

test('monitor waits for the account lock, then runs', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 5000}});
  writePlan(dirs, []);
  const held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  setTimeout(held.release, 100);
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, undefined);
  assert.equal(events(dirs, 'monitor_end').length, 1);
  assert.equal(events(dirs, 'skip_locked').length, 0);
  assert.equal(fs.existsSync(cycleLock(dirs)), false);
});

test('monitor times out: journaled as skipped with the holder, nothing read from the broker', async () => {
  const broker = new Proxy({}, {
    get: () => () => {
      throw new Error('must not be called');
    },
  });
  const {dirs, deps, notes} = setup({broker});
  const held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  const res = await runMonitor({dirs, deps});
  held.release();
  assert.deepEqual(res, {runId: null, submitted: 0, approved: 0, rejected: 0, checkIns: 0, halted: 'locked'});
  const [skip] = events(dirs, 'skip_locked');
  assert.equal(skip.holder.pid, process.pid);
  assert.equal(skip.holder.label, 'day runner');
  assert.equal(events(dirs, 'monitor_end').length, 0);
  assert.match(notes[0].message, /^Trader: monitor skipped/);
});

test('two overlapping monitors run one after the other and place one order between them', async () => {
  const broker = new LiveBroker({prices: {NVDA: 180}});
  const {dirs, deps} = setup({broker, accountLock: {waitMs: 20000}});
  writePlan(dirs, [buy('NVDA', 185, 300)]);
  // The broker never shows the first order (an eventually consistent list), the worst case for a second run.
  const [a, b] = await Promise.all([runMonitor({dirs, deps}), runMonitor({dirs, deps})]);
  assert.deepEqual([a.halted, b.halted], [undefined, undefined]);
  assert.equal(broker.submitted.length, 1, JSON.stringify(broker.sent));
  assert.equal(events(dirs, 'order_skipped_recent').length, 1);
  assert.equal(events(dirs, 'monitor_end').length, 2);
});

test('an order placed by an earlier run only holds back a run within the same minute', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  const old = {ts: new Date(Date.now() - 61e3).toISOString(), cycleId: 'mn-old', event: 'order_submitted', symbol: 'MSFT'};
  fs.writeFileSync(path.join(dirs.logDir, `${etDate()}.jsonl`), `${JSON.stringify(old)}\n`);
  await runMonitor({dirs, deps});
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
});

test('report waits for the account lock before reconciling', async () => {
  const {dirs, deps} = setup({accountLock: {waitMs: 5000}});
  const held = acquireLock(cycleLock(dirs));
  setTimeout(held.release, 100);
  await runReport({dirs, deps});
  assert.equal(events(dirs, 'reconcile_skipped_locked').length, 0);
  assert.ok(fs.existsSync(path.join(dirs.stateDir, 'cost-basis.json')));
});

// ---------------------------------------------------------------- watchdog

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

for(const [what, hang] of [['snapshot', 'getPositions'], ['submit', 'submitOrder'], ['reconcile', 'getFillActivitiesSince']]) {
  test(`watchdog: a hung ${what} ends the process, alerts once and leaves the lock`, async () => {
    const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
    broker[hang] = () => new Promise(() => {});
    const exitCodes = [];
    const accountLock = {waitMs: 0, watchdogMs: 150, exit: c => exitCodes.push(c)};
    const {dirs, deps, notes} = setup({broker, accountLock});
    writePlan(dirs, [hold('MSFT', 395, 500)]);
    runMonitor({dirs, deps});
    await until(() => exitCodes.length > 0);
    assert.deepEqual(exitCodes, [WATCHDOG_EXIT_CODE]);
    assert.equal(events(dirs, 'watchdog_expired').length, 1);
    assert.equal(notes.filter(n => /account lock/.test(n.message)).length, 1, JSON.stringify(notes));
    assert.ok(fs.existsSync(cycleLock(dirs)), 'left for the dead-process rule');
  });
}

test('watchdog is stopped on a normal release and does not run during a Claude call', async () => {
  const exitCodes = [];
  const s = checkInSetup(() => sleep(400), {accountLock: {waitMs: 0, watchdogMs: 250, exit: c => exitCodes.push(c)}});
  const res = await runMonitor(s);
  assert.equal(res.checkIns, 1);
  await sleep(300);
  assert.deepEqual(exitCodes, []);
});

test('watchdog alert is redacted, and in a dry run only journaled', async () => {
  const broker = new LiveBroker();
  broker.getPositions = () => new Promise(() => {});
  const exitCodes = [];
  const {dirs, deps, notes} = setup({broker, accountLock: {waitMs: 0, watchdogMs: 50, exit: c => exitCodes.push(c)}});
  runMonitor({dryRun: true, dirs, deps});
  await until(() => exitCodes.length > 0);
  assert.equal(notes.length, 0);
  assert.equal(events(dirs, 'alert_dry_run').length, 1);
});

test('alerts raised under the lock are sent after it is released', async () => {
  const lockedAt = [];
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  broker.submitOrder = async () => {
    throw new Error('broker said no');
  };
  const {dirs, deps} = setup({broker});
  deps.notify = message => lockedAt.push([message, fs.existsSync(cycleLock(dirs))]);
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  assert.ok(lockedAt.some(([m]) => /stop sell of MSFT failed/.test(m)), JSON.stringify(lockedAt));
  assert.deepEqual(lockedAt.filter(([, locked]) => locked), []);
});

// ---------------------------------------------------------------- Claude outside the lock: check-ins

test('check-in: the account lock is free during the call, review.lock is held, both free afterwards', async () => {
  const seen = {};
  const s = checkInSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = acquireLock(reviewLock(dirs)).acquired === false;
  });
  await runMonitor(s);
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true});
  assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('kill switch during a check-in: nothing merged, nothing submitted', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    fs.writeFileSync(deps.killSwitchPath, '');
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {entries: [hold('MSFT', 370, 500)]});
  const before = fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8');
  const res = await runMonitor(s);
  assert.equal(res.halted, 'kill switch');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8'), before);
  assert.ok(events(s.dirs, 'halt').length >= 1);
});

test('limits that become unreadable during a check-in stop the run before anything is submitted', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    Object.defineProperty(deps, 'limits', {
      get: () => {
        throw new Error('risk-limits.json is writable');
      },
    });
  }, {entries: [hold('MSFT', 370, 500)]});
  const res = await runMonitor(s);
  assert.equal(res.halted, 'limits or sources unreadable');
  assert.equal(s.deps.broker.submitted.length, 0);
});

test('limits changed during a check-in are the ones the gate uses', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
  const s = checkInSetup((ctx, {deps}) => {
    deps.limits = {limits: makeLimits({maxOrdersPerDay: 1, symbolDenylist: [...makeLimits().symbolDenylist, 'NVDA']}), sha256: 'new'};
  }, {broker, entries: [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  await runMonitor(s);
  assert.equal(broker.submitted.length, 0, JSON.stringify(broker.sent));
  const rejected = events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA');
  assert.match(rejected.reasons.join(), /denylist/);
  assert.equal(events(s.dirs, 'account_lock_reacquired')[0].limitsSha256, 'new');
});

test('account suspended during a check-in: the fresh account check stops the orders', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    deps.broker.state.config.suspend_trade = true;
  }, {entries: [hold('MSFT', 370, 500)]});
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.ok(events(s.dirs, 'gate_rejected')[0].reasons.some(r => /suspended/.test(r)));
});

test('daily loss during a check-in halts buys; exits still go', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
  const s = checkInSetup(() => {
    broker.state.account.equity = String(Number(broker.state.account.last_equity) - 1000);
  }, {broker, entries: [hold('MSFT', 370, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.match(events(s.dirs, 'gate_rejected').find(r => r.intent.symbol === 'NVDA').reasons.join(), /daily loss/);
  assert.equal(s.notes.filter(n => /Daily loss halt/.test(n.message)).length, 1);
});

test('halts another run writes during a check-in stop buys, not exits', async () => {
  for(const [file, body] of [[`halt-${TODAY}.json`, '{}'], ['drawdown-halt.json', '{}']]) {
    const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
    const s = checkInSetup((ctx, {dirs}) => {
      fs.writeFileSync(path.join(dirs.stateDir, file), body);
    }, {broker, entries: [hold('MSFT', 370, 500), buy('NVDA', 185, 60)]});
    writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(broker.sent, [['MSFT', 'stop']], file);
  }
});

test('a plan event seen in both stages is journaled once', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390}});
  const {dirs, deps} = setup({broker});
  writePlan(dirs, [hold('MSFT', 395, 500)]);
  await runMonitor({dirs, deps});
  assert.equal(events(dirs, 'plan_event').filter(e => e.type === 'stop_hit').length, 1);
});

test('position sold during a check-in: no second sell, and the hold for it is not merged', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    deps.broker.state.positions = [];
    return [act({symbol: 'MSFT', action: 'hold', exit_plan: {stop_price: 200, target_price: 600, review_by: addDays(TODAY, 9)}})];
  }, {entries: [hold('MSFT', 370, 500)]});
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(events(s.dirs, 'plan_merged').length, 0);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /not held/.test(r.reasons.join())));
});

test('position sold during a check-in: a buy decided while it was held is dropped', async () => {
  const s = checkInSetup((ctx, {deps}) => {
    deps.broker.state.positions = [];
    return [act({
      symbol: 'MSFT',
      action: 'buy',
      target_usd: 300,
      entry: {limit_price_max: 365, valid_until: addDays(TODAY, 3)},
      exit_plan: {stop_price: 330, target_price: 420, review_by: addDays(TODAY, 20)},
      sources: [{type: 'id', value: ctx.sourceIds[0]}],
    })];
  }, {broker: withNews(new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}}))}); // eslint-disable-line no-use-before-define
  await runMonitor(s);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /position changed/);
  assert.equal(readPlan(s.dirs).entries[0].action, 'hold');
});

test('price moved during a check-in: exits follow the fresh price, both ways', async () => {
  const up = checkInSetup((ctx, {deps}) => deps.broker.setPrice('MSFT', 380), {entries: [hold('MSFT', 370, 500)]});
  await runMonitor(up);
  assert.deepEqual(up.deps.broker.sent, [], 'back above the stop');

  const down = checkInSetup((ctx, {deps}) => deps.broker.setPrice('MSFT', 340), {entries: [hold('MSFT', 350, 500)]});
  await runMonitor(down);
  assert.deepEqual(down.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(down.deps.broker.submitted[0].referencePrice, 340);
  assert.equal(events(down.dirs, 'plan_event').filter(e => e.type === 'stop_hit').length, 1);
});

test('a fill during a check-in is in the books before the gate, and its loss alerts once', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360, NVDA: 180}});
  const s = checkInSetup(() => {
    broker.state.fills = [{id: 'f1', symbol: 'MSFT', side: 'sell', qty: '1', price: '360', order_id: 'x', transaction_time: new Date().toISOString()}];
    broker.state.positions = [position('MSFT', 2, 400, 360)];
  }, {broker, entries: [hold('MSFT', 300, 500), buy('NVDA', 185, 60)]});
  writeLedger(s.dirs, {MSFT: {qty: 3, avgCost: 400}});
  await runMonitor(s);
  const book = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'cost-basis.json'), 'utf8'));
  assert.equal(book.book.MSFT.qty, 2);
  assert.equal(s.notes.filter(n => /^Loss: MSFT/.test(n.message)).length, 1);
  assert.deepEqual(broker.sent, [['NVDA', 'entry']], 'the sleeve is known again, so the buy goes');
});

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
 * @description A grounded buy of NVDA from a check-in.
 * @param {Object} ctx Context.
 * @param {number} target Target USD.
 * @returns {Object} action
 */
const nvdaBuy = (ctx, target) => act({
  symbol: 'NVDA',
  action: 'buy',
  target_usd: target,
  entry: {limit_price_max: 190, valid_until: addDays(TODAY, 3)},
  exit_plan: {stop_price: 170, target_price: 220, review_by: addDays(TODAY, 20)},
  sources: [{type: 'id', value: ctx.sourceIds[0]}],
});

test('a plan saved during a check-in is never overwritten by its result', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 310, 520)], {reviewId: 'rv2', createdAt: new Date().toISOString()});
    return [act({symbol: 'MSFT', action: 'exit'})];
  });
  await runMonitor(s);
  const plan = readPlan(s.dirs);
  assert.equal(plan.reviewId, 'rv2');
  assert.deepEqual(plan.entries.map(e => e.action), ['hold']);
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /newer plan/);
  assert.equal(events(s.dirs, 'plan_merged').length, 0);
});

test('an entry filled during a check-in is not bought again by its result', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const s = checkInSetup((ctx) => {
    broker.state.positions = [position('NVDA', 1.6, 180, 180)]; // 288 of 300: filled
    return [nvdaBuy(ctx, 340)];
  }, {broker, entries: [{...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()}]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1, 'the buy with fresh news triggered a check-in');
  assert.equal(broker.submitted.length, 0);
  const [e] = readPlan(s.dirs).entries;
  assert.equal(e.status, 'filled');
  assert.equal(e.targetUsd, 300);
  assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /entry changed/);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`)), false, 'retried next run, within the caps');
});

test('a cancelled entry is not brought back by a check-in result', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const original = {...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()};
  for(const entries of [[{...original, status: 'expired'}], []]) {
    const s = checkInSetup((ctx, {dirs}) => {
      writePlan(dirs, entries);
      return [nvdaBuy(ctx, 300)];
    }, {broker, entries: [original]});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(readPlan(s.dirs).entries, entries);
  }
  assert.equal(broker.submitted.length, 0);
});

test('an entry replaced or removed during a check-in wins over any result for it, even an exit', async () => {
  for(const now of [[], [{...hold('MSFT', 310, 520), id: 'owner-1'}]]) {
    const s = checkInSetup((ctx, {dirs}) => {
      writePlan(dirs, now);
      return [act({symbol: 'MSFT', action: 'exit'})];
    });
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(readPlan(s.dirs).entries, now);
    assert.deepEqual(s.deps.broker.sent, []);
    assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /added, removed or replaced/);
  }
});

test('a check-in exit still applies when the entry was only marked filled meanwhile', async () => {
  const broker = withNews(new LiveBroker({prices: {NVDA: 180}}));
  const s = checkInSetup(() => {
    broker.state.positions = [position('NVDA', 1.6, 180, 180)];
    return [act({symbol: 'NVDA', action: 'exit'})];
  }, {broker, entries: [{...buy('NVDA', 185, 300), createdAt: new Date(Date.now() - (3 * 86400e3)).toISOString()}]});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['NVDA', 'exit']]);
});

test('entry marks made by another run during a check-in survive the merge', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    const plan = readPlan(dirs);
    writePlan(dirs, plan.entries.map(e => (e.symbol === 'NVDA' ? {...e, status: 'expired'} : e)));
    return [act({symbol: 'MSFT', action: 'hold', exit_plan: {stop_price: 310, target_price: 520, review_by: addDays(TODAY, 9)}})];
  }, {entries: [hold('MSFT', 300, 500), buy('NVDA', 100, 300)]});
  await runMonitor(s);
  const bySymbol = Object.fromEntries(readPlan(s.dirs).entries.map(e => [e.symbol, e]));
  assert.equal(bySymbol.NVDA.status, 'expired');
  assert.equal(bySymbol.MSFT.exitPlan.stopPrice, 310);
  assert.equal(events(s.dirs, 'plan_merged').length, 1);
});

test('a whole monitor run inside another run\'s check-in: same trigger not handled twice, one sell', async () => {
  let inner = null;
  const s = checkInSetup(async (ctx, {dirs, deps}) => {
    inner = await runMonitor({dirs, deps});
  }, {entries: [hold('MSFT', 370, 500)]});
  const outer = await runMonitor(s);
  assert.equal(s.calls.length, 1, 'one Claude call');
  assert.equal(inner.halted, undefined);
  assert.equal(inner.checkIns, 0);
  assert.equal(outer.checkIns, 1);
  const [skipped] = events(s.dirs, 'checkin_skipped_busy');
  assert.equal(skipped.cycleId, inner.runId);
  assert.equal(skipped.holder.pid, process.pid);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']], 'the inner run sold; the outer run did not repeat it');
  const caps = fs.readdirSync(s.dirs.stateDir).find(f => f.startsWith('checkins-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, caps), 'utf8')).days[TODAY], 1);
});

test('check-in skipped while review.lock is held: journaled, exits still go, trigger and filing kept for later', async () => {
  const edgar = {recentFilings: async () => [{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}]};
  const s = checkInSetup(() => [], {entries: [hold('MSFT', 370, 500)], edgar});
  const seenFile = path.join(s.dirs.stateDir, 'edgar-seen.json');
  fs.writeFileSync(seenFile, JSON.stringify({MSFT: ['edgar:old']}));
  const held = acquireLock(reviewLock(s.dirs), {label: 'weekly review'});
  const res = await runMonitor(s);
  assert.equal(res.halted, undefined);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(events(s.dirs, 'checkin_skipped_busy')[0].holder.label, 'weekly review');
  assert.deepEqual(JSON.parse(fs.readFileSync(seenFile, 'utf8')), {MSFT: ['edgar:old']});
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`)), false);
  assert.ok(fs.existsSync(reviewLock(s.dirs)), 'not ours to remove');
  held.release();
  s.deps.broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
  await runMonitor(s);
  assert.equal(s.calls.length, 1, 'picked up by the next run');
  assert.deepEqual(s.calls[0].symbolData[0].newFilings.map(f => f.id), ['edgar:new']);
  assert.ok(JSON.parse(fs.readFileSync(seenFile, 'utf8')).MSFT.includes('edgar:new'));
});

/**
 * @description A broker whose news read (between trigger detection and review.lock) runs a callback once.
 * @param {Function} cb Callback.
 * @returns {Object} broker
 */
function brokerWithGap(cb) {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
  let done = false;
  broker.getNews = async () => {
    if(!done) {
      done = true;
      cb();
    }
    return {news: []};
  };
  return broker;
}

test('a trigger another run checked in on just before we got review.lock is not checked in again', async () => {
  let s = null;
  const broker = brokerWithGap(() => fs.writeFileSync(
    path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`),
    JSON.stringify({'drop_from_entry:MSFT': 'x', 'drop_on_day:MSFT': 'x'}),
  ));
  s = checkInSetup(() => [], {broker});
  const res = await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.equal(res.checkIns, 0);
  assert.equal(events(s.dirs, 'trigger_suppressed').length, 1);
});

test('the check-in cap is re-read after getting review.lock', async () => {
  let s = null;
  const {isoWeek} = require('../src/monitor'); // eslint-disable-line global-require
  const broker = brokerWithGap(() => fs.writeFileSync(
    path.join(s.dirs.stateDir, `checkins-${isoWeek(TODAY)}.json`),
    JSON.stringify({days: {[TODAY]: 2}}),
  ));
  s = checkInSetup(() => [], {broker});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.match(events(s.dirs, 'checkin_deferred')[0].reason, /daily check-in cap/);
});

test('a plan that changed before the call was made is not sent to Claude', async () => {
  let s = null;
  const broker = brokerWithGap(() => writePlan(s.dirs, [hold('MSFT', 310, 520)], {reviewId: 'rv2'}));
  s = checkInSetup(() => [], {broker});
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.match(events(s.dirs, 'checkin_skipped_busy')[0].reason, /plan changed/);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('account lock not free after a check-in: journaled as skipped, nothing merged or submitted, both locks clean', async () => {
  let held = null;
  const s = checkInSetup((ctx, {dirs}) => {
    held = acquireLock(cycleLock(dirs), {label: 'day runner'});
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {entries: [hold('MSFT', 370, 500)]});
  const res = await runMonitor(s);
  assert.equal(res.halted, 'locked');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.equal(events(s.dirs, 'skip_locked')[0].holder.label, 'day runner');
  assert.equal(events(s.dirs, 'monitor_end')[0].halted, 'locked');
  assert.equal(readPlan(s.dirs).entries[0].action, 'hold');
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  assert.ok(fs.existsSync(cycleLock(s.dirs)), 'the holder keeps its lock');
  held.release();
});

test('review.lock and the account lock are released when the check-in throws', async () => {
  const s = checkInSetup(() => {
    throw new Error('engine exploded');
  }, {entries: [hold('MSFT', 370, 500)]});
  await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
  assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
});

test('dry run takes the same locks, calls outside the lock, and leaves no state behind', async () => {
  const seen = {};
  const s = checkInSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = fs.existsSync(reviewLock(dirs));
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {entries: [hold('MSFT', 300, 500), {...buy('NVDA', 100, 50), entry: {limitPriceMax: 100, validUntil: addDays(TODAY, -1)}}]});
  const inner = s.deps.broker.getPositions.bind(s.deps.broker);
  s.deps.broker.getPositions = async () => {
    seen.snapshotLocked = fs.existsSync(cycleLock(s.dirs));
    return inner();
  };
  const before = fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8');
  const res = await runMonitor({dryRun: true, ...s});
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true, snapshotLocked: true});
  assert.equal(res.approved, 1, 'the merged exit reached the gate');
  assert.equal(s.deps.broker.submitted.length, 0);
  assert.deepEqual(fs.readdirSync(s.dirs.stateDir), ['plan.json']);
  assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'plan.json'), 'utf8'), before);
  assert.equal(events(s.dirs, 'plan_entry_mark_dry_run').length, 1, 'the expired entry is reported once');
});

// ---------------------------------------------------------------- Claude outside the lock: reviews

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

test('review: the account lock is free during the call and while gathering data, held for the snapshot and the save', async () => {
  const seen = {};
  const s = reviewSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs));
    seen.accountFree = lock.acquired;
    lock.release();
    seen.reviewHeld = fs.existsSync(reviewLock(dirs));
  });
  const inner = s.deps.broker.getPositions.bind(s.deps.broker);
  seen.snapshots = [];
  s.deps.broker.getPositions = async () => {
    seen.snapshots.push(fs.existsSync(cycleLock(s.dirs)));
    return inner();
  };
  s.deps.broker.getNews = async () => {
    seen.newsLocked = fs.existsSync(cycleLock(s.dirs));
    return {news: []};
  };
  const res = await runWeeklyReview(s);
  assert.equal(res.error, undefined);
  assert.deepEqual(seen, {accountFree: true, reviewHeld: true, snapshots: [true, true], newsLocked: false});
  assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
});

test('two simultaneous reviews: one runs, the other is journaled', async () => {
  const s = reviewSetup(() => sleep(100));
  const [a, b] = await Promise.all([runWeeklyReview(s), runWeeklyReview(s)]);
  assert.deepEqual([a.halted, b.halted], [undefined, 'locked']);
  assert.equal(s.calls.length, 1);
  assert.equal(events(s.dirs, 'review_skipped_busy').length, 1);
  assert.equal(events(s.dirs, 'plan_saved').length, 1);
  assert.equal(events(s.dirs, 'review_end').length, 1);
  assert.equal(s.notes.filter(n => /^Trader: weekly review skipped/.test(n.message)).length, 1);
});

test('review skipped while a check-in is running', async () => {
  let review = null;
  const s = checkInSetup(async (ctx, {dirs, deps}) => {
    review = await runWeeklyReview({dirs, deps});
  });
  await runMonitor(s);
  assert.equal(review.halted, 'locked');
  assert.equal(readPlan(s.dirs).reviewId, 'rv1');
});

test('a monitor run during a review trades on the current plan; its marks survive the save', async () => {
  const broker = new LiveBroker({positions: [position('MSFT', 3, 400, 390)], prices: {MSFT: 390, NVDA: 180}});
  let inner = null;
  const s = reviewSetup(async (ctx, {dirs, deps}) => {
    // NVDA's resting buy fills during the call; a monitor run marks it and sells MSFT at its stop.
    broker.state.positions.push(position('NVDA', 1.6, 180, 180));
    inner = await runMonitor({dirs, deps});
    assert.equal(readPlan(dirs).entries.find(e => e.symbol === 'NVDA').status, 'filled');
  }, {broker});
  writePlan(s.dirs, [hold('MSFT', 395, 500), buy('NVDA', 185, 300)]);
  const res = await runWeeklyReview(s);
  assert.equal(inner.submitted, 1);
  assert.equal(res.error, undefined);
  const plan = readPlan(s.dirs);
  assert.equal(plan.reviewId, res.reviewId);
  const nvda = plan.entries.find(e => e.symbol === 'NVDA');
  assert.equal(nvda.action, 'hold', 'bought during the call: carried forward with its stop, not dropped');
  assert.equal(nvda.exitPlan.stopPrice, 185 * 0.9);
});

test('a review carries forward the plan as it is when saving, not as it was before the call', async () => {
  const s = reviewSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 350, 500)]); // the same plan, its stop edited by the owner meanwhile
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  await runWeeklyReview(s);
  assert.equal(readPlan(s.dirs).entries[0].exitPlan.stopPrice, 350);
});

test('a daily loss during a review is left for the monitor to write and announce', async () => {
  const s = reviewSetup((ctx, {deps}) => {
    deps.broker.state.account.equity = String(Number(deps.broker.state.account.last_equity) - 1000);
  });
  await runWeeklyReview(s);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, `halt-${TODAY}.json`)), false);
});

test('a review never overwrites a plan saved while it was running', async () => {
  const s = reviewSetup((ctx, {dirs}) => {
    writePlan(dirs, [hold('MSFT', 310, 520)], {reviewId: 'rvNewer', createdAt: new Date(Date.now() + 5).toISOString()});
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  const res = await runWeeklyReview(s);
  assert.match(res.error, /newer plan/);
  assert.equal(readPlan(s.dirs).reviewId, 'rvNewer');
  assert.equal(events(s.dirs, 'plan_saved').length, 0);
  assert.equal(events(s.dirs, 'review_not_saved').length, 1);
});

test('position sold during a review: a hold for it is rejected against the fresh positions', async () => {
  const s = reviewSetup((ctx, {deps}) => {
    deps.broker.state.positions = [];
    return [act({symbol: 'MSFT', action: 'hold'})];
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  await runWeeklyReview(s);
  assert.deepEqual(readPlan(s.dirs).entries, []);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /not held/.test(r.reasons.join())));
});

test('kill switch, limits or a failed snapshot after the review call leave the plan unchanged', async () => {
  const cases = [
    [({deps}) => fs.writeFileSync(deps.killSwitchPath, ''), /kill switch/],
    [({deps}) => Object.defineProperty(deps, 'limits', {
      get: () => {
        throw new Error('writable');
      },
    }), /limits or sources/],
    [({deps}) => {
      deps.broker.getPositions = async () => {
        throw new Error('positions down');
      };
    }, /snapshot/],
  ];
  for(const [change, why] of cases) {
    const s = reviewSetup((ctx, x) => {
      change(x);
    });
    writePlan(s.dirs, [hold('MSFT', 300, 500)]);
    // eslint-disable-next-line no-await-in-loop
    const res = await runWeeklyReview(s);
    assert.match(res.error, why);
    assert.equal(readPlan(s.dirs).reviewId, 'rv1');
    assert.equal(events(s.dirs, 'plan_saved').length, 0);
    assert.equal(events(s.dirs, 'review_end').length, 1);
    assert.equal(fs.existsSync(cycleLock(s.dirs)), false);
    assert.equal(fs.existsSync(reviewLock(s.dirs)), false);
    assert.ok(s.notes.some(n => /Plan unchanged/.test(n.message)), JSON.stringify(s.notes));
  }
});

test('limits changed during a review are the ones its plan is validated with', async () => {
  const s = reviewSetup((ctx, {deps}) => {
    deps.limits = {limits: makeLimits({symbolDenylist: [...makeLimits().symbolDenylist, 'MSFT']}), sha256: 'new'};
    return [act({
      symbol: 'MSFT',
      action: 'add',
      target_usd: 300,
      entry: {limit_price_max: 395, valid_until: addDays(TODAY, 3)},
      exit_plan: {stop_price: 350, target_price: 450, review_by: addDays(TODAY, 20)},
      sources: [{type: 'id', value: ctx.sourceIds[0]}],
    })];
  });
  withNews(s.deps.broker);
  await runWeeklyReview(s);
  assert.ok(events(s.dirs, 'plan_rejected').some(r => /excluded by the owner/.test(r.reasons.join())));
});

test('account lock not free to save the review: plan unchanged, journaled as skipped, reported', async () => {
  let held = null;
  const s = reviewSetup((ctx, {dirs}) => {
    held = acquireLock(cycleLock(dirs), {label: 'day runner'});
  });
  writePlan(s.dirs, [hold('MSFT', 300, 500)]);
  const res = await runWeeklyReview(s);
  held.release();
  assert.equal(res.halted, 'locked');
  assert.equal(readPlan(s.dirs).reviewId, 'rv1');
  assert.equal(events(s.dirs, 'skip_locked')[0].holder.label, 'day runner');
  assert.match(events(s.dirs, 'review_end')[0].error, /account lock/);
});

test('scheduled review: a plan saved between the schedule gate and review.lock means it does not run again', async () => {
  const s = reviewSetup(() => {
    throw new Error('must not be called');
  });
  writePlan(s.dirs, [], {createdAt: new Date().toISOString()});
  const res = await runWeeklyReview({scheduled: true, ...s});
  assert.equal(s.calls.length, 0);
  assert.equal(res.halted, 'already reviewed today');
  assert.equal(events(s.dirs, 'review_skipped_schedule')[0].reason, 'already_done');
  // A manual review is not limited.
  s.deps.engine = {kind: 'test', review: async () => decision([])};
  assert.equal((await runWeeklyReview(s)).halted, undefined);
});

test('dry review takes the same locks and leaves no state behind', async () => {
  let held = null;
  const s = reviewSetup((ctx, {dirs}) => {
    held = [fs.existsSync(cycleLock(dirs)), fs.existsSync(reviewLock(dirs))];
  });
  await runWeeklyReview({dryRun: true, ...s});
  assert.deepEqual(held, [false, true]);
  assert.deepEqual(fs.readdirSync(s.dirs.stateDir), []);
});

// ---------------------------------------------------------------- spend cap with two planners

/**
 * @description An engine that checks the real cap before and records real usage after a slow call, like DecisionEngine.
 * @param {string} dir State directory.
 * @param {number} cap Monthly cap.
 * @returns {{engine: Object, made: number[], refused: number[]}} engine and what it did
 */
function spendingEngine(dir, cap) {
  const log = {made: [], refused: []};
  const call = async () => {
    const spend = new SpendTracker({monthlyCapUsd: cap, dir});
    if(!spend.canSpend(0.4).allowed) {
      log.refused.push(1);
      return {output: null, error: 'cap', skipped: true, meta: {}};
    }
    await sleep(60);
    log.made.push(spend.record({input_tokens: 100000, output_tokens: 0}, ['claude-opus-5-5'])); // $0.40
    return decision([]);
  };
  return {engine: {kind: 'test', review: call, checkIn: call}, ...log};
}

test('monthly cap holds with two planners at once: only one call is in flight, the next sees its cost', async () => {
  const s = checkInSetup(() => []);
  const spending = spendingEngine(s.dirs.stateDir, 0.7); // room for one call
  s.deps.engine = spending.engine;
  await Promise.all([runWeeklyReview(s), runMonitor(s), runWeeklyReview(s)]);
  await runWeeklyReview(s);
  const spent = new SpendTracker({monthlyCapUsd: 0.7, dir: s.dirs.stateDir}).read();
  assert.equal(spent.calls, 1, JSON.stringify(spent));
  assert.ok(spent.totalUsd <= 0.7);
  assert.equal(spending.made.length, 1);
  assert.ok(spending.refused.length >= 1);
});
