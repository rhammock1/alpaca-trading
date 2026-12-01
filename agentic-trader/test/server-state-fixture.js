/*
 * Fake trader state and a fake GET-only Alpaca client for the app-server state endpoints. Everything is invented
 * sample data (shaped like the mockup); nothing comes from the real state/, logs/ or Alpaca. Used by
 * test/server-state.test.js and by test/record-server-fixtures.js, which records server/fixtures/*.json.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {createLedger, formatQty, summarize} = require('../src/lots');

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

// The day agent's sample (see writeDayState): what it holds now, at the same Alpaca prices as swing's shares.
const DAY_POSITIONS = [
  {symbol: 'KO', qty: 0.9, avg: 71.85, price: 72.3, lastday: 71.6, name: 'Coca-Cola Company (The) Common Stock'},
  {symbol: 'NVDA', qty: 0.55, avg: 196.4, price: 194.8, lastday: 191.2, name: 'NVIDIA Corporation Common Stock'},
  {symbol: 'SPY', qty: 0.1, avg: 600, price: 606.7, lastday: 604.1, name: 'SPDR S&P 500 ETF Trust'},
  {symbol: 'XLV', qty: 0.004, avg: 150, price: 150.2, lastday: 149.5, name: 'Health Care Select Sector SPDR Fund'},
];
// The day agent's own open orders: a resting exit of KO and a buy of AMD.
const DAY_OPEN_ORDERS = [
  {
    id: 'od-ko-exit',
    client_order_id: 'day-dr20261202154000-target-1',
    symbol: 'KO',
    side: 'sell',
    qty: '0.9',
    filled_qty: '0',
    limit_price: '73.4',
    status: 'new',
    submitted_at: '2026-12-02T15:40:05Z',
  },
  {
    id: 'od-amd-entry',
    client_order_id: 'day-dr20261202154000-entry-1',
    symbol: 'AMD',
    side: 'buy',
    qty: '0.5',
    filled_qty: '0',
    limit_price: '160',
    status: 'new',
    submitted_at: '2026-12-02T15:40:06Z',
  },
];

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
 * @param {number} [phase] Shifts the wave (0: MSFT's own), so each symbol of a multi-symbol request has its own shape.
 * @returns {Object[]} Alpaca-shaped bars
 */
