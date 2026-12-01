/* eslint-disable max-len */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {registerSecret} = require('../src/journal');
const {EVENT_TEXT, FILTERED_EVENTS, PLAN_EVENT_TEXT, describeRecord, KINDS} = require('../server/activity-text');
const {DAY_EVENT_TEXT, DAY_EVENT_TYPE_TEXT, DAY_FILTERED_EVENTS} = require('../server/activity-text');
const {startServer} = require('../server/index');
const {itemsForDay} = require('../server/routes/activity');
const {makeLimits} = require('./helpers');
const {recordFixtures, startSample, fixtureText, FIXTURE_DIR, RECORDINGS, TOKEN} = require('./record-server-fixtures');
const {POSITIONS, REVIEW_ID, NOW, fakeAlpaca, writeSampleState, sampleConfig} = require('./server-state-fixture');

const AGENT_DIR = path.join(__dirname, '..');
const SECRET_KEY = /token|key[_-]?id|secret/i;

/**
 * @description Runs `fn` against a started sample server and always closes it.
 * @param {Object} opts startSample options.
 * @param {Function} fn async (sample) => void
 * @returns {Promise<void>}
 */
async function withSample(opts, fn) {
  const s = await startSample(opts);
  try {
    await fn(s);
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Every key path in a JSON value.
 * @param {*} v
 * @param {string} [prefix]
 * @returns {string[]}
 */
function keyPaths(v, prefix = '') {
  if(Array.isArray(v)) {
    return v.flatMap((x, i) => keyPaths(x, `${prefix}[${i}]`));
  }
  if(v && typeof v === 'object') {
    return Object.entries(v).flatMap(([k, x]) => [`${prefix}.${k}`, ...keyPaths(x, `${prefix}.${k}`)]);
  }
  return [];
}

/**
 * @description Asserts no number in the body is NaN-like and no string reads "undefined"/"NaN".
 * @param {string} text Response text.
 */
function assertClean(text) {
  assert.ok(!/\bNaN\b|undefined|\[object Object\]|Infinity/.test(text), text.slice(0, 400));
}

// ---------------------------------------------------------------- overview

test('overview over fixture state has every mockup field', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/overview');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const o = r.body;
    assert.equal(o.asOf, '2026-12-02T15:47:00.000Z');
    assert.equal(o.stale, false);
    // Hero: sleeve value, never the $418k account.
    assert.equal(o.sleeve.state, 'ok');
    assert.deepEqual(o.sleeve.reasons, []);
    assert.equal(o.sleeve.startingCapitalUsd, 1000);
    assert.ok(o.sleeve.equityUsd > 900 && o.sleeve.equityUsd < 1100, String(o.sleeve.equityUsd));
    // Day line: account $ change; % of the sleeve's prior value.
    assert.equal(o.today.changeUsd, 6.4);
    assert.equal(o.today.changePct, Math.round((6.4 / (o.sleeve.equityUsd - 6.4)) * 1e4) / 100);
    // Since start vs SPY.
    assert.equal(o.sinceStart.state, 'ok');
    assert.equal(o.sinceStart.startDate, '2026-11-02');
    assert.equal(o.sinceStart.traderPct, Math.round(((o.sleeve.equityUsd / 1000) - 1) * 1e4) / 100);
    assert.equal(o.sinceStart.spyPct, Math.round(((606.7 / 580) - 1) * 1e4) / 100);
    assert.equal(o.sinceStart.spyPriceApprox, false);
    // Series: daily from the baseline date, both % from the same start.
    assert.ok(o.series.length >= 20);
    assert.deepEqual(o.series[0], {date: '2026-11-02', traderPct: 0, spyPct: 0});
    const last = o.series[o.series.length - 1];
    assert.equal(last.date, '2026-12-02');
    assert.equal(last.traderPct, o.sinceStart.traderPct, 'sleeve equity series = start + (account eq - eq at baseline)');
    assert.equal(last.spyPct, o.sinceStart.spyPct);
    assert.ok(o.series.every(p => p.date >= '2026-11-02'));
    // Status pills.
    assert.equal(o.status.mode, 'paper');
    assert.equal(o.status.killSwitch, false);
    assert.deepEqual(o.status.halts, []);
    assert.equal(o.status.lastMonitorRun.at, '2026-12-02T15:46:40.000Z');
    assert.equal(o.status.lastMonitorRun.ok, true);
    assert.equal(o.status.lastMonitorRun.mode, 'paper');
    // Tiles.
    assert.equal(o.invested.positions, 5);
    assert.equal(o.invested.maxPositions, 6);
    assert.ok(o.invested.valueUsd > 900);
    assert.equal(o.cash.reserveUsd, 10);
    assert.equal(o.cash.sleeveCashUsd, Math.round((o.sleeve.equityUsd - o.invested.valueUsd) * 100) / 100);
    assert.equal(o.cash.availableUsd, Math.round((o.cash.sleeveCashUsd - 10) * 100) / 100);
    assert.deepEqual(o.spend, {month: '2026-12', spentUsd: 6.2, capUsd: 50, unreadable: false});
    assert.equal(o.buysThisWeek.count, 2);
    assert.equal(o.buysThisWeek.cap, 10);
    assert.deepEqual(o.buysThisWeek.symbols, ['COST', 'NVDA']);
    assert.equal(o.buysThisWeek.weekStart, '2026-11-30');
    // Allocation: positions by value plus cash, summing to sleeve equity.
    assert.equal(o.allocation.length, 6);
    assert.equal(o.allocation[o.allocation.length - 1].kind, 'cash');
    const values = o.allocation.map(a => a.valueUsd);
    assert.ok(Math.abs(values.reduce((a, b) => a + b, 0) - o.sleeve.equityUsd) < 0.02);
    for(let i = 1; i < o.allocation.length - 1; i++) {
      assert.ok(o.allocation[i - 1].valueUsd >= o.allocation[i].valueUsd);
    }
    assert.ok(Math.abs(o.allocation.reduce((a, b) => a + b.pct, 0) - 100) < 0.05);
    assert.equal(o.paperAccountEquity, 418342.55);
  });
});

test('overview with unknown sleeve', async () => {
  await withSample({variant: 'unknown'}, async ({get}) => {
    const r = await get('/v1/overview');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const o = r.body;
    assert.equal(o.sleeve.state, 'unknown');
    assert.deepEqual(o.sleeve.reasons, ['position XLE has no cost-basis entry']);
    assert.equal(o.sleeve.equityUsd, null);
    assert.equal(o.sleeve.message, 'Sleeve unknown (position XLE has no cost-basis entry)');
    assert.deepEqual([o.today.changeUsd, o.today.changePct], [null, null]);
    assert.match(o.today.unknownReason, /XLE/);
    assert.equal(o.sinceStart.state, 'unknown');
    assert.equal(o.sinceStart.traderPct, null);
    assert.equal(o.cash.sleeveCashUsd, null);
    assert.equal(o.cash.availableUsd, null);
    assert.deepEqual(o.allocation, []);
    // The raw account never stands in for the sleeve.
    assert.equal(o.paperAccountEquity, 418342.55, 'only the Settings line carries the account');
    const withoutAccount = JSON.stringify({...o, paperAccountEquity: null});
    assert.ok(!/4183\d\d/.test(withoutAccount));
  });
});

