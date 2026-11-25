/*
 * A market for whole days of both agents: the exchange (exchange.js) with Alpaca's calendar and clock, a price per symbol,
 * orders that fill when the price says so, halts, day orders that end at the close, and reads or writes that fail when a
 * test says so. Every request is counted. The clock is node's mocked Date, so time moves only when a test moves it.
 * No network, Keychain or phone.
 */
const fs = require('fs');
const path = require('path');
const {BrokerError} = require('../src/broker');
const {etDate} = require('../src/time');
const {closeOf, openOf, tradingDays} = require('../src/market-calendar');
const {parseQty} = require('../src/lots');
const {readJournal} = require('../src/journal');
const {runDay} = require('../src/day-runner');
const {runDayPlanning} = require('../src/day-planning');
const {writeSleeveClose} = require('../src/sleeve-close');
const {Exchange, tmp} = require('./exchange');
const {makeDayLimits} = require('./helpers');
const {rowsFor} = require('./market-days');

const MINUTE = 60e3;
const PRICES = Object.freeze({SPY: 600, QQQ: 500, AAPL: 200, MSFT: 400, NVDA: 180, XOM: 100, JPM: 250, COST: 900});
const API = [
  'getAccount', 'getAccountConfigurations', 'patchAccountConfigurations', 'getClock', 'getCalendar', 'getPositions', 'getAsset',
  'getOpenOrders', 'getOrdersSince', 'getOrder', 'getFillActivitiesSince', 'getSnapshots', 'getDailyBars', 'getIntradayBars',
  'getNews', 'getMostActives', 'getMovers', 'submitOrder', 'cancelOrder',
];
const CONFIG = Object.freeze({notify: {paths: []}, universe: {pinnedSymbols: []}});

/**
 * @description A New York time as an instant (no daylight saving between November and March).
 * @param {string} day YYYY-MM-DD.
 * @param {string} time HH:MM.
 * @returns {number} ms
 */
const et = (day, time) => Date.parse(`${day}T${time}:00-05:00`);

/** The account and the market. */
class DayMarket extends Exchange {
  /** @param {Object} [o] {prices, from, to (the calendar's first and last day)}. */
  constructor({prices = PRICES, from = '2026-09-01', to = '2027-02-26'} = {}) {
    super({prices: {...prices}});
    this.calendarRows = rowsFor(from, to);
    this.halted = new Map(); // symbol -> when its last trade was
    this.frozen = new Set(); // symbols that are quoted but whose orders do not fill
    this.counts = {};
    this.stamps = []; // [when, name] of every request
    this.skewMs = 0; // how far Alpaca's clock is ahead of the Mac's
    this.tradeAgeMs = 60e3;
    this.latency = () => 0; // (name) => how long a request takes; the test's clock moves by it (setTime)
    this.setTime = () => {};
    this.fault = () => {}; // (name, args, nth) => throws, or returns 'lost' for a submit whose answer gets lost
    this.fillFraction = 1; // how much of what is left of an order fills per step
    for(const name of API) {
      const inner = this[name].bind(this);
      this[name] = async (...args) => {
        this.counts[name] = (this.counts[name] || 0) + 1;
        const startedMs = Date.now();
        this.stamps.push([startedMs, name]);
        const ms = this.latency(name);
        if(ms > 0) {
          // Requests made together end together.
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
          this.setTime(Math.max(Date.now(), startedMs + ms));
        }
        const verdict = await this.fault(name, args, this.counts[name]);
        const out = await inner(...args);
        if(verdict === 'lost') {
          throw new TypeError('fetch failed');
        }
        return out;
      };
    }
  }

  /** @returns {number} requests since the last call */
  takeCount() {
    const n = Object.values(this.counts).reduce((a, b) => a + b, 0);
    this.counts = {};
    return n;
  }

  /** @returns {Date} Alpaca's time */
  get time() {
    return new Date(Date.now() + this.skewMs);
  }

