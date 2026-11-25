/*
 * A migrated swing ledger for tests that describe an account by Alpaca's positions alone: everything the fixture broker holds
 * is swing's. Runs of the monitor, review and report read positions only from the ledger, so these wrappers write the one
 * that gives the positions the fixture shows. cost-basis.json stays as the test wrote it. No network, Keychain or phone.
 *
 * The sleeve's last close is set so that the sleeve's day P&L equals the day change the fixture gives for the account.
 */
const fs = require('fs');
const path = require('path');
const monitor = require('../src/monitor');
const review = require('../src/review');
const report = require('../src/report');
const {openAccountSession} = require('../src/account-session');
const {getAgent} = require('../src/agents');
const {FixtureBroker} = require('../src/fixture-broker');
const {etDate} = require('../src/time');
const {loadSleeve} = require('../src/ledger');
const {computeSleeve, num} = require('../src/sleeve');
const {appendLines, createLedger, loadLedger, readLedger, summarize, parseQty, formatQty} = require('../src/lots');

const LONG_AGO = '2026-01-05T15:00:00Z';
let serial = 0;

/**
 * @description An order of swing's that filled long ago.
 * @param {string} id Order id.
 * @param {Object} f {symbol, side, qty, price, clientOrderId}.
 * @returns {Object} order
 */
const oldOrder = (id, {symbol, side, qty, price, clientOrderId = `swg-fixture-${side === 'buy' ? 'entry' : 'stop'}-0`}) => ({
  id,
  client_order_id: clientOrderId,
  symbol,
  side,
  qty: String(qty),
  filled_qty: String(qty),
  limit_price: String(price),
  status: 'filled',
  submitted_at: LONG_AGO,
  created_at: LONG_AGO,
});

/**
 * @description Gives every fill whose order the fixture does not have an order of swing's.
 * @param {Object} broker Fixture broker.
 */
function ownFills(broker) {
  const {state} = broker;
  const known = new Set([...state.orders, ...state.openOrders].filter(Boolean).map(o => o.id));
  for(const f of state.fills.filter(x => x && x.order_id && !known.has(x.order_id))) {
    known.add(f.order_id);
    state.orders.push(oldOrder(f.order_id, f));
  }
}

/**
 * @description Changes cost-basis.json, when there is one in its present shape.
 * @param {string} stateDir State directory.
 * @param {Function} change Called with the parsed file.
 */
function editCostBasis(stateDir, change) {
  const file = path.join(stateDir, 'cost-basis.json');
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch(err) {
    return; // none, or deliberately unreadable
  }
  if(saved && saved.applied) {
    change(saved);
    fs.writeFileSync(file, JSON.stringify(saved));
  }
}

/**
 * @description Makes the ledger give the positions the fixture shows, less what its unbooked fills still do.
 * @param {string} stateDir State directory.
 * @param {Object} broker Fixture broker.
 */