test('overview before baseline', async () => {
  await withSample({variant: 'no-baseline'}, async ({get, calls}) => {
    const r = await get('/v1/overview');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const o = r.body;
    assert.equal(o.sleeve.state, 'ok');
    assert.equal(o.sinceStart.state, 'pending');
    assert.equal(o.sinceStart.message, 'Starts after the first daily report');
    assert.equal(o.sinceStart.traderPct, null);
    assert.equal(o.sinceStart.spyPct, null);
    assert.equal(o.sinceStart.startDate, null);
    assert.deepEqual(o.series, []);
    assert.ok(!calls.some(c => c.method === 'getPortfolioHistory'), 'no history call without a baseline');
  });
});

test('overview ignores a baseline that is not the sleeve\'s', async () => {
  for(const old of [
    {date: '2026-06-01', equity: 418000, spyPrice: 520}, // the whole account's, from before the sleeve
    {date: '2026-11-02', equity: 418000, spyPrice: 580}, // right date, account-sized equity
    {date: '2026-10-30', equity: 1000, spyPrice: 580}, // right size, wrong date
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({}, async ({get, dirs, calls}) => {
      fs.writeFileSync(path.join(dirs.stateDir, 'baseline.json'), JSON.stringify(old));
      const o = (await get('/v1/overview')).body;
      assert.equal(o.sinceStart.state, 'pending', JSON.stringify(old));
      assert.equal(o.sinceStart.message, 'Starts after the first daily report');
      assert.equal(o.sinceStart.traderPct, null);
      assert.deepEqual(o.series, []);
      assert.ok(!calls.some(c => c.method === 'getPortfolioHistory'), 'no account-anchored series');
      assert.ok(!/-99\.\d/.test(JSON.stringify(o)));
    });
  }
  // No sleeve record yet (cost-basis.json absent): any baseline is pending.
  await withSample({}, async ({get, dirs}) => {
    fs.rmSync(path.join(dirs.stateDir, 'cost-basis.json'));
    const o = (await get('/v1/overview')).body;
    assert.equal(o.sinceStart.state, 'pending');
  });
  // The sleeve's own baseline with an approximate SPY price is used and flagged.
  await withSample({}, async ({get, dirs}) => {
    fs.writeFileSync(path.join(dirs.stateDir, 'baseline.json'), JSON.stringify({date: '2026-11-02', equity: 1000, spyPrice: 580, spyPriceApprox: true}));
    const o = (await get('/v1/overview')).body;
    assert.equal(o.sinceStart.state, 'ok');
    assert.equal(o.sinceStart.spyPriceApprox, true);
  });
});

test('overview shows halts and the kill switch', async () => {
  await withSample({}, async ({get, dirs}) => {
    fs.writeFileSync(path.join(dirs.stateDir, 'halt-2026-12-02.json'), JSON.stringify({reason: 'day P&L -80.00 <= -75', at: '2026-12-02T15:00:00.000Z'}));
    fs.writeFileSync(path.join(dirs.stateDir, 'halt-2026-12-01.json'), JSON.stringify({reason: 'old', at: '2026-12-01T15:00:00.000Z'}));
    fs.writeFileSync(path.join(dirs.stateDir, 'drawdown-halt.json'), JSON.stringify({at: '2026-12-01T16:00:00.000Z', hwm: 1100, equity: 930, drawdownPct: 0.155}));
    fs.writeFileSync(dirs.killSwitchPath, '');
    const {body} = await get('/v1/overview');
    assert.equal(body.status.killSwitch, true);
    assert.deepEqual(body.status.halts.map(h => h.kind), ['kill_switch', 'daily_loss', 'drawdown']);
    assert.equal(body.status.halts[1].since, '2026-12-02T15:00:00.000Z');
    assert.equal(body.status.halts[1].reason, 'day P&L -80.00 <= -75');
    assert.equal(body.status.halts[2].since, '2026-12-01T16:00:00.000Z');
  });
});

test('overview falls back to cached upstream data marked stale', async () => {
  // A client that fails every call once `fail` is set.
  const fake = fakeAlpaca();
  let fail = false;
  const flaky = Object.fromEntries(Object.entries(fake.client).map(([name, fn]) => [name, async (...args) => {
    if(fail) {
      const err = new Error('upstream down');
      err.upstreamStatus = 503;
      throw err;
    }
    return fn(...args);
  }]));
  let t = NOW.getTime();
  await withSample({alpaca: flaky, now: () => new Date(t)}, async ({get}) => {
    const good = await get('/v1/overview');
    assert.equal(good.body.staleAsOf, undefined, 'only a stale response says how old its data is');
    fail = true;
    t += 10e3;
    const cached = await get('/v1/overview');
    assert.equal(cached.body.stale, false, 'within 15 s the cached account and positions are fresh');
    t += 10e3;
    const stale = await get('/v1/overview');
    assert.equal(stale.status, 200);
    assert.equal(stale.body.stale, true);
    assert.equal(stale.body.staleAsOf, NOW.toISOString(), 'when the values it fell back to were fetched');
    assert.equal(stale.body.sleeve.equityUsd, good.body.sleeve.equityUsd);
    const symbol = await get('/v1/symbols/MSFT');
    assert.equal(symbol.status, 200, 'the overview\'s positions serve the symbol too (one cache)');
    assert.equal(symbol.body.stale, true);
    assert.equal(symbol.body.staleAsOf, NOW.toISOString());
    const bars = await get('/v1/bars/MSFT?range=1M');
    assert.deepEqual([bars.status, bars.body], [503, {error: 'market data unavailable'}], 'nothing cached of these');
  });
});

test('the Alpaca budget: 20 calls a minute, decorations stop at 15, one call for concurrent reads of a key', async () => {
  const {createUpstream} = require('../server/upstream'); // eslint-disable-line global-require
  let t = NOW.getTime();
  const up = createUpstream().session(() => new Date(t));
  let n = 0;
  const call = async () => {
    n += 1;
    return n;
  };
  const shared = await Promise.all([up.get('positions', 15e3, call), up.get('positions', 15e3, call)]);
  assert.deepEqual([shared, n], [[1, 1], 1], 'one call for both');
  for(let i = 1; i < 15; i += 1) {
    await up.get(`k${i}`, 0, call); // eslint-disable-line no-await-in-loop
  }
  assert.equal(await up.optional('name:X', 3600e3, call, 'fallback'), 'fallback', 'the 16th call would be a decoration');
  for(let i = 15; i < 20; i += 1) {
    await up.get(`k${i}`, 0, call); // eslint-disable-line no-await-in-loop
  }
  assert.equal(n, 20);
  await assert.rejects(up.get('bars:X', 0, call), err => err.budgetSpent === true && err.upstreamStatus === 0);
  t += 1e3;
  assert.equal(await up.get('k1', 0, call), 2, 'over the budget a cached value is served');
  assert.equal(up.stale, true);
  assert.equal(up.staleAsOf, NOW.toISOString());
  assert.equal(n, 20);
  t += 60e3;
  assert.equal(await up.get('bars:X', 0, call), 21, 'a minute later');
});

test('one Alpaca cache for every route: browsing every screen again and again stays within 20 calls a minute', async () => {
  let t = NOW.getTime();
  const fake = fakeAlpaca({day: true});
  const calls = [];
  const counting = Object.fromEntries(Object.entries(fake.client).map(([name, fn]) => [name, (...args) => {
    calls.push({name, t});
    return fn(...args);
  }]));
  const swingHolding = s => ['/v1/status', `/v1/symbols/${s}`, `/v1/bars/${s}?range=1M`];
  const dayHolding = s => ['/v1/status', `/v1/day/symbols/${s}`, `/v1/bars/${s}?range=1D`, '/v1/day/sessions?date=2026-12-02'];
  // What each screen of the web app loads from the state endpoints (server/web/views/*.js requests and follow); the prices
  // and charts the screens add are in the next test.
  const screens = [
    ['/v1/status', '/v1/overview', '/v1/day/overview'],
    ['/v1/status', '/v1/overview', '/v1/holdings', '/v1/plan'],
    ['/v1/status', '/v1/day/overview', '/v1/day/holdings', '/v1/day/trades', '/v1/day/sessions', '/v1/day/sessions?date=2026-12-01'],
    ['/v1/status', '/v1/activity?days=7&agent=all'],
    ['/v1/status', '/v1/activity?days=7&agent=all&kind=alerts'],
    ...['SPY', 'NVDA', 'COST', 'MSFT', 'XLE'].map(swingHolding),
    ...['KO', 'NVDA', 'SPY', 'XLV'].map(dayHolding),
  ];
  const MINUTES = 10;
  await withSample({day: true, alpaca: counting, now: () => new Date(t)}, async ({get}) => {
    for(let i = 0; t < NOW.getTime() + (MINUTES * 60e3); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.all(screens[i % screens.length].map(get));
      // The first minute fills the cache for every symbol; a read the budget did not allow says busy.
      results.forEach(r => assert.ok(r.status === 200 || (r.status === 503 && r.body.error === 'busy'), r.text));
      if(t >= NOW.getTime() + 60e3) {
        results.forEach(r => assert.equal(r.status, 200, `after the first minute every screen loads: ${r.text}`));
      }
      t += 2e3;
    }
  });
  const perMinute = Array.from({length: MINUTES}, (_, m) => calls.filter(c => Math.floor((c.t - NOW.getTime()) / 60e3) === m));
  const counts = perMinute.map(list => list.length);
  assert.ok(Math.max(...counts) <= 20, `Alpaca calls per minute: ${counts.join(', ')}; the busiest: ${
    [...new Set(perMinute[counts.indexOf(Math.max(...counts))].map(c => c.name))].join(', ')}`);
  for(const name of ['getAccount', 'getPositions', 'getOpenOrders']) {
    assert.ok(perMinute.every(list => list.filter(c => c.name === name).length <= 4), `${name} at most once in 15 s`);
  }
});

test('the budget charges each request a read makes: its first, and each one more through extra()', async () => {
  const {createUpstream} = require('../server/upstream'); // eslint-disable-line global-require
  let t = NOW.getTime();
  const up = createUpstream().session(() => new Date(t));
  let requests = 0;
  const threePages = async (extra) => {
    requests += 1;
    extra();
    requests += 1;
    extra();
    requests += 1;
    return 'three';
  };
  assert.equal(await up.get('bars:A', 0, threePages), 'three');
  for(let i = 0; i < 17; i += 1) {
    await up.get(`k${i}`, 0, async () => 1); // eslint-disable-line no-await-in-loop
  }
  await assert.rejects(up.get('k-more', 0, async () => 1), err => err.budgetSpent === true, '3 + 17 requests: none left');
  // A read that runs out halfway serves its cached copy, stale.
  t += 60e3;
  for(let i = 0; i < 18; i += 1) {
    await up.get(`m${i}`, 0, async () => 1); // eslint-disable-line no-await-in-loop
  }
  requests = 0;
  assert.equal(await up.get('bars:A', 0, threePages), 'three');
  assert.equal(requests, 2, 'the third request was never made');
  assert.equal(up.stale, true);
});

test('an open Overview polling quotes every 15 s, plus browsing a screen every 5 s, stays within 20 requests a minute', async () => {
  const {createAlpacaRead} = require('../server/alpaca-read'); // eslint-disable-line global-require
  const {alpacaHttpFake} = require('./alpaca-http-fake'); // eslint-disable-line global-require
  let t = NOW.getTime();
  const fake = fakeAlpaca({day: true});
  // Every HTTP request the server makes (bars paged by 10,000 as Alpaca does), by the request clock.
  const calls = [];
  const http = alpacaHttpFake(fake.client, {push: r => calls.push({name: r.path, t})});
  const counting = createAlpacaRead({keyId: 'PKTEST123', secretKey: 'sssss', fetchImpl: http});
  // What the web app asks for (server/web/views/*.js requests and follow): one quote set, both agents' holdings, on
  // every screen that shows prices; each agent's sparklines; the holding chart in each of its ranges.
  const quotes = '/v1/quotes?symbols=COST,KO,MSFT,NVDA,SPY,XLE,XLV';
  const both = ['/v1/holdings', '/v1/day/holdings', '/v1/day/sessions', quotes];
  const swingHolding = (s, range) => ['/v1/status', `/v1/symbols/${s}`, `/v1/bars/${s}?range=${range}`];
  const dayHolding = (s, range) => ['/v1/status', `/v1/day/symbols/${s}`, `/v1/bars/${s}?range=${range}`, '/v1/day/sessions?date=2026-12-02'];
  const screens = [
    ['/v1/status', '/v1/overview', '/v1/day/overview', ...both],
    ['/v1/status', '/v1/overview', '/v1/plan', ...both, '/v1/sparklines?symbols=XLE,COST,SPY,MSFT,NVDA&range=1M'],
    ['/v1/status', '/v1/day/overview', '/v1/day/trades', '/v1/day/sessions?date=2026-12-01', ...both,
      '/v1/sparklines?symbols=NVDA,KO,SPY,XLV&range=1D'],
    ['/v1/status', '/v1/activity?days=7&agent=all'],
    ['/v1/status', '/v1/activity?days=7&agent=all&kind=alerts'],
    ...['SPY', 'NVDA', 'COST', 'MSFT', 'XLE'].map(s => swingHolding(s, '1M')),
    ...['1D', '1W', '3M', '1Y'].map(r => swingHolding('MSFT', r)),
    ...['KO', 'NVDA', 'SPY', 'XLV'].map(s => dayHolding(s, '1D')),
    ...['1W', '1M'].map(r => dayHolding('NVDA', r)),
  ];
  const MINUTES = 10;
  const WARM_UP_MS = 120e3; // the first visits fill the cache: asset names, headlines, a month or a year of daily bars
  const quoteResults = [];
  await withSample({day: true, alpaca: counting, now: () => new Date(t)}, async ({get}) => {
    let nextPoll = t;
    for(let i = 0; t < NOW.getTime() + (MINUTES * 60e3); i += 1) {
      const paths = [...screens[i % screens.length]];
      if(t >= nextPoll) {
        paths.push(quotes); // the Overview's poll, on another phone or tab
        nextPoll += 15e3;
      }
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.all(paths.map(get));
      results.forEach(r => assert.ok(r.status === 200 || (r.status === 503 && r.body.error === 'busy'), r.text));
      if(t >= NOW.getTime() + WARM_UP_MS) {
        results.forEach(r => assert.equal(r.status, 200, `after the warm-up every screen loads: ${r.text}`));
        quoteResults.push(...results.filter((r, k) => paths[k] === quotes));
      }
      t += 5e3;
    }
  });
  // Any 60 s, not only each clock minute: the budget's own window.
  const busiest = Math.max(...calls.map(c => calls.filter(d => d.t <= c.t && c.t - d.t < 60e3).length));
  assert.ok(busiest <= 20, `the busiest 60 s had ${busiest} Alpaca calls`);
  const perMinute = Array.from({length: MINUTES}, (_, m) => calls.filter(c => Math.floor((c.t - NOW.getTime()) / 60e3) === m));
  for(const list of perMinute) {
    assert.ok(list.filter(c => c.name === '/v2/stocks/snapshots').length <= 6, 'quotes at most once in 10 s');
  }
  // When browsing and the poll meet at the budget, a poll gets the last quotes (at most 25 s old), marked stale.
  const stale = quoteResults.filter(r => r.body.stale).length;
  assert.ok(quoteResults.length >= 30 && stale <= 2, `${stale} of ${quoteResults.length} polls stale`);
});

// ---------------------------------------------------------------- holdings

test('holdings sorted losers first', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/holdings');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const h = r.body;
    assert.equal(h.sortedBy, 'unrealizedPct');
    assert.deepEqual(h.positions.map(p => p.symbol), ['XLE', 'COST', 'SPY', 'MSFT', 'NVDA']);
    for(let i = 1; i < h.positions.length; i++) {
      assert.ok(h.positions[i - 1].unrealizedPct <= h.positions[i].unrealizedPct);
    }
    const msft = h.positions.find(p => p.symbol === 'MSFT');
    const sample = POSITIONS.find(p => p.symbol === 'MSFT');
    assert.equal(msft.name, 'Microsoft Corporation Common Stock');
    assert.equal(msft.qty, sample.qty);
    assert.equal(msft.avgCost, 420.05);
    assert.equal(msft.price, 438.2);
    assert.equal(msft.valueUsd, 175.81);
    assert.equal(msft.unrealizedUsd, Math.round(((438.2 - 420.05) * 0.4012) * 100) / 100);
    assert.equal(msft.unrealizedPct, Math.round((((438.2 - 420.05) / 420.05) * 100) * 100) / 100);
    assert.equal(msft.dayChangeUsd, Math.round(0.4012 * (438.2 - 433) * 100) / 100);
    assert.equal(msft.dayChangePct, Math.round((((438.2 - 433) / 433) * 100) * 100) / 100);
    assert.deepEqual(Object.keys(msft.plan).sort(), ['action', 'confidence', 'entryId', 'origin', 'reviewBy', 'sources', 'stop', 'target', 'thesis']);
    assert.equal(msft.plan.stop, 396);
    assert.equal(msft.plan.target, 482);
    assert.equal(msft.plan.reviewBy, '2026-12-12');
    assert.equal(msft.plan.confidence, 0.78);
    assert.match(msft.plan.thesis, /Azure growth/);
    assert.equal(msft.plan.sources.length, 6);
    assert.equal(msft.range.stop, 396);
    assert.equal(msft.range.target, 482);
    assert.equal(msft.range.price, 438.2);
    assert.equal(msft.range.position, Math.round(((438.2 - 396) / (482 - 396)) * 1e4) / 1e4);
    const nvda = h.positions.find(p => p.symbol === 'NVDA');
    assert.equal(nvda.plan.stop, 168, 'check-in entry replaces the review entry');
    // Pending entries: active buys not yet held, still valid.
    assert.deepEqual(h.pending.map(p => p.symbol), ['JPM']);
    assert.deepEqual(h.pending[0], {
      entryId: `${REVIEW_ID}-2`,
      symbol: 'JPM',
      name: 'JP Morgan Chase & Co. Common Stock',
      action: 'buy',
      limitPrice: 245,
      validUntil: '2026-12-05',
      targetUsd: 232,
      price: 247.1,
      status: 'waiting',
      confidence: 0.64,
      thesis: 'Net interest income guide raised.',
    });
  });
});

