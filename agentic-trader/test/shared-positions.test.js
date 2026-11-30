/*
 * What swing does when the shared account does not add up, when its fills cannot be attributed, and when the other agent has
 * an order in the same stock. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runReport} = require('../src/report');
const {runWeeklyReview} = require('../src/review');
const {openAccountSession, otherStateDirFor} = require('../src/account-session');
const {resolveConflicts} = require('../src/conflicts');
const {recordCancel} = require('../src/conflict-log');
const {etWeekStart} = require('../src/cycle');
const {sleeveDayPnl, writeSleeveClose} = require('../src/sleeve-close');
const {evaluate} = require('../src/risk-gate');
const {getAgent} = require('../src/agents');
const {readLedger} = require('../src/lots');
const {readPending} = require('../src/pending-alerts');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {BrokerError} = require('../src/broker');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');
const h = require('./account-run-helpers');
const {Exchange, migratedState, daySync, swingOn, tmp, daysAgo, etDaysAgo} = require('./exchange');

const {buy, hold, writePlan, readPlan, TODAY} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const about = (s, re) => s.notes.filter(n => re.test(n.message));
const rejection = (s, symbol) => events(s, 'gate_rejected').filter(e => e.intent.symbol === symbol).map(e => e.reasons.join('; '));
const costBasis = dir => JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'), 'utf8'));

/**
 * @description An exchange where swing holds 0.5 SPY (bought at 600) and day, unless told otherwise, 2.
 * @param {Object} [o] {day: day's SPY shares, price, prices}.
 * @returns {Exchange} exchange
 */
function bothHoldSpy({day = 2, price = 600, prices = {}} = {}) {
  const ex = new Exchange({prices: {SPY: price, MSFT: 400, NVDA: 180, ...prices}});
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(8)});
  if(day) {
    ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: day, price: 590, at: daysAgo(1)});
  }
  return ex;
}

/**
 * @description A swing monitor on an exchange with day's books beside it. The plan stops SPY at 570 and buys NVDA.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {entries, ...dependency overrides}.
 * @returns {Object} setup with dayDir
 */
function monitorOn(ex, {entries = [hold('SPY', 570, 700), buy('NVDA', 185, 60)], ...over} = {}) {
  const dayDir = over.dayDir === undefined ? migratedState(ex, 'day') : over.dayDir;
  const s = swingOn(ex, {...over, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries);
  return {...s, dayDir};
}

// ---------------------------------------------------------------- whose shares

test('both agents hold SPY: swing sells exactly its own shares, at its own cost', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  const res = await runMonitor(s);
  assert.deepEqual(ex.sent, [['SPY', 'sell', 'stop', 0.5, 554.4], ['NVDA', 'buy', 'entry', 0.33, 181.8]]);
  assert.deepEqual([res.haltReasons, res.buyHaltReasons], [[], []]);
  const [note, ...more] = events(s, 'attribution');
  assert.equal(more.length, 0, 'one per lock hold');
  const {agents, heldBack, lagging, disputed} = note;
  assert.deepEqual(agents, {
    swing: {newFills: 0, symbols: 1, openOrders: 0},
    day: {state: 'ok', newFills: 0, symbols: 1, openOrders: 0},
  });
  assert.deepEqual([heldBack, lagging, disputed], [0, 0, {}]);
});

test('the plan entry behind an order is on disk before the POST and reaches the ledger and the lots', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex);
  let atPost = null;
  const {submitOrder} = Exchange.prototype;
  ex.submitOrder = async (a) => {
    atPost = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'order-plan.json'), 'utf8'));
    return submitOrder.call(ex, a);
  };
  await runMonitor(s);
  const [sent] = ex.submitted;
  assert.equal(atPost[sent.clientOrderId].planEntryId, 'rv1-NVDA');
  ex.open.forEach(o => ex.fill(o));
  await runMonitor(s);
  const line = readLedger(s.dirs.stateDir).find(l => l.symbol === 'NVDA');
  assert.deepEqual([line.planEntryId, line.kind, line.clientOrderId], ['rv1-NVDA', 'entry', sent.clientOrderId]);
});

// ---------------------------------------------------------------- sync failures

test('a sync that cannot complete: no orders at all, and the alert says sells are impossible too; once a day', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  ex.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await runMonitor(s);
    assert.equal(res.halted, 'attribution sync failed');
  }
  assert.deepEqual(ex.sent, []);
  const alerts = about(s, /could not be attributed/);
  assert.equal(alerts.length, 1, JSON.stringify(s.notes));
  assert.match(alerts[0].message, /orders down.*No orders, sells included/);
  assert.equal(alerts[0].priority, 'high');
  assert.equal(events(s, 'attribution_sync_failed').length, 1);
});

test('a sync that cannot be saved: no buys, and sells go on from the positions it proved', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  fs.rmSync(path.join(s.dirs.stateDir, 'order-agent.json'), {force: true});
  fs.mkdirSync(path.join(s.dirs.stateDir, 'order-agent.json')); // neither read nor written
  await runMonitor(s);
  assert.deepEqual(ex.sent, [], 'a cache that cannot even be read: nothing is provable');

  const t = monitorOn(bothHoldSpy({price: 560}));
  const inner = fs.renameSync;
  fs.renameSync = (from, to) => {
    if(String(to).endsWith('order-agent.json')) {
      throw new Error('disk full');
    }
    inner(from, to);
  };
  try {
    await runMonitor(t);
  } finally {
    fs.renameSync = inner;
  }
  assert.deepEqual(t.deps.broker.sent.map(o => o.slice(0, 3)), [['SPY', 'sell', 'stop']]);
  assert.match(rejection(t, 'NVDA').join(), /could not be saved/);
  assert.match(about(t, /could not be attributed/)[0].message, /sells continue/);
});

test('swing with positions and no ledger: refused, with a pointer at the migration', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  fs.rmSync(path.join(s.dirs.stateDir, 'ledger.jsonl'));
  const res = await runMonitor(s);
  assert.equal(res.halted, 'attribution sync failed');
  assert.deepEqual(ex.sent, []);
  assert.match(about(s, /could not be attributed/)[0].message, /migrat/);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, 'ledger.jsonl')), false);
  const dry = await runMonitor({dryRun: true, ...s});
  assert.equal(dry.halted, 'attribution sync failed');
});

