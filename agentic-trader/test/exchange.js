/*
 * An Alpaca stand-in both agents (and the owner) trade on: orders, fills, positions and reserved shares follow from each
 * other, as on one real account. Order ids are predictable per agent. No network, Keychain or phone.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {FixtureBroker} = require('../src/fixture-broker');
const {isGateApproved, isGateApprovedCancel} = require('../src/risk-gate');
const {createAgentView} = require('../src/agent-view');
const {getAgent, agentOfClientOrderId} = require('../src/agents');
const {BrokerError, CancelUnknownError} = require('../src/broker');
const {createLedger, summarize, formatQty, parseQty} = require('../src/lots');
const {StubDecisionEngine} = require('../decision-engine');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const DAY_MS = 86400e3;
const FINAL = new Set(['filled', 'canceled', 'expired', 'rejected']);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exchange-'));
const daysAgo = n => new Date(Date.now() - (n * DAY_MS));
const etDaysAgo = n => etDate(daysAgo(n));

/** The shared paper account. */
class Exchange extends FixtureBroker {
  /** @param {Object} [o] {prices, account}. */
  constructor({prices = {}, account = {}} = {}) {
    super({
      positions: [],
      prices,
      account: {cash: '1000000', buying_power: '1000000', non_marginable_buying_power: '1000000', ...account},
      clock: {is_open: true, next_close: new Date(Date.now() + (5 * 3600e3)).toISOString()},
    });
    this.serials = {};
    this.submitted = [];
    this.cancelled = [];
    this.extra = {}; // symbol -> shares that moved without any fill (a split, a transfer)
    this.hidden = new Set(); // fill ids Alpaca has not published yet
  }

  /**
   * @param {Object} o {tag (client order id), symbol, side, qty, limit, at, status}.
   * @returns {Object} the open order
   */
  place({tag, symbol, side, qty, limit = 1, at = new Date()}) {
    const owner = agentOfClientOrderId(tag) || 'none';
    const block = {swing: 'a', day: 'b', none: 'c'}[owner];
    const code = Buffer.from(symbol.padEnd(4, '.')).toString('hex').slice(0, 8);
    const key = `${owner} ${symbol}`;
    this.serials[key] = (this.serials[key] || 0) + 1;
    const order = {
      // Depends on nothing the other agent did, nor on the order in which one run sends its orders.
      id: `${block.repeat(8)}-${code.slice(0, 4)}-${code.slice(4)}-8000-${String(this.serials[key]).padStart(12, '0')}`,
      client_order_id: tag,
      symbol,
      side,
      qty: String(qty),
      filled_qty: '0',
      limit_price: String(limit),
      type: 'limit',
      status: 'new',
      submitted_at: at.toISOString(),
      created_at: at.toISOString(),
    };
    this.state.orders.push(order);
    return order;
  }

  /**
   * @param {Object} order From place.
   * @param {Object} [o] {qty (default: the rest), price, at, hidden}.
   * @returns {Object} the fill activity
   */
  fill(order, {qty, price = Number(order.limit_price), at = new Date(), hidden = false} = {}) {
    const left = parseQty(order.qty) - parseQty(order.filled_qty);
    const asked = qty === undefined ? left : parseQty(String(qty));
    const units = asked < left ? asked : left;
    const total = parseQty(order.filled_qty) + units;
    order.filled_qty = formatQty(total);
    order.filled_avg_price = String(price);
    order.filled_at = at.toISOString();
    order.status = total === parseQty(order.qty) ? 'filled' : 'partially_filled';
    const f = {
      // Depends on nothing the other agent did.
      id: `fill-${order.id}-${order.filled_qty}`,
      activity_type: 'FILL',
      order_id: order.id,
      symbol: order.symbol,
      side: order.side,
      qty: formatQty(units),
      price: String(price),
      transaction_time: at.toISOString(),
    };
    this.state.fills.push(f);
    if(hidden) {
      this.hidden.add(f.id);
    }
    return f;
  }

  /**
   * @description A whole filled trade.
   * @param {Object} o place and fill fields.
   * @returns {Object} the order
   */
  trade(o) {
    const order = this.place(o);
    this.fill(order, o);
    return order;
  }

  /** @returns {Object[]} open orders, live */
  get open() {
    return this.state.orders.filter(o => !FINAL.has(o.status));
  }

  /** @inheritdoc */
  async getOpenOrders() {
    return this.open.map(o => ({...o}));
  }

  /** @inheritdoc */
  async getOrder(id) {
    const o = this.state.orders.find(x => x.id === id);
    if(!o) {
      throw new BrokerError('order not found', 404, null);
    }
    return {...o};
  }

  /** @inheritdoc */
  async getFillActivitiesSince(after, until) {
    return (await super.getFillActivitiesSince(after, until)).filter(f => !this.hidden.has(f.id));
  }

  /**
   * @param {string} symbol Symbol.
   * @returns {bigint} the account's net units
   */
  net(symbol) {
    const moved = this.extra[symbol] || 0;
    const units = f => (f.side === 'buy' ? parseQty(f.qty) : -parseQty(f.qty));
    return this.state.fills.filter(f => f.symbol === symbol)
      .reduce((sum, f) => sum + units(f), BigInt(Math.round(moved * 1e9)));
  }

