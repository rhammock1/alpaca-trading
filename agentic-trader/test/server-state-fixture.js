/*
 * Fake trader state and a fake GET-only Alpaca client for the app-server state endpoints. Everything is invented
 * sample data (shaped like the mockup); nothing comes from the real state/, logs/ or Alpaca. Used by
 * test/server-state.test.js and by test/record-server-fixtures.js, which records server/fixtures/*.json.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {createLedger} = require('../src/lots');

const NOW = new Date('2026-12-02T15:47:00.000Z'); // Wednesday 10:47 ET
const REVIEW_ID = 'rv20261129230400a1b2';
const CHECKIN_ID = 'ci20261202151500c3d4';
const MONITOR_RUN = 'mon20261202154500';
const MONDAY_RUN = 'mon20261130144500';

const POSITIONS = [
  {symbol: 'SPY', qty: 0.36, avg: 599.5, price: 606.7, lastday: 604.1, name: 'SPDR S&P 500 ETF Trust'},
  {symbol: 'NVDA', qty: 1.09, avg: 182.4, price: 194.8, lastday: 191.2, name: 'NVIDIA Corporation Common Stock'},
  {symbol: 'COST', qty: 0.195, avg: 931.2, price: 933.9, lastday: 935, name: 'Costco Wholesale Corporation Common Stock'},
  {symbol: 'MSFT', qty: 0.4012, avg: 420.05, price: 438.2, lastday: 433, name: 'Microsoft Corporation Common Stock'},
  {symbol: 'XLE', qty: 1.4703, avg: 93.13, price: 89.1, lastday: 90.2, name: 'Energy Select Sector SPDR Fund'},
];

const cents = v => Math.round(v * 100) / 100;

const ACCOUNT_EQUITY = 418342.55;
const SLEEVE_CASH = 1000 - 9.84 - POSITIONS.reduce((a, p) => a + (p.qty * p.avg), 0);
const SLEEVE_EQUITY = cents(SLEEVE_CASH + POSITIONS.reduce((a, p) => a + (p.qty * p.price), 0));
const FINAL_GAIN = cents(SLEEVE_EQUITY - 1000);
const DAY_CHANGE = 6.4;

/**
 * @description Alpaca-shaped position (string numbers) from a sample row.
 * @param {Object} p Sample row.
 * @returns {Object} position
 */
function alpacaPosition(p) {
  const mv = p.qty * p.price;
  const cost = p.qty * p.avg;
  return {
    asset_id: `asset-${p.symbol}`,
    symbol: p.symbol,
    exchange: 'ARCA',
    asset_class: 'us_equity',
    qty: String(p.qty),
    qty_available: String(p.qty),
    side: 'long',
    avg_entry_price: String(p.avg),
    market_value: cents(mv).toFixed(2),
    cost_basis: cents(cost).toFixed(2),
    unrealized_pl: cents(mv - cost).toFixed(2),
    unrealized_plpc: ((mv - cost) / cost).toFixed(6),
    unrealized_intraday_pl: cents(p.qty * (p.price - p.lastday)).toFixed(2),
    unrealized_intraday_plpc: ((p.price - p.lastday) / p.lastday).toFixed(6),
    current_price: String(p.price),
    lastday_price: String(p.lastday),
    change_today: ((p.price - p.lastday) / p.lastday).toFixed(6),
  };
}

/**
 * @description Trading days (Mon-Fri, skipping Thanksgiving 2026-11-26) from `from` to `to` inclusive.
 * @param {string} from YYYY-MM-DD
 * @param {string} to YYYY-MM-DD
 * @returns {string[]} dates
 */
function tradingDays(from, to) {
  const out = [];
  for(let t = Date.parse(`${from}T12:00:00Z`); t <= Date.parse(`${to}T12:00:00Z`); t += 864e5) {
    const d = new Date(t);
    const day = d.toISOString().slice(0, 10);
    if(d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && day !== '2026-11-26') {
      out.push(day);
    }
  }
  return out;
}

/**
 * @description The sleeve's gain at the close of a sample trading day.
 * @param {string[]} days Trading days from the start of the sample.
 * @param {number} i Index of the day.
 * @returns {number} dollars since 2026-11-02
 */
