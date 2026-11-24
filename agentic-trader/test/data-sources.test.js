const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {EdgarClient} = require('../data-sources/edgar');
const {fetchMacro} = require('../data-sources/fred');
const {loadDataSourceConfig} = require('../src/credentials');
const {PaperBroker} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {redact} = require('../src/journal');

const UA = 'Test Agent test@example.com';
const NOW = new Date('2026-11-19T15:00:00Z');
const fx = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ds-'));

/**
 * @description Fake fetch that records calls and serves bodies by URL substring.
 * @param {Object} routes Map of URL substring to body (string) or function.
 * @returns {Function} fetchImpl with .calls
 */
function fakeFetch(routes) {
  const f = async (url, opts = {}) => {
    f.calls.push({url, opts});
    const key = Object.keys(routes).find(k => url.includes(k));
    if(!key) {
      return {ok: false, status: 404, text: async () => 'nf', json: async () => ({})};
    }
    const body = typeof routes[key] === 'function' ? routes[key](url) : routes[key];
    return {ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body)};
  };
  f.calls = [];
  return f;
}

const makeClient = (routes, extra = {}) => {
  const fetchImpl = fakeFetch(routes);
  const opts = {userAgent: UA, fetchImpl, cacheDir: tmp(), now: () => NOW, minIntervalMs: 0};
  const client = new EdgarClient({...opts, ...extra});
  return {client, fetchImpl};
};

const EDGAR_ROUTES = () => ({
  'company_tickers.json': fx('edgar', 'company_tickers.json'),
  'submissions/CIK0000320193.json': fx('edgar', 'submissions.json'),
  'form4.xml': fx('edgar', 'form4-a.xml'),
  'form4b.xml': fx('edgar', 'form4-b.xml'),
  'form4c.xml': fx('edgar', 'form4-b.xml'),
  'companyfacts/CIK0000320193.json': fx('edgar', 'companyfacts.json'),
});

test('edgar refuses non-sec hosts', async () => {
  const {client, fetchImpl} = makeClient({});
  await assert.rejects(() => client.get('https://evil.example.com/x.json'), /refus/i);
  await assert.rejects(() => client.get('https://www.sec.gov.evil.com/x.json'), /refus/i);
  await assert.rejects(() => client.get('http://www.sec.gov/x.json'), /refus/i);
  assert.equal(fetchImpl.calls.length, 0);
});

test('edgar throws without a user agent', () => {
  assert.throws(() => new EdgarClient({fetchImpl: fakeFetch({})}), /user.?agent/i);
});