// ---------------------------------------------------------------- symbol detail

test('symbol detail has plan, position, fills and mapped sources', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/symbols/MSFT');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const d = r.body;
    assert.equal(d.symbol, 'MSFT');
    assert.equal(d.name, 'Microsoft Corporation Common Stock');
    assert.equal(d.position.qty, 0.4012);
    assert.equal(d.position.avgCost, 420.05);
    assert.equal(d.position.valueUsd, 175.81);
    assert.equal(d.plan.entryId, `${REVIEW_ID}-4`);
    assert.equal(d.plan.exitPlan.stop, 396);
    assert.equal(d.plan.exitPlan.target, 482);
    assert.equal(d.plan.exitPlan.reviewBy, '2026-12-12');
    assert.equal(d.plan.confidence, 0.78);
    assert.deepEqual(d.fills, [{time: '2026-11-03T14:45:39Z', side: 'buy', qty: 0.4012, price: 420.05, kind: 'entry', orderId: 'o-msft'}]);
    const by = Object.fromEntries(d.sources.map(s => [s.id, s]));
    assert.deepEqual(by['edgar:0000950170-26-104512'], {
      id: 'edgar:0000950170-26-104512',
      type: 'sec',
      label: 'SEC filing 0000950170-26-104512',
      title: null,
      url: 'https://www.sec.gov/Archives/edgar/data/789019/000095017026104512/0000950170-26-104512-index.htm',
    });
    assert.equal(by['edgar:facts:MSFT@2026-11-29'].url, 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000789019');
    assert.equal(by['edgar:facts:MSFT@2026-11-29'].label, 'SEC company facts (Nov 29)');
    assert.equal(by['edgar:form4:MSFT@2026-11-29'].url, 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000789019&type=4');
    assert.deepEqual(by['fred:DGS10@2026-11-27'], {id: 'fred:DGS10@2026-11-27', type: 'fred', label: 'FRED DGS10 (Nov 27)', title: null, url: 'https://fred.stlouisfed.org/series/DGS10'});
    assert.deepEqual(by['news:41234567'], {id: 'news:41234567', type: 'news', label: 'News', title: 'Microsoft signs multi-year cloud deal', url: null});
    const web = by['https://www.reuters.com/technology/microsoft-cloud-revenue-beats-2026-10-29'];
    assert.equal(web.type, 'web');
    assert.equal(web.label, 'reuters.com');
    assert.equal(web.url, 'https://www.reuters.com/technology/microsoft-cloud-revenue-beats-2026-10-29');
  });
});

