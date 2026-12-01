/* eslint-disable no-await-in-loop, no-bitwise */ // sequential requests; file modes are bit masks
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {createApp} = require('../server/app');
const {makeLimits} = require('./helpers');
const {createMarketRoutes} = require('../server/routes');
const {barsWindow, RANGES} = require('../server/routes/bars');
const {quoteFor} = require('../server/routes/quotes');
const {sparklineSeries} = require('../server/routes/sparklines');
const {dataEnd, chooseFeed} = require('../server/market-feed');
const {withDevicesLock, upsertDevice, devicesFileFromNotifyConfig} = require('../server/devices-file');
const {startSample} = require('./record-server-fixtures');

const TOKEN = 'market-token-0123456789abcdef0123456789abcdef';
const NOW = new Date('2026-12-02T15:47:00.000Z'); // Wednesday 10:47 ET
const HEX64 = 'a1b2c3d4'.repeat(8);
const SECRET_KEY = /token|key[_-]?id|secret/i;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-mkt-'));

/**
 * @description An Error shaped like alpaca-read's upstream failures.
 * @param {number} status
 * @returns {Error}
 */
function upstreamError(status) {
  const err = new Error(`HTTP ${status}`);
  err.upstreamStatus = status;
  return err;
}

/**
 * @description A controllable fake GET-only market-data client.
 * @returns {{client: Object, calls: Object[], state: Object}}
 */
