/*
 * Offline stand-in for PaperBroker, used by --dry-run --offline (or when no Alpaca keys exist) and by tests.
 * It cannot submit or cancel orders. submitOrder and cancelOrder mirror PaperBroker's checks (gate approval, qty or
 * cancel invariant) and then refuse.
 */

const {isGateApproved, isGateApprovedCancel} = require('./risk-gate');
const {BrokerError, NotSentError, assertCancellable, assertSubmittableQty, clampTop} = require('./broker');

const FIXTURE_BAR_COUNT = 280;
// A full day's 5-minute bars.
const FIXTURE_INTRADAY_COUNT = 78;

/**
 * @description Copies a row, so callers cannot change the fixture. Anything that is not an object is returned as it is.
 * @param {*} row Row.
 * @returns {*} copy
 */
const copyRow = row => (row && typeof row === 'object' ? {...row} : row);

/**
 * @description Rows after an instant, as Alpaca filters them: exclusive. A row without a readable time is kept, so tests
 *   can return malformed rows.
 * @param {Array} rows Rows.
 * @param {string} key Timestamp field.
 * @param {Date} [after] Instant.
 * @param {Date} [until] Only rows before this instant.
 * @returns {Array} copies
 */
const rowsAfter = (rows, key, after, until) => rows.filter((r) => {
  const at = Date.parse(r && r[key]);
  return !(after && at <= after.getTime()) && !(until && at >= until.getTime());
}).map(copyRow);

class FixtureBroker {
  /**
   * @param {Object} [overrides] Replaces parts of the default account: config, account, clock, prices (merged),
   *   positions, and orders (getOrder, getOrdersSince), openOrders (getOpenOrders, getOrder) and fills
   *   (getFillActivitiesSince), which are empty by default; lastDailyBar (YYYY-MM-DD: the day the daily bars end; without
   *   it they end in April 2026). All of them can also be changed later through `state`.
   */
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
      orders: overrides.orders || [],
      openOrders: overrides.openOrders || [],
      fills: overrides.fills || [],
      lastDailyBar: overrides.lastDailyBar || null,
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

  /**
   * @param {string} start First day, YYYY-MM-DD.
   * @param {string} end Last day.
   * @returns {Promise<Object[]>} one session per weekday, unless state.calendar says otherwise
   */
  async getCalendar(start, end) {
    const all = [];
    for(let t = Date.parse(`${start}T12:00:00Z`); t <= Date.parse(`${end}T12:00:00Z`); t += 86400e3) {
      const d = new Date(t);
      if(d.getUTCDay() % 6 !== 0) {
        all.push({date: d.toISOString().slice(0, 10), open: '09:30', close: '16:00'});
      }
    }
    return (this.state.calendar || all).filter(r => r.date >= start && r.date <= end).map(copyRow);
  }

  async getPositions() {
    return this.state.positions.map(p => ({...p})); 
  }