  /**
   * @description The most HTTP requests in any 60 seconds: a cancel is two (and its polls).
   * @returns {number} requests
   */
  worstMinute() {
    const weight = name => (name === 'cancelOrder' ? 2 : 1);
    const within = from => this.stamps.filter(([ms]) => ms >= from && ms < from + 60e3);
    return Math.max(0, ...this.stamps.map(([ms]) => within(ms).reduce((n, [, name]) => n + weight(name), 0)));
  }

  /** @inheritdoc */
  place(o) {
    return super.place({at: this.time, ...o});
  }

  /** @inheritdoc */
  fill(order, o = {}) {
    return super.fill(order, {at: this.time, ...o});
  }

  /** @returns {boolean} whether the market is open now */
  get isOpen() {
    const now = this.time;
    const day = etDate(now);
    const [open, close] = [openOf(day, this.calendarRows), closeOf(day, this.calendarRows)];
    return !!open && now >= open && now < close;
  }

  /** @inheritdoc */
  async getClock() {
    const now = this.time;
    const days = tradingDays(this.calendarRows).filter(d => d >= etDate(now));
    const next = of => days.map(d => of(d, this.calendarRows)).find(d => d > now);
    const [open, close] = [next(openOf), next(closeOf)];
    const [next_open, next_close] = [open.toISOString(), close.toISOString()];
    return {is_open: this.isOpen, timestamp: now.toISOString(), next_open, next_close};
  }

  /** @inheritdoc */
  async getCalendar(start, end) {
    return this.calendarRows.filter(r => r.date >= start && r.date <= end).map(r => ({...r}));
  }

  /** @inheritdoc */
  async getSnapshots(symbols) {
    const out = await super.getSnapshots(symbols);
    Object.values(out).forEach((row) => {
      // The fixture's last trade is a minute old.
      const t = Date.parse(row.latestTrade.t) + 60e3 - this.tradeAgeMs;
      row.latestTrade.t = new Date(t + this.skewMs).toISOString();
    });
    for(const [symbol, at] of this.halted) {
      if(out[symbol]) {
        out[symbol].latestTrade.t = at;
      }
    }
    for(const [symbol, row] of Object.entries(out)) {
      const previous = this.previous && this.previous[symbol];
      row.prevDailyBar = {c: previous || row.latestTrade.p};
    }
    return out;
  }

  /** @inheritdoc */
  async getDailyBars(symbols) {
    this.state.lastDailyBar = etDate();
    return super.getDailyBars(symbols);
  }

  /** @inheritdoc */
  async getNews(symbols) {
    const created_at = new Date(Date.now() - MINUTE).toISOString();
    this.newsAsked = symbols;
    return {news: [{id: 7, headline: 'h', summary: 's', created_at, symbols, source: 'x'}]};
  }

  /** @inheritdoc */
  async submitOrder(a) {
    if(this.state.orders.some(o => o.client_order_id === a.clientOrderId)) {
      throw new BrokerError('client_order_id must be unique', 422, null);
    }
    if(a.side === 'sell') {
      const held = (await Exchange.prototype.getPositions.call(this)).find(p => p.symbol === a.symbol);
      if(!held || parseQty(held.qty_available) < parseQty(String(a.qty))) {
        throw new BrokerError('insufficient qty available for order', 403, null);
      }
      if(this.open.some(o => o.symbol === a.symbol && o.side === 'buy')) {
        throw new BrokerError('potential wash trade detected', 403, null);
      }
    }
    return super.submitOrder(a);
  }

