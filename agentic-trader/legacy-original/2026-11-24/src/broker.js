/*
 * Minimal Alpaca REST client for the PAPER environment only.
 *
 * - The trading base URL is a hardcoded constant. There is no constructor option, env var or config key
 *   that can change it. Every request asserts the URL it is about to call starts with that constant
 *   (trading) or the market-data constant (read-only quotes/bars/news).
 * - Key IDs starting with "AK" (Alpaca live keys) are refused outright.
 * - submitOrder() accepts only objects produced by the risk gate (isGateApproved) and builds the request
 *   body itself: always type=limit, time_in_force=day, extended_hours=false, and a qty that is positive, finite
 *   and has at most 4 (buy) or 9 (sell) decimal places (assertSubmittableQty), sent as a plain decimal string.
 *
 * LIVE TRADING IS INTENTIONALLY NOT IMPLEMENTED. See README "Path to live" for what would be required
 * (explicit config flag + separate live key + interactive confirmation). Nothing here reads live keys or
 * knows a live endpoint.
 */

const {isGateApproved} = require('./risk-gate');

const PAPER_TRADING_BASE_URL = 'https://paper-api.alpaca.markets';
const MARKET_DATA_BASE_URL = 'https://data.alpaca.markets';
// Module-private capabilities: only code in this file can perform the two write calls.
const ORDER_WRITE = Symbol('order-write');
const CONFIG_WRITE = Symbol('config-write');
// Module-private per-instance transport (fetch + auth headers). Not reachable as properties of the broker.
const transports = new WeakMap();
const ACTIVITIES_PAGE_SIZE = 100;
const ACTIVITIES_MAX_PAGES = 20;

// Broker-side copy of the per-side qty decimal limits (independent of the gate on purpose: defence in depth).
const MAX_QTY_DECIMALS = Object.freeze({buy: 4, sell: 9});

/**
 * @description Formats a qty as a plain decimal string (never exponent notation), trailing zeros trimmed.
 *   Throws if the string would not round-trip to exactly the same number.
 * @param {number} qty Quantity.
 * @param {string} side 'buy' or 'sell'.
 * @returns {string} e.g. 1e-7 -> "0.0000001", 3 -> "3".
 */