function marketAlpaca() {
  const calls = [];
  const state = {fail: null, denySip: false, snapshots: {}};
  const client = {
    getBars: async (symbols, {onExtraPage: _paging, ...opts}) => {
      calls.push({method: 'getBars', symbols, ...opts});
      if(state.fail) {
        throw upstreamError(state.fail);
      }
      if(opts.feed === 'sip' && state.denySip) {
        throw upstreamError(403);
      }
      const one = sym => (state.bars ? state.bars(opts, sym) : [{t: '2026-12-02T14:30:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: 100, n: 3, vw: 1.2}]);
      return Object.fromEntries(symbols.map(sym => [sym, one(sym)]).filter(([, bars]) => bars !== undefined));
    },
    getSnapshots: async (symbols, opts) => {
      calls.push({method: 'getSnapshots', symbols, ...opts});
      if(state.fail) {
        throw upstreamError(state.fail);
      }
      if(opts && opts.feed === 'sip' && state.denySip) {
        throw upstreamError(403);
      }
      return Object.fromEntries(symbols.filter(s => state.snapshots[s]).map(s => [s, state.snapshots[s]]));
    },
  };
  return {client, calls, state};
}

/**
 * @description Starts the app with only the market routes, a movable clock and a temp devices file.
 * @param {Object} [opts] {lockWaitS}
 * @returns {Promise<Object>} {req, close, fake, clock, devicesFile, dir}
 */
async function startMarket(opts = {}) {
  const dir = tmp();
  const fake = marketAlpaca();
  const clock = {t: NOW.getTime()};
  const devicesFile = path.join(dir, 'notify', 'apns-devices.json');
  const app = createApp({
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: fake.client,
    token: TOKEN,
    now: () => new Date(clock.t),
    devicesFile,
    bindAddress: '127.0.0.1',
    port: 0,
    journal: {write: () => {}},
    routes: createMarketRoutes(opts),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (p, {method = 'GET', body, raw} = {}) => {
    const init = {method, headers: {authorization: `Bearer ${TOKEN}`}};
    if(body !== undefined || raw !== undefined) {
      init.body = raw === undefined ? JSON.stringify(body) : raw;
      init.headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${base}${p}`, init);
    const text = await res.text();
    return {status: res.status, text, body: text ? JSON.parse(text) : null};
  };
  const close = () => new Promise((resolve) => {
    server.close(() => {
      fs.rmSync(dir, {recursive: true, force: true});
      resolve();
    });
    server.closeAllConnections();
  });
  return {req, close, fake, clock, devicesFile, dir};
}

/**
 * @description Runs `fn` against a started market app and always closes it.
 * @param {Object} opts startMarket options.
 * @param {Function} fn async (m) => void
 * @returns {Promise<void>}
 */
async function withMarket(opts, fn) {
  const m = await startMarket(opts);
  try {
    await fn(m);
  } finally {
    await m.close();
  }
}

// ---------------------------------------------------------------- bars

test('range -> timeframe mapping', async () => {
  assert.deepEqual(RANGES, ['1D', '1W', '1M', '3M', '1Y']);
  const w = r => barsWindow(r, NOW);
  assert.deepEqual(w('1D'), {timeframe: '5Min', start: '2026-11-26T05:00:00.000Z', end: NOW.toISOString(), ttlMs: 120e3, lastSessionOnly: true});
  assert.deepEqual(w('1W'), {timeframe: '30Min', start: '2026-11-25T15:47:00.000Z', end: NOW.toISOString(), ttlMs: 120e3, lastSessionOnly: false});
  assert.equal(w('1M').timeframe, '1Day');
  assert.equal(w('1M').start, '2026-11-01T04:00:00.000Z'); // 31 days back, ET midnight (still EDT that morning)
  assert.equal(w('3M').start, '2026-09-01T04:00:00.000Z'); // 92 days
  assert.equal(w('1Y').start, '2025-12-01T05:00:00.000Z'); // 366 days
  for(const r of ['1M', '3M', '1Y']) {
    assert.equal(w(r).ttlMs, 3600e3);
  }
  await withMarket({}, async ({req, fake}) => {
    for(const [range, timeframe] of [['1D', '5Min'], ['1W', '30Min'], ['1M', '1Day'], ['3M', '1Day'], ['1Y', '1Day']]) {
      const r = await req(`/v1/bars/MSFT?range=${range}`);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.timeframe, timeframe);
      assert.equal(r.body.range, range);
      assert.equal(r.body.symbol, 'MSFT');
      assert.equal(fake.calls.at(-1).timeframe, timeframe);
    }
    assert.equal((await req('/v1/bars/MSFT')).body.range, '1D', 'range defaults to 1D');
    for(const bad of ['1d', '5Y', 'ALL', '']) {
      const r = await req(`/v1/bars/MSFT?range=${bad}`);
      assert.equal(r.status, bad === '' ? 200 : 400, bad);
    }
  });
});

test('1D keeps only the last session in the window; bars are {t,o,h,l,c,v}', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.bars = () => [
      {t: '2026-11-25T20:55:00Z', o: 1, h: 1, l: 1, c: 1, v: 1},
      {t: '2026-11-27T18:00:00Z', o: 2, h: 2, l: 2, c: 2, v: 2}, // Friday 13:00 ET
      {t: '2026-11-27T18:05:00Z', o: 3, h: 3.5, l: 2.5, c: 3, v: 30, n: 4, vw: 3.1},
      {t: 'garbage', o: 1, h: 1, l: 1, c: 1, v: 1},
    ];
    // The latest ET date in the window (here Friday 11-27) is the session shown.
    const r = await req('/v1/bars/MSFT?range=1D');
    assert.deepEqual(r.body.bars, [
      {t: '2026-11-27T18:00:00.000Z', o: 2, h: 2, l: 2, c: 2, v: 2},
      {t: '2026-11-27T18:05:00.000Z', o: 3, h: 3.5, l: 2.5, c: 3, v: 30},
    ]);
    assert.equal(r.body.stale, false);
  });
});

test('SIP/IEX selection and 403 fallback', async () => {
  // Window end: now during 04:00-20:00 ET on weekdays, otherwise the last weekday 20:00 ET.
  assert.equal(dataEnd(NOW).toISOString(), NOW.toISOString());
  assert.equal(dataEnd(new Date('2026-12-05T15:00:00Z')).toISOString(), '2026-12-05T01:00:00.000Z'); // Sat -> Fri 20:00
  assert.equal(dataEnd(new Date('2026-11-30T08:00:00Z')).toISOString(), '2026-11-28T01:00:00.000Z'); // Mon 03:00 -> Fri
  assert.equal(dataEnd(new Date('2026-12-03T01:30:00Z')).toISOString(), '2026-12-03T01:00:00.000Z'); // Wed 20:30 -> 20:00
  const feed = iso => chooseFeed(new Date(iso));
  assert.equal(feed('2026-12-02T15:47:00Z'), 'iex'); // market open
  assert.equal(feed('2026-12-02T21:30:00Z'), 'iex'); // 16:30 ET, after-hours bars still printing
  assert.equal(feed('2026-12-03T01:10:00Z'), 'iex'); // 20:10 ET: window ended 10 min ago
  assert.equal(feed('2026-12-03T01:16:00Z'), 'sip'); // 20:16 ET: ended 16 min ago
  assert.equal(feed('2026-12-05T15:00:00Z'), 'sip'); // Saturday
  await withMarket({}, async ({req, fake, clock}) => {
    let r = await req('/v1/bars/MSFT?range=1M');
    assert.equal(r.body.feed, 'iex');
    assert.equal(r.body.feedFallback, false);
    assert.equal(fake.calls.at(-1).feed, 'iex');
    clock.t = Date.parse('2026-12-05T15:00:00Z');
    r = await req('/v1/bars/MSFT?range=1W');
    assert.equal(r.body.feed, 'sip');
    assert.equal(fake.calls.at(-1).feed, 'sip');
    assert.equal(fake.calls.at(-1).end, '2026-12-05T01:00:00.000Z');
    fake.state.denySip = true;
    const before = fake.calls.length;
    r = await req('/v1/bars/MSFT?range=3M');
    assert.equal(r.status, 200);
    assert.equal(r.body.feed, 'iex');
    assert.equal(r.body.feedFallback, true, 'labelled as a fallback');
    assert.deepEqual(fake.calls.slice(before).map(c => c.feed), ['sip', 'iex']);
    // Quotes follow the same rule.
    fake.state.snapshots.MSFT = {latestTrade: {t: '2026-12-04T20:59:59Z', p: 440}, prevDailyBar: {t: '2026-12-03T05:00:00Z', c: 400}};
    r = await req('/v1/quotes?symbols=MSFT');
    assert.equal(r.body.feed, 'iex');
    assert.equal(r.body.feedFallback, true);
    // Other upstream errors are not retried on IEX.
    fake.state.denySip = false;
    fake.state.fail = 500;
    const n = fake.calls.length;
    r = await req('/v1/bars/MSFT?range=1Y');
    assert.equal(r.status, 503);
    assert.equal(fake.calls.length, n + 1);
  });
});

test('cache hit within TTL', async () => {
  await withMarket({}, async ({req, fake, clock}) => {
    const count = m => fake.calls.filter(c => c.method === m).length;
    await req('/v1/bars/MSFT?range=1D');
    clock.t += 119e3;
    await req('/v1/bars/MSFT?range=1D');
    assert.equal(count('getBars'), 1, 'intraday 2 min');
    clock.t += 2e3;
    await req('/v1/bars/MSFT?range=1D');
    assert.equal(count('getBars'), 2);
    await req('/v1/bars/MSFT?range=1Y');
    clock.t += 3599e3;
    await req('/v1/bars/MSFT?range=1Y');
    assert.equal(count('getBars'), 3, 'daily 1 h');
    await req('/v1/bars/AAPL?range=1Y');
    assert.equal(count('getBars'), 4, 'keyed by symbol');
    await req('/v1/quotes?symbols=MSFT,AAPL');
    clock.t += 9e3;
    await req('/v1/quotes?symbols=AAPL,MSFT');
    assert.equal(count('getSnapshots'), 1, 'quotes 10 s, order-independent key');
    clock.t += 2e3;
    await req('/v1/quotes?symbols=MSFT,AAPL');
    assert.equal(count('getSnapshots'), 2);
  });
});

test('stale on upstream failure', async () => {
  await withMarket({}, async ({req, fake, clock}) => {
    fake.state.snapshots.MSFT = {latestTrade: {t: '2026-12-02T15:46:00Z', p: 110}, prevDailyBar: {t: '2026-12-01T05:00:00Z', c: 100}};
    const fresh = await req('/v1/bars/MSFT?range=1D');
    const freshQ = await req('/v1/quotes?symbols=MSFT');
    assert.equal(fresh.body.stale, false);
    assert.equal(freshQ.body.stale, false);
    fake.state.fail = 500;
    clock.t += 10 * 60e3;
    const stale = await req('/v1/bars/MSFT?range=1D');
    assert.equal(stale.status, 200);
    assert.equal(stale.body.stale, true);
    assert.deepEqual(stale.body.bars, fresh.body.bars);
    const staleQ = await req('/v1/quotes?symbols=MSFT');
    assert.equal(staleQ.status, 200);
    assert.equal(staleQ.body.stale, true);
    assert.deepEqual(staleQ.body.quotes, freshQ.body.quotes);
  });
});

test('503 with no cache', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.fail = 502;
    for(const p of ['/v1/bars/MSFT?range=1D', '/v1/bars/MSFT?range=1Y', '/v1/quotes?symbols=MSFT']) {
      const r = await req(p);
      assert.equal(r.status, 503, p);
      assert.deepEqual(r.body, {error: 'market data unavailable'});
    }
    // A network failure (no HTTP status) is the same.
    fake.client.getBars = async () => {
      throw new TypeError('fetch failed');
    };
    assert.equal((await req('/v1/bars/MSFT?range=1W')).status, 503);
  });
});

test('symbol validation', async () => {
  await withMarket({}, async ({req, fake}) => {
    for(const p of ['/v1/bars/msft', '/v1/bars/TOOLONG', '/v1/bars/MS%20FT', '/v1/bars/..%2Forders', '/v1/bars/BRK.BB']) {
      const r = await req(p);
      assert.equal(r.status, 400, p);
      assert.deepEqual(r.body, {error: 'bad_request'});
    }
    assert.equal((await req('/v1/bars/BRK.B?range=1M')).status, 200);
    const fortyOne = Array.from({length: 41}, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i > 25 ? 'Z' : ''}`);
    assert.equal(new Set(fortyOne).size, 41);
    for(const q of ['', '?symbols=', '?symbols=MSFT,', '?symbols=msft', '?symbols=MSFT,BAD!', `?symbols=${fortyOne.join(',')}`]) {
      const r = await req(`/v1/quotes${q}`);
      assert.equal(r.status, 400, q);
    }
    const n = fake.calls.length;
    const ok = await req(`/v1/quotes?symbols=${fortyOne.slice(0, 40).join(',')}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.quotes.length, 40, 'a full strip (6 swing, 25 day, SPY) and room to spare in one call');
    const dup = await req('/v1/quotes?symbols=MSFT,MSFT,SPY');
    assert.deepEqual(dup.body.quotes.map(q => q.symbol), ['MSFT', 'SPY'], 'duplicates collapse, order kept');
    assert.equal(fake.calls.length, n + 2);
  });
});

test('quotes day-change math', async () => {
  // Normal session: latest trade vs the previous daily close.
  assert.deepEqual(quoteFor('MSFT', {
    latestTrade: {t: '2026-12-02T15:46:58.123Z', p: 438.2},
    dailyBar: {t: '2026-12-02T05:00:00Z', c: 438.1},
    prevDailyBar: {t: '2026-12-01T05:00:00Z', c: 433},
  }), {symbol: 'MSFT', price: 438.2, prevClose: 433, dayChangeUsd: 5.2, dayChangePct: 1.2, t: '2026-12-02T15:46:58.123Z'});
  // Pre-market: the daily bar is still yesterday's, so it is the previous close.
  const pre = quoteFor('NVDA', {
    latestTrade: {t: '2026-12-02T12:30:00Z', p: 190},
    dailyBar: {t: '2026-12-01T05:00:00Z', c: 200},
    prevDailyBar: {t: '2026-11-30T05:00:00Z', c: 100},
  });
  assert.equal(pre.prevClose, 200);
  assert.equal(pre.dayChangeUsd, -10);
  assert.equal(pre.dayChangePct, -5);
  // Missing pieces are null, never NaN or 0.
  assert.deepEqual(quoteFor('XYZ', undefined), {symbol: 'XYZ', price: null, prevClose: null, dayChangeUsd: null, dayChangePct: null, t: null});
  const noPrev = quoteFor('XYZ', {latestTrade: {t: '2026-12-02T15:00:00Z', p: 10}});
  assert.equal(noPrev.price, 10);
  assert.equal(noPrev.dayChangeUsd, null);
  assert.equal(quoteFor('XYZ', {latestTrade: {t: '2026-12-02T15:00:00Z', p: 10}, prevDailyBar: {t: '2026-12-01T05:00:00Z', c: 0}}).dayChangePct, null);
  await withMarket({}, async ({req, fake}) => {
    fake.state.snapshots.SPY = {latestTrade: {t: '2026-12-02T15:46:58Z', p: 606.7}, prevDailyBar: {t: '2026-12-01T05:00:00Z', c: 604.1}};
    const r = await req('/v1/quotes?symbols=SPY,ZZZ');
    assert.equal(r.status, 200);
    assert.equal(r.body.feed, 'iex');
    assert.deepEqual(r.body.quotes[0], {symbol: 'SPY', price: 606.7, prevClose: 604.1, dayChangeUsd: 2.6, dayChangePct: 0.43, t: '2026-12-02T15:46:58.000Z'});
    assert.equal(r.body.quotes[1].price, null);
    assert.ok(!/NaN|undefined/.test(r.text));
  });
});

// ---------------------------------------------------------------- sparklines

/**
 * @description Every sample bar of a symbol, whatever the window.
 * @param {Object} opts getBars options.
 * @param {string} sym Symbol.
 * @returns {(Object[]|undefined)} Alpaca bars
 */
function allSparkBars(opts, sym) {
  const bar = (t, c) => ({t, o: c, h: c, l: c, c, v: 10, n: 1, vw: c});
  if(opts.timeframe === '1Day') {
    return {MSFT: [bar('2026-11-30T05:00:00Z', 420), bar('2026-12-01T05:00:00Z', 431), bar('2026-12-02T05:00:00Z', 434)]}[sym];
  }
  return {
    MSFT: [
      bar('2026-12-01T20:50:00Z', 430),
      bar('2026-12-01T20:55:00Z', 431), // 15:55 ET: the regular session's last bar
      bar('2026-12-01T21:05:00Z', 432), // after hours
      bar('2026-12-02T14:35:00Z', 434),
      bar('2026-12-02T14:30:00Z', 433),
      {t: 'garbage', c: 1},
    ],
    NVDA: [bar('2026-11-30T20:55:00Z', 188), bar('2026-12-01T20:55:00Z', 190), bar('2026-12-02T15:00:00Z', 191)],
  }[sym];
}

/**
 * @description Sample bars by symbol, inside the requested window as Alpaca gives them: MSFT and NVDA trade today and
 *   traded yesterday; ZZZ has none.
 * @param {Object} opts getBars options.
 * @param {string} sym Symbol.
 * @returns {(Object[]|undefined)} Alpaca bars
 */
function sparkBars(opts, sym) {
  const inWindow = list => list && list.filter(b => b.t === 'garbage' || (b.t >= opts.start && b.t <= opts.end));
  return inWindow(allSparkBars(opts, sym));
}

test('sparklines: one multi-symbol bars request; 1D is today\'s bars from 04:00 ET (the session /v1/bars 1D shows)', async () => {
  await withMarket({}, async ({req, fake, clock}) => {
    fake.state.bars = sparkBars;
    const r = await req('/v1/sparklines?symbols=MSFT,NVDA,ZZZ&range=1D');
    assert.equal(r.status, 200, r.text);
    const calls = fake.calls.filter(c => c.method === 'getBars');
    assert.equal(calls.length, 1, 'one Alpaca request for every symbol');
    // From 04:00 ET of the window's last day (09:00Z in EST), not six days back: 40 symbols fit one page of 10,000.
    assert.deepEqual(calls[0], {
      method: 'getBars',
      symbols: ['MSFT', 'NVDA', 'ZZZ'],
      timeframe: '5Min',
      start: '2026-12-02T09:00:00.000Z',
      end: NOW.toISOString(),
      feed: 'iex',
    });
    assert.deepEqual(r.body, {
      range: '1D',
      timeframe: '5Min',
      feed: 'iex',
      feedFallback: false,
      stale: false,
      series: [
        {symbol: 'MSFT', date: '2026-12-02', points: [{t: '2026-12-02T14:30:00.000Z', c: 433}, {t: '2026-12-02T14:35:00.000Z', c: 434}]},
        {symbol: 'NVDA', date: '2026-12-02', points: [{t: '2026-12-02T15:00:00.000Z', c: 191}]},
        {symbol: 'ZZZ', date: null, points: []},
      ],
    });
    // The same session and closes as /v1/bars 1D.
    const bars = await req('/v1/bars/MSFT?range=1D');
    assert.deepEqual(r.body.series[0].points, bars.body.bars.map(b => ({t: b.t, c: b.c})));
    // No previous close of its own (the web app draws the quote's): after a 13:00 close the last bar before 16:00 is
    // an after-hours one.
    assert.deepEqual(Object.keys(sparklineSeries('X', [{t: '2026-12-02T15:00:00Z', c: 6}], '1D')).sort(), ['date', 'points', 'symbol']);
    // Closed (Saturday): Friday from 04:00 ET to its 20:00.
    clock.t = Date.parse('2026-12-05T15:00:00Z');
    await req('/v1/sparklines?symbols=MSFT&range=1D');
    assert.deepEqual([fake.calls.at(-1).start, fake.calls.at(-1).end], ['2026-12-04T09:00:00.000Z', '2026-12-05T01:00:00.000Z']);
  });
});

test('sparklines: 1M is a month of daily closes, without a previous close', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.bars = sparkBars;
    const r = await req('/v1/sparklines?symbols=MSFT,ZZZ&range=1M');
    assert.equal(r.status, 200, r.text);
    const w = barsWindow('1M', NOW);
    assert.deepEqual(fake.calls.at(-1), {method: 'getBars', symbols: ['MSFT', 'ZZZ'], timeframe: '1Day', start: w.start, end: w.end, feed: 'iex'});
    assert.equal(r.body.timeframe, '1Day');
    assert.deepEqual(r.body.series, [
      {symbol: 'MSFT', points: [{t: '2026-11-30T05:00:00.000Z', c: 420}, {t: '2026-12-01T05:00:00.000Z', c: 431}, {t: '2026-12-02T05:00:00.000Z', c: 434}]},
      {symbol: 'ZZZ', points: []},
    ]);
  });
});

test('sparklines: symbols and range are validated; duplicates collapse, order kept', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.bars = sparkBars;
    const fortyOne = Array.from({length: 41}, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i > 25 ? 'Z' : ''}`);
    const bad = ['', '?symbols=', '?symbols=MSFT,', '?symbols=msft', '?symbols=MSFT,BAD!', `?symbols=${fortyOne.join(',')}`,
      '?symbols=MSFT&range=1W', '?symbols=MSFT&range=1d', '?symbols=MSFT&range=', '?symbols=MS%20FT'];
    for(const q of bad) {
      const r = await req(`/v1/sparklines${q}`);
      assert.equal(r.status, 400, q);
      assert.deepEqual(r.body, {error: 'bad_request'});
    }
    assert.equal(fake.calls.length, 0, 'nothing asked of Alpaca for a bad request');
    const r = await req('/v1/sparklines?symbols=NVDA,MSFT,NVDA');
    assert.equal(r.body.range, '1D', 'range defaults to 1D');
    assert.deepEqual(r.body.series.map(x => x.symbol), ['NVDA', 'MSFT']);
    assert.deepEqual(fake.calls.at(-1).symbols, ['NVDA', 'MSFT']);
    assert.equal((await req(`/v1/sparklines?symbols=${fortyOne.slice(0, 40).join(',')}&range=1M`)).body.series.length, 40);
  });
});

test('sparklines: cached 2 min (1D) and 1 h (1M) by symbol set; feed, stale and 503 as for bars', async () => {
  await withMarket({}, async ({req, fake, clock}) => {
    fake.state.bars = sparkBars;
    const count = () => fake.calls.filter(c => c.method === 'getBars').length;
    const fresh = await req('/v1/sparklines?symbols=MSFT,NVDA&range=1D');
    clock.t += 119e3;
    await req('/v1/sparklines?symbols=NVDA,MSFT&range=1D');
    assert.equal(count(), 1, '1D 2 min, order-independent key');
    clock.t += 2e3;
    await req('/v1/sparklines?symbols=MSFT,NVDA&range=1D');
    assert.equal(count(), 2);
    await req('/v1/sparklines?symbols=MSFT&range=1M');
    clock.t += 3599e3;
    await req('/v1/sparklines?symbols=MSFT&range=1M');
    assert.equal(count(), 3, '1M 1 h');
    await req('/v1/sparklines?symbols=MSFT&range=1D');
    assert.equal(count(), 4, 'keyed by range and symbols');
    // Alpaca fails: the cached copy, marked stale.
    fake.state.fail = 500;
    clock.t += 10 * 60e3;
    const stale = await req('/v1/sparklines?symbols=MSFT&range=1D');
    assert.equal(stale.status, 200);
    assert.equal(stale.body.stale, true);
    assert.equal(typeof stale.body.staleAsOf, 'string');
    assert.deepEqual(stale.body.series[0].points, fresh.body.series[0].points);
    const none = await req('/v1/sparklines?symbols=KO&range=1D');
    assert.equal(none.status, 503);
    assert.deepEqual(none.body, {error: 'market data unavailable'});
    // Saturday: SIP; a SIP 403 is repeated once on IEX and labelled.
    fake.state.fail = null;
    clock.t = Date.parse('2026-12-05T15:00:00Z');
    let r = await req('/v1/sparklines?symbols=MSFT&range=1M');
    assert.equal(r.body.feed, 'sip');
    fake.state.denySip = true;
    const before = fake.calls.length;
    r = await req('/v1/sparklines?symbols=NVDA&range=1M');
    assert.equal(r.body.feed, 'iex');
    assert.equal(r.body.feedFallback, true);
    assert.deepEqual(fake.calls.slice(before).map(c => c.feed), ['sip', 'iex']);
  });
});

test('sparklines and quotes count toward the shared Alpaca budget of 20 calls a minute', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.bars = sparkBars;
    const syms = Array.from({length: 20}, (_, i) => `Q${String.fromCharCode(65 + i)}`);
    for(const s of syms) {
      assert.equal((await req(`/v1/quotes?symbols=${s}`)).status, 200);
    }
    const r = await req('/v1/sparklines?symbols=MSFT&range=1M');
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, {error: 'busy'});
    assert.equal(fake.calls.length, 20);
  });
});