test('a report and a review whose sync fails fail and change nothing', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex);
  ex.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await assert.rejects(runReport(s), /could not be attributed \(orders down\)/);
  assert.deepEqual(fs.readdirSync(s.dirs.reportDir), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8')).date, etDaysAgo(1));
  const review = await runWeeklyReview(s);
  assert.equal(review.halted, 'attribution sync failed');
});

// ---------------------------------------------------------------- fills

test('a fill older than 5 days that the books never had is applied once, with its cooldown', async () => {
  const ex = bothHoldSpy({day: 0});
  const s = monitorOn(ex, {entries: [], stateDir: migratedState(ex, 'swing', {startDaysAgo: 40})});
  fs.writeFileSync(path.join(s.dirs.stateDir, 'order-agent.json'), JSON.stringify({})); // reads from the sleeve start
  const old = {tag: 'swg-c0-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.2, price: 420, at: daysAgo(30)};
  ex.trade(old);
  ex.trade({...old, tag: 'swg-c0-stop-0', side: 'sell', price: 400, at: daysAgo(20)});
  await runMonitor(s);
  await runMonitor(s);
  const {sleeve, book} = costBasis(s.dirs.stateDir);
  assert.equal(sleeve.realizedPnlUsd, -4);
  assert.deepEqual(Object.keys(book), ['SPY']);
  assert.equal(about(s, /^Loss: MSFT/).length, 1);
  assert.equal(events(s, 'realized_loss').length, 1);
  assert.deepEqual(about(s, /disagree/), []);
});

test('a late fill that belongs before others leaves cost-basis.json and the ledger agreeing', async () => {
  const ex = bothHoldSpy({day: 0});
  ex.trade({tag: 'swg-c2-trim-0', symbol: 'SPY', side: 'sell', qty: 0.2, price: 610, at: daysAgo(2)});
  const s = monitorOn(ex);
  ex.trade({tag: 'swg-c3-add-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 640, at: daysAgo(3)});
  await runMonitor(s);
  assert.deepEqual(about(s, /disagree/), []);
  const {book, sleeve} = costBasis(s.dirs.stateDir);
  assert.ok(Math.abs(book.SPY.qty - 0.8) < 1e-9);
  assert.equal(book.SPY.avgCost, 620);
  assert.equal(sleeve.realizedPnlUsd, -2);
  assert.equal(ex.sent.length, 1, 'buys go on');
});

test('cost-basis.json and the ledger disagreeing halts buys, is alerted once a day, and never blocks a sell', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  const file = path.join(s.dirs.stateDir, 'cost-basis.json');
  fs.writeFileSync(file, JSON.stringify({...costBasis(s.dirs.stateDir), book: {SPY: {qty: 0.4, avgCost: 600}}}));
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]]);
  assert.match(rejection(s, 'NVDA').join(), /cost-basis\.json and ledger\.jsonl disagree/);
  await runMonitor(s);
  assert.equal(about(s, /disagree/).length, 1);
  assert.equal(events(s, 'cost_basis_disagrees').length, 1);
});

test('own fills that are not in the ledger yet: no buys until they are (their cost is in no figure), no alert', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60), buy('MSFT', 410, 60)]});
  await runMonitor(s);
  assert.equal(ex.sent.length, 2);
  ex.open.forEach(o => ex.fill(o, {hidden: true}));
  writePlan(s.dirs, [hold('SPY', 500, 700), buy('XOM', 110, 60)]);
  ex.state.prices.XOM = 100;
  await runMonitor(s);
  assert.equal(ex.sent.length, 2);
  assert.match(rejection(s, 'XOM').join(), /sleeve unknown: fills not in the ledger yet: MSFT, NVDA/);
  assert.deepEqual(about(s, /disputed|SHORT|held back|never arrived/), []);
  ex.hidden.clear();
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[0]), ['NVDA', 'MSFT', 'XOM']);
});

test('a held-back fill stops buys of its symbol only; one without a symbol stops them all; sells of others go on', async () => {
  const at = new Date(Date.now() - 3600e3).toISOString();
  const ghost = {id: 'ghost', order_id: 'dddddddd-0000-4000-8000-000000000001', transaction_time: at};
  const row = {...ghost, side: 'buy', qty: '1', price: '180'};
  for(const [extra, blocked] of [[{symbol: 'NVDA'}, ['NVDA']], [{symbol: null}, ['NVDA', 'MSFT']]]) {
    const ex = bothHoldSpy({price: 560});
    const s = monitorOn(ex, {entries: [hold('SPY', 570, 700), buy('NVDA', 185, 60), buy('MSFT', 410, 60)]});
    ex.state.fills.push({...row, ...extra});
    const others = {...ex, state: {fills: ex.state.fills.slice(0, -1)}}; // the ghost moved no shares
    ex.net = symbol => (symbol ? Exchange.prototype.net.call(others, symbol) : 0n);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    const sold = ex.sent.filter(o => o[1] === 'sell').map(o => o[0]);
    assert.deepEqual(sold, ['SPY'], JSON.stringify(extra));
    const bought = new Set(ex.sent.filter(o => o[1] === 'buy').map(o => o[0]));
    assert.deepEqual(['NVDA', 'MSFT'].filter(x => !bought.has(x)), blocked, JSON.stringify(extra));
    assert.equal(about(s, /cannot be attributed/).length, 1, 'once a day');
    assert.equal(events(s, 'fill_held_back').length, 1, 'once a day');
  }
});

test('a fill first held back by the snapshot\'s own read is alerted in that run, and stops that run\'s buy', async () => {
  const ex = bothHoldSpy();
  const young = id => migratedState(ex, id, {startDaysAgo: 3}); // no sync reads as far back as the snapshot does
  const s = monitorOn(ex, {stateDir: young('swing'), dayDir: young('day')});
  const inner = ex.getFillActivitiesSince.bind(ex);
  let reads = 0;
  ex.getFillActivitiesSince = async (...a) => {
    reads += 1;
    const ghost = {order_id: 'zz', symbol: 'NVDA', side: 'buy', qty: '1', price: '1', transaction_time: new Date().toISOString()};
    return [...await inner(...a), ...reads > 1 ? [ghost] : []]; // after both syncs, which share one read; it has no id
  };
  await runMonitor(s);
  assert.equal(events(s, 'attribution')[0].heldBack, 0);
  assert.match(rejection(s, 'NVDA').join(), /not bought: a fill is held back/);
  assert.equal(about(s, /NVDA cannot be attributed/).length, 1);
});