test('symbol detail carries journal fills for chart markers', async () => {
  await withSample({}, async ({get, dirs}) => {
    // A fill from before the sleeve started (2026-11-02) is not the sleeve's and is never read.
    fs.writeFileSync(path.join(dirs.logDir, '2026-10-30.jsonl'), `${JSON.stringify({
      ts: '2026-10-30T15:00:00.000Z',
      event: 'fill',
      orderId: 'o-old',
      symbol: 'XLE',
      side: 'buy',
      filledQty: '3',
      filledAvgPrice: '95',
      filledAt: '2026-10-30T15:00:00Z',
    })}\n`);
    const xle = (await get('/v1/symbols/XLE')).body;
    assert.deepEqual(xle.fills, [{time: '2026-12-02T15:45:59Z', side: 'sell', qty: 1.4, price: 86.1, kind: 'stop', orderId: 'o-xle'}]);
    const nvda = (await get('/v1/symbols/NVDA')).body;
    assert.equal(nvda.fills.length, 1);
    assert.deepEqual(nvda.fills.map(f => [f.side, f.kind, f.price]), [['buy', 'entry', 182.4]]);
    const unheld = await get('/v1/symbols/AMZN');
    assert.equal(unheld.status, 200);
    assert.equal(unheld.body.position, null);
    assert.equal(unheld.body.plan, null);
    assert.deepEqual(unheld.body.sources, []);
    for(const bad of ['msft', 'TOOLONGSYM', 'A%2FB', 'BRK.BB']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(`/v1/symbols/${bad}`);
      assert.equal(res.status, 400, bad);
      assert.deepEqual(res.body, {error: 'bad_request'});
    }
  });
});