test('alpaca-read: every page of bars after the first is announced (onExtraPage), so the budget can charge it', async () => {
  const {createAlpacaRead} = require('../server/alpaca-read'); // eslint-disable-line global-require
  const tokens = ['p2', 'p3', null];
  let n = 0;
  const fetchImpl = async () => {
    const next = tokens[n];
    n += 1;
    return {ok: true, status: 200, json: async () => ({bars: {SPY: [{t: `2026-12-0${n}T05:00:00Z`, c: n}]}, next_page_token: next})};
  };
  const client = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl});
  const pages = [];
  const out = await client.getBars(['SPY'], {timeframe: '1Day', onExtraPage: () => pages.push(n)});
  assert.equal(n, 3);
  assert.deepEqual(pages, [1, 2], 'before the 2nd and 3rd request');
  assert.equal(out.SPY.length, 3);
  // A refusal stops the paging before the request is made.
  n = 0;
  await assert.rejects(client.getBars(['SPY'], {
    timeframe: '1Day',
    onExtraPage: () => {
      throw new Error('no budget');
    },
  }), /no budget/);
  assert.equal(n, 1);
});

/**
 * @description Starts the market routes over the real alpaca-read and an HTTP fake that pages bars as Alpaca does.
 * @param {Function} bars (opts, symbol) => Alpaca bars.
 * @param {Object} clock {t}.
 * @returns {Promise<Object>} {req, close, requests}
 */