  async getAsset(symbol) {
    return {symbol, name: symbol, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ', fractionable: true};
  }

  async getOpenOrders() {
    return this.state.openOrders.map(copyRow);
  }

  /**
   * @param {Date} [after] Orders submitted after this instant.
   * @param {Date} [until] And before this one.
   * @returns {Promise<Object[]>} orders
   */
  async getOrdersSince(after, until) {
    return rowsAfter(this.state.orders, 'submitted_at', after, until);
  }

  /**
   * @param {string} id Order id.
   * @returns {Promise<Object>} the order; rejects (404) when there is none
   */
  async getOrder(id) {
    const all = [...this.state.orders, ...this.state.openOrders];
    if(!all.length) {
      throw new Error('fixture broker has no orders');
    }
    const order = all.find(o => o && o.id === id);
    if(!order) {
      throw new BrokerError('order not found', 404, null);
    }
    return copyRow(order);
  }

  /**
   * @param {Date} [after] Fills after this instant.
   * @param {Date} [until] And before this one.
   * @returns {Promise<Object[]>} FILL activities
   */
  async getFillActivitiesSince(after, until) {
    return rowsAfter(this.state.fills, 'transaction_time', after, until);
  }

  async getSnapshots(symbols) {
    // A later read shows a later trade, even within one millisecond.
    this.lastTradeMs = Math.max(Date.now() - 60e3, (this.lastTradeMs || 0) + 1);
    const t = new Date(this.lastTradeMs).toISOString();
    const out = {};
    for(const s of symbols) {
      const p = this.state.prices[s];
      if(p) {
        out[s] = {latestTrade: {p, t}, prevDailyBar: {c: p * 0.99}};
      }
    }
    return out;
  }

  /**
   * @description Deterministic daily bars: FIXTURE_BAR_COUNT bars per priced symbol, a gentle uptrend with a small
   *   wiggle, ending exactly at the fixture price, with realistic volume (so liquid symbols pass eligibility).
   * @param {string[]} symbols Symbols.
   * @returns {Promise<Object>} map symbol -> bars (oldest first)
   */
  async getDailyBars(symbols) {
    const out = {};
    const n = FIXTURE_BAR_COUNT;
    const {lastDailyBar: end} = this.state;
    const t0 = end ? Date.parse(`${end}T05:00:00Z`) - ((n - 1) * 86400e3) : Date.UTC(2025, 6, 1);
    for(const s of symbols) {
      const p = this.state.prices[s];
      if(p) {
        const closes = Array.from({length: n}, (_, i) => {
          const wiggle = i === n - 1 ? 0 : 0.02 * Math.sin(i / 3);
          return Number((p * (0.85 + (0.15 * (i / (n - 1))) + wiggle)).toFixed(2));
        });
        out[s] = closes.map((c, i) => {
          const o = i === 0 ? c : closes[i - 1];
          return {
            t: new Date(t0 + (i * 86400e3)).toISOString(),
            o,
            h: Number((Math.max(c, o) * 1.01).toFixed(2)),
            l: Number((Math.min(c, o) * 0.99).toFixed(2)),
            c,
            v: 5000000 + ((i % 7) * 250000),
          };
        });
      }
    }
    return out;
  }

  /**
   * @description Deterministic 5-minute bars: FIXTURE_INTRADAY_COUNT of them from `start` on, whatever the time is now,
   *   around the fixture price.
   * @param {string[]} symbols Symbols.
   * @param {Date} start When the first one starts.
   * @returns {Promise<Object>} map symbol -> bars (oldest first)
   */
  async getIntradayBars(symbols, start) {
    const out = {};
    const round = x => Number(x.toFixed(2));
    for(const s of symbols.filter(x => this.state.prices[x])) {
      const p = this.state.prices[s];
      const closeAt = i => round(p * (1 + (0.005 * Math.sin(i / 8))));
      out[s] = Array.from({length: FIXTURE_INTRADAY_COUNT}, (_, i) => {
        const [o, c] = [closeAt(i - 1), closeAt(i)];
        return {
          t: new Date(start.getTime() + (i * 300e3)).toISOString(),
          o,
          h: round(Math.max(o, c) * 1.001),
          l: round(Math.min(o, c) * 0.999),
          c,
          v: 70000 + ((i % 5) * 1000),
          vw: round((o + c) / 2),
        };
      });
    }
    return out;
  }

  /**
   * @description Deterministic news: one clearly-labelled fixture headline per priced symbol, dated one day ago.
   * @param {string[]} symbols Symbols.
   * @param {number} [limit] Maximum items.
   * @returns {Promise<Object>} {news}
   */
  async getNews(symbols, limit = 20) {
    const createdAt = new Date(Date.now() - 86400e3).toISOString();
    const known = Object.keys(this.state.prices);
    const news = (symbols || []).filter(s => this.state.prices[s]).map(s => ({
      id: 900000 + known.indexOf(s),
      headline: `FIXTURE: sample headline for ${s}`,
      summary: `FIXTURE: offline sample news item for ${s}; not real market news.`,
      created_at: createdAt,
      symbols: [s],
      source: 'fixture',
      url: `https://example.com/fixture-news/${s}`,
    }));
    return {news: news.slice(0, limit)};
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
      throw new NotSentError('refusing to submit an order that did not come from the risk gate');
    }
    assertSubmittableQty(approved.qty, approved.side);
    throw new NotSentError('fixture broker cannot submit orders');
  }

  /**
   * @description Applies the same checks as PaperBroker.cancelOrder, then refuses: fixtures never cancel.
   * @param {Object} cancel Gate-issued cancel.
   * @returns {Promise<never>} Always rejects.
   */
  // eslint-disable-next-line class-methods-use-this
  async cancelOrder(cancel) {
    if(!isGateApprovedCancel(cancel)) {
      throw new Error('refusing to cancel: the cancel did not come from the risk gate');
    }
    assertCancellable(cancel);
    throw new Error('fixture broker cannot cancel orders');
  }
}

module.exports = {FixtureBroker};