  /** @description What the market does with the open orders at the prices of now. */
  step() {
    const day = etDate(this.time);
    const close = closeOf(day, this.calendarRows);
    for(const o of this.open) {
      const placedOn = etDate(new Date(o.submitted_at));
      const isOver = placedOn < day || (close && placedOn === day && this.time >= close);
      const price = this.state.prices[o.symbol];
      const isMarketable = o.side === 'buy' ? price <= Number(o.limit_price) : price >= Number(o.limit_price);
      if(isOver) {
        o.status = 'expired';
      } else if(this.isOpen && isMarketable && !this.halted.has(o.symbol) && !this.frozen.has(o.symbol)
        && o.status !== 'pending_cancel') {
        const left = Number(o.qty) - Number(o.filled_qty);
        const qty = this.fillFraction >= 1 ? undefined : (left * this.fillFraction).toFixed(9);
        this.fill(o, {qty, price});
      }
    }
  }
}

// What of a market outlives a process.
const KEPT = ['serials', 'extra', 'calendarRows'];

/**
 * @description A market as text.
 * @param {DayMarket} ex Market.
 * @returns {string} JSON
 */
const marketText = ex => JSON.stringify({
  state: ex.state,
  halted: [...ex.halted],
  frozen: [...ex.frozen],
  hidden: [...ex.hidden],
  ...Object.fromEntries(KEPT.map(k => [k, ex[k]])),
});

/**
 * @description Makes a market what a text says.
 * @param {DayMarket} ex Market.
 * @param {string} text From marketText.
 * @returns {DayMarket} the market
 */
function loadMarket(ex, text) {
  const {halted, frozen, hidden, ...rest} = JSON.parse(text);
  return Object.assign(ex, rest, {halted: new Map(halted), frozen: new Set(frozen), hidden: new Set(hidden)});
}

/**
 * @description Dependencies that need no test around them (a planning process of its own has none).
 * @returns {Object} deps, without broker and engine
 */
const CHILD_DEPS = () => ({
  anthropicKey: 'sk-test-not-a-real-key',
  dataSourceConfig: {secUserAgent: null, fredApiKey: null},
  limits: {limits: makeDayLimits(), sha256: 'limits-sha'},
  sources: {domains: ['sec.gov', 'reuters.com'], sha256: 'sources-sha'},
  config: CONFIG,
  notify: () => ({sent: true}),
  killSwitchPath: [path.join(tmp(), 'KILL_SWITCH'), path.join(tmp(), 'KILL_SWITCH_day')],
  accountLock: {waitMs: 0},
  otherStateDir: null,
});

/**
 * @description The day agent on a market, with everything injected.
 * @param {DayMarket} ex Market.
 * @param {Object} o {t (test context: its mocked clock), swingDir, ...dependency overrides}.
 * @returns {Object} {dirs, deps, notes, spawned, run, plan, events, at, plans}
 */