async function startHttpMarket(bars, clock) {
  const {createAlpacaRead} = require('../server/alpaca-read'); // eslint-disable-line global-require
  const {alpacaHttpFake} = require('./alpaca-http-fake'); // eslint-disable-line global-require
  const requests = [];
  const fakeClient = {
    getBars: async (symbols, opts) => Object.fromEntries(symbols.map(sym => [sym, bars(opts, sym)])),
    getSnapshots: async () => ({}),
  };
  const alpaca = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl: alpacaHttpFake(fakeClient, requests)});
  const dir = tmp();
  const app = createApp({
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca,
    token: TOKEN,
    now: () => new Date(clock.t),
    devicesFile: path.join(dir, 'devices.json'),
    bindAddress: '127.0.0.1',
    port: 0,
    journal: {write: () => {}},
    routes: createMarketRoutes(),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (p) => {
    const res = await fetch(`${base}${p}`, {headers: {authorization: `Bearer ${TOKEN}`}});
    const text = await res.text();
    return {status: res.status, body: text ? JSON.parse(text) : null};
  };
  const close = () => new Promise((resolve) => {
    server.close(() => {
      fs.rmSync(dir, {recursive: true, force: true});
      resolve();
    });
    server.closeAllConnections();
  });
  return {req, close, requests};
}

/**
 * @description 5-minute bars of every extended-hours minute (04:00-20:00 ET) in a window: Alpaca's most for a symbol.
 * @param {Object} opts getBars options.
 * @returns {Object[]} bars
 */
function fullDayBars(opts) {
  const out = [];
  const step = opts.timeframe === '1Day' ? 864e5 : 5 * 60e3;
  for(let t = Date.parse(opts.start); t <= Date.parse(opts.end); t += step) {
    out.push({t: new Date(t).toISOString(), o: 1, h: 1, l: 1, c: 1 + ((t / step) % 7), v: 1});
  }
  return out;
}

test('sparklines: 40 symbols of a full extended-hours day are one HTTP request (Alpaca pages 10,000 bars)', async () => {
  const clock = {t: Date.parse('2026-12-05T15:00:00Z')}; // Saturday: Friday's whole day, 04:00-20:00 ET
  const m = await startHttpMarket(fullDayBars, clock);
  try {
    const forty = Array.from({length: 40}, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i > 25 ? 'Z' : ''}`);
    const r = await m.req(`/v1/sparklines?symbols=${forty.join(',')}&range=1D`);
    assert.equal(r.status, 200);
    assert.equal(r.body.series[0].points.length, 193, '04:00 to 20:00 inclusive, every 5 minutes');
    assert.equal(m.requests.length, 1, 'one page');
    const month = await m.req(`/v1/sparklines?symbols=${forty.join(',')}&range=1M`);
    assert.equal(month.status, 200);
    assert.equal(m.requests.length, 2);
  } finally {
    await m.close();
  }
});

test('the budget charges every HTTP request: each page of bars and the SIP 403 retry take a slot', async () => {
  const clock = {t: Date.parse('2026-12-05T15:00:00Z')};
  // A fake that answers with 5-minute bars whatever the timeframe: a month of 4 symbols is 35,712 bars, 4 pages.
  const many = opts => fullDayBars({...opts, timeframe: '5Min'});
  const m = await startHttpMarket(many, clock);
  try {
    for(let i = 0; i < 17; i += 1) {
      assert.equal((await m.req(`/v1/quotes?symbols=Q${String.fromCharCode(65 + i)}`)).status, 200);
    }
    const four = 'AA,BB,CC,DD';
    const short = await m.req(`/v1/sparklines?symbols=${four}&range=1M`);
    assert.deepEqual([short.status, short.body], [503, {error: 'busy'}], 'the 4th page would be the 21st request');
    assert.equal(m.requests.length, 20, '17 quotes and 3 pages; the 4th never sent');
    clock.t += 60e3;
    const ok = await m.req(`/v1/sparklines?symbols=${four}&range=1M`);
    assert.equal(ok.status, 200);
    assert.equal(m.requests.length, 24, 'a minute later: 4 pages, 4 slots');
    assert.ok(ok.body.series[3].points.length > 9000, 'every page joined');
  } finally {
    await m.close();
  }
  await withMarket({}, async ({req, fake, clock: c}) => {
    c.t = Date.parse('2026-12-05T15:00:00Z'); // SIP
    for(let i = 0; i < 19; i += 1) {
      assert.equal((await req(`/v1/quotes?symbols=Q${String.fromCharCode(65 + i)}`)).status, 200);
    }
    fake.state.denySip = true;
    const r = await req('/v1/sparklines?symbols=MSFT&range=1M');
    assert.deepEqual([r.status, r.body], [503, {error: 'busy'}], 'the IEX retry would be the 21st request');
    assert.deepEqual(fake.calls.slice(19).map(x => x.feed), ['sip'], 'refused before it was made');
  });
});

// ---------------------------------------------------------------- devices

/**
 * @description Reads the devices file.
 * @param {string} file
 * @returns {Object}
 */
const readDevices = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('device upsert idempotent, file mode 600', async () => {
  await withMarket({}, async ({req, devicesFile, clock}) => {
    const r1 = await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox'}});
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body, {ok: true});
    assert.ok(!r1.text.includes(HEX64));
    assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(`${devicesFile}.lock`).mode & 0o777, 0o600);
    const first = readDevices(devicesFile);
    assert.deepEqual(first, {devices: [{token: HEX64, environment: 'sandbox', addedAt: '2026-12-02T15:47:00Z', lastOkAt: null}]});
    // Same registration again: unchanged (no rewrite).
    clock.t += 60e3;
    const mtime = fs.statSync(devicesFile).mtimeMs;
    assert.equal((await req('/v1/devices', {method: 'POST', body: {token: HEX64.toUpperCase(), environment: 'sandbox'}})).status, 200);
    assert.deepEqual(readDevices(devicesFile), first);
    assert.equal(fs.statSync(devicesFile).mtimeMs, mtime);
    // notify stamps lastOkAt; another device and unknown fields are kept.
    const other = {token: 'f'.repeat(64), environment: 'production', addedAt: '2026-11-01T00:00:00Z', lastOkAt: '2026-11-02T00:00:00Z'};
    fs.writeFileSync(devicesFile, JSON.stringify({devices: [{...first.devices[0], lastOkAt: '2026-12-02T15:00:00Z'}, other], v: 1}));
    await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox'}});
    assert.equal(readDevices(devicesFile).devices[0].lastOkAt, '2026-12-02T15:00:00Z', 'same environment keeps lastOkAt');
    // Environment change: addedAt kept, lastOkAt reset.
    await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'production'}});
    const after = readDevices(devicesFile);
    assert.deepEqual(after, {devices: [{token: HEX64, environment: 'production', addedAt: '2026-12-02T15:47:00Z', lastOkAt: null}, other], v: 1});
    assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600);
    // A second phone is appended.
    await req('/v1/devices', {method: 'POST', body: {token: 'b'.repeat(200), environment: 'sandbox'}});
    assert.equal(readDevices(devicesFile).devices.length, 3);
    // No temp files left behind.
    assert.deepEqual(fs.readdirSync(path.dirname(devicesFile)).sort(), ['apns-devices.json', 'apns-devices.json.lock']);
  });
});

test('bad token, environment or body rejected 400', async () => {
  await withMarket({}, async ({req, devicesFile}) => {
    const bad = [
      {token: 'a'.repeat(63), environment: 'sandbox'},
      {token: 'a'.repeat(201), environment: 'sandbox'},
      {token: `${'a'.repeat(63)}g`, environment: 'sandbox'},
      {token: 12345, environment: 'sandbox'},
      {environment: 'sandbox'},
      {token: HEX64, environment: 'development'},
      {token: HEX64},
      {token: HEX64, environment: 'Sandbox'},
      [{token: HEX64, environment: 'sandbox'}],
      null,
      'text',
    ];
    for(const body of bad) {
      const r = await req('/v1/devices', {method: 'POST', body});
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.deepEqual(r.body, {error: 'bad_request'});
    }
    assert.equal((await req('/v1/devices', {method: 'POST', raw: '{not json'})).status, 400);
    const big = await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox', pad: 'x'.repeat(1024)}});
    assert.equal(big.status, 413, 'over 1 KB');
    assert.equal(fs.existsSync(devicesFile), false, 'nothing written');
  });
});

test('corrupt devices file is not overwritten', async () => {
  await withMarket({}, async ({req, devicesFile}) => {
    fs.mkdirSync(path.dirname(devicesFile), {recursive: true});
    fs.writeFileSync(devicesFile, '{"devices": [trunc');
    const r = await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox'}});
    assert.equal(r.status, 500);
    assert.equal(fs.readFileSync(devicesFile, 'utf8'), '{"devices": [trunc');
  });
});

/**
 * @description Starts a real Python process holding fcntl.flock(LOCK_EX) on `lockPath` until its stdin closes.
 * @param {string} lockPath
 * @returns {Promise<import('child_process').ChildProcess>}
 */
function pythonHolder(lockPath) {
  const script = 'import fcntl,os,sys\n'
    + 'fd=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT,0o600)\n'
    + 'fcntl.flock(fd,fcntl.LOCK_EX)\n'
    + 'print("held",flush=True)\n'
    + 'sys.stdin.read()\n';
  const child = spawn('/usr/bin/python3', ['-I', '-c', script, lockPath], {stdio: ['pipe', 'pipe', 'inherit']});
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve(child));
    child.once('error', reject);
  });
}

/**
 * @description Whether Python's non-blocking fcntl.flock(LOCK_EX) on `lockPath` succeeds right now.
 * @param {string} lockPath
 * @returns {boolean}
 */
function pythonCanLock(lockPath) {
  const script = 'import fcntl,os,sys\n'
    + 'fd=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT,0o600)\n'
    + 'try:\n  fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); print("free")\n'
    + 'except BlockingIOError:\n  print("busy")\n';
  const r = spawnSync('/usr/bin/python3', ['-I', '-c', script, lockPath], {encoding: 'utf8', timeout: 10000});
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() === 'free';
}

test('devices lock interoperates with Python fcntl.flock (notify)', async () => {
  const dir = tmp();
  const file = path.join(dir, 'apns-devices.json');
  try {
    // Node holds the lock: notify (Python, LOCK_NB) sees it busy; after release it is free.
    let seen;
    await withDevicesLock(file, async () => {
      seen = pythonCanLock(`${file}.lock`);
    });
    assert.equal(seen, false, 'python must not get the lock while the server holds it');
    assert.equal(pythonCanLock(`${file}.lock`), true, 'released afterwards');
    // A throwing callback still releases.
    await assert.rejects(withDevicesLock(file, async () => {
      throw new Error('boom');
    }), /boom/);
    assert.equal(pythonCanLock(`${file}.lock`), true);
    // Python holds the lock: the server gives up after ~2 s with busy.
    const holder = await pythonHolder(`${file}.lock`);
    const t0 = Date.now();
    try {
      await assert.rejects(upsertDevice(file, {token: HEX64, environment: 'sandbox'}, {now: () => NOW}), err => err.busy === true);
    } finally {
      holder.stdin.end();
    }
    const waited = Date.now() - t0;
    assert.ok(waited >= 1800 && waited < 4500, `waited ${waited} ms`);
    assert.equal(fs.existsSync(file), false);
    await new Promise((resolve) => {
      holder.once('exit', resolve);
    });
    await upsertDevice(file, {token: HEX64, environment: 'sandbox'}, {now: () => NOW});
    assert.equal(readDevices(file).devices.length, 1);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('busy devices lock is 503 {error: "busy"}', async () => {
  await withMarket({lockWaitS: 1}, async ({req, devicesFile}) => {
    fs.mkdirSync(path.dirname(devicesFile), {recursive: true});
    const holder = await pythonHolder(`${devicesFile}.lock`);
    try {
      const r = await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox'}});
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, {error: 'busy'});
    } finally {
      holder.stdin.end();
    }
  });
});

test('devices file path from the notify config, without reading other keys', () => {
  const dir = tmp();
  try {
    const configPath = path.join(dir, 'config');
    const home = '/Users/someone';
    assert.equal(devicesFileFromNotifyConfig({configPath, home}), '/Users/someone/.config/notify/apns-devices.json');
    fs.writeFileSync(configPath, 'NTFY_TOPIC=x\n# APNS_DEVICES_FILE=~/ignored.json\n');
    assert.equal(devicesFileFromNotifyConfig({configPath, home}), '/Users/someone/.config/notify/apns-devices.json');
    fs.writeFileSync(configPath, 'NTFY_TOPIC=x\nAPNS_DEVICES_FILE = "~/push/devices.json"\n');
    assert.equal(devicesFileFromNotifyConfig({configPath, home}), '/Users/someone/push/devices.json');
    fs.writeFileSync(configPath, 'APNS_DEVICES_FILE=/var/tmp/d.json\n');
    assert.equal(devicesFileFromNotifyConfig({configPath, home}), '/var/tmp/d.json');
    fs.writeFileSync(configPath, 'APNS_DEVICES_FILE=\n');
    assert.equal(devicesFileFromNotifyConfig({configPath, home}), '/Users/someone/.config/notify/apns-devices.json');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- read-only

/**
 * @description sha256 over relative path, size, mtime and contents of every file under `dir`.
 * @param {string} dir
 * @returns {string}
 */
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for(const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      h.update(`${path.relative(dir, p)}|${st.size}|${st.mtimeMs}|${st.isDirectory()}\n`);
      if(st.isDirectory()) {
        walk(p);
      } else {
        h.update(fs.readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

test('devices write is the only write (hash of the state dir unchanged)', async () => {
  const s = await startSample({});
  try {
    const {stateDir, logDir, reportsDir, root} = s.dirs;
    const before = [stateDir, logDir, reportsDir].map(treeHash);
    const rootBefore = fs.readdirSync(root).sort();
    for(const p of ['/v1/bars/MSFT?range=1D', '/v1/bars/MSFT?range=1Y', '/v1/quotes?symbols=MSFT,SPY', '/v1/bars/bad!',
      '/v1/sparklines?symbols=MSFT,KO&range=1D', '/v1/sparklines?symbols=MSFT&range=1M']) {
      await s.get(p);
    }
    const r = await s.post('/v1/devices', {token: HEX64, environment: 'production'});
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([stateDir, logDir, reportsDir].map(treeHash), before, 'state, logs and reports unchanged');
    const added = fs.readdirSync(root).filter(f => !rootBefore.includes(f)).sort();
    assert.deepEqual(added, ['devices.json', 'devices.json.lock']);
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
});

test('market responses carry no secret-looking keys', async () => {
  await withMarket({}, async ({req, fake}) => {
    fake.state.snapshots.MSFT = {latestTrade: {t: '2026-12-02T15:46:00Z', p: 110}, prevDailyBar: {t: '2026-12-01T05:00:00Z', c: 100}};
    const keys = (v) => {
      if(Array.isArray(v)) {
        return v.flatMap(keys);
      }
      return v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : [];
    };
    for(const r of [await req('/v1/bars/MSFT?range=1D'), await req('/v1/quotes?symbols=MSFT'), await req('/v1/sparklines?symbols=MSFT'),
      await req('/v1/devices', {method: 'POST', body: {token: HEX64, environment: 'sandbox'}})]) {
      for(const k of keys(r.body)) {
        assert.ok(!SECRET_KEY.test(k), k);
      }
    }
  });
});

test('alpaca-read passes the chosen feed and refuses unknown feeds', async () => {
  const {createAlpacaRead} = require('../server/alpaca-read'); // eslint-disable-line global-require
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {ok: true, status: 200, json: async () => ({})};
  };
  const client = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl});
  await client.getSnapshots(['MSFT'], {feed: 'sip'});
  await client.getSnapshots(['MSFT']);
  await client.getBars(['MSFT'], {timeframe: '1Day', feed: 'sip'});
  assert.match(urls[0], /\/v2\/stocks\/snapshots\?symbols=MSFT&feed=sip$/);
  assert.match(urls[1], /feed=iex$/);
  assert.match(urls[2], /feed=sip/);
  await assert.rejects(client.getSnapshots(['MSFT'], {feed: 'otc'}), /feed/);
  await assert.rejects(client.getBars(['MSFT'], {timeframe: '1Day', feed: 'x&y=1'}), /feed/);
  assert.equal(urls.length, 3);
});

test('startServer wires the market and device routes by default', async () => {
  const {startServer} = require('../server/index'); // eslint-disable-line global-require
  const dir = tmp();
  const fake = marketAlpaca();
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    listInterfaces: () => ({lo0: [{address: '127.0.0.1'}]}),
    journal: {write: () => {}},
    stateDir: dir,
    logDir: dir,
    reportsDir: dir,
    limits: makeLimits(),
    config: {},
    alpaca: fake.client,
    token: TOKEN,
    now: () => NOW,
    devicesFile: path.join(dir, 'devices.json'),
  });
  try {
    await handle.ready;
    const base = `http://127.0.0.1:${handle.address().port}`;
    const headers = {authorization: `Bearer ${TOKEN}`};
    assert.equal((await fetch(`${base}/v1/bars/MSFT?range=1W`, {headers})).status, 200);
    assert.equal((await fetch(`${base}/v1/quotes?symbols=MSFT`, {headers})).status, 200);
    assert.equal((await fetch(`${base}/v1/sparklines?symbols=MSFT,SPY&range=1M`, {headers})).status, 200);
    const res = await fetch(`${base}/v1/devices`, {method: 'POST', headers, body: JSON.stringify({token: HEX64, environment: 'sandbox'})});
    assert.equal(res.status, 200);
    assert.equal(readDevices(path.join(dir, 'devices.json')).devices.length, 1);
  } finally {
    await handle.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