// ---------------------------------------------------------------- plan

test('plan has market view, accepted and rejected actions, research_next and review cost', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/plan');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const p = r.body;
    assert.equal(p.state, 'ok');
    assert.equal(p.review.id, REVIEW_ID);
    assert.equal(p.review.date, '2026-11-29');
    assert.equal(p.review.createdAt, '2026-11-29T23:04:00.000Z');
    assert.equal(p.review.costUsd, 1.12);
    assert.match(p.marketView, /^Breadth improved/);
    assert.deepEqual(p.researchNext, ['LLY', 'UNH', 'AVGO']);
    const bySym = Object.fromEntries(p.actions.map(a => [a.symbol, a]));
    assert.deepEqual(Object.keys(bySym).sort(), ['COST', 'JPM', 'MSFT', 'NVDA', 'SPY', 'XLE'], 'expired entries are left out');
    assert.equal(bySym.COST.action, 'buy');
    assert.equal(bySym.COST.status, 'filled');
    assert.equal(bySym.COST.confidence, 0.72);
    assert.equal(bySym.COST.targetUsd, 180);
    assert.deepEqual(bySym.COST.exitPlan, {stop: 868, target: 1040, reviewBy: '2026-12-18'});
    assert.deepEqual(bySym.JPM.entry, {limitPrice: 245, validUntil: '2026-12-05'});
    assert.equal(bySym.XLE.action, 'trim');
    assert.equal(bySym.XLE.targetUsd, 90);
    assert.equal(bySym.NVDA.origin, 'checkin');
    assert.equal(p.rejected.length, 2);
    assert.deepEqual(p.rejected[0], {
      symbol: 'AMD',
      action: 'buy',
      confidence: 0.55,
      targetUsd: 150,
      reasons: ['confidence 0.55 below minimum 0.6', 'url https://not-approved.example/amd is not on the approved source list'],
    });
    assert.deepEqual(p.rejected[1], {symbol: null, action: null, confidence: null, targetUsd: null, reasons: ['malformed action']});
  });
});

test('plan endpoint with no plan or a corrupt plan', async () => {
  await withSample({}, async ({get, dirs}) => {
    fs.rmSync(path.join(dirs.stateDir, 'plan.json'));
    const none = await get('/v1/plan');
    assert.equal(none.status, 200);
    assert.equal(none.body.state, 'none');
    assert.deepEqual(none.body.actions, []);
    fs.writeFileSync(path.join(dirs.stateDir, 'plan.json'), '{"version": 1}');
    const bad = await get('/v1/plan');
    assert.equal(bad.status, 200);
    assert.equal(bad.body.state, 'unreadable');
    assert.equal(bad.body.message, 'plan.json could not be read');
  });
});

// ---------------------------------------------------------------- activity

