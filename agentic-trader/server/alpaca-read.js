/*
 * Read-only Alpaca client for the app server.
 *
 * - Fixed to the PAPER trading base URL and the market-data URL; neither is configurable.
 * - Every request is a GET. There is no generic request method and no way to send a body.
 * - Key IDs starting with "AK" (live keys) are refused.
 * - This module must never import src/broker.js (guarded by test/server-core.test.js).
 */

const PAPER_TRADING_BASE_URL = 'https://paper-api.alpaca.markets';
const MARKET_DATA_BASE_URL = 'https://data.alpaca.markets';
const REQUEST_TIMEOUT_MS = 10000;
const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.]{0,9}$/;
const MAX_BAR_PAGES = 20;
const NEWS_PARAMS = Object.freeze(['symbols', 'start', 'end', 'limit']);
const FEEDS = Object.freeze(['iex', 'sip']);

/**
 * @description Validates a market-data feed name.
 * @param {*} feed
 * @param {boolean} [optional] Allow undefined (Alpaca's default).
 * @returns {(string|undefined)}
 */
function checkFeed(feed, optional = false) {
  if(optional && feed === undefined) {
    return undefined;
  }
  if(!FEEDS.includes(feed)) {
    throw new Error(`unsupported feed ${JSON.stringify(String(feed).slice(0, 12))}`);
  }
  return feed;
}

/**
 * @description Builds a query string from plain values, skipping null/undefined.
 * @param {Object} params
 * @returns {string} '' or '?a=1&b=2'
 */
function queryString(params = {}) {
  const q = new URLSearchParams();
  for(const [k, v] of Object.entries(params)) {
    if(v !== undefined && v !== null && v !== '') {
      if(!['string', 'number', 'boolean'].includes(typeof v)) {
        throw new Error(`query parameter ${k} must be a plain value`);
      }
      q.set(k, String(v));
    }
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

/**
 * @description Validates and joins symbols.
 * @param {string[]} symbols
 * @returns {string} comma-joined symbols
 */
function symbolList(symbols) {
  if(!Array.isArray(symbols) || !symbols.length) {
    throw new Error('symbols must be a non-empty array');
  }
  for(const s of symbols) {
    if(typeof s !== 'string' || !SYMBOL_PATTERN.test(s)) {
      throw new Error(`invalid symbol ${JSON.stringify(String(s).slice(0, 12))}`);
    }
  }
  return symbols.join(',');
}

/**
 * @description Creates the GET-only client.
 * @param {Object} opts
 * @param {string} opts.keyId Alpaca PAPER key id (from loadAlpacaPaperCredentials()).
 * @param {string} opts.secretKey Alpaca PAPER secret.
 * @param {Function} [opts.fetchImpl] fetch-compatible function (tests).
 * @param {number} [opts.timeoutMs]
 * @returns {Readonly<Object>} client with getAccount, getPositions, getOpenOrders, getPortfolioHistory,
 *   getActivities, getBars, getLatestTrades, getSnapshots, getAsset, getNews
 */
function createAlpacaRead({keyId, secretKey, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS} = {}) {
  if(!keyId || !secretKey) {
    throw new Error('Alpaca paper credentials are required');
  }
  if(/^AK/i.test(keyId)) {
    throw new Error('Refusing to start: this looks like an Alpaca LIVE key (starts with "AK"). Paper keys start with "PK".');
  }
  const headers = Object.freeze({'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey, 'accept': 'application/json'});

  /**
   * @description GETs base + path + query and returns parsed JSON. Non-2xx throws an Error carrying `upstreamStatus`
   *   (never `status`, so the app maps it to 502, not to a client error).
   * @param {string} base One of the two fixed base URLs.
   * @param {string} p Path starting with '/'.
   * @param {Object} [params] Query parameters.
   * @returns {Promise<*>}
   */
  async function get(base, p, params) {
    if(base !== PAPER_TRADING_BASE_URL && base !== MARKET_DATA_BASE_URL) {
      throw new Error('refusing request to a non-paper base URL');
    }
    const url = `${base}${p}${queryString(params)}`;
    if(!url.startsWith(`${base}/`)) {
      throw new Error('refusing request: URL escaped the allowed base');
    }
    const res = await fetchImpl(url, {method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs)});
    if(!res.ok) {
      const err = new Error(`alpaca GET ${p} failed with HTTP ${res.status}`);
      err.upstreamStatus = res.status;
      throw err;
    }
    return res.json();
  }

  const trading = (p, params) => get(PAPER_TRADING_BASE_URL, p, params);
  const data = (p, params) => get(MARKET_DATA_BASE_URL, p, params);

  /**
   * @description Historical bars for several symbols, following next_page_token (Alpaca pages 10,000 bars).
   * @param {string[]} symbols
   * @param {{timeframe: string, start?: string, end?: string, feed?: string, onExtraPage?: Function}} opts onExtraPage:
   *   called before each request after the first (the server's budget charges it; a throw stops the paging)
   * @returns {Promise<Object<string, Object[]>>} bars keyed by symbol
   */
  async function getBars(symbols, {timeframe, start, end, feed, onExtraPage} = {}) {
    const list = symbolList(symbols);
    checkFeed(feed, true);
    const out = {};
    let pageToken;
    for(let page = 0; page < MAX_BAR_PAGES; page++) {
      if(page > 0 && onExtraPage) {
        onExtraPage();
      }
      // eslint-disable-next-line no-await-in-loop
      const body = await data('/v2/stocks/bars', {symbols: list, timeframe, start, end, feed, limit: 10000, page_token: pageToken});
      for(const [sym, bars] of Object.entries((body && body.bars) || {})) {
        out[sym] = (out[sym] || []).concat(bars || []);
      }
      pageToken = body && body.next_page_token;
      if(!pageToken) {
        break;
      }
    }
    return out;
  }

  /**
   * @description One asset (for its display name).
   * @param {string} symbol
   * @returns {Promise<Object>} Alpaca asset
   */
  async function getAsset(symbol) {
    symbolList([symbol]);
    return trading(`/v2/assets/${symbol}`);
  }

  /**
   * @description Alpaca news (headlines for `news:<id>` sources). Only symbols, start, end and limit are accepted.
   * @param {{symbols: string[], start?: string, end?: string, limit?: number}} params
   * @returns {Promise<{news: Object[]}>}
   */
  async function getNews(params = {}) {
    const extra = Object.keys(params).filter(k => !NEWS_PARAMS.includes(k));
    if(extra.length) {
      throw new Error(`unsupported news parameter ${extra[0]}`);
    }
    const {symbols, start, end, limit} = params;
    return data('/v1beta1/news', {symbols: symbolList(symbols), start, end, limit});
  }

  return Object.freeze({
    getAccount: () => trading('/v2/account'),
    getPositions: () => trading('/v2/positions'),
    getOpenOrders: () => trading('/v2/orders', {status: 'open', limit: 500}),
    getPortfolioHistory: (params = {}) => trading('/v2/account/portfolio/history', params),
    getActivities: (params = {}) => trading('/v2/account/activities', params),
    getBars,
    getLatestTrades: async symbols => data('/v2/stocks/trades/latest', {symbols: symbolList(symbols), feed: 'iex'}),
    getSnapshots: async (symbols, {feed = 'iex'} = {}) => data('/v2/stocks/snapshots', {symbols: symbolList(symbols), feed: checkFeed(feed)}),
    getAsset,
    getNews,
  });
}

module.exports = {createAlpacaRead, PAPER_TRADING_BASE_URL, MARKET_DATA_BASE_URL};
