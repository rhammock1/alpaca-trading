/*
 * SEC EDGAR client: filings, Form 4 insider activity and XBRL fundamentals. Read-only, throttled to <= 8 req/s,
 * sends a declared User-Agent (SEC requirement) and refuses any host except www.sec.gov / data.sec.gov.
 * Every metric that cannot be computed reliably is null (never guessed).
 */

const fs = require('fs');
const path = require('path');
const {STATE_DIR} = require('../src/paths');

const TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const ALLOWED_PREFIXES = ['https://www.sec.gov/', 'https://data.sec.gov/'];
const TICKER_CACHE_MS = 7 * 86400e3;
const DAY_MS = 86400e3;
// Duration classes (days) of year-to-date facts: 3, 6 and 9 months.
const YTD_CLASSES = [[80, 100], [170, 195], [260, 285]];
const ITEM_DESCRIPTIONS = Object.freeze({
  2.02: 'Results of Operations',
  1.01: 'Material Agreement',
  5.02: 'Officer/Director Change',
  7.01: 'Reg FD',
  8.01: 'Other Events',
  2.01: 'Acquisition/Disposition',
  1.03: 'Bankruptcy',
  4.02: 'Non-Reliance on Financials',
});

/**
 * @description Rounds to 2 decimals.
 * @param {number} n Number.
 * @returns {number} Rounded.
 */
const round2 = n => Number(n.toFixed(2));

/**
 * @description Percent growth from prior to current; null unless both are finite and prior is positive.
 * @param {number|null} cur Current.
 * @param {number|null} prior Prior.
 * @returns {number|null} Percent.
 */
function growthPct(cur, prior) {
  if(cur === null || prior === null || !(prior > 0)) {
    return null;
  }
  return round2(((cur / prior) - 1) * 100);
}

/**
 * @description Days between two ISO dates.
 * @param {string} a Later date.
 * @param {string} b Earlier date.
 * @returns {number} Days.
 */
const daysBetween = (a, b) => (Date.parse(a) - Date.parse(b)) / DAY_MS;

/**
 * @description De-duplicates duration facts by (start,end), keeping the most recently filed.
 * @param {Object[]} rows XBRL fact rows.
 * @returns {Object[]} Unique rows.
 */
function uniqueFacts(rows) {
  const byKey = new Map();
  for(const r of rows) {
    if(r && r.end && Number.isFinite(r.val)) {
      const k = `${r.start || ''}|${r.end}`;
      const old = byKey.get(k);
      if(!old || String(r.filed || '') >= String(old.filed || '')) {
        byKey.set(k, r);
      }
    }
  }
  return [...byKey.values()];
}

/**
 * @description Sum of the 4 newest consecutive standalone quarterly (~90 day) facts, only if the newest one ends at
 *   `end` (so stale data is never returned as current).
 * @param {Object[]} quarters Quarterly facts sorted newest first.
 * @param {string} end Required newest period end.
 * @returns {number|null} Sum or null.
 */
function quarterSum(quarters, end) {
  const last4 = quarters.slice(0, 4);
  if(last4.length < 4 || last4[0].end !== end) {
    return null;
  }
  const ok = last4.every((r, i) => i === 0 || (daysBetween(last4[i - 1].end, r.end) >= 80
    && daysBetween(last4[i - 1].end, r.end) <= 100));
  return ok ? last4.reduce((sum, r) => sum + r.val, 0) : null;
}

/**
 * @description Trailing-twelve-month value for the newest period ending on or before maxEnd. XBRL has no standalone
 *   Q4 fact, so for a year-to-date period (3, 6 or 9 months) TTM = latest FY + current YTD - prior-year YTD (matching
 *   duration). If the newest fact is itself a full fiscal year, TTM is that FY. Failing the YTD inputs, falls back to
 *   4 consecutive standalone quarters ending at the newest period. Otherwise null (never guessed).
 * @param {Object[]} rows XBRL duration facts.
 * @param {string} maxEnd ISO date upper bound on period end.
 * @returns {{value: number, end: string}|null} TTM.
 */
function ttmAt(rows, maxEnd) {
  const dur = r => daysBetween(r.end, r.start);
  const facts = uniqueFacts(rows).filter(r => r.start && r.end <= maxEnd);
  const annuals = facts.filter(r => dur(r) >= 350 && dur(r) <= 380);
  const sorted = facts.filter(r => annuals.includes(r) || YTD_CLASSES.some(([lo, hi]) => dur(r) >= lo && dur(r) <= hi))
    .sort((x, y) => y.end.localeCompare(x.end) || dur(y) - dur(x));
  const [top] = sorted;
  if(!top) {
    return null;
  }
  if(annuals.includes(top)) {
    return {value: top.val, end: top.end};
  }
  const fy = annuals.find(r => Math.abs(daysBetween(top.start, r.end) - 1) <= 10);
  const prior = facts.find(r => r !== top && Math.abs(dur(r) - dur(top)) <= 15
    && Math.abs(daysBetween(top.end, r.end) - 365) <= 15);
  if(fy && prior) {
    return {value: fy.val + top.val - prior.val, end: top.end};
  }
  const quarters = facts.filter(r => dur(r) >= 80 && dur(r) <= 100).sort((x, y) => y.end.localeCompare(x.end));
  const q = quarterSum(quarters, top.end);
  return q === null ? null : {value: q, end: top.end};
}