test('filings are read for what swing holds: not for the day agent\'s shares, nor for what swing has sold', async () => {
  const ex = bothHoldSpy();
  ex.trade({tag: 'day-c2-entry-0', symbol: 'AAPL', side: 'buy', qty: 1, price: 200, at: daysAgo(1)});
  ex.state.prices.AAPL = 200;
  ex.trade({tag: 'swg-c2-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400, at: daysAgo(3)});
  ex.trade({tag: 'swg-c2-exit-0', symbol: 'MSFT', side: 'sell', qty: 1, price: 400, at: daysAgo(2)});
  const asked = [];
  const edgar = {
    recentFilings: async (symbol) => {
      asked.push(symbol);
      return [];
    },
  };
  const s = monitorOn(ex, {edgar});
  await runMonitor(s);
  assert.deepEqual(asked, ['SPY']);
  const seen = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), 'utf8'));
  assert.deepEqual(Object.keys(seen), ['SPY']);
});

// ---------------------------------------------------------------- the account check

test('short: nobody can say whose shares are gone, so neither buys nor sells; others trade; urgent, durable, once a day', async () => {
  const ex = bothHoldSpy({price: 560});
  ex.extra.SPY = -1;
  const s = monitorOn(ex, {
    entries: [hold('SPY', 570, 700), hold('MSFT', 420, 500)],
    notify: () => {
      throw new Error('phone out of reach');
    },
  });
  ex.trade({tag: 'swg-c9-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, at: daysAgo(3)});
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['MSFT', 'sell']]);
  assert.deepEqual(rejection(s, 'SPY'), ['account check: symbol short']);
  assert.ok(readPending(s.dirs.stateDir).some(p => /account_short:SPY/.test(p.id)), 'survives a crash');
  assert.deepEqual(events(s, 'attribution')[0].disputed, {SPY: 'short'});

  const t = monitorOn(ex, {entries: [hold('SPY', 570, 700), {...buy('SPY', 700, 200), id: 'b'}, buy('NVDA', 185, 60)]});
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(t);
  }
  const alerts = about(t, /SHORT/);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].priority, 'high');
  assert.match(alerts[0].message, /swing 0\.5, day 2, Alpaca 1\.5/);
  assert.match(rejection(t, 'NVDA').join(), /sleeve unknown: account check: SPY short/, 'its owner\'s sleeve is unknown');
  assert.equal(events(t, 'account_disputed').length, 1);
});

test('a symbol short for the day agent alone freezes nothing of swing\'s', async () => {
  const ex = bothHoldSpy({price: 560});
  ex.trade({tag: 'day-c2-entry-0', symbol: 'AAPL', side: 'buy', qty: 3, price: 200, at: daysAgo(1)});
  ex.extra.AAPL = -1;
  ex.state.prices.AAPL = 200;
  const s = monitorOn(ex);
  const res = await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.deepEqual(res.buyHaltReasons, []);
});

test('extra (the owner bought by hand): swing sells its own shares and no more, and buys none of it; once a day', async () => {
  const ex = bothHoldSpy({price: 560});
  ex.trade({tag: 'manual', symbol: 'SPY', side: 'buy', qty: 7, price: 560});
  ex.trade({tag: 'manual2', symbol: 'NVDA', side: 'buy', qty: 1, price: 180});
  const s = monitorOn(ex);
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]]);
  assert.deepEqual(rejection(s, 'NVDA'), ['account check: symbol extra']);
  await runMonitor(s);
  assert.equal(about(s, /NVDA is disputed/).length, 1);
  assert.deepEqual(about(s, /SHORT/), []);
  assert.deepEqual(events(s, 'attribution')[0].disputed, {NVDA: 'extra', SPY: 'extra'});
});

test('error (Alpaca\'s quantity is unreadable): no buys of it, sells capped as the view caps them', async () => {
  const ex = bothHoldSpy({price: 560});
  const inner = ex.getPositions.bind(ex);
  ex.getPositions = async () => (await inner()).map(p => ({...p, qty: 'x'}));
  const s = monitorOn(ex, {entries: [hold('SPY', 570, 700)]});
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]], 'own quantity, and Alpaca says that many are available');
  assert.deepEqual(events(s, 'attribution')[0].disputed, {SPY: 'error'});
});

test('a position row whose symbol is unreadable: no buys at all, sells go', async () => {
  const ex = bothHoldSpy({price: 560});
  const inner = ex.getPositions.bind(ex);
  ex.getPositions = async () => [...await inner(), {symbol: null, qty: '1'}];
  const s = monitorOn(ex);
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell']]);
  assert.match(rejection(s, 'NVDA').join(), /positions or fills unreadable/);
  assert.equal(about(s, /account check is incomplete/).length, 0, 'not before a second run sees it');
  await runMonitor(s);
  await runMonitor(s);
  assert.equal(about(s, /account check is incomplete/).length, 1);
  assert.equal(events(s, 'account_unreadable').length, 1);
});

test('a run with a check-in looks at the account twice, which is still one run', async () => {
  const ex = bothHoldSpy({price: 560});
  const inner = ex.getPositions.bind(ex);
  ex.getPositions = async () => [...await inner(), {symbol: null, qty: '1'}];
  const s = monitorOn(ex, {entries: [hold('SPY', 400, 700)]});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 5, dropOnDayPct: 90}};
  const res = await runMonitor(s);
  assert.equal(res.checkIns, 1);
  assert.equal(events(s, 'attribution').length, 2);
  assert.deepEqual(about(s, /account check is incomplete/), []);
});