function gainOn(days, i) {
  const anchor = days.indexOf('2026-11-02');
  const frac = (i - anchor) / (days.length - 1 - anchor);
  return cents((FINAL_GAIN * frac) + (Math.sin(i) * 4 * (1 - frac)));
}

/**
 * @description Unix seconds of 00:00 New York time (EST in this window) on a date, as Alpaca stamps daily points.
 * @param {string} day YYYY-MM-DD
 * @returns {number} seconds
 */
const etMidnightSeconds = day => Date.parse(`${day}T05:00:00Z`) / 1000;

/**
 * @description Sample MSFT bars for a getBars request: 5Min and 30Min bars in regular hours (EST, 14:30-21:00Z)
 *   up to NOW, 1Day bars at ET midnight, all inside [start, end].
 * @param {{timeframe: string, start: string, end: string}} opts
 * @returns {Object[]} Alpaca-shaped bars
 */
function msftBars({timeframe, start, end}) {
  const from = Date.parse(start);
  const to = Math.min(Date.parse(end), NOW.getTime());
  const days = tradingDays(new Date(from).toISOString().slice(0, 10), new Date(to).toISOString().slice(0, 10));
  const price = i => cents(433 + (Math.sin(i / 3) * 2) + (i * 0.05));
  const bar = (t, i) => {
    const c = price(i);
    return {t, o: cents(c - 0.4), h: cents(c + 0.9), l: cents(c - 1.1), c, v: 1000 + ((i * 37) % 500), n: 50, vw: c};
  };
  if(timeframe === '1Day') {
    return days.map((d, i) => bar(`${d}T05:00:00Z`, i)).filter(b => Date.parse(b.t) >= from && Date.parse(b.t) <= to);
  }
  const stepMin = timeframe === '5Min' ? 5 : 30;
  const out = [];
  let i = 0;
  for(const d of days) {
    for(let m = (14 * 60) + 30; m < 21 * 60; m += stepMin) {
      const t = Date.parse(`${d}T00:00:00Z`) + (m * 60e3);
      if(t >= from && t + (stepMin * 60e3) <= to) {
        out.push(bar(new Date(t).toISOString().replace('.000Z', 'Z'), i));
      }
      i++;
    }
  }
  return out;
}

/**
 * @description A fake read-only Alpaca client with the same method names as server/alpaca-read.js.
 * @param {Object} [opts]
 * @param {Object} [opts.planted] Extra text planted into upstream strings (redaction tests).
 * @returns {{client: Object, calls: Object[]}}
 */