  /** @inheritdoc */
  async getPositions() {
    const symbols = new Set([...this.state.fills.map(f => f.symbol), ...Object.keys(this.extra)]);
    return [...symbols].sort().filter(s => this.net(s) > 0n).map((symbol) => {
      const price = this.state.prices[symbol];
      const reserved = this.open.filter(o => o.symbol === symbol && o.side === 'sell')
        .reduce((sum, o) => sum + parseQty(o.qty) - parseQty(o.filled_qty), 0n);
      const qty = this.net(symbol);
      return {
        symbol,
        qty: formatQty(qty),
        qty_available: formatQty(qty > reserved ? qty - reserved : 0n),
        side: 'long',
        asset_class: 'us_equity',
        avg_entry_price: '1', // the account's average says nothing about either agent
        current_price: String(price),
        market_value: String(Number(formatQty(qty)) * price),
        unrealized_pl: '999',
        unrealized_plpc: '9.99',
        cost_basis: '1',
      };
    });
  }

  /** @inheritdoc */
  async submitOrder(a) {
    if(!isGateApproved(a)) {
      throw new Error('not gate approved');
    }
    this.submitted.push(a);
    const o = this.place({tag: a.clientOrderId, symbol: a.symbol, side: a.side, qty: a.qty, limit: a.limitPrice});
    return {...o};
  }

  /** @inheritdoc */
  async cancelOrder(cancel) {
    if(!isGateApprovedCancel(cancel)) {
      throw new Error('not a gate-issued cancel');
    }
    this.cancelled.push(cancel);
    const o = this.state.orders.find(x => x.id === cancel.orderId);
    if(this.onCancel) {
      const out = this.onCancel(cancel, o);
      if(out === 'unknown') {
        throw new CancelUnknownError(cancel.orderId, cancel.clientOrderId);
      }
      if(out !== undefined) {
        return out;
      }
    }
    if(!FINAL.has(o.status)) {
      o.status = 'canceled';
    }
    return {...o};
  }

  /** @returns {Array} [symbol, side, kind, qty, limit] of every submission */
  get sent() {
    return this.submitted.map(o => [o.symbol, o.side, o.kind, o.qty, o.limitPrice]);
  }
}

/**
 * @description An agent's state directory whose sleeve has started and whose ledger was migrated: it has every fill of the
 *   agent's that the exchange shows.
 * @param {Exchange} ex Exchange.
 * @param {string} id Agent id.
 * @param {Object} [o] {capital, startDaysAgo, closeUsd (default: the sleeve's equity now), dir}.
 * @returns {string} directory
 */
function migratedState(ex, id, {capital = 5000, startDaysAgo = 10, closeUsd, dir = tmp()} = {}) {
  const orders = new Map(ex.state.orders.map(o => [o.id, o]));
  const isOwn = f => agentOfClientOrderId(orders.get(f.order_id).client_order_id) === id;
  const lines = ex.state.fills.filter(isOwn).map(f => ({
    v: 1,
    type: 'fill',
    fillId: f.id,
    orderId: f.order_id,
    clientOrderId: orders.get(f.order_id).client_order_id,
    agent: id,
    symbol: f.symbol,
    side: f.side,
    qty: f.qty,
    price: f.price,
    time: f.transaction_time,
    planEntryId: null,
    kind: null,
  }));
  createLedger(dir, lines);
  const {units, avgCost, realizedPnlUsd} = summarize(lines);
  const entryOf = (s, u) => ({qty: Number(formatQty(u)), avgCost: avgCost.get(s)});
  const book = Object.fromEntries([...units].map(([s, u]) => [s, entryOf(s, u)]));
  const applied = Object.fromEntries(lines.map(l => [`act:${l.fillId}`, true]));
  const startDate = etDaysAgo(startDaysAgo);
  const sleeve = {startDate, startingCapitalUsd: capital, realizedPnlUsd, realizedUnknown: false};
  const state = {book, applied, invalid: {}, pendingCooldowns: {}, sleeve};
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify(state));
  const gain = ([s, e]) => e.qty * (ex.state.prices[s] - e.avgCost);
  const value = Object.entries(book).reduce((sum, e) => sum + gain(e), capital + realizedPnlUsd);
  const close = {date: etDaysAgo(1), equityUsd: closeUsd === undefined ? Math.round(value * 100) / 100 : closeUsd};
  fs.writeFileSync(path.join(dir, 'sleeve-close.json'), JSON.stringify(close));
  return dir;
}

/**
 * @description What the day agent's own run would do to its state.
 * @param {Exchange} ex Exchange.
 * @param {string} dir Day's state directory.
 * @returns {Promise<Object>} its view
 */
async function daySync(ex, dir) {
  const view = createAgentView({broker: ex, agent: getAgent('day'), stateDir: dir});
  await view.sync({persist: true});
  return view;
}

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
 * @description Temp dirs and injected dependencies for a swing run on an exchange.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {stateDir, dayDir, ...dependency overrides}.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function swingOn(ex, {stateDir = migratedState(ex, 'swing'), dayDir = null, ...over} = {}) {
  const notes = [];
  const dirs = {stateDir, logDir: tmp(), reportDir: tmp()};
  const deps = {
    broker: ex,
    engine: new StubDecisionEngine(),
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'limits-sha'},
    sources: {domains: ['sec.gov', 'reuters.com'], sha256: 'sources-sha'},
    config: CONFIG,
    notify: (message, opts) => notes.push({message, ...opts}),
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    accountLock: {waitMs: 0},
    otherStateDir: dayDir,
    ...over,
  };
  return {dirs, deps, notes};
}

module.exports = {Exchange, migratedState, daySync, swingOn, tmp, daysAgo, etDaysAgo};