test('what an own order has filled is unreadable: its symbol is in error, alerted when a second run still sees it', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  const o = ex.place({tag: 'swg-c5-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, limit: 390});
  o.filled_qty = 'x';
  o.status = 'canceled';
  ex.getOrder = async () => ({...o});
  for(const [alerts, round] of [[0, 1], [1, 2], [1, 3]]) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(about(s, /MSFT is disputed/).length, alerts, `run ${round}`);
  }
  assert.deepEqual(ex.sent.map(x => x.slice(0, 2)), [['SPY', 'sell']], 'the sleeve is unknown, so no buys');
});

test('a swing buy cancelled for day\'s sell stays in the plan and is sent again by swing\'s next run', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex, {limits: {limits: makeLimits({maxOrdersPerDay: 1}), sha256: 'x'}});
  await runMonitor(s);
  ex.state.prices.SPY = 600;
  const [o] = ex.open;
  o.status = 'canceled'; // as the day agent's run does it, having recorded it
  const record = {orderId: o.id, clientOrderId: o.client_order_id, symbol: 'NVDA'};
  recordCancel(s.dayDir, record, {now: new Date(), journal: {write: () => {}}});
  const journal = path.join(s.dirs.logDir, `${TODAY}.jsonl`);
  const aged = fs.readFileSync(journal, 'utf8').replace(/"ts":"[^"]+"/g, `"ts":"${new Date(Date.now() - 600e3).toISOString()}"`);
  fs.writeFileSync(journal, aged);
  assert.equal(readPlan(s.dirs).entries[1].status, 'active');
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(x => x[0]), ['NVDA', 'NVDA']);
});

test('a sync that fails worse later the same day is alerted again', async () => {
  const t = monitorOn(bothHoldSpy({price: 620}), {entries: []});
  const inner = fs.renameSync;
  fs.renameSync = (from, to) => {
    if(String(to).endsWith('order-agent.json')) {
      throw new Error('disk full');
    }
    inner(from, to);
  };
  try {
    await runMonitor(t);
  } finally {
    fs.renameSync = inner;
  }
  t.deps.broker.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await runMonitor(t);
  assert.deepEqual(about(t, /could not be attributed/).map(n => /sells included/.test(n.message)), [false, true]);
});

test('day\'s ledger: missing state is an empty book; an unreadable ledger stops every buy and no sell', async () => {
  const none = bothHoldSpy({day: 0, price: 560});
  const s = monitorOn(none, {dayDir: path.join(tmp(), 'nowhere')});
  await runMonitor(s);
  assert.deepEqual(none.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.equal(events(s, 'attribution')[0].agents.day.state, 'none');

  const ex = bothHoldSpy({price: 560});
  const t = monitorOn(ex);
  fs.writeFileSync(path.join(t.dayDir, 'ledger.jsonl'), '{"garbage": true}\n');
  const before = fs.readdirSync(t.dayDir).sort();
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(t);
  }
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]]);
  assert.match(rejection(t, 'NVDA').join(), /the day agent's books could not be read/);
  assert.equal(about(t, /the day agent's books could not be read/).length, 1);
  assert.deepEqual(about(t, /disputed|SHORT/), [], 'with day unknown, shares beyond swing\'s are no dispute');
  assert.deepEqual(fs.readdirSync(t.dayDir).sort(), before, 'swing writes nothing there');

  const short = bothHoldSpy({price: 560});
  short.extra.SPY = -2.3;
  const u = monitorOn(short);
  fs.writeFileSync(path.join(u.dayDir, 'ledger.jsonl'), '{"garbage": true}\n');
  await runMonitor(u);
  assert.deepEqual(short.sent, [], 'short even if day owns nothing: certainly short');
});

test('day\'s fills since its own last sync are read too: no false dispute, and nothing is written for day', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  await daySync(ex, s.dayDir);
  ex.trade({tag: 'day-c5-target-0', symbol: 'SPY', side: 'sell', qty: 2, price: 561});
  ex.trade({tag: 'day-c6-entry-0', symbol: 'NVDA', side: 'buy', qty: 1, price: 180, hidden: true});
  const before = fs.readFileSync(path.join(s.dayDir, 'ledger.jsonl'), 'utf8');
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.deepEqual(events(s, 'attribution')[0].disputed, {});
  assert.equal(fs.readFileSync(path.join(s.dayDir, 'ledger.jsonl'), 'utf8'), before);
});

test('a difference that is gone on a second look is no dispute', async () => {
  const ex = bothHoldSpy({price: 560});
  const inner = ex.getPositions.bind(ex);
  let reads = 0;
  ex.getPositions = async () => {
    reads += 1;
    return (await inner()).map(p => (reads === 1 ? {...p, qty: '0.1'} : p));
  };
  const s = monitorOn(ex);
  await runMonitor(s);
  assert.equal(reads, 2, 'one more look, and the snapshot uses that one');
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.deepEqual(about(s, /SHORT|disputed/), []);
  assert.deepEqual(events(s, 'account_disputed'), []);
});