/**
 * @description TTM now and a year earlier for a duration concept.
 * @param {Object[]} rows XBRL duration facts.
 * @returns {{cur: {value: number, end: string}|null, prior: number|null}} Values.
 */
function ttmPair(rows) {
  const cur = ttmAt(rows, '9999-12-31');
  if(!cur) {
    return {cur: null, prior: null};
  }
  const ref = new Date(Date.parse(cur.end) - (365 * DAY_MS)).toISOString().slice(0, 10);
  const maxEnd = new Date(Date.parse(ref) + (20 * DAY_MS)).toISOString().slice(0, 10);
  const p = ttmAt(rows, maxEnd);
  const prior = p && Math.abs(daysBetween(p.end, ref)) <= 20 ? p.value : null;
  return {cur, prior};
}

/**
 * @description Latest instant (balance-sheet) fact.
 * @param {Object[]} rows XBRL instant facts.
 * @returns {{value: number, end: string}|null} Latest.
 */
function latestInstant(rows) {
  const valid = (rows || [])
    .filter(r => r && r.end && Number.isFinite(r.val))
    .sort((a, b) => b.end.localeCompare(a.end));
  return valid.length ? {value: valid[0].val, end: valid[0].end} : null;
}

/**
 * @description Picks the units array for a us-gaap concept (first concept in `names` with data, latest end wins).
 * @param {Object} gaap us-gaap facts.
 * @param {string[]} names Concept names.
 * @param {string} unit Unit key.
 * @returns {Object[]} Rows (possibly empty).
 */
function conceptRows(gaap, names, unit) {
  let best = [];
  let bestEnd = '';
  for(const n of names) {
    const rows = gaap[n] && gaap[n].units && gaap[n].units[unit];
    if(Array.isArray(rows) && rows.length) {
      const end = rows.reduce((m, r) => (r.end > m ? r.end : m), '');
      if(end > bestEnd) {
        best = rows;
        bestEnd = end;
      }
    }
  }
  return best;
}

/**
 * @description Sums Form 4 non-derivative P/S transactions from XML.
 * @param {string} xml Form 4 XML text.
 * @returns {{purchases: number, purchaseUsd: number, sales: number, saleUsd: number}} Totals.
 */
function parseForm4(xml) {
  const out = {purchases: 0, purchaseUsd: 0, sales: 0, saleUsd: 0};
  const blocks = String(xml).match(/<nonDerivativeTransaction>[\s\S]*?<\/nonDerivativeTransaction>/g) || [];
  for(const b of blocks) {
    const [, code] = /<transactionCode>\s*([A-Z])\s*<\/transactionCode>/.exec(b) || [];
    const shares = Number((/<transactionShares>\s*<value>\s*([0-9.,]+)\s*<\/value>/.exec(b) || [])[1]);
    const price = Number((/<transactionPricePerShare>\s*<value>\s*([0-9.,]+)\s*<\/value>/.exec(b) || [])[1]);
    if((code === 'P' || code === 'S') && Number.isFinite(shares) && Number.isFinite(price)) {
      const usd = shares * price;
      if(code === 'P') {
        out.purchases += 1;
        out.purchaseUsd += usd;
      } else {
        out.sales += 1;
        out.saleUsd += usd;
      }
    }
  }
  out.purchaseUsd = round2(out.purchaseUsd);
  out.saleUsd = round2(out.saleUsd);
  return out;
}

class EdgarClient {
  /**
   * @param {Object} opts Options.
   * @param {string} opts.userAgent Declared UA, e.g. "Name email@host" (required by SEC).
   * @param {Function} [opts.fetchImpl] fetch.
   * @param {string} [opts.cacheDir] Cache directory (default state/cache).
   * @param {Function} [opts.now] Clock returning a Date.
   * @param {number} [opts.minIntervalMs] Minimum spacing between requests (default 125 ms = 8 req/s).
   */
  constructor({userAgent, fetchImpl = globalThis.fetch, cacheDir, now = () => new Date(), minIntervalMs = 125} = {}) {
    if(!userAgent || typeof userAgent !== 'string') {
      throw new Error('EdgarClient requires a userAgent (SEC needs a declared contact, e.g. "Name email@example.com")');
    }
    this.userAgent = userAgent;
    this.fetchImpl = fetchImpl;
    this.cacheDir = cacheDir || path.join(STATE_DIR, 'cache');
    this.now = now;
    this.minIntervalMs = minIntervalMs;
    this.lastRequestAt = 0;
    this.chain = Promise.resolve();
  }