test('edgar sends the configured user agent', async () => {
  const {client, fetchImpl} = makeClient(EDGAR_ROUTES());
  await client.recentFilings('AAPL');
  await client.insiderSummary('AAPL');
  await client.fundamentals('AAPL');
  assert.ok(fetchImpl.calls.length >= 4);
  for(const c of fetchImpl.calls) {
    assert.equal(c.opts.headers['User-Agent'], UA);
    assert.ok(/^https:\/\/(www|data)\.sec\.gov\//.test(c.url));
    assert.ok(c.opts.signal);
  }
});

test('cik lookup pads to 10 digits and caches tickers', async () => {
  const routes = EDGAR_ROUTES();
  const {client, fetchImpl} = makeClient(routes);
  assert.equal(await client.cikFor('aapl'), '0000320193');
  assert.equal(await client.cikFor('NVDA'), '0001045810');
  assert.equal(await client.cikFor('ZZZZ'), null);
  assert.equal(fetchImpl.calls.filter(c => c.url.includes('company_tickers')).length, 1);
  // a fresh client sharing the cache dir does not refetch within 7 days
  const f2 = fakeFetch({});
  const later = new Date(NOW.getTime() + (6 * 86400e3));
  const base2 = {userAgent: UA, cacheDir: client.cacheDir, minIntervalMs: 0};
  const c2 = new EdgarClient({...base2, fetchImpl: f2, now: () => later});
  assert.equal(await c2.cikFor('MSFT'), '0000789019');
  assert.equal(f2.calls.length, 0);
  // after 8 days it refetches
  const f3 = fakeFetch(routes);
  const muchLater = new Date(NOW.getTime() + (8 * 86400e3));
  const c3 = new EdgarClient({...base2, fetchImpl: f3, now: () => muchLater});
  await c3.cikFor('MSFT');
  assert.equal(f3.calls.length, 1);
});

test('8-K items mapped to descriptions; urls built; old filings and other forms filtered', async () => {
  const {client} = makeClient(EDGAR_ROUTES());
  const rows = await client.recentFilings('AAPL', {sinceDays: 30, forms: ['8-K', '10-Q', '10-K', '4']});
  const eightK = rows.find(r => r.form === '8-K');
  assert.equal(eightK.id, 'edgar:0000320193-26-000101');
  assert.equal(eightK.filedAt, '2026-11-10');
  assert.match(eightK.description, /Results of Operations/);
  assert.equal(eightK.url, 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/aapl-20261110.htm');
  assert.ok(!rows.some(r => r.filedAt === '2026-03-01'));
  assert.equal(rows.length, 4);
  const only8k = await client.recentFilings('AAPL', {sinceDays: 400, forms: ['8-K']});
  assert.equal(only8k.length, 2);
  assert.match(only8k[1].description, /Officer\/Director Change/);
  assert.deepEqual(await client.recentFilings('ZZZZ'), []);
});

test('form 4 purchases and sales summed', async () => {
  const {client, fetchImpl} = makeClient(EDGAR_ROUTES());
  const s = await client.insiderSummary('AAPL', {sinceDays: 90, maxDocs: 20});
  assert.equal(s.id, 'edgar:form4:AAPL@2026-11-19');
  assert.equal(s.purchases, 1);
  assert.equal(s.purchaseUsd, 20050);
  assert.equal(s.sales, 2); // the 2026-08-01 filing is outside the 90 day window
  assert.equal(s.saleUsd, 10500 + (200 * 205.25));
  const xmlCalls = fetchImpl.calls.filter(c => c.url.endsWith('.xml'));
  assert.ok(xmlCalls.every(c => !c.url.includes('xsl')));
  const {client: c2, fetchImpl: f2} = makeClient(EDGAR_ROUTES());
  await c2.insiderSummary('AAPL', {sinceDays: 90, maxDocs: 1});
  assert.equal(f2.calls.filter(c => c.url.endsWith('.xml')).length, 1);
});

test('fundamentals compute YoY growth from quarterly facts; missing concept yields null', async () => {
  const {client} = makeClient(EDGAR_ROUTES());
  const f = await client.fundamentals('AAPL');
  assert.equal(f.id, 'edgar:facts:AAPL@2026-11-19');
  assert.equal(f.revenueTtm, 460);
  assert.equal(f.revenueGrowthYoYPct, Number(((460 / 350 - 1) * 100).toFixed(2)));
  assert.equal(f.epsTtm, 4.6);
  assert.equal(f.epsGrowthYoYPct, Number(((4.6 / 3.6 - 1) * 100).toFixed(2)));
  assert.equal(f.grossMarginPct, 40);
  assert.equal(f.liabilitiesToEquity, 4);
  assert.equal(f.cashUsd, 35);
  assert.equal(f.asOf, '2026-09-26');

  const facts = JSON.parse(fx('edgar', 'companyfacts.json'));
  delete facts.facts['us-gaap'].GrossProfit;
  delete facts.facts['us-gaap'].EarningsPerShareDiluted;
  const {client: c2} = makeClient({'companyfacts/': JSON.stringify(facts), ...EDGAR_ROUTES()});
  const g = await c2.fundamentals('AAPL');
  assert.equal(g.grossMarginPct, null);
  assert.equal(g.epsTtm, null);
  assert.equal(g.epsGrowthYoYPct, null);
  assert.equal(g.revenueTtm, 460);
});

test('fundamentals: insufficient quarters fall back to annual, else null', async () => {
  const facts = JSON.parse(fx('edgar', 'companyfacts.json'));
  const rev = facts.facts['us-gaap'].RevenueFromContractWithCustomerExcludingAssessedTax.units.USD;
  facts.facts['us-gaap'].RevenueFromContractWithCustomerExcludingAssessedTax.units.USD = [
    ...rev.slice(3, 4),
    {start: '2025-09-28', end: '2026-09-26', val: 460, fy: 2026, fp: 'FY', form: '10-K', filed: '2026-11-01'},
  ];
  const {client} = makeClient({'companyfacts/': JSON.stringify(facts), ...EDGAR_ROUTES()});
  const f = await client.fundamentals('AAPL');
  assert.equal(f.revenueTtm, 460);
  assert.equal(f.revenueGrowthYoYPct, null);
});

test('fred returns empty without key', async () => {
  const f = fakeFetch({});
  assert.deepEqual(await fetchMacro({apiKey: null, fetchImpl: f}), []);
  assert.equal(f.calls.length, 0);
});

test('fred CPI converted to YoY percent; missing values skipped; key never leaks', async () => {
  const KEY = 'fredsecretkey1234567890abcdef12';
  const f = fakeFetch({
    'series_id=DFF': fx('fred', 'dff.json'),
    'series_id=DGS10': fx('fred', 'dff.json'),
    'series_id=UNRATE': fx('fred', 'dff.json'),
    'series_id=CPIAUCSL': fx('fred', 'cpiaucsl.json'),
  });
  const rows = await fetchMacro({apiKey: KEY, fetchImpl: f});
  assert.deepEqual(rows.map(r => r.series), ['DFF', 'DGS10', 'CPIAUCSL', 'UNRATE']);
  const [dff] = rows;
  assert.deepEqual([dff.id, dff.date, dff.value, dff.prior], ['fred:DFF@2026-11-18', '2026-11-18', 4.33, 4.3]);
  const cpi = rows.find(r => r.series === 'CPIAUCSL');
  assert.equal(cpi.value, 4.17);
  assert.equal(cpi.prior, 4.18);
  assert.equal(cpi.date, '2026-10-01');
  for(const r of rows) {
    assert.ok(!JSON.stringify(r).includes(KEY));
  }
  for(const c of f.calls) {
    assert.ok(c.opts.signal);
    assert.ok(c.url.startsWith('https://api.stlouisfed.org/fred/series/observations?'));
  }
});

test('fred errors do not contain the api key', async () => {
  const KEY = 'fredsecretkey9876543210abcdef99';
  const boom = async (url) => {
    throw new Error(`connect failed for ${url}`);
  };
  await assert.rejects(() => fetchMacro({apiKey: KEY, fetchImpl: boom}), (err) => {
    assert.ok(!err.message.includes(KEY));
    return true;
  });
  const bad = async () => ({ok: false, status: 500, text: async () => 'x', json: async () => ({})});
  await assert.rejects(() => fetchMacro({apiKey: KEY, fetchImpl: bad}), err => !err.message.includes(KEY));
  assert.ok(!redact(`key=${KEY}`).includes(KEY));
});

test('loadDataSourceConfig: env beats file, missing is null, key is registered as secret', () => {
  const dir = tmp();
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'SEC_USER_AGENT=File Agent file@example.com\nFRED_API_KEY=filefredkey0123456789abcdefgh\n');
  const cfg = loadDataSourceConfig({dotenvPath: envFile, env: {}});
  assert.equal(cfg.secUserAgent, 'File Agent file@example.com');
  assert.equal(cfg.fredApiKey, 'filefredkey0123456789abcdefgh');
  assert.ok(!redact('x filefredkey0123456789abcdefgh y').includes('filefredkey0123456789abcdefgh'));
  const over = loadDataSourceConfig({dotenvPath: envFile, env: {SEC_USER_AGENT: UA}});
  assert.equal(over.secUserAgent, UA);
  const none = loadDataSourceConfig({dotenvPath: path.join(dir, 'none'), env: {}});
  assert.deepEqual(none, {secUserAgent: null, fredApiKey: null});
});

test('screener paths are v1beta1 data paths', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {ok: true, status: 200, text: async () => '{"most_actives":[]}'};
  };
  const broker = new PaperBroker({keyId: 'PKTEST', secretKey: 'secret'}, fetchImpl);
  await broker.getMostActives();
  await broker.getMovers(5);
  assert.deepEqual(urls, [
    'https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=trades&top=20',
    'https://data.alpaca.markets/v1beta1/screener/stocks/movers?top=5',
  ]);
  const fb = new FixtureBroker();
  const a = await fb.getMostActives(3);
  assert.equal(a.most_actives.length, 3);
  assert.deepEqual(await fb.getMostActives(3), a);
  assert.ok(Array.isArray((await fb.getMovers(2)).gainers));
});