test('a second look that fails keeps what the first one proved', async () => {
  const ex = bothHoldSpy({price: 560});
  ex.extra.SPY = 1;
  const s = monitorOn(ex);
  /**
   * @description Makes one order-list read between the two looks at the positions fail.
   * @param {Exchange} x Exchange.
   * @param {number} which 1: swing's second sync; 2: day's.
   */
  const failSecondSync = (x, which) => {
    const inner = x.getOrdersSince.bind(x);
    const positions = x.getPositions.bind(x);
    let looks = 0;
    let n = 0;
    x.getPositions = async () => {
      looks += 1;
      return positions();
    };
    x.getOrdersSince = async (...a) => {
      n += looks === 1 ? 1 : 0;
      if(looks === 1 && n === which) {
        throw new BrokerError('down', 503, null);
      }
      return inner(...a);
    };
  };
  failSecondSync(ex, 1);
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.deepEqual(about(s, /could not be attributed|could not be read/), []);

  const ex2 = bothHoldSpy({price: 560});
  ex2.extra.SPY = 1;
  const t = monitorOn(ex2);
  failSecondSync(ex2, 2);
  await runMonitor(t);
  assert.deepEqual(ex2.sent.map(o => o.slice(0, 2)), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.equal(events(t, 'attribution')[0].disputed.SPY, 'extra');
});

test('the gate: disputes per symbol, exact reason text, unknown check stops buys only', () => {
  const intent = {symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  const add = {...intent, side: 'buy', qty: 0.1, kind: 'add', confidence: 0.9};
  const positions = [{symbol: 'MSFT', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '42'}];
  const run = (i, over) => evaluate({intents: [i]}, makeSnapshot({positions, ...over}), makeLimits(), {now: NOW});
  for(const status of ['extra', 'short', 'error']) {
    assert.deepEqual(run(add, {disputed: {MSFT: status}}).rejected[0].reasons, [`account check: symbol ${status}`]);
    const sold = run(intent, {disputed: {MSFT: status}});
    assert.equal(sold.approved.length, status === 'short' ? 0 : 1, status);
  }
  assert.deepEqual(run(intent, {disputed: {MSFT: 'short'}}).rejected[0].reasons, ['account check: symbol short']);
  assert.equal(run(add, {disputed: {AAPL: 'short'}}).approved.length, 1);
  assert.equal(run(add, {}).approved.length, 1);
  assert.deepEqual(run(add, {buyBlocks: {MSFT: 'why'}}).rejected[0].reasons, ['not bought: why']);
  assert.equal(run(intent, {buyBlocks: {MSFT: 'why'}}).approved.length, 1);
  for(const over of [{disputed: null}, {disputed: undefined}, {buyHalts: ['h']}]) {
    assert.equal(run(add, over).approved.length, 0);
    assert.equal(run(intent, over).approved.length, 1);
  }
});

test('the gate: own shares without a price stop buys, not the sells of others; garbage still stops everything', () => {
  const sell = {symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  const add = {...sell, side: 'buy', qty: 0.1, kind: 'add', confidence: 0.9};
  const positions = value => [
    {symbol: 'MSFT', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '420'},
    {symbol: 'AAPL', qty: '1', qty_available: '0', side: 'long', asset_class: 'us_equity', market_value: value},
  ];
  const snapshot = value => makeSnapshot({positions: positions(value)});
  const run = (i, value) => evaluate({intents: [i]}, snapshot(value), makeLimits(), {now: NOW});
  assert.equal(run(sell, null).approved.length, 1);
  assert.match(run(add, null).rejected[0].reasons.join(), /no market value for AAPL/);
  assert.equal(run(sell, 'x').approved.length, 0);
  assert.equal(run(sell, undefined).approved.length, 0);
});

// ---------------------------------------------------------------- conflicts

/**
 * @description SPY is through swing's stop while the day agent has an open buy of it.
 * @param {Object} [o] monitorOn options.
 * @returns {Object} setup with the order
 */
function conflict(o = {}) {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex, o);
  const order = ex.place({tag: 'day-c7-entry-0', symbol: 'SPY', side: 'buy', qty: 1, limit: 555});
  return {...s, ex, order};
}

test('a sell first cancels the other agent\'s open buy, whatever that agent\'s kill switch says, and nothing else', async () => {
  const c = conflict();
  c.ex.place({tag: 'day-c8-entry-0', symbol: 'NVDA', side: 'buy', qty: 1, limit: 170});
  c.ex.place({tag: 'manual', symbol: 'SPY', side: 'buy', qty: 1, limit: 500});
  fs.writeFileSync(path.join(c.dayDir, 'KILL_SWITCH_day'), '');
  await runMonitor(c);
  assert.deepEqual(c.ex.cancelled.map(x => [x.clientOrderId, x.reason]), [['day-c7-entry-0', 'wash_conflict']]);
  assert.deepEqual(c.ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5], ['NVDA', 'buy', 'entry', 0.33]]);
  const [e] = events(c, 'order_cancelled');
  assert.deepEqual([e.agent, e.symbol, e.status, e.reason], ['day', 'SPY', 'canceled', 'wash_conflict']);
  assert.deepEqual(about(c, /not sent/), []);
});

test('a cancel that is unknown, fails, or leaves the order open withholds that sell for this run only, with a durable alert', async () => {
  const cases = {
    'unknown': () => 'unknown',
    'throws': () => {
      throw new BrokerError('forbidden', 403, null);
    },
    'open': (cancel, o) => ({...o, status: 'pending_cancel'}),
    'replaced': (cancel, o) => ({...o, status: 'replaced'}),
    'another order': (cancel, o) => ({...o, id: 'x', status: 'canceled'}),
    'nothing': () => null,
  };
  for(const [name, onCancel] of Object.entries(cases)) {
    const pending = [];
    const c = conflict();
    const ex2 = c.ex;
    ex2.onCancel = onCancel;
    ex2.state.prices.MSFT = 400;
    c.deps.notify = (message, opts) => {
      pending.push(...readPending(c.dirs.stateDir).map(p => p.id));
      c.notes.push({message, ...opts});
    };
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(c);
    assert.deepEqual(ex2.sent.map(o => o[0]), ['NVDA'], name);
    assert.equal(events(c, 'sell_withheld_conflict').length, 1, name);
    assert.equal(about(c, /SPY stop not sent/).length, 1, name);
    assert.ok(pending.some(id => /conflict:SPY/.test(id)), 'durable');
    ex2.onCancel = null;
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(c);
    assert.deepEqual(ex2.sent.map(o => o[0]), ['NVDA', 'SPY'], `${name}: the next run retries`);
  }
});

test('a withheld sell does not use up the day\'s orders', async () => {
  const c = conflict({limits: {limits: makeLimits({maxOrdersPerDay: 1}), sha256: 'x'}});
  c.ex.onCancel = () => 'unknown';
  await runMonitor(c);
  assert.deepEqual(c.ex.sent.map(o => o[0]), ['NVDA']);
});

test('a cancel raced by a fill: the sell goes, for swing\'s own quantity and no more', async () => {
  const c = conflict();
  c.ex.onCancel = (cancel, o) => {
    c.ex.fill(o, {price: 555});
    return {...o};
  };
  await runMonitor(c);
  assert.deepEqual(c.ex.sent.find(o => o[0] === 'SPY').slice(0, 4), ['SPY', 'sell', 'stop', 0.5]);
  assert.equal(events(c, 'order_cancelled')[0].status, 'filled');
});

