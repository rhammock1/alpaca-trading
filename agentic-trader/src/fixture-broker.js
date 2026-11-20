/*
 * Offline stand-in for PaperBroker, used by --dry-run --offline (or when no Alpaca keys exist) and by tests.
 * It cannot submit orders. submitOrder mirrors PaperBroker's checks (gate approval, qty invariant) and then refuses.
 */

const {isGateApproved} = require('./risk-gate');
const {assertSubmittableQty, clampTop} = require('./broker');

class FixtureBroker {
  constructor(overrides = {}) {
    const now = new Date();
    this.mode = 'fixture';
    this.state = {
      config: {max_margin_multiplier: '1', no_shorting: true, suspend_trade: false, ...overrides.config || {}},
      account: {
        status: 'ACTIVE',
        currency: 'USD',
        cash: '10000',
        buying_power: '10000',
        non_marginable_buying_power: '10000',
        equity: '10500',
        last_equity: '10480',
        multiplier: '1',
        shorting_enabled: false,
        pattern_day_trader: false,
        trading_blocked: false,
        account_blocked: false,
        trade_suspended_by_user: false,
        daytrade_count: 0,
        short_market_value: '0',
        ...overrides.account || {},
      },
      clock: {
        is_open: false,
        timestamp: now.toISOString(),
        next_close: new Date(now.getTime() + 3600e3).toISOString(),
        next_open: new Date(now.getTime() + 7200e3).toISOString(),
        ...overrides.clock || {},
      },
      positions: overrides.positions || [{
        symbol: 'MSFT',
        qty: '3',
        qty_available: '3',
        side: 'long',
        asset_class: 'us_equity',
        market_value: '1260',
        avg_entry_price: '400',
        current_price: '420',
        unrealized_plpc: '0.05',
      }],
      prices: {SPY: 600, QQQ: 520, AAPL: 230, MSFT: 420, NVDA: 180, ...overrides.prices || {}},
    };
  }

  async getAccount() {
    return {...this.state.account}; 
  }

  async getAccountConfigurations() {
    return {...this.state.config}; 
  }

  async patchAccountConfigurations(patch) {
    Object.assign(this.state.config, patch);
    if(patch.max_margin_multiplier) {
      this.state.account.multiplier = patch.max_margin_multiplier;
    }
    if(patch.no_shorting) {
      this.state.account.shorting_enabled = false;
    }
    return {...this.state.config};
  }

  async getClock() {
    return {...this.state.clock}; 
  }

  async getPositions() {
    return this.state.positions.map(p => ({...p})); 
  }

  async getAsset(symbol) {
    return {symbol, name: symbol, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ', fractionable: true};
  }

  async getOpenOrders() {
    return []; 
  }

  async getOrdersSince() {
    return []; 
  }

  async getOrder() {
    throw new Error('fixture broker has no orders'); 
  }

  async getFillActivitiesSince() {
    return []; 
  }

  async getSnapshots(symbols) {
    const t = new Date(Date.now() - 60e3).toISOString();
    const out = {};
    for(const s of symbols) {
      const p = this.state.prices[s];
      if(p) {
        out[s] = {latestTrade: {p, t}, prevDailyBar: {c: p * 0.99}};
      }
    }
    return out;
  }

  async getDailyBars(symbols) {
    const out = {};
    for(const s of symbols) {
      const p = this.state.prices[s];
      if(p) {
        out[s] = Array.from({length: 20}, (_, i) => ({c: Number((p * (0.95 + (i * 0.0025))).toFixed(2))}));
      }
    }
    return out;
  }

  async getNews() {
    return {news: []}; 
  }

  /**
   * @description Deterministic most-actives, built from the fixture prices.
   * @param {number} [top] How many.
   * @returns {Promise<Object>} {most_actives}
   */
  async getMostActives(top = 20) {
    const rows = Object.entries(this.state.prices).map(([symbol, price], i) => {
      const n = i + 1;
      return {symbol, volume: 1000000 * n, trade_count: 10000 * n, price};
    });
    return {last_updated: this.state.clock.timestamp, most_actives: rows.slice(0, clampTop(top))};
  }

  /**
   * @description Deterministic movers, built from the fixture prices.
   * @param {number} [top] How many of each.
   * @returns {Promise<Object>} {gainers, losers}
   */
  async getMovers(top = 20) {
    const rows = Object.entries(this.state.prices).map(([symbol, price], i) => {
      const change = Number((price * 0.01).toFixed(2));
      return {symbol, price, change, percent_change: 1 + i};
    });
    return {
      last_updated: this.state.clock.timestamp,
      gainers: rows.slice(0, clampTop(top)),
      losers: rows.slice(0, clampTop(top)).map(r => ({...r, change: -r.change, percent_change: -r.percent_change})),
    };
  }

  /**
   * @description Applies the same checks as PaperBroker.submitOrder, then refuses: fixtures never submit.
   * @param {Object} approved Gate-approved order.
   * @returns {Promise<never>} Always rejects.
   */
  async submitOrder(approved) {
    if(!isGateApproved(approved)) {
      throw new Error('refusing to submit an order that did not come from the risk gate');
    }
    assertSubmittableQty(approved.qty, approved.side);
    throw new Error('fixture broker cannot submit orders');
  }
}

module.exports = {FixtureBroker};