test('most-actives sort key is one Alpaca accepts', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {ok: true, status: 200, text: async () => '{"most_actives":[]}'};
  };
  await new PaperBroker({keyId: 'PKTEST', secretKey: 'secret'}, fetchImpl).getMostActives(50);
  const by = new URL(urls[0]).searchParams.get('by');
  assert.ok(['volume', 'trades'].includes(by), by);
  assert.equal(new URL(urls[0]).searchParams.get('top'), '50');
});

test('fundamentals: TTM = FY + YTD - prior YTD when there is no standalone Q4', async () => {
  const {client} = makeClient({'companyfacts/': fx('edgar', 'companyfacts-ytd.json'), ...EDGAR_ROUTES()});
  const f = await client.fundamentals('AAPL');
  assert.equal(f.asOf, '2026-06-27');
  assert.equal(f.revenueTtm, 440); // 400 + 330 - 290
  assert.equal(f.revenueGrowthYoYPct, Number(((440 / 380 - 1) * 100).toFixed(2))); // prior: 350 + 290 - 260
  assert.equal(f.epsTtm, 4.4);
  assert.equal(f.epsGrowthYoYPct, Number(((4.4 / 3.8 - 1) * 100).toFixed(2)));
  assert.equal(f.grossMarginPct, 40); // (160 + 132 - 116) / 440
  assert.equal(f.liabilitiesToEquity, 4);
  assert.equal(f.cashUsd, 35);
});