test('activity is plain English, newest first, with kind filter and day limit', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/activity?days=7');
    assert.equal(r.status, 200);
    assertClean(r.text);
    const {items} = r.body;
    assert.equal(r.body.days, 7);
    assert.equal(r.body.kind, null);
    for(const it of items) {
      assert.deepEqual(Object.keys(it).sort(), ['body', 'id', 'kind', 'time', 'title']);
      assert.ok(KINDS.includes(it.kind));
    }
    for(let i = 1; i < items.length; i++) {
      assert.ok(items[i - 1].time >= items[i].time, 'newest first');
    }
    assert.equal(new Set(items.map(i => i.id)).size, items.length, 'ids unique');
    const titles = items.map(i => i.title);
    assert.ok(titles.includes('Sold XLE · stop · −$9.84'));
    assert.ok(!titles.some(t => t.startsWith('Loss:')), 'the realized loss is folded into the sell fill item');
    assert.ok(!titles.some(t => t.startsWith('Order placed')), 'filled orders show once, as the fill');
    assert.ok(titles.includes('Bought COST · entry'));
    assert.ok(titles.includes('Gate rejected · AMD buy'));
    assert.ok(titles.includes('Check-in · NVDA'));
    assert.ok(titles.includes('Weekly review'));
    assert.ok(titles.includes('Plan rejected · AMD buy'));
    const sold = items.find(i => i.title === 'Sold XLE · stop · −$9.84');
    assert.equal(sold.kind, 'alert');
    assert.equal(sold.body, '1.4 sh at $86.10 · avg cost $93.13 · −7.0% · no buying back until Jan 2');
    const cost = items.find(i => i.title === 'Bought COST · entry');
    assert.equal(cost.kind, 'order');
    assert.equal(cost.body, '0.195 sh at $931.20 (limit $932.00) · $181.58');
    assert.equal(items.filter(i => /COST/.test(i.title) && i.kind === 'order').length, 1, 'one item per trade');
    const checkin = items.find(i => i.title === 'Check-in · NVDA');
    assert.equal(checkin.kind, 'checkin');
    assert.equal(checkin.body, 'Trigger: new 8-K. HOLD NVDA · stop $168.00 · target $215.00. 1 search · $0.21');
    const review = items.find(i => i.title === 'Weekly review');
    assert.equal(review.body, '5 accepted, 2 rejected · $1.12');
    const notReached = items.filter(i => i.title === 'JPM entry not reached');
    assert.equal(notReached.length, 1, 'repeated plan events collapse to the latest per day');
    assert.equal(notReached[0].body, 'Price $247.10 is above the $245.00 limit, so it\'s not chasing');
    assert.equal(notReached[0].kind, 'info');
    assert.ok(!titles.some(t => /monitor_start|gate_approved|plan_saved/.test(t)), 'filtered events are not shown');

    const orders = (await get('/v1/activity?days=7&kind=order')).body.items;
    assert.deepEqual(orders.map(i => i.title), ['Bought COST · entry', 'Bought NVDA · entry']);
    assert.ok(orders.every(i => i.kind === 'order'));
    const rejected = (await get('/v1/activity?kind=rejected')).body;
    assert.equal(rejected.days, 7, 'default 7 days');
    assert.deepEqual(rejected.items.map(i => i.title), ['Gate rejected · AMD buy', 'Plan rejected · (unreadable action)', 'Plan rejected · AMD buy']);
    const today = (await get('/v1/activity?days=1')).body.items;
    assert.ok(today.every(i => i.time.startsWith('2026-12-02')));
    assert.equal((await get('/v1/activity?days=30')).status, 200);
    for(const q of ['days=31', 'days=0', 'days=abc', 'days=1.5', 'kind=bogus', 'days=-1']) {
      // eslint-disable-next-line no-await-in-loop
      const bad = await get(`/v1/activity?${q}`);
      assert.equal(bad.status, 400, q);
      assert.deepEqual(bad.body, {error: 'bad_request'});
    }
  });
});

/**
 * @description Every journal event name the trader emits, found by grepping the producers.
 * @returns {string[]}
 */