function fakeAlpaca({planted = ''} = {}) {
  const calls = [];
  const positions = POSITIONS.map(alpacaPosition);
  const days = tradingDays('2026-10-26', '2026-12-02');
  // The account's own history: it has nothing to do with the sleeve's.
  const equity = days.map((d, i) => cents(ACCOUNT_EQUITY - ((days.length - 1 - i) * 350) - (Math.cos(i) * 900)));
  const spyDays = tradingDays('2026-11-02', '2026-12-02');
  const spyBars = spyDays.map((d, i) => ({
    t: `${d}T05:00:00Z`,
    o: 580,
    h: 610,
    l: 575,
    c: cents(580 + ((606.7 - 580) * (i / (spyDays.length - 1))) + (i === spyDays.length - 1 ? 0 : Math.sin(i) * 2)),
    v: 1000,
  }));
  const names = Object.fromEntries(POSITIONS.map(p => [p.symbol, p.name]));
  names.JPM = 'JP Morgan Chase & Co. Common Stock';
  const record = (method, args) => calls.push({method, args});
  const client = Object.freeze({
    getAccount: async () => {
      record('getAccount');
      return {id: 'acct-fake', status: 'ACTIVE', equity: String(ACCOUNT_EQUITY), last_equity: '418336.15', cash: '417422.89'};
    },
    getPositions: async () => {
      record('getPositions');
      return positions.map(p => ({...p}));
    },
    getOpenOrders: async () => {
      record('getOpenOrders');
      return [];
    },
    getPortfolioHistory: async (params) => {
      record('getPortfolioHistory', params);
      const start = String(params.start || '').slice(0, 10);
      const keep = days.map((d, i) => ({d, i})).filter(x => x.d >= start);
      return {
        timestamp: keep.map(x => etMidnightSeconds(x.d)),
        equity: keep.map(x => equity[x.i]),
        profit_loss: keep.map(() => 0),
        profit_loss_pct: keep.map(() => 0),
        base_value: 418000,
        timeframe: '1D',
      };
    },
    getActivities: async (params) => {
      record('getActivities', params);
      return [];
    },
    getBars: async (symbols, opts) => {
      record('getBars', {symbols, ...opts});
      const start = String(opts.start || '').slice(0, 10);
      if(symbols.includes('MSFT')) {
        return {MSFT: msftBars(opts)};
      }
      return symbols.includes('SPY') ? {SPY: spyBars.filter(b => b.t.slice(0, 10) >= start)} : {};
    },
    getLatestTrades: async (symbols) => {
      record('getLatestTrades', symbols);
      const px = {SPY: 606.7, JPM: 247.1, ...Object.fromEntries(POSITIONS.map(p => [p.symbol, p.price]))};
      const trades = {};
      for(const s of symbols) {
        if(px[s]) {
          trades[s] = {t: '2026-12-02T15:46:58Z', p: px[s], s: 10, x: 'V'};
        }
      }
      return {trades};
    },
    getSnapshots: async (symbols, opts) => {
      record('getSnapshots', {symbols, ...opts});
      const out = {};
      for(const p of POSITIONS.filter(x => symbols.includes(x.symbol))) {
        out[p.symbol] = {
          latestTrade: {t: '2026-12-02T15:46:58Z', p: p.price, s: 10, x: 'V'},
          dailyBar: {t: '2026-12-02T05:00:00Z', o: p.lastday, h: p.price, l: p.lastday, c: p.price, v: 1000},
          prevDailyBar: {t: '2026-12-01T05:00:00Z', o: p.lastday, h: p.lastday, l: p.lastday, c: p.lastday, v: 1000},
        };
      }
      return out;
    },
    getAsset: async (symbol) => {
      record('getAsset', symbol);
      if(!names[symbol]) {
        const err = new Error('not found');
        err.upstreamStatus = 404;
        throw err;
      }
      return {symbol, name: names[symbol], status: 'active', tradable: true};
    },
    getNews: async (params) => {
      record('getNews', params);
      return {
        news: [
          {
            id: 41234567,
            headline: `Microsoft signs multi-year cloud deal${planted}`,
            created_at: '2026-11-27T13:00:00Z',
            symbols: ['MSFT'],
            source: 'benzinga',
            url: 'https://example.invalid/n/41234567',
          },
          {id: 41230000, headline: 'Unrelated item', created_at: '2026-11-26T13:00:00Z', symbols: ['MSFT']},
        ],
      };
    },
  });
  return {client, calls};
}

/**
 * @description One sample plan entry.
 * @param {Object} e Fields.
 * @returns {Object} entry
 */
function entry(e) {
  return {
    targetUsd: null,
    entry: null,
    exitPlan: null,
    createdAt: '2026-11-29T23:04:00.000Z',
    origin: 'review',
    status: 'active',
    ...e,
  };
}

/**
 * @description The sample plan (state/plan.json).
 * @returns {Object} plan
 */