test('fundamentals: missing prior-year YTD yields null rather than a guess', async () => {
  const facts = JSON.parse(fx('edgar', 'companyfacts-ytd.json'));
  const u = facts.facts['us-gaap'].RevenueFromContractWithCustomerExcludingAssessedTax.units;
  u.USD = u.USD.filter(r => r.end !== '2025-06-28');
  const {client} = makeClient({'companyfacts/': JSON.stringify(facts), ...EDGAR_ROUTES()});
  const f = await client.fundamentals('AAPL');
  assert.equal(f.revenueTtm, null);
  assert.equal(f.revenueGrowthYoYPct, null);
  assert.equal(f.epsTtm, 4.4);
});

test('edgar refuses redirects and responses from other hosts', async () => {
  const seen = [];
  const redirecting = async (url, opts) => {
    seen.push(opts);
    return {ok: true, status: 200, url: 'https://evil.example.com/x', text: async () => '{}'};
  };
  const client = new EdgarClient({userAgent: UA, fetchImpl: redirecting, cacheDir: tmp(), minIntervalMs: 0});
  await assert.rejects(() => client.get('https://data.sec.gov/x.json'), /refus/i);
  assert.equal(seen[0].redirect, 'error');
});

test('insiderSummary reports skipped documents as partial', async () => {
  const routes = EDGAR_ROUTES();
  delete routes['form4b.xml'];
  const {client} = makeClient(routes);
  const s = await client.insiderSummary('AAPL');
  assert.equal(s.skipped, 1);
  assert.equal(s.partial, true);
  assert.equal(s.purchases, 1);
  const {client: ok} = makeClient(EDGAR_ROUTES());
  const t = await ok.insiderSummary('AAPL');
  assert.deepEqual([t.skipped, t.partial], [0, false]);
});