test('a buy is skipped while the other agent has a sell of it open; other symbols and the owner\'s orders do not matter', async () => {
  const ex = bothHoldSpy();
  ex.trade({tag: 'day-c3-entry-0', symbol: 'NVDA', side: 'buy', qty: 2, price: 180, at: daysAgo(1)});
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60), buy('MSFT', 410, 60)]});
  const order = ex.place({tag: 'day-c9-target-0', symbol: 'NVDA', side: 'sell', qty: 2, limit: 200});
  ex.place({tag: 'manual', symbol: 'MSFT', side: 'sell', qty: 1, limit: 500});
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[0]), ['MSFT']);
  const [e] = events(s, 'skipped_other_agent_sell');
  assert.deepEqual([e.symbol, e.agent, e.orderId], ['NVDA', 'day', order.id]);
  assert.deepEqual(ex.cancelled, []);
  assert.equal(readPlan(s.dirs).entries[1].status, 'active');
  order.status = 'canceled';
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[0]), ['MSFT', 'NVDA']);
});

test('the other agent\'s open order is not a second order of swing\'s; its own still is', async () => {
  const ex = bothHoldSpy({price: 560});
  const s = monitorOn(ex);
  ex.place({tag: 'day-c7-target-0', symbol: 'SPY', side: 'sell', qty: 1, limit: 700});
  ex.place({tag: 'swg-c7-entry-0', symbol: 'NVDA', side: 'buy', qty: 0.1, limit: 100});
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]]);
});

test('resolveConflicts cancels either agent\'s buys for either agent\'s sell, and starts none when time is up', async () => {
  const ex = bothHoldSpy();
  ex.place({tag: 'swg-c7-entry-0', symbol: 'SPY', side: 'buy', qty: 1, limit: 555});
  ex.place({tag: 'day-c7-entry-0', symbol: 'SPY', side: 'buy', qty: 1, limit: 555});
  const journal = {list: [], write: (event, data) => journal.list.push({event, ...data})};
  const sell = {symbol: 'SPY', side: 'sell', kind: 'stop'};
  for(const id of ['swing', 'day']) {
    const base = {intents: [sell], broker: ex, agent: getAgent(id), journal};
    // eslint-disable-next-line no-await-in-loop
    const late = await resolveConflicts({...base, allOpenOrders: await ex.getOpenOrders(), until: 5, now: () => 5});
    assert.deepEqual([late.send, late.withheld.map(w => w.intent)], [[], [sell]]);
  }
  assert.deepEqual(ex.cancelled, []);
  const res = await resolveConflicts({intents: [sell], broker: ex, agent: getAgent('day'), journal, allOpenOrders: await ex.getOpenOrders()});
  assert.deepEqual([res.send, res.withheld, res.skipped], [[sell], [], []]);
  assert.deepEqual(res.cancelled.map(x => [x.symbol, x.agent]), [['SPY', 'swing'], ['SPY', 'day']]);
  assert.deepEqual(ex.cancelled.map(x => x.clientOrderId), ['swg-c7-entry-0', 'day-c7-entry-0']);
  const buyAgain = {...sell, side: 'buy', kind: 'add'};
  ex.place({tag: 'swg-c8-trim-0', symbol: 'SPY', side: 'sell', qty: 0.1, limit: 700});
  const own = await resolveConflicts({
    intents: [buyAgain],
    broker: ex,
    agent: getAgent('swing'),
    journal,
    allOpenOrders: await ex.getOpenOrders(),
  });
  assert.deepEqual(own.send, [buyAgain], 'its own orders are the gate\'s business');
  const lookalike = {intents: [], allOpenOrders: [], broker: ex, agent: {...getAgent('day')}, journal};
  await assert.rejects(resolveConflicts(lookalike), /known agent/);
});

