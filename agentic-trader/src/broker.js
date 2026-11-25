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
 * - cancelOrder() is the only other order write. It accepts only objects issued by the risk gate's approveCancel
 *   (isGateApprovedCancel), re-checks them here (assertCancellable: lowercase UUID order id, swg-/day- tag, reason
 *   allowed for that side and tag), and can only send DELETE /v2/orders/<uuid>. It never cancels an untagged order, and
 *   there is no cancel-all. It re-reads the order afterwards, because the order may have filled first, and because a
 *   failed DELETE (except 401/403, which throw) may still have reached Alpaca. Those reads are bounded (5 polls, one
 *   attempt and 5 s each): if none returns this order it throws CancelUnknownError (code CANCEL_UNKNOWN).
 * - Other reads (GET) retry up to twice on a network failure, timeout, 429, 502, 503 or 504; after a 429 they wait longer
 *   (Retry-After up to 10 s, else 2 s and 5 s). Writes (POST, PATCH, DELETE) make exactly one attempt, with one exception:
 *   a SELL order that got a 429, which Alpaca should not have accepted, is sent once more after 2 s, byte for byte the same (so
 *   with the same client order id). If Alpaca then refuses it as a duplicate it had accepted the first one after all: the error's
 *   mayHaveArrived is true. Nothing else that fails is ever sent again: it may have reached Alpaca.
 *
 * LIVE TRADING IS INTENTIONALLY NOT IMPLEMENTED. See README "Path to live" for what would be required
 * (explicit config flag + separate live key + interactive confirmation). Nothing here reads live keys or
 * knows a live endpoint.
 */

const {isGateApproved, isGateApprovedCancel} = require('./risk-gate');

const PAPER_TRADING_BASE_URL = 'https://paper-api.alpaca.markets';
const MARKET_DATA_BASE_URL = 'https://data.alpaca.markets';
// Module-private capabilities: only code in this file can perform the three write calls.
const ORDER_WRITE = Symbol('order-write');
const CONFIG_WRITE = Symbol('config-write');
const CANCEL_WRITE = Symbol('cancel-write');
// Marks a GET as a cancel poll or a quick quote or news read (one attempt, short timeout). Not a write capability: it unlocks nothing.
const POLL_READ = Symbol('poll-read');
// Module-private per-instance transport (fetch + auth headers + sleep). Not reachable as properties of the broker.
const transports = new WeakMap();
const ACTIVITIES_PAGE_SIZE = 100;
const ACTIVITIES_MAX_PAGES = 20;
const ORDERS_PAGE_SIZE = 500;
const ORDERS_MAX_PAGES = 20;
const BARS_MAX_PAGES = 10;
const BARS_MAX_SYMBOLS = 50;
const REQUEST_TIMEOUT_MS = 20000;
// Waits before the 2nd and 3rd attempt of a GET (except cancel polls), and those after a 429 without a usable Retry-After.
const READ_RETRY_DELAYS_MS = Object.freeze([500, 1500]);
const RATE_LIMIT_DELAYS_MS = Object.freeze([2000, 5000]);
const MAX_RETRY_AFTER_MS = 10000;
// Wait before a sell order that got a 429 is sent the second and last time. No other write is ever attempted twice.
const SELL_RESEND_DELAY_MS = 2000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const CANCEL_POLLS = 5;
const CANCEL_POLL_DELAY_MS = 400;
const CANCEL_POLL_TIMEOUT_MS = 5000;
const TERMINAL_ORDER_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced']);

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ORDER_ID_RE = new RegExp(`^${UUID_PATTERN}$`);
const CANCEL_PATH_RE = new RegExp(`^/v2/orders/${UUID_PATTERN}$`);
// Printable ASCII without the space: the only characters an API key can hold and an HTTP header carries unchanged.
const CREDENTIAL_RE = /^[\x21-\x7e]+$/;
// Broker-side copy of the gate's cancel rules (independent on purpose): "<reason> <side>" -> client_order_id pattern.
const CANCEL_TAGS = new Map([
  ['wash_conflict buy', /^(swg|day)-/],
  ['entry_expired buy', /^day-/],
  ['reprice_exit sell', /^day-/],
]);

// Broker-side copy of the per-side qty decimal limits (independent of the gate on purpose: defence in depth).
const MAX_QTY_DECIMALS = Object.freeze({buy: 4, sell: 9});

/**
 * A request that was refused here, before anything was sent, so it certainly did nothing at Alpaca.
 */