function producedEventNames() {
  const files = [
    ...fs.readdirSync(path.join(AGENT_DIR, 'src')).filter(f => f.endsWith('.js')).map(f => path.join(AGENT_DIR, 'src', f)),
    path.join(AGENT_DIR, 'cli.js'),
    path.join(AGENT_DIR, 'decision-engine.js'),
    ...fs.readdirSync(path.join(AGENT_DIR, 'data-sources')).filter(f => f.endsWith('.js')).map(f => path.join(AGENT_DIR, 'data-sources', f)),
  ];
  const names = new Set();
  for(const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for(const m of src.matchAll(/\.write\(\s*'([a-z0-9_]+)'/g)) {
      names.add(m[1]);
    }
    for(const m of src.matchAll(/keepPlan\(\s*'([a-z0-9_]+)'/g)) {
      names.add(m[1]);
    }
  }
  names.add('unparseable_line'); // readJournal's stand-in for a corrupt line
  return [...names].sort();
}

/**
 * @description Executor plan_event types, grepped from src/executor.js.
 * @returns {string[]}
 */
function planEventTypes() {
  const src = fs.readFileSync(path.join(AGENT_DIR, 'src', 'executor.js'), 'utf8');
  return [...new Set([...src.matchAll(/\bevent\('([a-z_]+)'/g)].map(m => m[1]))].sort();
}

test('activity maps each journal event type', () => {
  const names = producedEventNames();
  assert.ok(names.length > 60, `found ${names.length} event names`);
  for(const name of ['fill', 'realized_loss', 'gate_rejected', 'llm_decision', 'review_end', 'halt', 'monitor_end']) {
    assert.ok(names.includes(name), name);
  }
  const api = fs.readFileSync(path.join(AGENT_DIR, 'server', 'API.md'), 'utf8');
  for(const name of names) {
    const mapped = Object.prototype.hasOwnProperty.call(EVENT_TEXT, name);
    const filtered = Object.prototype.hasOwnProperty.call(FILTERED_EVENTS, name);
    assert.ok(mapped !== filtered, `${name} must be either mapped or filtered (mapped=${mapped}, filtered=${filtered})`);
    if(filtered) {
      assert.ok(FILTERED_EVENTS[name].length > 5, `${name} needs a filter reason`);
      assert.ok(api.includes(`\`${name}\``), `API.md lists filtered event ${name}`);
      continue; // eslint-disable-line no-continue
    }
    // Minimal record (fields missing) and a typical one must both produce clean text.
    for(const data of [{}, {symbol: 'ABC', side: 'buy', reason: 'r', error: 'e', reasons: ['x'], kind: 'entry'}]) {
      const item = describeRecord({ts: '2026-12-02T15:00:00.000Z', cycleId: 'c', event: name, ...data}, {});
      if(item === null) {
        continue; // eslint-disable-line no-continue
      }
      assert.ok(KINDS.includes(item.kind), `${name}: kind ${item.kind}`);
      assert.equal(typeof item.title, 'string');
      assert.ok(item.title.length > 0, name);
      assert.equal(typeof item.body, 'string');
      assertClean(JSON.stringify(item));
      assert.ok(item.title !== name && !/[a-z]_[a-z]/.test(item.title), `${name} has a written title, not the raw name`);
    }
  }
  for(const name of Object.keys(EVENT_TEXT)) {
    assert.ok(names.includes(name), `${name} is mapped but no producer emits it`);
  }
  const types = planEventTypes();
  assert.ok(types.length >= 10);
  for(const type of types) {
    assert.ok(Object.prototype.hasOwnProperty.call(PLAN_EVENT_TEXT, type), `plan_event ${type} mapped`);
    const item = describeRecord({ts: '2026-12-02T15:00:00.000Z', event: 'plan_event', type, symbol: 'ABC', detail: {}}, {});
    assert.ok(item && KINDS.includes(item.kind) && !/[a-z]_[a-z]/.test(item.title), type);
    assertClean(JSON.stringify(item));
  }
  // Unknown events are never silently dropped.
  const unknown = describeRecord({ts: '2026-12-02T15:00:00.000Z', event: 'never_seen_before'}, {});
  assert.deepEqual({kind: unknown.kind, title: unknown.title}, {kind: 'info', title: 'never_seen_before'});
});

/**
 * @description The journal event names the day agent's own modules write (its day-*.js files and loss-alerts.js), with those
 *   its denylist check journals through noteDaily.
 * @returns {string[]} names
 */
function dayEventNames() {
  const dir = path.join(AGENT_DIR, 'src');
  const files = fs.readdirSync(dir).filter(f => /^day-.*\.js$/.test(f) || f === 'loss-alerts.js');
  const names = new Set();
  for(const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for(const m of src.matchAll(/(?:\.write|noteDaily)\(\s*(?:run,\s*)?'([a-z0-9_]+)'/g)) {
      names.add(m[1]);
    }
    for(const m of src.matchAll(/\.write\(\w+ \? '([a-z0-9_]+)' : '([a-z0-9_]+)'/g)) {
      names.add(m[1]).add(m[2]);
    }
  }
  return [...names].sort();
}

/**
 * @description The day executor's day_event types: its event('...') calls, and the names it builds (holding classes, hits).
 * @returns {string[]} types
 */
function dayEventTypes() {
  const src = fs.readFileSync(path.join(AGENT_DIR, 'src', 'day-executor.js'), 'utf8');
  const built = ['holding_overdue', 'deadline_reached', 'horizon_shortened'];
  built.forEach(t => assert.ok(src.includes(`'${t}'`), `day-executor.js still names ${t}`));
  assert.ok(src.includes(['`$', '{kind}_hit`'].join('')), 'day-executor.js still builds stop_hit and target_hit');
  return [...new Set([...[...src.matchAll(/\bevent\('([a-z_]+)'/g)].map(m => m[1]), ...built, 'stop_hit', 'target_hit'])].sort();
}

test('activity maps each of the day trader\'s journal events, in its own words where they differ', () => {
  const has = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
  const api = fs.readFileSync(path.join(AGENT_DIR, 'server', 'API.md'), 'utf8');
  const own = dayEventNames();
  assert.ok(own.length > 30, `found ${own.length} day event names`);
  for(const name of ['exits_failed', 'day_event', 'day_run_end', 'day_session_skipped', 'denylists_differ']) {
    assert.ok(own.includes(name), name);
  }
  const swingOnly = Object.keys(FILTERED_EVENTS).filter(n => /day agent/.test(FILTERED_EVENTS[n]));
  for(const name of new Set([...own, ...swingOnly, ...producedEventNames()])) {
    const isDayMapped = has(DAY_EVENT_TEXT, name);
    const isDayFiltered = has(DAY_FILTERED_EVENTS, name);
    assert.ok(!(isDayMapped && isDayFiltered), `${name} is both mapped and filtered for the day trader`);
    if(isDayFiltered) {
      assert.ok(DAY_FILTERED_EVENTS[name].length > 5, `${name} needs a filter reason`);
      assert.ok(api.includes(`\`${name}\``), `API.md lists ${name}`);
      continue; // eslint-disable-line no-continue
    }
    if(!isDayMapped && has(FILTERED_EVENTS, name)) {
      assert.ok(!/day agent/.test(FILTERED_EVENTS[name]), `${name} is the day agent's: it needs words or a day filter`);
      continue; // eslint-disable-line no-continue
    }
    assert.ok(isDayMapped || has(EVENT_TEXT, name), `${name} must be mapped or filtered`);
    for(const data of [{}, {symbol: 'ABC', side: 'buy', reason: 'r', error: 'e', reasons: ['x'], kind: 'day', symbols: ['ABC']}]) {
      const item = describeRecord({ts: '2026-12-02T15:00:00.000Z', cycleId: 'c', event: name, ...data}, {agent: 'day'});
      if(item === null) {
        continue; // eslint-disable-line no-continue
      }
      assert.ok(KINDS.includes(item.kind), `${name}: kind ${item.kind}`);
      assert.ok(item.title.length > 0 && typeof item.body === 'string', name);
      assertClean(JSON.stringify(item));
      assert.ok(item.title !== name && !/[a-z]_[a-z]/.test(item.title), `${name} has a written title, not the raw name`);
    }
  }
  for(const name of [...Object.keys(DAY_EVENT_TEXT), ...Object.keys(DAY_FILTERED_EVENTS)]) {
    assert.ok(producedEventNames().includes(name) || own.includes(name), `${name} is mapped but no producer emits it`);
  }
  assert.ok(own.includes('reprice_skipped'), 'a name chosen by a condition is found');
  for(const type of dayEventTypes()) {
    assert.ok(has(DAY_EVENT_TYPE_TEXT, type), `day_event ${type} mapped`);
    const item = describeRecord({ts: '2026-12-02T15:00:00.000Z', event: 'day_event', type, symbol: 'ABC', detail: {}}, {agent: 'day'});
    assert.ok(item && KINDS.includes(item.kind) && !/[a-z]_[a-z]/.test(item.title), type);
    assertClean(JSON.stringify(item));
  }
  assert.deepEqual(Object.keys(DAY_EVENT_TYPE_TEXT).sort(), dayEventTypes(), 'no day_event type is mapped that is not made');
  // Swing's feed is untouched by the day tables.
  const swingItem = describeRecord({ts: '2026-12-02T15:00:00.000Z', event: 'exits_failed', exits: {NVDA: 'x'}}, {});
  assert.equal(swingItem, null);
});

// ---------------------------------------------------------------- redaction and read-only

const ROUTES = ['/v1/overview', '/v1/holdings', '/v1/symbols/MSFT', '/v1/symbols/XLE', '/v1/plan', '/v1/activity?days=30',
  '/v1/activity?kind=alert', '/v1/symbols/bad!', '/v1/activity?days=99'];

test('responses are redacted', async () => {
  const planted = 'PLANTEDSECRET-9f8e7d6c5b4a';
  registerSecret(planted);
  await withSample({planted}, async ({get}) => {
    for(const p of ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      const r = await get(p);
      assert.ok(!r.text.includes(planted), `${p} leaks the planted secret`);
      assert.ok(!r.text.includes('/Users/someone/notify'), `${p} leaks config notify paths`);
      for(const k of keyPaths(r.body)) {
        assert.ok(!SECRET_KEY.test(k.split('.').pop()), `${p}: key ${k} would be redacted by the journal rules`);
      }
    }
    const gate = (await get('/v1/activity?kind=rejected')).body.items.find(i => i.title.startsWith('Gate'));
    assert.match(gate.body, /\[REDACTED\]/, 'the planted text was there and got scrubbed');
  });
});

/**
 * @description sha256 over every file's relative path, size, mtime and contents under `dir`.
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

test('server never writes trader state', async () => {
  for(const variant of ['ok', 'unknown', 'no-baseline']) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({variant}, async ({get, dirs}) => {
      const before = treeHash(dirs.root);
      for(const p of [...ROUTES, '/v1/bars/MSFT', '/v1/quotes?symbols=MSFT']) {
        // eslint-disable-next-line no-await-in-loop
        await get(p);
      }
      assert.equal(treeHash(dirs.root), before, `${variant}: state, logs or reports changed`);
    });
  }
  // A state dir that does not exist is not created.
  await withSample({}, async ({get, dirs}) => {
    fs.rmSync(dirs.stateDir, {recursive: true, force: true});
    for(const p of ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      await get(p);
    }
    assert.equal(fs.existsSync(dirs.stateDir), false);
  });
});

test('state reads are cached by mtime', async () => {
  await withSample({}, async ({get, dirs}) => {
    const first = (await get('/v1/plan')).body;
    const file = path.join(dirs.stateDir, 'plan.json');
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    plan.marketView = 'Changed view.';
    fs.writeFileSync(file, JSON.stringify(plan));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    const second = (await get('/v1/plan')).body;
    assert.notEqual(first.marketView, second.marketView);
    assert.equal(second.marketView, 'Changed view.');
  });
});

// ---------------------------------------------------------------- fixtures

test('fixtures match handler output', async () => {
  const recorded = await recordFixtures();
  assert.deepEqual(Object.keys(recorded).sort(), RECORDINGS.map(r => r.name).sort());
  for(const [name, body] of Object.entries(recorded)) {
    const file = path.join(FIXTURE_DIR, `${name}.json`);
    assert.ok(fs.existsSync(file), `missing server/fixtures/${name}.json (run node agentic-trader/test/record-server-fixtures.js)`);
    assert.equal(fs.readFileSync(file, 'utf8'), fixtureText(body), `${name}.json is stale; re-run the recorder`);
  }
  const onDisk = fs.readdirSync(FIXTURE_DIR).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, '')).sort();
  assert.deepEqual(onDisk, Object.keys(recorded).sort(), 'no stray fixtures');
});

test('startServer wires the state routes by default', async () => {
  const dirs = writeSampleState();
  const handle = await startServer({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopback: true,
    listInterfaces: () => ({lo0: [{address: '127.0.0.1'}]}),
    journal: {write: () => {}},
    stateDir: dirs.stateDir,
    logDir: dirs.logDir,
    reportsDir: dirs.reportsDir,
    limits: makeLimits(),
    config: sampleConfig(),
    alpaca: fakeAlpaca().client,
    token: TOKEN,
    now: () => NOW,
    killSwitchPath: dirs.killSwitchPath,
    devicesFile: path.join(dirs.root, 'devices.json'),
  });
  try {
    await handle.ready;
    const res = await fetch(`http://127.0.0.1:${handle.address().port}/v1/plan`, {headers: {authorization: `Bearer ${TOKEN}`}});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).review.id, REVIEW_ID);
  } finally {
    await handle.close();
    fs.rmSync(dirs.root, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- activity units, caches

test('activity shows one item per trade', () => {
  const rec = (event, data) => ({ts: data.ts || '2026-12-02T15:00:00.000Z', cycleId: 'm1', event, ...data});
  const records = [
    rec('order_submitted', {orderId: 'o1', clientOrderId: 'swg-m1-entry-1', symbol: 'AAA', side: 'buy', qty: '2', limitPrice: '10.50'}),
    rec('fill', {orderId: 'o1', clientOrderId: 'swg-m1-entry-1', symbol: 'AAA', side: 'buy', filledQty: '1', filledAvgPrice: '10.40'}),
    rec('fill', {ts: '2026-12-02T15:05:00.000Z', orderId: 'o1', clientOrderId: 'swg-m1-entry-1', symbol: 'AAA', side: 'buy', filledQty: '2', filledAvgPrice: '10.45'}),
    rec('order_submitted', {orderId: 'o2', clientOrderId: 'swg-m1-entry-2', symbol: 'BBB', side: 'buy', qty: '1', limitPrice: '50'}),
    rec('fill', {orderId: 'o3', clientOrderId: 'swg-m1-target-3', symbol: 'CCC', side: 'sell', filledQty: '1', filledAvgPrice: '120'}),
    rec('realized_pnl', {orderId: 'o3', symbol: 'CCC', qty: 1, pnlUsd: 20, pnlPct: 20, avgCost: 100, price: 120, kind: 'target'}),
    rec('realized_pnl', {orderId: 'o9', symbol: 'DDD', qty: 1, pnlUsd: 5, pnlPct: 5, avgCost: 100, price: 105, kind: 'exit'}),
    rec('brand_new_event', {detail: 'not in the table yet'}),
  ];
  const items = itemsForDay('2026-12-02', records, {});
  const titles = items.map(i => i.title);
  assert.deepEqual(titles, ['Bought AAA · entry', 'Order placed · buy BBB', 'Sold CCC · target · +$20.00',
    'Gain: DDD +$5.00 (+5.0%) · exit', 'brand_new_event']);
  assert.equal(items[0].body, '2 sh at $10.45 (limit $10.50) · $20.90', 'the latest record of a growing fill wins');
  assert.equal(items[2].kind, 'order');
  assert.equal(items[2].body, '1 sh at $120.00 · avg cost $100.00 · +20.0%');
  assert.deepEqual({kind: items[4].kind, body: items[4].body}, {kind: 'info', body: 'Journal event brand_new_event'});
});

test('journal-day cache is a bounded LRU', () => {
  const {StateCache} = require('../server/state-cache'); // eslint-disable-line global-require
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'agt-lru-')); // eslint-disable-line global-require
  const cache = new StateCache({maxEntries: 2});
  let loads = 0;
  const read = name => cache.read(path.join(dir, name), () => {
    loads += 1;
    return name;
  });
  for(const n of ['a', 'b', 'c']) {
    fs.writeFileSync(path.join(dir, n), n);
  }
  read('a');
  read('b');
  read('a'); // a is now most recent
  read('c'); // evicts b
  assert.equal(cache.entries.size, 2);
  assert.deepEqual([...cache.entries.keys()].map(k => path.basename(k)), ['a', 'c']);
  read('a');
  assert.equal(loads, 3);
  read('b');
  assert.equal(loads, 4);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('upstream cache prunes entries older than the largest TTL', async () => {
  const {createUpstream, MAX_AGE_MS} = require('../server/upstream'); // eslint-disable-line global-require
  let t = 0;
  const up = createUpstream();
  const s = () => up.session(() => new Date(t));
  await s().get('old', 0, async () => 1);
  t = MAX_AGE_MS + 1;
  await s().get('new', 0, async () => 2);
  const failing = async () => {
    const err = new Error('down');
    err.upstreamStatus = 503;
    throw err;
  };
  await assert.rejects(s().get('old', 0, failing), err => err.upstreamStatus === 503, 'pruned: no stale fallback');
  const sess = s();
  assert.equal(await sess.get('new', 0, failing), 2);
  assert.equal(sess.stale, true);
});