function ownPositions(stateDir, broker) {
  if(!loadLedger(stateDir).exists) {
    createLedger(stateDir, []);
  }
  const lines = readLedger(stateDir);
  const booked = new Set(lines.map(l => l.fillId));
  const want = new Map();
  const add = (symbol, units) => want.set(symbol, (want.get(symbol) || 0n) + units);
  const {state} = broker;
  state.positions.filter(p => p && typeof p.symbol === 'string').forEach(p => add(p.symbol, parseQty(String(p.qty))));
  state.fills.filter(f => f && f.id && f.order_id && !booked.has(f.id)).forEach((f) => {
    const order = [...state.orders, ...state.openOrders].find(o => o && o.id === f.order_id);
    if(order && /^swg-/.test(order.client_order_id)) {
      add(f.symbol, f.side === 'buy' ? -parseQty(f.qty) : parseQty(f.qty));
    }
  });
  const {units, avgCost} = summarize(lines);
  let loaded = null;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    // deliberately unreadable
  }
  const costOf = symbol => ((loaded && loaded.book[symbol]) || {avgCost: 1}).avgCost;
  const fresh = [];
  for(const symbol of new Set([...want.keys(), ...units.keys()])) {
    const total = want.get(symbol) || 0n;
    const diff = (total > 0n ? total : 0n) - (units.get(symbol) || 0n);
    if(diff !== 0n) {
      serial += 1;
      const p = state.positions.find(x => x && x.symbol === symbol) || {};
      fresh.push({
        v: 1,
        type: 'fill',
        fillId: `fixture-${serial}`,
        orderId: `fixture-order-${serial}`,
        clientOrderId: 'swg-fixture-entry-0',
        agent: 'swing',
        symbol,
        side: diff > 0n ? 'buy' : 'sell',
        qty: formatQty(diff > 0n ? diff : -diff),
        // Sold at cost, so a position that goes away changes no P&L.
        price: String(diff > 0n ? p.avg_entry_price || p.current_price || costOf(symbol) : avgCost.get(symbol)),
        time: new Date(Date.parse(LONG_AGO) + (serial * 1000)).toISOString(),
        planEntryId: null,
        kind: 'entry',
      });
    }
  }
  appendLines(stateDir, fresh);
  editCostBasis(stateDir, (saved) => {
    [...lines, ...fresh].filter(l => /^fixture-/.test(l.fillId)).forEach((l) => {
      saved.applied[`act:${l.fillId}`] = true;
    });
  });
}

/**
 * @description Sets the last close so that the sleeve's day P&L is the fixture account's day change.
 * @param {string} stateDir State directory.
 * @param {Object} broker Fixture broker.
 */
function setClose(stateDir, broker) {
  let loaded = null;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    return;
  }
  if(!loaded || !loaded.sleeve || loaded.sleeve.startDate === etDate()) {
    return;
  }
  const {account, positions, openOrders} = broker.state;
  const now = computeSleeve({sleeve: loaded.sleeve, book: loaded.book, positions, openOrders});
  const change = num(account.equity) - num(account.last_equity);
  if(now.known && Number.isFinite(change)) {
    const date = new Date(Date.parse(`${etDate()}T12:00:00Z`) - 86400e3).toISOString().slice(0, 10);
    fs.writeFileSync(path.join(stateDir, 'sleeve-close.json'), JSON.stringify({date, equityUsd: now.equityUsd - change}));
  }
}

/**
 * @description Makes everything the fixture broker holds swing's. Called before every run; call it again after changing
 *   positions in the middle of one.
 * @param {{stateDir: string}} dirs Directories.
 * @param {Object} broker Fixture broker.
 */
function migrate({stateDir}, broker) {
  if(!broker || !broker.state || !Array.isArray(broker.state.positions)) {
    return;
  }
  fs.mkdirSync(stateDir, {recursive: true});
  ownFills(broker);
  ownPositions(stateDir, broker);
  setClose(stateDir, broker);
}

/**
 * @description Wraps a run so its fixture is migrated first.
 * @param {Function} run Run.
 * @returns {Function} wrapped run
 */
const migrated = run => (opts = {}) => {
  const {dirs, deps = {}} = opts;
  if(dirs && dirs.stateDir) {
    migrate(dirs, deps.broker || new FixtureBroker());
  }
  return run(opts);
};

/**
 * @description A session over a fixture whose positions are swing's, for tests that build a snapshot directly.
 * @param {Object} broker Fixture broker.
 * @param {Object} dirs {stateDir, logDir}.
 * @returns {Promise<Object>} session
 */
function sessionFor(broker, {stateDir, logDir}) {
  migrate({stateDir}, broker);
  const journal = {write: () => {}};
  const alertCtx = {stateDir, journal, isDry: true, notify: () => {}};
  return openAccountSession({broker, agent: getAgent('swing'), stateDir, logDir, journal, alertCtx, persist: true});
}

module.exports = {
  migrate,
  sessionFor,
  oldOrder,
  runMonitor: migrated(monitor.runMonitor),
  runWeeklyReview: migrated(review.runWeeklyReview),
  runReport: migrated(report.runReport),
};