test('a kill switch that appears before a conflicted sell: nothing is cancelled or sent', async () => {
  const c = conflict();
  const inner = c.ex.submitOrder.bind(c.ex);
  c.ex.submitOrder = async (a) => {
    fs.writeFileSync(c.deps.killSwitchPath, '');
    return inner(a);
  };
  await runMonitor(c); // the sells go in a first batch of their own
  assert.deepEqual(c.ex.sent.map(o => o[0]), ['SPY'], 'sells first, then the switch stops the buy');

  const d = conflict({entries: [hold('SPY', 570, 700), hold('MSFT', 420, 500)]});
  d.ex.trade({tag: 'swg-c9-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, at: daysAgo(3)});
  const send = d.ex.submitOrder.bind(d.ex);
  d.ex.submitOrder = async (a) => {
    fs.writeFileSync(d.deps.killSwitchPath, '');
    return send(a);
  };
  await runMonitor(d);
  assert.deepEqual(d.ex.sent.map(o => o[0]), ['MSFT']);
  assert.deepEqual(d.ex.cancelled, []);
});

test('buys cancelled for a sell, unfilled, count toward no limit; partly filled, expired and unreadable ones do', async () => {
  const limits = makeLimits({maxOrdersPerDay: 1, maxNewBuysPerWeek: 1});
  const run = async (change, ordersToday) => {
    const ex = bothHoldSpy({day: 0});
    const s = monitorOn(ex, {limits: {limits, sha256: 'x'}, entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)]});
    const o = ex.place({tag: 'swg-c7-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, limit: 100});
    const row = {ts: new Date(Date.now() - 600e3).toISOString(), cycleId: 'mn-other', event: 'order_submitted', orderId: o.id, symbol: 'MSFT', side: 'buy'};
    fs.appendFileSync(path.join(s.dirs.logDir, `${TODAY}.jsonl`), `${JSON.stringify(row)}\n`);
    const record = {orderId: o.id, clientOrderId: o.client_order_id, symbol: 'MSFT'};
    recordCancel(s.dirs.stateDir, record, {now: new Date(), journal: {write: () => {}}});
    change(o, ex);
    await runMonitor(s);
    assert.equal(events(s, 'account_snapshot')[0].ordersSubmittedToday, ordersToday);
    return [ex.sent.map(x => x[0]), rejection(s, 'NVDA').join()];
  };
  assert.deepEqual(await run((o) => {
    o.status = 'canceled';
  }, 0), [['NVDA'], '']);
  const counted = {
    open: () => {},
    expired: (o) => {
      o.status = 'expired';
    },
    partly: (o, ex) => {
      ex.fill(o, {qty: 0.05});
      o.status = 'canceled';
    },
    unreadable: (o) => {
      o.status = 'canceled';
      o.filled_qty = undefined;
    },
  };
  for(const [name, change] of Object.entries(counted)) {
    // eslint-disable-next-line no-await-in-loop
    const [sent, why] = await run(change, 1);
    assert.deepEqual(sent, [], name);
    if(name !== 'unreadable') {
      assert.match(why, /maxOrdersPerDay \(1\) reached.*maxNewBuysPerWeek \(1\) reached/, name);
    }
  }
});

test('the buy week starts Monday 00:00 ET, whatever weekday it is now', () => {
  const at = iso => new Date(iso);
  const friday = etWeekStart(at('2026-11-27T19:00:00Z')); // Fri 14:00 ET
  assert.equal(friday.toISOString(), '2026-11-23T05:00:00.000Z');
  assert.ok(at('2026-11-23T15:00:00Z') >= friday, 'Monday 11-23 buy counts this week');
  assert.ok(at('2026-11-20T15:00:00Z') < friday, 'Friday 11-20 buy is last week');
  const monday = etWeekStart(at('2026-11-30T05:30:00Z')); // Mon 00:30 ET
  assert.equal(monday.toISOString(), '2026-11-30T05:00:00.000Z');
  assert.ok(at('2026-11-27T20:00:00Z') < monday, 'last Friday\'s buy is last week');
});

test('settled cash is the whole account\'s: day\'s open buys and unsettled sales count against swing\'s buys', async () => {
  const ex = bothHoldSpy();
  ex.state.account.cash = '100';
  ex.state.account.buying_power = '100';
  ex.state.account.non_marginable_buying_power = '100';
  const s = monitorOn(ex);
  ex.place({tag: 'day-c7-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, limit: 90});
  await runMonitor(s);
  assert.match(rejection(s, 'NVDA').join(), /exceeds settled cash available/);
});

// ---------------------------------------------------------------- the sleeve's day P&L

test('day P&L: from the last close before today, at most 5 calendar days old; the first day from the starting capital', () => {
  const dir = tmp();
  const sleeve = {known: true, equityUsd: 1010};
  const start = startDate => fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({book: {}, applied: {}, sleeve: {startDate, startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false}}));
  const close = v => fs.writeFileSync(path.join(dir, 'sleeve-close.json'), typeof v === 'string' ? v : JSON.stringify(v));
  const pnl = (today = '2026-11-24') => sleeveDayPnl(dir, sleeve, today).pnlUsd;
  assert.ok(Number.isNaN(pnl()), 'the sleeve has not started');
  start('2026-11-24');
  assert.equal(pnl(), 10, 'first day');
  start('2026-11-10');
  assert.ok(Number.isNaN(pnl()), 'missing');
  close({date: '2026-11-23', equityUsd: 1025.5});
  assert.equal(pnl(), -15.5);
  close({date: '2026-11-19', equityUsd: 1000});
  assert.equal(pnl(), 10, '5 days old');
  close({date: '2026-11-18', equityUsd: 1000});
  assert.ok(Number.isNaN(pnl()), '6 days old');
  close({date: '2026-11-24', equityUsd: 1000});
  assert.ok(Number.isNaN(pnl()), 'today\'s own close');
  close({date: '2026-11-25', equityUsd: 1000});
  assert.ok(Number.isNaN(pnl()), 'the future');
  for(const bad of ['{garbage', '[]', 'null', {date: '2026-11-23'}, {date: 'x', equityUsd: 1}, {date: '2026-11-23', equityUsd: '1'}]) {
    close(bad);
    assert.ok(Number.isNaN(pnl()), JSON.stringify(bad));
  }
  start('2026-11-24');
  assert.ok(Number.isNaN(pnl()), 'unreadable on the first day');
  close({date: '2026-11-20', equityUsd: 5});
  assert.equal(pnl(), 10, 'a close from before the sleeve started is another sleeve\'s');
  for(const bad of [null, {known: false, equityUsd: 5}, {known: true, equityUsd: null}]) {
    assert.ok(Number.isNaN(sleeveDayPnl(dir, bad, '2026-11-24').pnlUsd));
  }
});

test('the close: written by the report, atomically; a second report the same day keeps the day before', async () => {
  const dir = tmp();
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'sleeve-close.json'), 'utf8'));
  writeSleeveClose(dir, {date: '2026-11-23', equityUsd: 1000});
  assert.deepEqual(read(), {date: '2026-11-23', equityUsd: 1000});
  writeSleeveClose(dir, {date: '2026-11-24', equityUsd: 1010});
  writeSleeveClose(dir, {date: '2026-11-24', equityUsd: 1020});
  assert.deepEqual(read(), {date: '2026-11-24', equityUsd: 1020, previous: {date: '2026-11-23', equityUsd: 1000}});
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({book: {}, applied: {}, sleeve: {startDate: '2026-11-10', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false}}));
  assert.equal(sleeveDayPnl(dir, {known: true, equityUsd: 990}, '2026-11-24').pnlUsd, -10);
  assert.equal(sleeveDayPnl(dir, {known: true, equityUsd: 990}, '2026-11-25').pnlUsd, -30);
  writeSleeveClose(dir, {date: '2026-11-25', equityUsd: 1030});
  assert.deepEqual(read().previous, {date: '2026-11-24', equityUsd: 1020});
  assert.deepEqual(fs.readdirSync(dir).filter(n => /tmp/.test(n)), []);

  const ex = bothHoldSpy({price: 620});
  const s = monitorOn(ex, {stateDir: migratedState(ex, 'swing', {closeUsd: 5004})});
  const spy = {latestTrade: {p: 620, t: new Date().toISOString()}, dailyBar: {c: 620, t: new Date().toISOString()}};
  ex.getSnapshots = async () => ({SPY: {...spy, prevDailyBar: {c: 600}}});
  const later = new Date(Date.now() + (2 * 86400e3)).toISOString();
  ex.state.calendar = [{date: TODAY, open: '09:30', close: '16:00'}];
  ex.state.clock = {is_open: false, timestamp: new Date().toISOString(), next_open: later, next_close: later};
  const report = await runReport(s);
  assert.match(report.md, /Sleeve day P&L: \+\$6\.00/, 'swing\'s own, not the account\'s +20');
  const saved = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8'));
  assert.deepEqual(saved, {date: TODAY, equityUsd: 5010, previous: {date: etDaysAgo(1), equityUsd: 5004}});
  const again = await runReport(s);
  assert.match(again.md, /Sleeve day P&L: \+\$6\.00/);
});