function samplePlan() {
  const exit = (stopPrice, targetPrice, reviewBy) => ({stopPrice, targetPrice, reviewBy});
  return {
    version: 1,
    reviewId: REVIEW_ID,
    createdAt: '2026-11-29T23:04:00.000Z',
    marketView: 'Breadth improved as rate-cut odds rose after a cooler CPI print. Energy is weak with crude near its '
      + '6-month low. Favor quality large caps and avoid adding cyclicals until the next jobs report.',
    notes: 'Watch the jobs report before adding cyclicals.',
    researchNext: ['LLY', 'UNH', 'AVGO'],
    entries: [
      entry({
        id: `${REVIEW_ID}-1`,
        symbol: 'COST',
        action: 'buy',
        targetUsd: 180,
        status: 'filled',
        entry: {limitPriceMax: 932, validUntil: '2026-12-05'},
        exitPlan: exit(868, 1040, '2026-12-18'),
        thesis: 'Membership-fee growth plus November comps (8-K).',
        confidence: 0.72,
        sources: [{type: 'id', value: 'edgar:0000909832-26-000101'}],
      }),
      entry({
        id: `${REVIEW_ID}-2`,
        symbol: 'JPM',
        action: 'buy',
        targetUsd: 232,
        entry: {limitPriceMax: 245, validUntil: '2026-12-05'},
        exitPlan: exit(228, 270, '2026-12-31'),
        thesis: 'Net interest income guide raised.',
        confidence: 0.64,
        sources: [{type: 'url', value: 'https://www.reuters.com/business/finance/jpmorgan-raises-nii-guidance'}],
      }),
      entry({
        id: `${REVIEW_ID}-3`,
        symbol: 'XLE',
        action: 'trim',
        targetUsd: 90,
        exitPlan: exit(86.1, 104, '2026-12-11'),
        thesis: 'Crude weakness; lower exposure and keep the stop at $86.10.',
        confidence: 0.6,
        sources: [{type: 'id', value: 'fred:DCOILWTICO@2026-11-27'}],
      }),
      entry({
        id: `${REVIEW_ID}-4`,
        symbol: 'MSFT',
        action: 'hold',
        exitPlan: exit(396, 482, '2026-12-12'),
        thesis: 'Azure growth re-accelerated in the latest 10-Q, and gross margin held at 69% while capex rose. '
          + 'Price reclaimed its 50-day average on rising volume. Risk: AI capex guidance in the next 8-K.',
        confidence: 0.78,
        sources: [
          {type: 'id', value: 'edgar:0000950170-26-104512'},
          {type: 'url', value: 'https://www.reuters.com/technology/microsoft-cloud-revenue-beats-2026-10-29'},
          {type: 'id', value: 'edgar:facts:MSFT@2026-11-29'},
          {type: 'id', value: 'edgar:form4:MSFT@2026-11-29'},
          {type: 'id', value: 'fred:DGS10@2026-11-27'},
          {type: 'id', value: 'news:41234567'},
        ],
      }),
      entry({
        id: `${REVIEW_ID}-5`,
        symbol: 'SPY',
        action: 'hold',
        exitPlan: exit(588, 655, '2026-12-20'),
        thesis: 'Core market exposure.',
        confidence: 0.7,
        sources: [{type: 'id', value: 'fred:DGS10@2026-11-27'}],
      }),
      entry({
        id: `${CHECKIN_ID}-1`,
        symbol: 'NVDA',
        action: 'hold',
        exitPlan: exit(168, 215, '2026-12-16'),
        thesis: 'New 8-K (results of operations) confirms data-center demand; raise the stop.',
        confidence: 0.7,
        sources: [{type: 'id', value: 'edgar:0001045810-26-000201'}],
        origin: 'checkin',
        createdAt: '2026-12-02T15:15:00.000Z',
      }),
      entry({
        id: `${REVIEW_ID}-6`,
        symbol: 'AAPL',
        action: 'buy',
        targetUsd: 150,
        status: 'expired',
        entry: {limitPriceMax: 225, validUntil: '2026-12-01'},
        exitPlan: exit(205, 250, '2026-12-31'),
        thesis: 'Old idea.',
        confidence: 0.61,
        sources: [{type: 'id', value: 'news:41230000'}],
      }),
    ],
  };
}

/**
 * @description One journal line.
 * @param {string} ts ISO time.
 * @param {string} cycleId Cycle id.
 * @param {string} event Event name.
 * @param {Object} [data] Fields.
 * @returns {string} JSONL line
 */
const line = (ts, cycleId, event, data = {}) => `${JSON.stringify({ts, cycleId, event, ...data})}\n`;

/**
 * @description Sample journal files by ET date.
 * @param {string} planted Text planted into a journal string (redaction tests).
 * @returns {Object<string, string>} day -> JSONL text
 */