class NotSentError extends Error {}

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
    throw new NotSentError(`refusing to submit: qty ${String(qty).slice(0, 30)} cannot be formatted as a plain decimal`);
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
    throw new NotSentError(`refusing to submit: side ${String(side).slice(0, 20)} is not buy or sell (qty check)`);
  }
  const dp = MAX_QTY_DECIMALS[side];
  const scale = 10 ** dp;
  if(typeof qty !== 'number' || !Number.isFinite(qty) || !(qty > 0) || Math.round(qty * scale) / scale !== qty) {
    throw new NotSentError(`refusing to submit: qty ${String(qty).slice(0, 30)} is not a positive number with at most ${dp} decimals`);
  }
  return formatQty(qty, side);
}

/**
 * @description Broker-side cancel invariant: lowercase UUID order id, and a reason allowed for this side and tag. Throws
 *   otherwise. Independent of the risk gate on purpose (defence in depth).
 * @param {Object} cancel Gate-issued cancel.
 * @returns {string} The order id.
 */
function assertCancellable({orderId, clientOrderId, symbol, side, reason}) {
  if(typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) {
    throw new Error('refusing to cancel: order id is not a lowercase UUID');
  }
  if(typeof symbol !== 'string' || symbol === '') {
    throw new Error('refusing to cancel: order symbol unknown');
  }
  if(typeof reason !== 'string' || typeof side !== 'string') {
    throw new Error('refusing to cancel: reason and side must be strings');
  }
  const tag = CANCEL_TAGS.get(`${reason} ${side}`);
  if(!tag || typeof clientOrderId !== 'string' || !tag.test(clientOrderId)) {
    throw new Error(`refusing to cancel: ${reason.slice(0, 20)} is not allowed for this order's side and tag`);
  }
  return orderId;
}

/**
 * @description Waits. The default for PaperBroker's injectable sleep.
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>} Resolves after ms.
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @description Sends one HTTP request. Every call gets its own timeout signal.
 * @param {Object} transport Private transport {fetch, headers}.
 * @param {string} url Checked URL.
 * @param {string} method HTTP method.
 * @param {string} [payload] Serialised JSON body.
 * @param {number} [timeoutMs] Timeout.
 * @returns {Promise<Object>} Response (body not read yet). Rejects on a network failure or timeout.
 */