function msftBars({timeframe, start, end}, phase = 0) {
  const from = Date.parse(start);
  const to = Math.min(Date.parse(end), NOW.getTime());
  const days = tradingDays(new Date(from).toISOString().slice(0, 10), new Date(to).toISOString().slice(0, 10));
  const price = i => cents(433 + (Math.sin((i + phase) / 3) * 2) + (i * 0.05));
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
 * @description Alpaca's positions: swing's sample, and with `day` the day agent's shares too, which Alpaca adds to the same
 *   rows (one price, one quantity for everybody).
 * @param {boolean} day Whether the day agent holds its sample.
 * @returns {Object[]} positions
 */
function samplePositions(day) {
  if(!day) {
    return POSITIONS.map(alpacaPosition);
  }
  const rows = POSITIONS.map((p) => {
    const d = DAY_POSITIONS.find(x => x.symbol === p.symbol);
    const qty = p.qty + (d ? d.qty : 0);
    return d ? {...p, qty: Math.round(qty * 1e6) / 1e6, avg: ((p.qty * p.avg) + (d.qty * d.avg)) / qty} : p;
  });
  const own = DAY_POSITIONS.filter(d => !POSITIONS.some(p => p.symbol === d.symbol));
  return [...rows, ...own].map(alpacaPosition);
}

/**
 * @description A fake read-only Alpaca client with the same method names as server/alpaca-read.js.
 * @param {Object} [opts]
 * @param {Object} [opts.planted] Extra text planted into upstream strings (redaction tests).
 * @param {boolean} [opts.day] The day agent holds and orders its sample too (writeDayState).
 * @returns {{client: Object, calls: Object[]}}
 */
function fakeAlpaca({planted = '', day = false} = {}) {
  const calls = [];
  const positions = samplePositions(day);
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
  const names = Object.fromEntries([...POSITIONS, ...day ? DAY_POSITIONS : []].map(p => [p.symbol, p.name]));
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
      return day ? DAY_OPEN_ORDERS.map(o => ({...o})) : [];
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
    getBars: async (symbols, {onExtraPage: _paging, ...opts}) => {
      record('getBars', {symbols, ...opts});
      const start = String(opts.start || '').slice(0, 10);
      if(symbols.length > 1) {
        // A multi-symbol request (sparklines): MSFT's sample wave, shifted by a phase of the symbol's own (so a mix-up of
        // symbols shows) and scaled so each held symbol's last close is its price.
        const held = [...POSITIONS, ...day ? DAY_POSITIONS : []];
        const out = {};
        for(const sym of symbols) {
          const p = held.find(x => x.symbol === sym);
          const base = msftBars(opts, [...sym].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 19);
          if(p && base.length) {
            const k = p.price / base[base.length - 1].c;
            // A stock down today (XLE, COST) gets the curve mirrored around its price, so it falls instead.
            const scale = v => cents(p.price < p.lastday ? (2 * p.price) - (v * k) : v * k);
            out[sym] = base.map((b) => {
              const [o, h, l, c] = [b.o, b.h, b.l, b.c].map(scale);
              return {...b, o, h: Math.max(o, h, l, c), l: Math.min(o, h, l, c), c, vw: scale(b.vw)};
            });
          }
        }
        return out;
      }
      if(symbols.includes('MSFT')) {
        return {MSFT: msftBars(opts)};
      }
      return symbols.includes('SPY') ? {SPY: spyBars.filter(b => b.t.slice(0, 10) >= start)} : {};
    },
    getLatestTrades: async (symbols) => {
      record('getLatestTrades', symbols);
      const held = [...POSITIONS, ...day ? DAY_POSITIONS : []];
      const px = {SPY: 606.7, JPM: 247.1, ...Object.fromEntries(held.map(p => [p.symbol, p.price]))};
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
      const held = [...POSITIONS, ...day ? DAY_POSITIONS.filter(d => !POSITIONS.some(p => p.symbol === d.symbol)) : []];
      for(const p of held.filter(x => symbols.includes(x.symbol))) {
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

// ---------------------------------------------------------------- the day agent's sample

const DAY_START = '2026-11-25';
const DAY_RUN = 'dr20261202154500';
const DAY_PLANNING = 'dp20261202144500';

/**
 * @description One of the day agent's ledger lines.
 * @param {Object} f {id, symbol, side, qty, price, time, cid (client order id), entry (plan entry id), exitReason}.
 * @returns {Object} ledger line
 */
const dayFill = ({id, symbol, side, qty, price, time, cid, entry: planEntryId = null, exitReason}) => ({
  v: 1,
  type: 'fill',
  fillId: `df-${id}`,
  orderId: `od-${id}`,
  clientOrderId: cid,
  agent: 'day',
  symbol,
  side,
  qty,
  price,
  time,
  planEntryId,
  kind: /-([a-z_]+)-\d+$/.exec(cid)[1],
  ...exitReason ? {exitReason} : {},
});

/**
 * @description The day agent's ledger: earlier trades, today's, an adjustment of the owner's (in no figure), and what it holds.
 * @returns {Object[]} ledger lines
 */
function dayLedger() {
  const adjustment = (id, side, price, time) => ({v: 1, type: 'adjustment', id, agent: 'day', symbol: 'DIS', side, qty: '0.01', price, time, reason: 'owner correction'});
  return [
    dayFill({
      id: 'aapl-b',
      symbol: 'AAPL',
      side: 'buy',
      qty: '0.5',
      price: '230',
      time: '2026-11-25T15:00:00Z',
      cid: 'day-dr20261125150000-entry-1',
      entry: 'dy20261125-0945-1',
    }),
    dayFill({
      id: 'aapl-s',
      symbol: 'AAPL',
      side: 'sell',
      qty: '0.5',
      price: '232',
      time: '2026-11-25T20:30:00Z',
      cid: 'day-dr20261125203000-exit-1',
      exitReason: 'deadline',
    }),
    dayFill({
      id: 'lly-b',
      symbol: 'LLY',
      side: 'buy',
      qty: '0.09',
      price: '870',
      time: '2026-11-27T15:20:00Z',
      cid: 'day-dr20261127152000-entry-1',
      entry: 'dy20261127-1030-1',
    }),
    dayFill({
      id: 'xlv-b',
      symbol: 'XLV',
      side: 'buy',
      qty: '0.004',
      price: '150',
      time: '2026-11-30T15:00:00Z',
      cid: 'day-dr20261130150000-entry-1',
    }),
    adjustment('adj-dis-1', 'buy', '100', '2026-12-01T15:00:00Z'),
    dayFill({
      id: 'msft-b',
      symbol: 'MSFT',
      side: 'buy',
      qty: '0.18',
      price: '430',
      time: '2026-12-02T14:51:00Z',
      cid: 'day-dr20261202145100-entry-1',
      entry: 'dy20261202-0945-1',
    }),
    dayFill({
      id: 'nvda-b',
      symbol: 'NVDA',
      side: 'buy',
      qty: '0.55',
      price: '196.4',
      time: '2026-12-02T14:52:00Z',
      cid: 'day-dr20261202145100-entry-2',
      entry: 'dy20261202-0945-2',
    }),
    dayFill({
      id: 'ko-b',
      symbol: 'KO',
      side: 'buy',
      qty: '0.9',
      price: '71.85',
      time: '2026-12-02T14:53:00Z',
      cid: 'day-dr20261202145100-entry-3',
      entry: 'dy20261202-0945-3',
    }),
    dayFill({
      id: 'spy-b',
      symbol: 'SPY',
      side: 'buy',
      qty: '0.1',
      price: '600',
      time: '2026-12-02T14:55:00Z',
      cid: 'day-dr20261202145100-entry-4',
      entry: 'dy20261202-0945-4',
    }),
    dayFill({
      id: 'xom-b',
      symbol: 'XOM',
      side: 'buy',
      qty: '0.8',
      price: '117',
      time: '2026-12-02T15:02:00Z',
      cid: 'day-dr20261202150000-entry-1',
      entry: 'dy20261202-0945-5',
    }),
    dayFill({
      id: 'lly-s',
      symbol: 'LLY',
      side: 'sell',
      qty: '0.09',
      price: '876.9',
      time: '2026-12-02T15:02:30Z',
      cid: 'day-dr20261202150000-exit-2',
      exitReason: 'plan_exit',
    }),
    adjustment('adj-dis-2', 'sell', '101', '2026-12-02T15:10:00Z'),
    dayFill({
      id: 'xom-s',
      symbol: 'XOM',
      side: 'sell',
      qty: '0.8',
      price: '114.24',
      time: '2026-12-02T15:31:00Z',
      cid: 'day-dr20261202153000-stop-1',
      exitReason: 'stop',
    }),
    dayFill({
      id: 'msft-s',
      symbol: 'MSFT',
      side: 'sell',
      qty: '0.18',
      price: '443.8',
      time: '2026-12-02T15:37:00Z',
      cid: 'day-dr20261202153000-target-1',
      exitReason: 'target',
    }),
  ];
}

/**
 * @description order-plan.json of the day agent: each buy's horizon, stop and target, each sell's reason. XLV has no record.
 * @returns {Object} records by client order id
 */
function dayOrderPlan() {
  const buy = (planEntryId, at, horizon, stop, target) => ({planEntryId, kind: 'entry', at, horizon, stop, target});
  return {
    'day-dr20261125150000-entry-1': buy('dy20261125-0945-1', '2026-11-25T14:59:58Z', 'same_day', 218.5, 240),
    'day-dr20261127152000-entry-1': buy('dy20261127-1030-1', '2026-11-27T15:19:58Z', 'two_day', 850, 900),
    'day-dr20261202145100-entry-1': buy('dy20261202-0945-1', '2026-12-02T14:50:58Z', 'same_day', 425, 443.5),
    'day-dr20261202145100-entry-2': buy('dy20261202-0945-2', '2026-12-02T14:50:58Z', 'same_day', 195, 201),
    'day-dr20261202145100-entry-3': buy('dy20261202-0945-3', '2026-12-02T14:50:58Z', 'same_day', 70.9, 73.4),
    'day-dr20261202145100-entry-4': buy('dy20261202-0945-4', '2026-12-02T14:50:58Z', 'two_day', 590, 615),
    'day-dr20261202150000-entry-1': buy('dy20261202-0945-5', '2026-12-02T15:01:58Z', 'same_day', 114.5, 121),
    'day-dr20261202150000-exit-2': {planEntryId: 'dy20261127-1030-1', kind: 'exit', at: '2026-12-02T15:02:20Z', exitReason: 'plan_exit'},
  };
}

/**
 * @description The day agent's plan (state/plan.json): the 9:45 session's entries.
 * @returns {Object} plan
 */
function dayPlan() {
  const e = (n, symbol, thesis, horizon, stopPrice, targetPrice, status = 'filled') => ({
    id: `dy20261202-0945-${n}`,
    symbol,
    action: 'buy',
    status,
    origin: 'review',
    createdAt: '2026-12-02T14:48:00.000Z',
    targetUsd: 100,
    confidence: 0.65,
    thesis,
    horizon,
    entry: {limitPriceMax: targetPrice - 5, validUntil: '2026-12-02T16:15:00.000Z'},
    exitPlan: {stopPrice, targetPrice, reviewBy: '2026-12-04'},
    sources: [{type: 'id', value: 'news:41234567'}, {type: 'url', value: 'https://www.reuters.com/markets/us/nvda-gtc'}],
  });
  return {
    version: 1,
    reviewId: 'dy20261202-0945',
    createdAt: '2026-12-02T14:48:00.000Z',
    marketView: 'Gap-down open; large caps bid.',
    notes: '',
    researchNext: [],
    entries: [
      e(1, 'MSFT', 'Cloud deal headline; momentum into the open.', 'same_day', 425, 443.5),
      e(2, 'NVDA', 'Gap-down bounce: held above $196 on 1.6x normal volume. Small same-day position.', 'same_day', 195, 201),
      e(3, 'KO', 'Defensive rotation on a soft open.', 'same_day', 70.9, 73.4),
      e(4, 'SPY', 'Broad bounce over two days.', 'two_day', 590, 615),
      e(5, 'XOM', 'Crude bounce.', 'same_day', 114.5, 121),
    ],
  };
}

/**
 * @description The day agent's journal by ET date: its planning sessions, runs, orders and what failed.
 * @returns {Object<string, string>} day -> JSONL text
 */
function dayJournal() {
  const at = (cycleId, ts, event, data) => line(ts, cycleId, event, data);
  const accepted = (n, symbol) => at(DAY_PLANNING, '2026-12-02T14:48:00.000Z', 'plan_accepted', {entry: {id: `dy20261202-0945-${n}`, symbol, action: 'buy'}});
  return {
    '2026-11-27': [
      at('dp20261127153000', '2026-11-27T15:30:00.000Z', 'day_run_start', {job: 'planning session', mode: 'paper', offline: false}),
      at('dp20261127153000', '2026-11-27T15:31:00.000Z', 'llm_decision', {kind: 'day', session: '10:30', meta: {costUsd: 0.29}}),
      at('dp20261127153000', '2026-11-27T15:31:01.000Z', 'plan_accepted', {entry: {id: 'dy20261127-1030-1', symbol: 'LLY', action: 'buy'}}),
      at('dp20261127153000', '2026-11-27T15:31:02.000Z', 'day_session_end', {status: 'saved', session: '10:30', accepted: 1, rejected: 0}),
      at('dp20261127164500', '2026-11-27T16:45:00.000Z', 'day_session_skipped', {session: '11:45', reason: 'no_time'}),
      at('dp20261127164500', '2026-11-27T16:45:01.000Z', 'day_session_end', {status: 'skipped', session: '11:45', reason: 'no_time'}),
    ].join(''),
    '2026-12-02': [
      at(DAY_PLANNING, '2026-12-02T14:45:00.000Z', 'day_run_start', {job: 'planning session', mode: 'paper', offline: false}),
      at(DAY_PLANNING, '2026-12-02T14:47:50.000Z', 'llm_decision', {kind: 'day', session: '09:45', meta: {costUsd: 0.31}}),
      accepted(1, 'MSFT'),
      accepted(2, 'NVDA'),
      accepted(3, 'KO'),
      accepted(4, 'SPY'),
      accepted(5, 'XOM'),
      at(DAY_PLANNING, '2026-12-02T14:48:00.000Z', 'plan_rejected', {action: {symbol: 'AMZN', action: 'buy'}, reasons: ['confidence 0.5 below minimum 0.6']}),
      at(DAY_PLANNING, '2026-12-02T14:48:01.000Z', 'day_session_end', {status: 'saved', session: '09:45', accepted: 5, rejected: 1}),
      at(DAY_PLANNING, '2026-12-02T14:48:02.000Z', 'day_run_end', {job: 'planning session', runId: DAY_PLANNING, mode: 'paper', submitted: 0, errors: []}),
      at('dr20261202145100', '2026-12-02T14:51:00.000Z', 'order_submitted', {
        orderId: 'od-nvda-b',
        clientOrderId: 'day-dr20261202145100-entry-2',
        symbol: 'NVDA',
        side: 'buy',
        qty: '0.55',
        limitPrice: '196.5',
        type: 'limit',
        status: 'accepted',
      }),
      at('dr20261202145100', '2026-12-02T14:52:01.000Z', 'fill', {
        orderId: 'od-nvda-b',
        clientOrderId: 'day-dr20261202145100-entry-2',
        symbol: 'NVDA',
        side: 'buy',
        filledQty: '0.55',
        filledAvgPrice: '196.4',
        status: 'filled',
        filledAt: '2026-12-02T14:52:00Z',
      }),
      at('dr20261202154000', '2026-12-02T15:40:04.000Z', 'order_error', {clientOrderId: 'day-dr20261202154000-stop-2', symbol: 'NVDA', side: 'sell', kind: 'stop', error: 'trading halted for NVDA'}),
      at('dr20261202154000', '2026-12-02T15:40:05.000Z', 'order_submitted', {
        orderId: 'od-ko-exit',
        clientOrderId: 'day-dr20261202154000-target-1',
        symbol: 'KO',
        side: 'sell',
        qty: '0.9',
        limitPrice: '73.4',
        type: 'limit',
        status: 'accepted',
      }),
      at('dr20261202154000', '2026-12-02T15:40:06.000Z', 'order_submitted', {
        orderId: 'od-amd-entry',
        clientOrderId: 'day-dr20261202154000-entry-1',
        symbol: 'AMD',
        side: 'buy',
        qty: '0.5',
        limitPrice: '160',
        type: 'limit',
        status: 'accepted',
      }),
      at(DAY_RUN, '2026-12-02T15:45:00.000Z', 'day_run_start', {job: 'run', mode: 'paper', offline: false}),
      at(DAY_RUN, '2026-12-02T15:45:03.000Z', 'order_error', {clientOrderId: 'day-dr20261202154500-stop-1', symbol: 'NVDA', side: 'sell', kind: 'stop', error: 'trading halted for NVDA'}),
      at(DAY_RUN, '2026-12-02T15:45:04.000Z', 'exits_failed', {exits: {NVDA: 'trading halted for NVDA'}}),
      at(DAY_RUN, '2026-12-02T15:45:05.000Z', 'attribution', {agents: {}, heldBack: 0, lagging: 0, disputed: {}}),
      at(DAY_RUN, '2026-12-02T15:45:06.000Z', 'day_run_end', {job: 'run', runId: DAY_RUN, mode: 'paper', submitted: 0, errors: ['trading halted for NVDA']}),
    ].join(''),
  };
}

/**
 * @description The day agent's daily reports' JSON (day-report-text.js reportJson, the fields read here).
 * @returns {Object<string, number>} sleeve equity by ET date
 */
const DAY_REPORTS = Object.freeze({'2026-11-25': 1001.2, '2026-11-27': 1000.4, '2026-11-30': 1001.9, '2026-12-01': 1001.6});

/**
 * @description Alpaca's trading calendar as the day runner keeps it (state/day-calendar.json): weekdays from late October to
 *   mid December, no session on Thanksgiving and a 13:00 close the day after.
 * @returns {Object} {fetchedOn, rows}
 */
function dayCalendar() {
  const rows = tradingDays('2026-10-23', '2026-12-09')
    .map(date => ({date, open: '09:30', close: date === '2026-11-27' ? '13:00' : '16:00'}));
  return {fetchedOn: '2026-12-02', rows};
}

/**
 * @description Writes the day agent's sample into root/day-state, root/day-logs and root/day-reports (the layout of
 *   agents/day/), and its config.json to root/day-config.json.
 * @param {string} root Directory.
 * @returns {{stateDir: string, logDir: string, reportsDir: string, configPath: string}} day dirs
 */
function writeDayState(root) {
  const dirs = {
    stateDir: path.join(root, 'day-state'),
    logDir: path.join(root, 'day-logs'),
    reportsDir: path.join(root, 'day-reports'),
    configPath: path.join(root, 'day-config.json'),
  };
  [dirs.stateDir, dirs.logDir, dirs.reportsDir].forEach(d => fs.mkdirSync(d, {recursive: true}));
  const write = (name, value) => fs.writeFileSync(path.join(dirs.stateDir, name), `${JSON.stringify(value, null, 2)}\n`);
  const lines = dayLedger();
  createLedger(dirs.stateDir, lines);
  const summary = summarize(lines);
  const entryOf = ([s, u]) => [s, {qty: Number(formatQty(u)), avgCost: summary.avgCost.get(s)}];
  const book = Object.fromEntries([...summary.units].map(entryOf));
  write('cost-basis.json', {
    book,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {
      startDate: DAY_START,
      startingCapitalUsd: 1000,
      realizedPnlUsd: summary.realizedPnlUsd,
      realizedUnknown: false,
    },
  });
  write('order-plan.json', dayOrderPlan());
  write('order-agent.json', {lastSyncAt: '2026-12-02T15:45:02.000Z', heldBack: [], laggingOrders: [], dropped: [], oldCursor: {fills: null, orders: null}});
  write('sleeve-close.json', {date: '2026-12-01', equityUsd: DAY_REPORTS['2026-12-01'], previous: {date: '2026-11-30', equityUsd: DAY_REPORTS['2026-11-30']}});
  write('plan.json', dayPlan());
  write('day-calendar.json', dayCalendar());
  write('day-sessions.json', {date: '2026-12-02', sessions: {'09:45': {startedAt: '2026-12-02T14:45:05.000Z', outcome: 'saved'}}});
  write('day-rehearsals.json', {date: '2026-12-02', calls: 1, costUsd: 0.25});
  write('anthropic-usage-2026-12.json', {month: '2026-12', totalUsd: 0.81, calls: 3, inputTokens: 1, outputTokens: 1});
  for(const [day, text] of Object.entries(dayJournal())) {
    fs.writeFileSync(path.join(dirs.logDir, `${day}.jsonl`), text);
  }
  for(const [day, sleeveEquityUsd] of Object.entries(DAY_REPORTS)) {
    fs.writeFileSync(path.join(dirs.reportsDir, `${day}.json`), JSON.stringify({day, agent: 'day', sleeveEquityUsd}));
  }
  fs.writeFileSync(dirs.configPath, JSON.stringify({
    llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 30, maxCallsPerDay: 5},
    notify: {paths: ['/Users/someone/notify-day']},
  }));
  return dirs;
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
  DAY_POSITIONS,
  DAY_OPEN_ORDERS,
  DAY_START,
  DAY_RUN,
  dayLedger,
  writeDayState,
};