function formatQty(qty, side) {
  const dp = MAX_QTY_DECIMALS[side === 'sell' ? 'sell' : 'buy'];
  let s = qty.toFixed(dp);
  if(s.includes('.')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  if(!/^\d+(\.\d+)?$/.test(s) || Number(s) !== qty) {
    throw new Error(`refusing to submit: qty ${String(qty).slice(0, 30)} cannot be formatted as a plain decimal`);
  }
  return s;
}

/**
 * @description Broker-side qty invariant: side is buy or sell, and qty is a positive, finite number with at most
 *   4 (buy) or 9 (sell) decimal places. Throws otherwise. Independent of the risk gate on purpose (defence in depth).
 * @param {*} qty Quantity from a gate-approved order.
 * @param {string} side 'buy' or 'sell'.
 * @returns {string} The qty formatted for the order body (see formatQty).
 */
function assertSubmittableQty(qty, side) {
  if(side !== 'buy' && side !== 'sell') {
    throw new Error(`refusing to submit: side ${String(side).slice(0, 20)} is not buy or sell (qty check)`);
  }
  const dp = MAX_QTY_DECIMALS[side];
  const scale = 10 ** dp;
  if(typeof qty !== 'number' || !Number.isFinite(qty) || !(qty > 0) || Math.round(qty * scale) / scale !== qty) {
    throw new Error(`refusing to submit: qty ${String(qty).slice(0, 30)} is not a positive number with at most ${dp} decimals`);
  }
  return formatQty(qty, side);
}

/**
 * @description Screener `top` parameter: an integer in 1..50, default 20 for anything non-numeric.
 * @param {*} top Requested count.
 * @returns {number} Clamped integer.
 */
function clampTop(top) {
  const n = Math.trunc(Number(top));
  return Number.isFinite(n) ? Math.max(1, Math.min(50, n)) : 20;
}

class BrokerError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * @description Throws: documents (and enforces) that live trading cannot be reached in this build.
 */
function assertLiveTradingUnavailable() {
  throw new Error('Live trading is not implemented in this build. It would require: (1) risk-limits.json '
    + 'liveTrading.enabled=true with mode "live" in a root-owned limits file, (2) a separate live key stored '
    + 'apart from the paper key, and (3) an interactive typed confirmation per session. None of these code paths exist.');
}

class PaperBroker {
  /**
   * @param {Object} creds
   * @param {string} creds.keyId
   * @param {string} creds.secretKey
   * @param {Function} [fetchImpl]
   */
  constructor({keyId, secretKey}, fetchImpl = globalThis.fetch) {
    if(!keyId || !secretKey) {
      throw new Error('Alpaca paper credentials missing');
    }
    if(/^AK/i.test(keyId)) {
      throw new Error('Refusing to start: this looks like an Alpaca LIVE key (starts with "AK"). Paper keys start with "PK".');
    }
    // Secrets and the fetch function live in a module-private WeakMap, not on the instance.
    transports.set(this, Object.freeze({
      fetch: fetchImpl,
      headers: Object.freeze({'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey}),
    }));
    this.mode = 'paper';
  }

  /**
   * @description Performs a request against an allowed base URL.
   * @param {string} base
   * @param {string} method
   * @param {string} pathAndQuery
   * @param {Object} [body]
   * @returns {Promise<*>}
   */
  async request(base, method, pathAndQuery, body, capability) {
    if(method !== 'GET') {
      const isOrder = method === 'POST' && pathAndQuery === '/v2/orders' && capability === ORDER_WRITE;
      const isConfig = method === 'PATCH' && pathAndQuery === '/v2/account/configurations' && capability === CONFIG_WRITE;
      if(!isOrder && !isConfig) {
        throw new Error(`refusing ${method} ${pathAndQuery.split('?')[0]}: not an allowed write`);
      }
    }
    if(base !== PAPER_TRADING_BASE_URL && base !== MARKET_DATA_BASE_URL) {
      throw new Error('refusing request to non-paper base URL');
    }
    if(base === MARKET_DATA_BASE_URL && method !== 'GET') {
      throw new Error('market data API is read-only');
    }
    if(typeof pathAndQuery !== 'string' || !/^\/v[0-9a-z]+\//.test(pathAndQuery) || pathAndQuery.includes('..')) {
      throw new Error('refusing request: path must start with /v<N>/ and contain no ".."');
    }
    const url = `${base}${pathAndQuery}`;
    if(!url.startsWith(`${PAPER_TRADING_BASE_URL}/`) && !url.startsWith(`${MARKET_DATA_BASE_URL}/`)) {
      throw new Error('refusing request: URL escaped the allowed base');
    }
    const transport = transports.get(this);
    if(!transport) {
      throw new Error('broker transport missing');
    }
    const res = await transport.fetch(url, {
      method,
      headers: {...transport.headers, ...body ? {'Content-Type': 'application/json'} : {}},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch(err) {
      parsed = {raw: text.slice(0, 500)};
    }
    if(!res.ok) {
      const msg = parsed && parsed.message ? parsed.message : `HTTP ${res.status}`;
      throw new BrokerError(`Alpaca ${method} ${pathAndQuery.split('?')[0]} failed: ${msg}`, res.status, parsed);
    }
    return parsed;
  }

  trading(method, p, body, capability) {
    return this.request(PAPER_TRADING_BASE_URL, method, p, body, capability);
  }

  data(p) {
    return this.request(MARKET_DATA_BASE_URL, 'GET', p);
  }

  getAccount() {
    return this.trading('GET', '/v2/account'); 
  }

  getAccountConfigurations() {
    return this.trading('GET', '/v2/account/configurations'); 
  }

  /**
   * @description Only used to tighten safety settings (no margin, no shorting, no options).
   * @param {Object} patch
   */
  patchAccountConfigurations(patch) {
    const allowed = {max_margin_multiplier: '1', no_shorting: true, max_options_trading_level: 0};
    for(const [k, v] of Object.entries(patch)) {
      if(!(k in allowed) || allowed[k] !== v) {
        throw new Error(`refusing account configuration change ${k}=${v}: only safety-tightening changes are allowed`);
      }
    }
    return this.trading('PATCH', '/v2/account/configurations', patch, CONFIG_WRITE);
  }

  getClock() {
    return this.trading('GET', '/v2/clock'); 
  }

  getPositions() {
    return this.trading('GET', '/v2/positions'); 
  }

  getAsset(symbol) {
    return this.trading('GET', `/v2/assets/${encodeURIComponent(symbol)}`); 
  }

  getOpenOrders() {
    return this.trading('GET', '/v2/orders?status=open&limit=500&nested=false'); 
  }

  /**
   * @param {Date} after
   */
  getOrdersSince(after) {
    return this.trading('GET', `/v2/orders?status=all&limit=500&direction=asc&after=${encodeURIComponent(after.toISOString())}`);
  }

  getOrder(id) {
    return this.trading('GET', `/v2/orders/${encodeURIComponent(id)}`); 
  }

  /**
   * @param {Date} after
   */
  /**
   * @description All FILL activities since `after`, paginated. Throws (which halts the cycle) rather than
   *   return a possibly truncated list.
   * @param {Date} after
   * @returns {Promise<Object[]>}
   */
  async getFillActivitiesSince(after) {
    const out = [];
    let pageToken = null;
    for(let page = 0; page < ACTIVITIES_MAX_PAGES; page += 1) {
      const q = `/v2/account/activities/FILL?direction=desc&page_size=${ACTIVITIES_PAGE_SIZE}`
        + `&after=${encodeURIComponent(after.toISOString())}${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
      // eslint-disable-next-line no-await-in-loop
      const rows = await this.trading('GET', q);
      if(!Array.isArray(rows)) {
        throw new Error('unexpected activities response');
      }
      out.push(...rows);
      if(rows.length < ACTIVITIES_PAGE_SIZE) {
        return out;
      }
      pageToken = rows[rows.length - 1].id;
      if(!pageToken) {
        throw new Error('activities page full but no id to paginate from; refusing to use a truncated list');
      }
    }
    throw new Error(`more than ${ACTIVITIES_PAGE_SIZE * ACTIVITIES_MAX_PAGES} fill activities in the lookback window; refusing to estimate settled cash`);
  }

  /**
   * @param {string[]} symbols
   */
  async getSnapshots(symbols) {
    if(!symbols.length) {
      return {};
    }
    return this.data(`/v2/stocks/snapshots?feed=iex&symbols=${encodeURIComponent(symbols.join(','))}`);
  }

  /**
   * @param {string[]} symbols
   * @param {Date} start
   */
  async getDailyBars(symbols, start) {
    if(!symbols.length) {
      return {};
    }
    const out = {};
    let token = null;
    for(let page = 0; page < 10; page += 1) {
      const q = `/v2/stocks/bars?feed=iex&timeframe=1Day&limit=10000&adjustment=split&symbols=${encodeURIComponent(symbols.join(','))}`
        + `&start=${encodeURIComponent(start.toISOString())}${token ? `&page_token=${encodeURIComponent(token)}` : ''}`;
      // eslint-disable-next-line no-await-in-loop
      const res = await this.data(q);
      for(const [sym, bars] of Object.entries(res.bars || {})) {
        out[sym] = (out[sym] || []).concat(bars);
      }
      token = res.next_page_token;
      if(!token) {
        break;
      }
    }
    return out;
  }

  /**
   * @param {string[]} symbols
   * @param {number} limit
   */
  getNews(symbols, limit = 20) {
    return this.data(`/v1beta1/news?limit=${limit}&sort=desc&symbols=${encodeURIComponent(symbols.join(','))}`);
  }

  /**
   * @description Most active stocks by dollar volume (Alpaca screener, read-only).
   * @param {number} [top] How many (integer 1-50, default 20).
   * @returns {Promise<Object>} {most_actives: [...]}
   */
  getMostActives(top = 20) {
    return this.data(`/v1beta1/screener/stocks/most-actives?by=dollar_volume&top=${clampTop(top)}`);
  }

  /**
   * @description Top market movers (gainers/losers) from the Alpaca screener (read-only).
   * @param {number} [top] How many of each (integer 1-50, default 20).
   * @returns {Promise<Object>} {gainers: [...], losers: [...]}
   */
  getMovers(top = 20) {
    return this.data(`/v1beta1/screener/stocks/movers?top=${clampTop(top)}`);
  }

  /**
   * @description Submits a gate-approved order. Anything not produced by the risk gate is refused.
   * @param {Object} approved
   * @returns {Promise<Object>} Alpaca order
   */
  submitOrder(approved) {
    if(!isGateApproved(approved)) {
      throw new Error('refusing to submit an order that did not come from the risk gate');
    }
    const {symbol, side, qty, limitPrice, clientOrderId} = approved;
    const qtyString = assertSubmittableQty(qty, side);
    if(!(side === 'buy' || side === 'sell') || !(limitPrice > 0) || typeof clientOrderId !== 'string' || !clientOrderId) {
      throw new Error('refusing to submit: approved order failed broker-side invariant check');
    }
    return this.trading('POST', '/v2/orders', {
      symbol,
      qty: qtyString,
      side,
      type: 'limit',
      time_in_force: 'day',
      limit_price: limitPrice.toFixed(2),
      extended_hours: false,
      client_order_id: clientOrderId,
    }, ORDER_WRITE);
  }
}

module.exports = {
  PaperBroker,
  BrokerError,
  PAPER_TRADING_BASE_URL,
  MARKET_DATA_BASE_URL,
  assertLiveTradingUnavailable,
  assertSubmittableQty,
  formatQty,
  clampTop,
};