function send(transport, url, method, payload, timeoutMs = REQUEST_TIMEOUT_MS) {
  return transport.fetch(url, {
    method,
    headers: {...transport.headers, ...payload ? {'Content-Type': 'application/json'} : {}},
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * @description True for a status that is final for a GET: any 4xx except 429.
 * @param {number} status HTTP status.
 * @returns {boolean} Whether the request must not be repeated.
 */
const isFinalClientError = status => status >= 400 && status < 500 && status !== 429;

/**
 * @description How long a 429 asks to wait.
 * @param {Object} res Response.
 * @returns {number|null} ms, at most MAX_RETRY_AFTER_MS; null when it does not say (or says nothing usable)
 */
function retryAfterMs(res) {
  const value = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  if(typeof value !== 'string' || !value.trim()) {
    return null;
  }
  // Seconds, or a date.
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
}

/**
 * @description True for Alpaca's refusal of an order whose client order id it already has.
 * @param {number} status HTTP status.
 * @param {string} message Alpaca's message.
 * @returns {boolean} Whether it has an order with that id.
 */
const isDuplicateId = (status, message) => status === 422
  && /client[ _]?order[ _]?id/i.test(message) && /unique|duplicate|already/i.test(message);

/**
 * @description Sends an order: once, or, when it is a sell that got a 429, twice.
 * @param {Object} transport Private transport {fetch, headers, sleep}.
 * @param {string} url Checked URL.
 * @param {string} payload Serialised JSON body.
 * @param {boolean} isSell Whether the order is a sell.
 * @returns {Promise<{res: Object, text: string, isResent: (boolean|undefined)}>} Last response, or rejects with the last
 *   network failure.
 */
async function sendOrder(transport, url, payload, isSell) {
  const first = await send(transport, url, 'POST', payload);
  if(!isSell || first.status !== 429) {
    return {res: first, text: await first.text()};
  }
  await first.text().catch(() => '');
  const {sleep} = transport;
  await sleep(SELL_RESEND_DELAY_MS);
  const second = await send(transport, url, 'POST', payload);
  return {res: second, text: await second.text(), isResent: true};
}

/**
 * @description Attempts a GET up to 3 times (see READ_RETRY_DELAYS_MS), a cancel poll once with a short timeout, and
 *   any other method exactly once (orders: see sendOrder).
 * @param {Object} transport Private transport {fetch, headers, sleep}.
 * @param {string} url Checked URL.
 * @param {string} method HTTP method.
 * @param {string} [payload] Serialised JSON body.
 * @param {Object} [kind] {isPoll: whether this GET is a cancel poll, isSell: whether this POST is a sell order}.
 * @returns {Promise<{res: Object, text: string}>} Last response, or rejects with the last network failure.
 */
async function attemptWithReadRetries(transport, url, method, payload, {isPoll = false, isSell = false} = {}) {
  if(method === 'DELETE') {
    // Only the status matters, so a body that cannot be read must not hide it (a 401 is still a 401).
    const res = await send(transport, url, method, payload);
    return {res, text: await res.text().catch(() => '')};
  }
  if(method === 'POST') {
    return sendOrder(transport, url, payload, isSell);
  }
  if(method !== 'GET') {
    const res = await send(transport, url, method, payload);
    return {res, text: await res.text()};
  }
  if(isPoll) {
    const res = await send(transport, url, method, payload, CANCEL_POLL_TIMEOUT_MS);
    return {res, text: await res.text()};
  }
  const {sleep} = transport;
  for(const [i, normalDelay] of READ_RETRY_DELAYS_MS.entries()) {
    let res = null;
    let delay = normalDelay;
    try {
      // eslint-disable-next-line no-await-in-loop
      res = await send(transport, url, method, payload);
      if(res.status === 429) {
        delay = retryAfterMs(res) || RATE_LIMIT_DELAYS_MS[i];
      }
      // eslint-disable-next-line no-await-in-loop
      const text = await res.text();
      if(!RETRYABLE_STATUSES.has(res.status)) {
        return {res, text};
      }
    } catch(err) {
      // A thrown fetch, timeout or body-read failure: try again below, unless the status already settled it.
      if(res && isFinalClientError(res.status)) {
        throw err;
      }
    }
    // Called bare so it never receives the transport as `this`.
    // eslint-disable-next-line no-await-in-loop
    await sleep(delay);
  }
  const res = await send(transport, url, method, payload);
  return {res, text: await res.text()};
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
  /**
   * @param {string} message Message.
   * @param {number} status HTTP status.
   * @param {*} body Parsed body.
   */
  constructor(message, status, body) {
    super(message);
    this.mayHaveArrived = false; // a resent order that Alpaca already has (see sendOrder)
    this.status = status;
    this.body = body;
  }
}

/**
 * A cancel was requested, but no re-read of the order succeeded, so it may be open, filled or cancelled. Carries only
 * the ids: never the underlying error, whose text could quote a request header.
 */
class CancelUnknownError extends Error {
  /**
   * @param {string} orderId Alpaca order id.
   * @param {string} clientOrderId Client order id.
   */
  constructor(orderId, clientOrderId) {
    super(`cancel was requested but the order state is unknown: order ${orderId} (${clientOrderId})`);
    this.code = 'CANCEL_UNKNOWN';
    this.orderId = orderId;
    this.clientOrderId = clientOrderId;
  }
}

/**
 * @description The error for a read with more rows than this client pages through. A caller may retry a shorter range.
 * @param {string} message Message.
 * @returns {Error} error with code TOO_MANY_ROWS
 */
const tooManyRows = message => Object.assign(new Error(message), {code: 'TOO_MANY_ROWS'});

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
   * @param {Function} [sleepImpl] Waits ms between read retries and cancel polls (injected by tests).
   */
  constructor({keyId, secretKey}, fetchImpl = globalThis.fetch, sleepImpl = defaultSleep) {
    if(!keyId || !secretKey) {
      throw new Error('Alpaca paper credentials missing');
    }
    if([keyId, secretKey].some(v => typeof v !== 'string' || !CREDENTIAL_RE.test(v))) {
      // Checked here so a bad value never reaches fetch, whose error text would quote it.
      throw new Error('Alpaca paper credentials must be printable ASCII without spaces or line breaks');
    }
    if(/^AK/i.test(keyId)) {
      throw new Error('Refusing to start: this looks like an Alpaca LIVE key (starts with "AK"). Paper keys start with "PK".');
    }
    // Secrets, the fetch function and the sleep function live in a module-private WeakMap, not on the instance.
    transports.set(this, Object.freeze({
      fetch: fetchImpl,
      headers: Object.freeze({'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey}),
      sleep: sleepImpl,
    }));
    this.mode = 'paper';
  }

  /**
   * @description Performs a request against an allowed base URL. GETs retry; writes make exactly one attempt (but see sendOrder).
   * @param {string} base
   * @param {string} method
   * @param {string} pathAndQuery
   * @param {Object} [body]
   * @param {symbol} [capability] Module-private capability for a write, or POLL_READ for a cancel poll.
   * @returns {Promise<*>}
   */
  async request(base, method, pathAndQuery, body, capability) {
    if(method !== 'GET') {
      const isOrder = method === 'POST' && pathAndQuery === '/v2/orders' && capability === ORDER_WRITE;
      const isConfig = method === 'PATCH' && pathAndQuery === '/v2/account/configurations' && capability === CONFIG_WRITE;
      const isCancel = method === 'DELETE' && CANCEL_PATH_RE.test(pathAndQuery) && capability === CANCEL_WRITE;
      if(!isOrder && !isConfig && !isCancel) {
        throw new NotSentError(`refusing ${method} ${pathAndQuery.split('?')[0]}: not an allowed write`);
      }
    }
    if(base !== PAPER_TRADING_BASE_URL && base !== MARKET_DATA_BASE_URL) {
      throw new NotSentError('refusing request to non-paper base URL');
    }
    if(base === MARKET_DATA_BASE_URL && method !== 'GET') {
      throw new NotSentError('market data API is read-only');
    }
    if(typeof pathAndQuery !== 'string' || !/^\/v[0-9a-z]+\//.test(pathAndQuery) || pathAndQuery.includes('..')) {
      throw new NotSentError('refusing request: path must start with /v<N>/ and contain no ".."');
    }
    const url = `${base}${pathAndQuery}`;
    if(!url.startsWith(`${PAPER_TRADING_BASE_URL}/`) && !url.startsWith(`${MARKET_DATA_BASE_URL}/`)) {
      throw new NotSentError('refusing request: URL escaped the allowed base');
    }
    const transport = transports.get(this);
    if(!transport) {
      throw new NotSentError('broker transport missing');
    }
    const payload = body ? JSON.stringify(body) : undefined;
    const kind = {isPoll: capability === POLL_READ, isSell: capability === ORDER_WRITE && body.side === 'sell'};
    const {res, text, isResent} = await attemptWithReadRetries(transport, url, method, payload, kind);
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch(err) {
      parsed = {raw: text.slice(0, 500)};
    }
    if(!res.ok) {
      const msg = parsed && parsed.message ? parsed.message : `HTTP ${res.status}`;
      const error = new BrokerError(`Alpaca ${method} ${pathAndQuery.split('?')[0]} failed: ${msg}`, res.status, parsed);
      // Alpaca has the order it answered the first time with a 429.
      error.mayHaveArrived = isResent === true && isDuplicateId(res.status, String(msg));
      throw error;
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

  /**
   * @description Alpaca's market calendar: one row per session, {date, open, close} in New York time (half days included);
   *   days without a session are not listed.
   * @param {string} start First day, YYYY-MM-DD.
   * @param {string} end Last day, YYYY-MM-DD.
   * @returns {Promise<Object[]>} rows
   */
  async getCalendar(start, end) {
    if(![start, end].every(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))) {
      throw new Error('getCalendar needs two dates (YYYY-MM-DD)');
    }
    const rows = await this.trading('GET', `/v2/calendar?start=${start}&end=${end}`);
    if(!Array.isArray(rows)) {
      throw new Error('unexpected calendar response');
    }
    return rows;
  }

  getPositions() {
    return this.trading('GET', '/v2/positions'); 
  }

  getAsset(symbol) {
    return this.trading('GET', `/v2/assets/${encodeURIComponent(symbol)}`); 
  }

  /**
   * @description All open orders. Throws when the response is full, because it may be truncated.
   * @returns {Promise<Object[]>} Alpaca orders.
   */
  async getOpenOrders() {
    const rows = await this.trading('GET', `/v2/orders?status=open&limit=${ORDERS_PAGE_SIZE}&nested=false`);
    if(!Array.isArray(rows)) {
      throw new Error('unexpected open orders response');
    }
    if(rows.length >= ORDERS_PAGE_SIZE) {
      throw new Error(`${rows.length} open orders returned: the list may be truncated; refusing to use it`);
    }
    return rows;
  }

  /**
   * @description Every order submitted after `after`, oldest first, across pages, each id once. Alpaca's `after` is
   *   exclusive, so each page restarts 1 ms before the last order seen: orders sharing a submitted_at across a page
   *   boundary are read again and de-duplicated, never lost. Throws rather than return a possibly truncated list.
   * @param {Date} after
   * @param {Date} [until] Only orders submitted before this instant.
   * @returns {Promise<Object[]>} Alpaca orders. Rejects with code TOO_MANY_ROWS when there are too many to page through.
   */
  async getOrdersSince(after, until) {
    const out = [];
    const seen = new Set();
    let cursor = after;
    for(let page = 0; page < ORDERS_MAX_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await this.trading('GET', `/v2/orders?status=all&limit=${ORDERS_PAGE_SIZE}&direction=asc`
        + `&after=${encodeURIComponent(cursor.toISOString())}${until ? `&until=${encodeURIComponent(until.toISOString())}` : ''}`);
      if(!Array.isArray(rows)) {
        throw new Error('unexpected orders response');
      }
      const fresh = rows.filter((o) => {
        const id = o && o.id;
        // A row without an id cannot be de-duplicated; it is passed on for the caller to reject.
        const isNew = !id || !seen.has(id);
        seen.add(id);
        return isNew;
      });
      out.push(...fresh);
      if(rows.length < ORDERS_PAGE_SIZE) {
        return out;
      }
      const last = rows[rows.length - 1];
      const lastMs = Date.parse(last && last.submitted_at);
      if(Number.isNaN(lastMs)) {
        throw new Error('orders page full but its last order has no submitted_at; refusing to use a truncated list');
      }
      if(!fresh.length) {
        throw new Error('cannot page past a full page of orders with one submitted_at; refusing to use a truncated list');
      }
      cursor = new Date(Math.max(lastMs - 1, after.getTime()));
    }
    throw tooManyRows(`more than ${ORDERS_MAX_PAGES} pages of orders; refusing to use a truncated list`);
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
   * @param {Date} [until] Only activities before this instant.
   * @returns {Promise<Object[]>} Rejects with code TOO_MANY_ROWS when there are too many to page through.
   */
  async getFillActivitiesSince(after, until) {
    const out = [];
    let pageToken = null;
    for(let page = 0; page < ACTIVITIES_MAX_PAGES; page += 1) {
      const q = `/v2/account/activities/FILL?direction=desc&page_size=${ACTIVITIES_PAGE_SIZE}`
        + `&after=${encodeURIComponent(after.toISOString())}${until ? `&until=${encodeURIComponent(until.toISOString())}` : ''}`
        + `${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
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
    throw tooManyRows(`more than ${ACTIVITIES_PAGE_SIZE * ACTIVITIES_MAX_PAGES} fill activities in the lookback window; refusing to estimate settled cash`);
  }

  /**
   * @param {string[]} symbols
   * @param {Object} [opts]
   * @param {boolean} [opts.quick] One attempt with a short timeout (a second look at prices before an exit).
   */
  async getSnapshots(symbols, {quick = false} = {}) {
    if(!symbols.length) {
      return {};
    }
    const p = `/v2/stocks/snapshots?feed=iex&symbols=${encodeURIComponent(symbols.join(','))}`;
    return this.request(MARKET_DATA_BASE_URL, 'GET', p, undefined, quick ? POLL_READ : undefined);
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
   * @description 5-minute IEX bars, extended hours included. At most 50 symbols a request; every page is read.
   * @param {string[]} symbols
   * @param {Date} start The first bar's earliest start.
   * @returns {Promise<Object>} map symbol -> bars {t, o, h, l, c, v, vw}, oldest first; only symbols that were asked for and
   *   have some. Rejects with code TOO_MANY_ROWS rather than return a truncated list.
   */
  async getIntradayBars(symbols, start) {
    const out = {};
    const from = encodeURIComponent(start.toISOString());
    for(let i = 0; i < symbols.length; i += BARS_MAX_SYMBOLS) {
      const chunk = symbols.slice(i, i + BARS_MAX_SYMBOLS);
      const q = `/v2/stocks/bars?feed=iex&timeframe=5Min&limit=10000&adjustment=split&symbols=${encodeURIComponent(chunk.join(','))}`
        + `&start=${from}`;
      let token = null;
      for(let page = 0; page === 0 || token; page += 1) {
        if(page >= BARS_MAX_PAGES) {
          throw tooManyRows(`more than ${BARS_MAX_PAGES} pages of 5-minute bars; refusing to use a truncated list`);
        }
        // eslint-disable-next-line no-await-in-loop
        const res = await this.data(`${q}${token ? `&page_token=${encodeURIComponent(token)}` : ''}`);
        for(const [sym, bars] of Object.entries(res.bars || {})) {
          if(chunk.includes(sym) && Array.isArray(bars)) {
            out[sym] = (out[sym] || []).concat(bars);
          }
        }
        token = res.next_page_token;
      }
    }
    return out;
  }

  /**
   * @param {string[]} symbols
   * @param {number} limit
   * @param {Object} [opts]
   * @param {boolean} [opts.quick] One attempt with a short timeout (the caller retries).
   */
  getNews(symbols, limit = 20, {quick = false} = {}) {
    const p = `/v1beta1/news?limit=${limit}&sort=desc&symbols=${encodeURIComponent(symbols.join(','))}`;
    return this.request(MARKET_DATA_BASE_URL, 'GET', p, undefined, quick ? POLL_READ : undefined);
  }

  /**
   * @description Most active stocks by trade count (Alpaca screener, read-only).
   * @param {number} [top] How many (integer 1-50, default 20).
   * @returns {Promise<Object>} {most_actives: [...]}
   */
  getMostActives(top = 20) {
    return this.data(`/v1beta1/screener/stocks/most-actives?by=trades&top=${clampTop(top)}`);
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
   * @description Submits a gate-approved order. Anything not produced by the risk gate is refused (NotSentError). A sell that
   *   Alpaca answers with a 429 is sent once more after 2 s.
   * @param {Object} approved
   * @returns {Promise<Object>} Alpaca order
   */
  submitOrder(approved) {
    if(!isGateApproved(approved)) {
      throw new NotSentError('refusing to submit an order that did not come from the risk gate');
    }
    const {symbol, side, qty, limitPrice, clientOrderId} = approved;
    const qtyString = assertSubmittableQty(qty, side);
    if(!(side === 'buy' || side === 'sell') || !(limitPrice > 0) || typeof clientOrderId !== 'string' || !clientOrderId) {
      throw new NotSentError('refusing to submit: approved order failed broker-side invariant check');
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

  /**
   * @description Cancels one order with a gate-issued cancel, then re-reads it. Anything not issued by approveCancel
   *   is refused. The DELETE is sent once. A 401 or 403 throws; after any other failure (404 and 422 for an order
   *   already filled or cancelled, 429, 5xx, a timeout, a network error) the re-read decides, because Alpaca may have
   *   acted on it. Bounded: at most 1 DELETE and 5 GETs. A failed or unusable read, or a read of another order, uses
   *   up its poll; if all 5 fail it throws CancelUnknownError (code CANCEL_UNKNOWN).
   * @param {Object} cancel Frozen cancel from the risk gate's approveCancel.
   * @returns {Promise<Object>} The last good re-read of the Alpaca order. It may have filled first, or still not be
   *   terminal (even untouched, if the DELETE failed) after the polls: the caller must check its status and filled_qty.
   */
  async cancelOrder(cancel) {
    if(!isGateApprovedCancel(cancel)) {
      throw new Error('refusing to cancel: the cancel did not come from the risk gate');
    }
    const orderId = assertCancellable(cancel);
    const path = `/v2/orders/${orderId}`;
    const transport = transports.get(this);
    if(!transport) {
      throw new Error('broker transport missing');
    }
    const {sleep} = transport;
    try {
      await this.trading('DELETE', path, undefined, CANCEL_WRITE);
    } catch(err) {
      if(err instanceof BrokerError && (err.status === 401 || err.status === 403)) {
        throw err;
      }
    }
    let order = null;
    for(let poll = 0; poll < CANCEL_POLLS; poll += 1) {
      if(poll > 0) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(CANCEL_POLL_DELAY_MS);
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const read = await this.trading('GET', path, undefined, POLL_READ);
        // An empty or unparseable body, or another order's, says nothing about this order: a failed poll.
        if(read && read.id === orderId && typeof read.status === 'string') {
          order = read;
        }
      } catch(err) {
        // A failed poll: the next one may succeed.
      }
      if(order && TERMINAL_ORDER_STATUSES.has(order.status)) {
        return order;
      }
    }
    if(!order) {
      throw new CancelUnknownError(orderId, cancel.clientOrderId);
    }
    return order;
  }
}

module.exports = {
  PaperBroker,
  BrokerError,
  NotSentError,
  CancelUnknownError,
  PAPER_TRADING_BASE_URL,
  MARKET_DATA_BASE_URL,
  assertLiveTradingUnavailable,
  assertSubmittableQty,
  assertCancellable,
  formatQty,
  clampTop,
};