function dayOn(ex, {t, swingDir = null, dirs = {stateDir: tmp(), logDir: tmp()}, ...over}) {
  const notes = [];
  const spawned = [];
  const contexts = [];
  const setTime = ms => t.mock.timers.setTime(ms);
  ex.setTime = setTime;
  const engine = {
    kind: 'claude',
    planDay: async (context) => {
      contexts.push(context);
      const actions = typeof self.answer === 'function' ? await self.answer(context) : self.answer; // eslint-disable-line no-use-before-define
      const output = {market_view: 'm', actions, research_next: [], notes_for_next_review: ''};
      return {output, retrievedUrls: [], meta: {model: 'claude-opus-5-5', costUsd: 0.2}};
    },
  };
  const deps = {
    ...CHILD_DEPS(),
    broker: ex,
    engine,
    notify: (message, opts) => {
      notes.push({message, ...opts});
    },
    otherStateDir: swingDir,
    echo: false,
    sleep: async (ms) => {
      setTime(Date.now() + ms);
      ex.step();
    },
    spawn: (...args) => {
      const once = (event, fn) => event === 'spawn' && setImmediate(fn);
      const child = {pid: 1, on: once, once, removeListener: () => {}, unref: () => args.push('unref')};
      spawned.push(args);
      return child;
    },
    ...over,
  };
  const self = {
    ex,
    dirs,
    deps,
    notes,
    spawned,
    contexts,
    answer: [],
    run: (opts = {}) => runDay({dirs, deps, ...opts}),
    session: (opts = {}) => runDayPlanning({dirs, deps, ...opts}),
    events: (name) => {
      const days = fs.existsSync(dirs.logDir) ? fs.readdirSync(dirs.logDir).filter(f => f.endsWith('.jsonl')).sort() : [];
      const all = days.flatMap(f => readJournal(path.basename(f, '.jsonl'), dirs.logDir));
      return all.filter(e => !name || e.event === name);
    },
    state: name => JSON.parse(fs.readFileSync(path.join(dirs.stateDir, name), 'utf8')),
    plan: () => self.state('plan.json'),
    sent: () => ex.submitted.filter(o => o.clientOrderId.startsWith('day-')).map(o => [o.symbol, o.side, o.kind]),
    open: () => ex.open.filter(o => o.client_order_id.startsWith('day-')),
    /**
     * @description Moves the clock to a New York time and lets the market act.
     * @param {string} day Date.
     * @param {string} time HH:MM.
     */
    at: (day, time) => {
      setTime(et(day, time));
      ex.step();
    },
    /**
     * @description A run at a New York time.
     * @param {string} day Date.
     * @param {string} time HH:MM.
     * @returns {Promise<Object>} summary
     */
    runAt: async (day, time) => {
      self.at(day, time);
      const out = await self.run();
      ex.step();
      return out;
    },
    /**
     * @description A planning session at a New York time that answers with these actions.
     * @param {string} day Date.
     * @param {string} time HH:MM.
     * @param {Object[]} actions Claude's.
     * @returns {Promise<Object>} result
     */
    sessionAt: async (day, time, actions) => {
      self.at(day, time);
      self.answer = actions;
      const out = await self.session();
      ex.step();
      return out;
    },
    /**
     * @description What the daily report does after the close: the sleeve's close.
     * @param {string} day Date.
     */
    endDay: (day) => {
      setTime(et(day, '17:00'));
      ex.step();
      const last = self.events('account_snapshot').pop();
      if(last && last.sleeve.known) {
        writeSleeveClose(dirs.stateDir, {date: day, equityUsd: last.sleeve.equityUsd});
      }
      ex.previous = {...ex.state.prices};
    },
  };
  return self;
}

/**
 * @description Claude buying a symbol at about its price.
 * @param {DayMarket} ex Market.
 * @param {string} symbol Symbol.
 * @param {Object} [o] {horizon, usd, stop, target (both as a share of the price), ...action fields}.
 * @returns {Object} action
 */
function buyOf(ex, symbol, {horizon = 'same_day', usd = 80, stop = 0.97, target = 1.05, ...over} = {}) {
  const price = ex.state.prices[symbol];
  const round = x => Number(x.toFixed(2));
  return {
    symbol,
    action: 'buy',
    target_usd: usd,
    entry: {limit_price_max: round(price * 1.004), valid_until: '2020-01-01'},
    exit_plan: {stop_price: round(price * stop), target_price: round(price * target), review_by: etDate()},
    thesis: 'news',
    confidence: 0.9,
    sources: [{type: 'id', value: 'news:7'}],
    horizon,
    ...over,
  };
}

/**
 * @description The times of a day's runs, every 5 minutes from 9:30 to its close.
 * @param {DayMarket} ex Market.
 * @param {string} day Date.
 * @returns {string[]} HH:MM
 */
function runTimes(ex, day) {
  const close = closeOf(day, ex.calendarRows);
  const out = [];
  for(let ms = et(day, '09:30'); close && ms < close.getTime(); ms += 5 * MINUTE) {
    out.push(new Date(ms - (5 * 3600e3)).toISOString().slice(11, 16));
  }
  return out;
}

module.exports = {API, CHILD_DEPS, DayMarket, PRICES, buyOf, dayOn, et, loadMarket, marketText, runTimes};