function sampleJournal(planted) {
  const rejectedAmd = {
    symbol: 'AMD',
    action: 'buy',
    target_usd: 150,
    confidence: 0.55,
    thesis: 'Momentum',
    entry: {limit_price_max: 160, valid_until: '2026-12-04'},
    exit_plan: null,
    sources: [{type: 'url', value: 'https://not-approved.example/amd'}],
  };
  return {
    '2026-11-29': [
      line('2026-11-29T23:00:00.000Z', REVIEW_ID, 'review_start', {mode: 'paper', offline: false, useLlm: true}),
      line('2026-11-29T23:03:00.000Z', REVIEW_ID, 'llm_decision', {engine: 'anthropic', meta: {costUsd: 1.12}}),
      line('2026-11-29T23:04:00.000Z', REVIEW_ID, 'plan_accepted', {entry: {id: `${REVIEW_ID}-1`, symbol: 'COST'}}),
      line('2026-11-29T23:04:00.000Z', REVIEW_ID, 'plan_rejected', {
        action: rejectedAmd,
        reasons: ['confidence 0.55 below minimum 0.6', 'url https://not-approved.example/amd is not on the approved source list'],
      }),
      line('2026-11-29T23:04:00.000Z', REVIEW_ID, 'plan_rejected', {action: null, reasons: ['malformed action']}),
      line('2026-11-29T23:04:01.000Z', REVIEW_ID, 'plan_saved', {entries: 6}),
      line('2026-11-29T23:04:02.000Z', REVIEW_ID, 'review_end', {
        reviewId: REVIEW_ID,
        mode: 'paper',
        accepted: 5,
        rejected: 2,
        costUsd: 1.12,
        planStatus: 'saved (6 entries)',
      }),
    ].join(''),
    '2026-11-03': [
      line('2026-11-03T14:45:06.000Z', 'mon20261103144500', 'order_submitted', {
        orderId: 'o-msft',
        clientOrderId: 'swg-mon20261103144500-entry-1',
        symbol: 'MSFT',
        side: 'buy',
        qty: '0.4012',
        limitPrice: '421.00',
        type: 'limit',
        status: 'accepted',
      }),
      line('2026-11-03T14:45:40.000Z', 'mon20261103144500', 'fill', {
        orderId: 'o-msft',
        clientOrderId:
        'swg-mon20261103144500-entry-1',
        symbol: 'MSFT',
        side: 'buy',
        filledQty: '0.4012',
        filledAvgPrice: '420.05',
        status: 'filled',
        filledAt: '2026-11-03T14:45:39Z',
      }),
    ].join(''),
    '2026-11-30': [
      line('2026-11-30T14:45:00.000Z', MONDAY_RUN, 'monitor_start', {mode: 'paper'}),
      line('2026-11-30T14:45:05.000Z', MONDAY_RUN, 'plan_event', {
        type: 'entry_not_reached',
        symbol: 'JPM',
        detail: {ref: 246.5, limitPriceMax: 245},
      }),
      line('2026-11-30T14:45:06.000Z', MONDAY_RUN, 'order_submitted', {
        orderId: 'o-nvda',
        clientOrderId:
        'swg-mon20261130144500-entry-1',
        symbol: 'NVDA',
        side: 'buy',
        qty: '1.09',
        limitPrice: '182.60',
        type: 'limit',
        status: 'accepted',
      }),
      line('2026-11-30T14:45:30.000Z', MONDAY_RUN, 'fill', {
        orderId: 'o-nvda',
        clientOrderId:
        'swg-mon20261130144500-entry-1',
        symbol: 'NVDA',
        side: 'buy',
        filledQty: '1.09',
        filledAvgPrice: '182.40',
        status: 'filled',
        filledAt: '2026-11-30T14:45:29Z',
      }),
      line('2026-11-30T15:00:05.000Z', MONDAY_RUN, 'plan_event', {
        type: 'entry_not_reached',
        symbol: 'JPM',
        detail: {ref: 247.1, limitPriceMax: 245},
      }),
      line('2026-11-30T15:00:10.000Z', MONDAY_RUN, 'monitor_end', {
        runId: MONDAY_RUN,
        mode: 'paper',
        submitted: 1,
        approved: 1,
        rejected: 0,
        checkIns: 0,
        errors: [],
      }),
    ].join(''),
    '2026-12-02': [
      line('2026-12-02T14:46:00.000Z', MONITOR_RUN, 'gate_rejected', {
        intent: {symbol: 'AMD', side: 'buy', kind: 'entry'},
        reasons: [`confidence 0.55 below minimum 0.6${planted}`],
      }),
      line('2026-12-02T14:46:01.000Z', MONITOR_RUN, 'gate_approved', {order: {symbol: 'COST', side: 'buy'}}),
      line('2026-12-02T14:46:02.000Z', MONITOR_RUN, 'order_submitted', {
        orderId: 'o-cost',
        clientOrderId:
        'swg-mon20261202144600-entry-1',
        symbol: 'COST',
        side: 'buy',
        qty: '0.195',
        limitPrice: '932.00',
        type: 'limit',
        status: 'accepted',
      }),
      line('2026-12-02T14:46:40.000Z', MONITOR_RUN, 'fill', {
        orderId: 'o-cost',
        clientOrderId:
        'swg-mon20261202144600-entry-1',
        symbol: 'COST',
        side: 'buy',
        filledQty: '0.195',
        filledAvgPrice: '931.20',
        status: 'filled',
        filledAt: '2026-12-02T14:46:39Z',
      }),
      line('2026-12-02T15:15:00.000Z', MONITOR_RUN, 'trigger', {
        type: 'new_filing',
        symbols: ['NVDA'],
        detail: {filings: [{id: 'edgar:0001045810-26-000201', form: '8-K', filedAt: '2026-12-02'}]},
      }),
      line('2026-12-02T15:15:20.000Z', MONITOR_RUN, 'llm_decision', {
        kind: 'check_in',
        engine: 'anthropic',
        reviewId: CHECKIN_ID,
        meta: {costUsd: 0.21, webSearchRequests: 1},
      }),
      line('2026-12-02T15:15:21.000Z', MONITOR_RUN, 'plan_accepted', {
        origin: 'checkin',
        entry: {
          id: `${CHECKIN_ID}-1`,
          symbol: 'NVDA',
          action: 'hold',
          exitPlan: {stopPrice: 168, targetPrice: 215, reviewBy: '2026-12-16'},
        },
      }),
      line('2026-12-02T15:15:22.000Z', MONITOR_RUN, 'plan_merged', {entries: 1, reviewId: CHECKIN_ID}),
      line('2026-12-02T15:46:00.000Z', MONITOR_RUN, 'fill', {
        orderId: 'o-xle',
        clientOrderId:
        'swg-mon20261202154500-stop-1',
        symbol: 'XLE',
        side: 'sell',
        filledQty: '1.4',
        filledAvgPrice: '86.10',
        status: 'filled',
        filledAt: '2026-12-02T15:45:59Z',
      }),
      line('2026-12-02T15:46:01.000Z', MONITOR_RUN, 'realized_pnl', {
        symbol: 'XLE',
        qty: 1.4,
        pnlUsd: -9.84,
        pnlPct: -7.0,
        avgCost: 93.13,
        price: 86.1,
        kind: 'stop',
        orderId: 'o-xle',
      }),
      line('2026-12-02T15:46:01.000Z', MONITOR_RUN, 'realized_loss', {
        symbol: 'XLE',
        qty: 1.4,
        pnlUsd: -9.84,
        pnlPct: -7.0,
        avgCost: 93.13,
        price: 86.1,
        kind: 'stop',
        orderId: 'o-xle',
      }),
      line('2026-12-02T15:46:40.000Z', MONITOR_RUN, 'monitor_end', {
        runId: MONITOR_RUN,
        mode: 'paper',
        submitted: 1,
        approved: 1,
        rejected: 1,
        checkIns: 1,
        errors: [],
      }),
      line('2026-12-02T15:46:41.000Z', MONITOR_RUN, 'attribution', {
        agents: {swing: {newFills: 1, symbols: 5, openOrders: 0}, day: {state: 'none', newFills: 0, symbols: 0, openOrders: 0}},
        heldBack: 0,
        lagging: 0,
        disputed: {},
      }),
    ].join(''),
  };
}