  /**
   * @description Waits so requests are spaced at least minIntervalMs apart (serialised).
   * @returns {Promise<void>} Resolves when a request may proceed.
   */
  throttle() {
    const slot = this.chain.then(async () => {
      const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
      if(wait > 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, wait);
        });
      }
      this.lastRequestAt = Date.now();
    });
    this.chain = slot.catch(() => {});
    return slot;
  }

  /**
   * @description GET a SEC URL as text.
   * @param {string} url Must start with https://www.sec.gov/ or https://data.sec.gov/.
   * @returns {Promise<string>} Body.
   */
  async get(url) {
    if(typeof url !== 'string' || !ALLOWED_PREFIXES.some(p => url.startsWith(p))) {
      throw new Error('refusing EDGAR request: host is not www.sec.gov or data.sec.gov');
    }
    await this.throttle();
    const res = await this.fetchImpl(url, {
      headers: {'User-Agent': this.userAgent, 'Accept-Encoding': 'gzip, deflate'},
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if(res.url && !ALLOWED_PREFIXES.some(pre => res.url.startsWith(pre))) {
      throw new Error('refusing EDGAR response: final URL is not www.sec.gov or data.sec.gov');
    }
    if(!res.ok) {
      throw new Error(`EDGAR GET ${url.split('?')[0]} failed: HTTP ${res.status}`);
    }
    return res.text();
  }

  /**
   * @description GET a SEC URL as JSON.
   * @param {string} url SEC URL.
   * @returns {Promise<Object>} Parsed JSON.
   */
  async getJson(url) {
    return JSON.parse(await this.get(url));
  }

  /**
   * @description Ticker to CIK map, cached 7 days under cacheDir.
   * @returns {Promise<Object<string, string>>} symbol -> 10-digit CIK.
   */
  async tickerMap() {
    if(this.tickers) {
      return this.tickers;
    }
    const file = path.join(this.cacheDir, 'company_tickers.json');
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if(cached && cached.map && this.now().getTime() - cached.fetchedAt < TICKER_CACHE_MS) {
        this.tickers = cached.map;
        return this.tickers;
      }
    } catch(err) {
      // no usable cache
    }
    const raw = await this.getJson(TICKERS_URL);
    const map = {};
    for(const e of Object.values(raw)) {
      if(e && e.ticker && Number.isFinite(Number(e.cik_str))) {
        map[String(e.ticker).toUpperCase()] = String(e.cik_str).padStart(10, '0');
      }
    }
    fs.mkdirSync(this.cacheDir, {recursive: true});
    fs.writeFileSync(file, JSON.stringify({fetchedAt: this.now().getTime(), map}));
    this.tickers = map;
    return map;
  }

  /**
   * @description 10-digit zero-padded CIK for a ticker.
   * @param {string} symbol Ticker.
   * @returns {Promise<string|null>} CIK or null if unknown.
   */
  async cikFor(symbol) {
    const map = await this.tickerMap();
    return map[String(symbol).toUpperCase()] || null;
  }

  /**
   * @description Recent filings from the submissions feed.
   * @param {string} symbol Ticker.
   * @param {Object} [opts] Options.
   * @param {number} [opts.sinceDays] Lookback days.
   * @param {string[]} [opts.forms] Form types to include.
   * @returns {Promise<Object[]>} {id, form, filedAt, items, description, url, primaryDocument}, newest first.
   */
  async recentFilings(symbol, {sinceDays = 30, forms = ['8-K', '10-Q', '10-K', '4']} = {}) {
    const cik = await this.cikFor(symbol);
    if(!cik) {
      return [];
    }
    const sub = await this.getJson(`https://data.sec.gov/submissions/CIK${cik}.json`);
    const r = (sub.filings && sub.filings.recent) || {};
    const acc = r.accessionNumber || [];
    const cutoff = new Date(this.now().getTime() - (sinceDays * DAY_MS)).toISOString().slice(0, 10);
    const out = [];
    for(let i = 0; i < acc.length; i += 1) {
      const form = (r.form || [])[i];
      const filedAt = (r.filingDate || [])[i];
      if(forms.includes(form) && filedAt >= cutoff) {
        const items = (r.items || [])[i] || '';
        const doc = (r.primaryDocument || [])[i] || '';
        const codes = items.split(',').map(s => s.trim()).filter(Boolean);
        const description = form === '8-K'
          ? codes.map(c => ITEM_DESCRIPTIONS[c]).filter(Boolean).join('; ') || 'Other 8-K item'
          : `Form ${form}`;
        out.push({
          id: `edgar:${acc[i]}`,
          form,
          filedAt,
          items,
          description,
          url: `https://www.sec.gov/Archives/edgar/data/${String(Number(cik))}/${acc[i].replace(/-/g, '')}/${doc}`,
          primaryDocument: doc,
        });
      }
    }
    return out.sort((a, b) => b.filedAt.localeCompare(a.filedAt));
  }

  /**
   * @description Open-market insider purchases and sales from recent Form 4s.
   * @param {string} symbol Ticker.
   * @param {Object} [opts] Options.
   * @param {number} [opts.sinceDays] Lookback days.
   * @param {number} [opts.maxDocs] Maximum Form 4 documents to read.
   * @returns {Promise<Object>} {id, purchases, purchaseUsd, sales, saleUsd, skipped, partial}.
   */
  async insiderSummary(symbol, {sinceDays = 90, maxDocs = 20} = {}) {
    const filings = (await this.recentFilings(symbol, {sinceDays, forms: ['4']})).slice(0, maxDocs);
    const total = {purchases: 0, purchaseUsd: 0, sales: 0, saleUsd: 0};
    let skipped = 0;
    for(const f of filings) {
      // Form 4 primary docs are often 'xslF345X05/form4.xml' (HTML render): use the raw XML path instead.
      const dir = f.url.slice(0, f.url.length - f.primaryDocument.length);
      const raw = `${dir}${f.primaryDocument.replace(/^xsl[^/]*\//, '')}`;
      try {
        // eslint-disable-next-line no-await-in-loop
        const p = parseForm4(await this.get(raw));
        total.purchases += p.purchases;
        total.purchaseUsd += p.purchaseUsd;
        total.sales += p.sales;
        total.saleUsd += p.saleUsd;
      } catch(err) {
        skipped += 1;
      }
    }
    return {
      id: `edgar:form4:${String(symbol).toUpperCase()}@${this.now().toISOString().slice(0, 10)}`,
      purchases: total.purchases,
      purchaseUsd: round2(total.purchaseUsd),
      sales: total.sales,
      saleUsd: round2(total.saleUsd),
      skipped,
      partial: skipped > 0,
    };
  }

  /**
   * @description Fundamentals from XBRL companyfacts; any metric that cannot be computed is null.
   * @param {string} symbol Ticker.
   * @returns {Promise<Object>} {id, revenueTtm, revenueGrowthYoYPct, epsTtm, epsGrowthYoYPct, grossMarginPct,
   *   liabilitiesToEquity, cashUsd, asOf}.
   */
  async fundamentals(symbol) {
    const id = `edgar:facts:${String(symbol).toUpperCase()}@${this.now().toISOString().slice(0, 10)}`;
    const empty = {
      id,
      revenueTtm: null,
      revenueGrowthYoYPct: null,
      epsTtm: null,
      epsGrowthYoYPct: null,
      grossMarginPct: null,
      liabilitiesToEquity: null,
      cashUsd: null,
      asOf: null,
    };
    const cik = await this.cikFor(symbol);
    if(!cik) {
      return empty;
    }
    const facts = await this.getJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`);
    const gaap = (facts.facts && facts.facts['us-gaap']) || {};
    const revNames = ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet'];
    const rev = ttmPair(conceptRows(gaap, revNames, 'USD'));
    const eps = ttmPair(conceptRows(gaap, ['EarningsPerShareDiluted'], 'USD/shares'));
    const gp = ttmAt(conceptRows(gaap, ['GrossProfit'], 'USD'), '9999-12-31');
    const liab = latestInstant(conceptRows(gaap, ['Liabilities'], 'USD'));
    const equity = latestInstant(conceptRows(gaap, ['StockholdersEquity'], 'USD'));
    const cash = latestInstant(conceptRows(gaap, ['CashAndCashEquivalentsAtCarryingValue'], 'USD'));
    const grossMargin = gp && rev.cur && gp.end === rev.cur.end && rev.cur.value > 0
      ? round2((gp.value / rev.cur.value) * 100) : null;
    const leverage = liab && equity && liab.end === equity.end && equity.value > 0
      ? round2(liab.value / equity.value) : null;
    const revCur = rev.cur ? rev.cur.value : null;
    const epsCur = eps.cur ? eps.cur.value : null;
    return {
      id,
      revenueTtm: revCur,
      revenueGrowthYoYPct: growthPct(revCur, rev.prior),
      epsTtm: epsCur === null ? null : round2(epsCur),
      epsGrowthYoYPct: growthPct(epsCur, eps.prior),
      grossMarginPct: grossMargin,
      liabilitiesToEquity: leverage,
      cashUsd: cash ? cash.value : null,
      asOf: (rev.cur || eps.cur || {}).end || null,
    };
  }
}

module.exports = {EdgarClient, parseForm4, ITEM_DESCRIPTIONS};