const cpiObs = (skipK) => {
  const rows = [];
  let y = 2026;
  let m = 10;
  for(let k = 0; k < 16; k += 1) {
    if(k !== skipK) {
      rows.push({date: `${y}-${String(m).padStart(2, '0')}-01`, value: String(300 - k)});
    }
    m -= 1;
    if(m === 0) {
      y -= 1;
      m = 12;
    }
  }
  return JSON.stringify({observations: rows});
};

test('fred CPI YoY pairs by date when a month is missing mid-series', async () => {
  const f = fakeFetch({'series_id=CPIAUCSL': cpiObs(5), 'series_id=': fx('fred', 'dff.json')});
  const cpi = (await fetchMacro({apiKey: 'k1234567890abcdefghij', fetchImpl: f})).find(r => r.series === 'CPIAUCSL');
  assert.equal(cpi.value, 4.17); // 300 vs 2025-10 (288), not the 13th array entry
  assert.equal(cpi.prior, 4.18); // 299 vs 2025-09 (287)
});

test('fred CPI yields no row when the year-ago month is missing', async () => {
  const f = fakeFetch({'series_id=CPIAUCSL': cpiObs(12), 'series_id=': fx('fred', 'dff.json')});
  const rows = await fetchMacro({apiKey: 'k1234567890abcdefghij', fetchImpl: f});
  assert.ok(!rows.some(r => r.series === 'CPIAUCSL'));
});

test('screener top is clamped to an integer 1..50', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {ok: true, status: 200, text: async () => '{}'};
  };
  const broker = new PaperBroker({keyId: 'PKTEST', secretKey: 'secret'}, fetchImpl);
  await broker.getMovers('abc');
  await broker.getMovers(999);
  await broker.getMostActives(0);
  assert.ok(urls[0].endsWith('top=20'));
  assert.ok(urls[1].endsWith('top=50'));
  assert.ok(urls[2].endsWith('top=1'));
  assert.equal((await new FixtureBroker().getMovers(NaN)).gainers.length, 5);
});

test('fixture broker bars and news are deterministic and rich enough for eligibility', async () => {
  const fb = new FixtureBroker();
  const bars = await fb.getDailyBars(['SPY', 'NOPE']);
  assert.deepEqual(Object.keys(bars), ['SPY']);
  assert.ok(bars.SPY.length >= 260);
  const last = bars.SPY[bars.SPY.length - 1];
  assert.equal(last.c, 600);
  for(const k of ['t', 'o', 'h', 'l', 'c', 'v']) {
    assert.ok(k in last);
  }
  assert.ok(bars.SPY.every(b => b.l <= b.c && b.c <= b.h && b.v > 0));
  assert.deepEqual(await fb.getDailyBars(['SPY']), bars);
  const {news} = await fb.getNews(['SPY', 'AAPL'], 50);
  assert.ok(news.length >= 2);
  assert.ok(news.every(n => n.id && n.headline && n.created_at && Array.isArray(n.symbols)));
});

test('fred onSeriesError skips a failed series and keeps the rest', async () => {
  const KEY = 'fredsecretkey1234567890abcdef55';
  const f = fakeFetch({
    'series_id=DFF': fx('fred', 'dff.json'),
    'series_id=CPIAUCSL': fx('fred', 'cpiaucsl.json'),
    'series_id=UNRATE': fx('fred', 'dff.json'),
  });
  const failed = [];
  const onSeriesError = (series, err) => failed.push([series, err.message]);
  const rows = await fetchMacro({apiKey: KEY, fetchImpl: f, onSeriesError});
  assert.deepEqual(rows.map(r => r.series), ['DFF', 'CPIAUCSL', 'UNRATE']);
  assert.deepEqual(failed.map(x => x[0]), ['DGS10']);
  assert.ok(!failed[0][1].includes(KEY));
  await assert.rejects(() => fetchMacro({apiKey: KEY, fetchImpl: f}), /DGS10/);
});