/**
 * @description Swing's fill ledger: what its positions and realized P&L came from.
 * @returns {Object[]} ledger lines
 */
function sampleLedger() {
  const fill = (order, symbol, side, qty, price, time) => ({
    v: 1,
    type: 'fill',
    fillId: `f-${order}`,
    orderId: order,
    clientOrderId: `swg-sample-${side === 'buy' ? 'entry' : 'stop'}-1`,
    agent: 'swing',
    symbol,
    side,
    qty,
    price,
    time,
    planEntryId: null,
    kind: side === 'buy' ? 'entry' : 'stop',
  });
  return [
    fill('o-msft', 'MSFT', 'buy', '0.4012', '420.05', '2026-11-03T14:45:39Z'),
    fill('o-spy', 'SPY', 'buy', '0.36', '599.5', '2026-11-04T15:15:10Z'),
    fill('o-xle-buy', 'XLE', 'buy', '2.8703', '93.13', '2026-11-05T15:15:11Z'),
    fill('o-nvda', 'NVDA', 'buy', '1.09', '182.4', '2026-11-30T14:45:29Z'),
    fill('o-cost', 'COST', 'buy', '0.195', '931.2', '2026-12-02T14:46:39Z'),
    fill('o-xle', 'XLE', 'sell', '1.4', '86.1', '2026-12-02T15:45:59Z'),
  ];
}