test('day P&L in the monitor: day\'s losses never halt swing, swing\'s own do; unknown halts buys and is noted', async () => {
  const ex = bothHoldSpy();
  ex.state.account.equity = '1';
  ex.state.account.last_equity = '99999';
  const s = monitorOn(ex);
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[0]), ['NVDA']);
  assert.equal(events(s, 'account_snapshot')[0].dayPnlUsd, 0);

  const own = bothHoldSpy();
  const t = monitorOn(own, {stateDir: migratedState(own, 'swing', {closeUsd: 5100})});
  await runMonitor(t);
  assert.deepEqual(own.sent, []);
  assert.equal(events(t, 'daily_halt')[0].dayPnlUsd, -100);
  assert.equal(about(t, /Daily loss halt/).length, 1);

  const stale = JSON.stringify({date: etDaysAgo(7), equityUsd: 5000});
  for(const change of [f => fs.rmSync(f), f => fs.writeFileSync(f, stale)]) {
    const ex2 = bothHoldSpy({price: 560});
    const u = monitorOn(ex2);
    change(path.join(u.dirs.stateDir, 'sleeve-close.json'));
    for(let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runMonitor(u);
    }
    assert.deepEqual(ex2.sent.map(o => o[1]), ['sell']);
    assert.match(rejection(u, 'NVDA').join(), /day P&L unknown/);
    assert.equal(events(u, 'day_pnl_unknown').length, 1, 'once a day');
  }
});

// ---------------------------------------------------------------- dry runs, defaults

test('a dry run writes nothing and cancels nothing, with conflicts, new fills, disputes and all', async () => {
  const c = conflict();
  c.ex.trade({tag: 'swg-c9-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, at: daysAgo(1)});
  c.ex.extra.NVDA = 1;
  const ghost = {id: 'ghost', order_id: 'zz', transaction_time: new Date().toISOString()};
  c.ex.state.fills.push({...ghost, symbol: 'QQQ', side: 'buy', qty: '1', price: '1'});
  const text = (dir, n) => fs.readFileSync(path.join(dir, n), 'utf8');
  const contents = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(n => [n, text(dir, n)]));
  const before = [contents(c.dirs.stateDir), contents(c.dayDir)];
  const res = await runMonitor({dryRun: true, ...c});
  await runWeeklyReview({dryRun: true, ...c});
  assert.deepEqual([contents(c.dirs.stateDir), contents(c.dayDir)], before);
  assert.deepEqual([c.ex.cancelled, c.ex.sent, c.notes.filter(n => /Trader alert/.test(n.title))], [[], [], []]);
  assert.ok(res.approved >= 1, JSON.stringify(res));
  const lost = bothHoldSpy();
  const u = monitorOn(lost, {stateDir: migratedState(lost, 'swing', {closeUsd: 9000})});
  await runWeeklyReview({dryRun: true, ...u});
  assert.deepEqual(fs.readdirSync(u.dirs.stateDir).filter(n => /^halt-/.test(n)), []);
  assert.deepEqual(events(c, 'conflict_cancel_dry_run').map(e => [e.symbol, e.agent]), [['SPY', 'day']]);
  assert.ok(events(c, 'alert_dry_run').some(e => /account_extra:NVDA/.test(e.key)));
});

test('the other agent\'s directory is a constant for this program\'s own, and none for any other', () => {
  const [swing, day] = ['swing', 'day'].map(getAgent);
  assert.equal(otherStateDirFor(swing, swing.stateDir), day.stateDir);
  assert.equal(otherStateDirFor(day, day.stateDir), swing.stateDir);
  assert.equal(otherStateDirFor(swing, tmp()), null);
});

test('a session is the same for the day agent: swing is then the other one', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex);
  const journal = {write: () => {}};
  const session = await openAccountSession({
    broker: ex,
    agent: getAgent('day'),
    stateDir: s.dayDir,
    otherStateDir: s.dirs.stateDir,
    logDir: s.dirs.logDir,
    journal,
    alertCtx: {stateDir: s.dayDir, journal, isDry: true, notify: () => {}},
    persist: false,
  });
  assert.deepEqual((await session.view.getPositions()).map(p => [p.symbol, p.qty]), [['SPY', '2']]);
  assert.equal(session.status().disputed, null, 'not checked yet');
  await session.check();
  assert.deepEqual(session.status(), {disputed: {}, buyBlocks: {}, buyHalts: [], lagging: []});
});

test('ledger alerts: once a day per fill, order and symbol; an oversell waits while its purchase may still arrive', async () => {
  const ex = bothHoldSpy();
  const s = monitorOn(ex, {entries: []});
  const at = daysAgo(2);
  const lateBuy = ex.trade({tag: 'swg-c2-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, at, hidden: true});
  ex.trade({tag: 'swg-c3-stop-0', symbol: 'MSFT', side: 'sell', qty: 0.1, price: 410, at: daysAgo(1)});
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(events(s, 'ledger_oversell').length, 1);
  assert.equal(events(s, 'fills_missing').length, 1, 'filled over a day ago');
  assert.deepEqual(about(s, /sold more MSFT/), [], 'its purchase lags');
  assert.equal(about(s, /fills of an order in MSFT never arrived/).length, 1);
  // Nothing lags any more (the order is no longer known), and it still does not add up.
  ex.state.orders = ex.state.orders.filter(o => o !== lateBuy);
  fs.writeFileSync(path.join(s.dirs.stateDir, 'order-agent.json'), '{}');
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(about(s, /sold more MSFT/).length, 1);
});