/**
 * @description Writes the daily reports' JSON files, as report.js does.
 * @param {string} reportsDir Directory.
 */
function writeSampleReports(reportsDir) {
  const days = tradingDays('2026-10-26', '2026-12-02');
  days.forEach((day, i) => {
    if(day >= '2026-11-02' && day < '2026-12-02') {
      const sleeveEquityUsd = cents(1000 + gainOn(days, i));
      fs.writeFileSync(path.join(reportsDir, `${day}.json`), JSON.stringify({day, perf: null, sleeveEquityUsd}));
    }
  });
}

/**
 * @description Writes the sample state into fresh temp dirs.
 * @param {Object} [opts]
 * @param {('ok'|'unknown'|'no-baseline')} [opts.variant]
 * @param {string} [opts.planted] Text planted into journal and upstream strings.
 * @returns {{stateDir: string, logDir: string, reportsDir: string, killSwitchPath: string, root: string}}
 */
function writeSampleState({variant = 'ok', planted = ''} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-srv-state-'));
  const stateDir = path.join(root, 'state');
  const logDir = path.join(root, 'logs');
  const reportsDir = path.join(root, 'reports');
  for(const d of [stateDir, logDir, reportsDir, path.join(stateDir, 'cache')]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const book = Object.fromEntries(POSITIONS.map(p => [p.symbol, {qty: p.qty, avgCost: p.avg}]));
  if(variant === 'unknown') {
    delete book.XLE;
  }
  const write = (name, value) => fs.writeFileSync(path.join(stateDir, name), `${JSON.stringify(value, null, 2)}\n`);
  write('cost-basis.json', {
    book,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: '2026-11-02', startingCapitalUsd: 1000, realizedPnlUsd: -9.84, realizedUnknown: false},
  });
  if(variant !== 'no-baseline') {
    write('baseline.json', {date: '2026-11-02', equity: 1000, spyPrice: 580});
  }
  createLedger(stateDir, sampleLedger());
  write('sleeve-close.json', {date: '2026-12-01', equityUsd: cents(SLEEVE_EQUITY - DAY_CHANGE)});
  write('order-agent.json', {
    lastSyncAt: '2026-12-02T15:46:00.500Z',
    heldBack: [],
    laggingOrders: [],
    dropped: [],
    oldCursor: {fills: null, orders: null},
  });
  writeSampleReports(reportsDir);
  write('plan.json', samplePlan());
  write('anthropic-usage-2026-12.json', {month: '2026-12', totalUsd: 6.2, calls: 9, inputTokens: 1, outputTokens: 1});
  write('loss-sales.json', {XLE: '2027-01-02'});
  write('equity-hwm.json', {hwm: 1012.4});
  write(path.join('cache', 'company_tickers.json'), {
    fetchedAt: NOW.getTime(),
    map: {
      MSFT: '0000789019',
      COST: '0000909832',
      NVDA: '0001045810',
    },
  });
  for(const [day, text] of Object.entries(sampleJournal(planted))) {
    fs.writeFileSync(path.join(logDir, `${day}.jsonl`), text);
  }
  return {root, stateDir, logDir, reportsDir, killSwitchPath: path.join(root, 'KILL_SWITCH')};
}

/**
 * @description Sample agent config (config.json contents). `planted` lands in notify paths.
 * @param {string} [planted]
 * @returns {Object} config
 */
function sampleConfig(planted = '') {
  return {
    llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 50},
    notify: {paths: [`/Users/someone/notify${planted}`]},
    server: {bindAddress: '10.0.0.2', port: 8787},
  };
}

module.exports = {
  NOW,
  REVIEW_ID,
  CHECKIN_ID,
  MONITOR_RUN,
  POSITIONS,
  SLEEVE_EQUITY,
  alpacaPosition,
  fakeAlpaca,
  sampleLedger,
  writeSampleState,
  sampleConfig,
  samplePlan,
};
