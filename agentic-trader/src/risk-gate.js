/*
 * DETERMINISTIC RISK GATE (v2)
 *
 * Every order the system submits must come out of evaluate(). Plans (written by Claude) are turned into
 * "intents" by code; this module decides, using plain code, frozen limits and a broker snapshot built by code
 * (never by the LLM), whether each intent becomes an order.
 *
 * Allowed:
 *   - BUY  of an eligible (see eligibility.js), active, tradable US equity/ETF, limit order, regular hours, paid
 *          only from min(estimated settled non-margin cash, sleeve cash) minus the reserve, within all budget limits.
 *          The sleeve (snapshot.sleeve, see sleeve.js) is the trader's own $1,000-style account inside the paper
 *          account; both figures already net out open buy orders. Fractional quantity (at most
 *          4 decimals) only when limits.allowFractional and the asset is fractionable; otherwise whole shares.
 *          Position size is scaled by confidence (maxPositionUsdFor).
 *   - SELL of shares already held long, up to min(qty, qty_available), at most 9 decimals (Alpaca's maximum, so a
 *          full exit leaves no dust). qty_available must be known. With blockSameDaySells (every agent but a sandboxOnly one
 *          has it, see agents.js) the bought-today list must be too, and shares bought today stay: at most qty_available less the quantity bought today (snapshot.boughtTodayQty, exact
 *          units; unknown: none of a symbol bought today) may be sold (same-day.js). No eligibility or confidence check:
 *          we must always be able to exit a position we hold. Nor is asset metadata needed: a sell is refused only when it
 *          says that the asset is not tradable.
 * Rejected: everything else (shorting, options, crypto, margin, notional orders, market orders, extended hours,
 *          unknown fields, malformed values...).
 *
 * Halts are split in two (the close is the clock's next_close, so a half day's is earlier):
 *   - haltReasons: everything stops (kill switch, account guard, stale snapshot, market closed or within
 *     noSellsMinutesBeforeClose of its close, settled cash unknown, positions/orders unknown, disallowed positions, a
 *     snapshot of the other agent's).
 *   - buyHaltReasons: buys are rejected, sells continue (within noNewBuysMinutesBeforeClose, daily loss, sticky daily halt,
 *     drawdown halt, day P&L unknown, orders-today unknown, sleeve unknown, account check unknown, snapshot.buyHalts, or any
 *     buy-only snapshot field missing).
 * - Counted: maxProposalsPerCycle and maxOrdersPerDay only ever stop buys. A batch's sells do not count toward the first; they
 *   count toward the second, but not for an agent whose profile says capCountsBuysOnly (its snapshot's count is of buys too).
 * - Per symbol (the account is shared, see account-session.js): no buys in a disputed symbol (snapshot.disputed) or one in
 *     snapshot.buyBlocks; no sells in a symbol disputed as `short`. Any open order of the agent's own blocks a buy of its
 *     symbol, an open sell a second sell; other conflicts are conflicts.js's business.
 *
 * Approved orders are frozen objects registered in a private WeakSet. The broker refuses any order
 * object that isGateApproved() does not recognise, so the only path to the order API goes through here.
 *
 * Cancels are the one other write. approveCancel() issues a frozen cancel object, registered in a second private
 * WeakSet (a cancel is never a submittable order, nor the reverse), for one open order tagged swg- or day-. Orders
 * with neither tag are never cancelled. The reason must fit the order:
 *   - wash_conflict: a buy of either agent.   - entry_expired: a day- buy.   - reprice_exit: a day- sell.
 * Halts don't apply: cancelling only withdraws an order this system placed.
 */

const {SYMBOL_RE, assertLimitsOf} = require('./limits');
const {eligibilityReasons, hasAssetName} = require('./eligibility');
const {openBuyNotionalOf} = require('./sleeve');
const {getAgent, assertKnownAgent} = require('./agents');
const {SAME_DAY_REASON, sellableToday} = require('./same-day');

const approvedRegistry = new WeakSet();
const cancelRegistry = new WeakSet();

const ALLOWED_INTENT_KEYS = new Set(['symbol', 'side', 'qty', 'limit_price', 'kind', 'plan_entry_id', 'confidence', 'rationale']);
const REQUIRED_INTENT_KEYS = ['symbol', 'side', 'qty', 'limit_price', 'kind', 'plan_entry_id', 'rationale'];
const BUY_KINDS = new Set(['entry', 'add']);
const SELL_KINDS = new Set(['trim', 'exit', 'stop', 'target']);
const OPTION_SYMBOL_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const CRYPTO_HINT_RE = /\/|^(BTC|ETH|SOL|DOGE|LTC|XRP|USDT|USDC|AVAX|SHIB|ADA)(USD|USDT|USDC)?$|(USD|USDT|USDC)$/;
const SHORT_SIDES = new Set(['short', 'sell_short', 'short_sell', 'sellshort', 'sell short']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PRICE = 1000000;
const MAX_PLAN_ENTRY_ID_LENGTH = 100;
const CLIENT_ORDER_ID_MAX = 48;
const ORDER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORDER_PREFIX_RE = /^(swg|day)-/;
const OPEN_ORDER_STATUSES = new Set([
  'new', 'accepted', 'pending_new', 'accepted_for_bidding', 'partially_filled', 'held',
]);
// Cancel reason -> the side and agent prefixes it may be used for.
const CANCEL_RULES = new Map([
  ['wash_conflict', Object.freeze({side: 'buy', prefixes: Object.freeze(['swg', 'day'])})],
  ['entry_expired', Object.freeze({side: 'buy', prefixes: Object.freeze(['day'])})],
  ['reprice_exit', Object.freeze({side: 'sell', prefixes: Object.freeze(['day'])})],
]);
// Tolerance for float noise in dollar cap comparisons (far below a cent).
const EPS = 1e-6;

/**
 * @description True if obj was produced by this gate's evaluate() in this process.
 * @param {Object} obj Candidate order object.
 * @returns {boolean} Whether it is a registered gate approval.
 */
function isGateApproved(obj) {
  return !!obj && typeof obj === 'object' && approvedRegistry.has(obj);
}

/**
 * @description True if obj is a cancel issued by this gate's approveCancel() in this process.
 * @param {Object} obj Candidate cancel object.
 * @returns {boolean} Whether it is a registered gate-issued cancel.
 */
function isGateApprovedCancel(obj) {
  return !!obj && typeof obj === 'object' && cancelRegistry.has(obj);
}

/**
 * @description Rounds a buy price DOWN to the cent (never makes a buy more expensive).
 * @param {number} x Price.
 * @returns {number} Rounded price.
 */
const floorCents = x => Math.floor((x * 100) + 1e-9) / 100;

/**
 * @description Rounds a sell price UP to the cent (never makes a sell cheaper).
 * @param {number} x Price.
 * @returns {number} Rounded price.
 */
const ceilCents = x => Math.ceil((x * 100) - 1e-9) / 100;

// Maximum qty decimal places per side: buys 4, sells 9 (Alpaca's maximum, so a whole fractional position can exit).
const QTY_DECIMALS = Object.freeze({buy: 4, sell: 9});

/**
 * @description True when qty is a finite number with at most `dp` decimal places. Never rounds the qty itself.
 * @param {*} qty Quantity.
 * @param {number} dp Maximum decimal places.
 * @returns {boolean} Whether the quantity has at most dp decimals.
 */
function hasAtMostDecimals(qty, dp) {
  const scale = 10 ** dp;
  return typeof qty === 'number' && Number.isFinite(qty) && Math.round(qty * scale) / scale === qty;
}

/**
 * @description Parses a numeric string/number from the broker. Returns NaN on garbage.
 * @param {*} v Raw value.
 * @returns {number} Parsed number or NaN.
 */
function num(v) {
  if(typeof v === 'number') {
    return v;
  }
  if(typeof v === 'string' && v.trim() !== '') {
    return Number(v);
  }
  return NaN;
}

/**
 * @description True for a plain (non-array) object.
 * @param {*} v Value.
 * @returns {boolean} Whether v is a plain object.
 */
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * @description Own-property lookup that never reads the prototype chain.
 * @param {Object} obj Container.
 * @param {string} key Key.
 * @returns {*} Value or undefined.
 */
const own = (obj, key) => (isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);

/**
 * @description Maximum position size in USD for a given confidence:
 *   maxPositionPctOfBudget x maxDeployedCapitalUsd x clamp((confidence - 0.5) / 0.4, 0.25, 1).
 * @param {number} confidence 0..1.
 * @param {Object} limits Frozen limits.
 * @returns {number} Maximum position value in USD (0 for a non-finite confidence).
 */
function maxPositionUsdFor(confidence, limits) {
  if(typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return 0;
  }
  const scale = Math.min(Math.max((confidence - 0.5) / 0.4, 0.25), 1);
  return limits.maxPositionPctOfBudget * limits.maxDeployedCapitalUsd * scale;
}

/**
 * @description Builds the client order id: <agent prefix><cycleId>-<kind>-<index>, at most 48 chars. Non-alphanumerics
 *   are stripped from cycleId so the kind is always the third dash-separated segment; cycleId is truncated (not the
 *   kind). The prefix comes only from a known profile object; anything else throws.
 * @param {string} cycleId Cycle id.
 * @param {string} kind Intent kind.
 * @param {number} index Intent index in the batch.
 * @param {Object} [agent] Profile from getAgent. Default swing.
 * @returns {string} Client order id.
 */
function buildClientOrderId(cycleId, kind, index, agent = getAgent('swing')) {
  assertKnownAgent(agent);
  const {prefix} = agent;
  const suffix = `-${kind}-${index}`;
  const clean = String(cycleId).replace(/[^A-Za-z0-9]/g, '') || 'cycle';
  const room = CLIENT_ORDER_ID_MAX - prefix.length - suffix.length;
  return `${prefix}${clean.slice(0, room)}${suffix}`.slice(0, CLIENT_ORDER_ID_MAX);
}

/**
 * @description Checks that apply to the whole batch. Any reason here halts every intent, sells included.
 * @param {Object} snapshot Broker snapshot.
 * @param {Object} limits Frozen limits.
 * @param {Date} now Current time.
 * @param {Object} agent Profile.
 * @returns {string[]} halt reasons
 */
function batchHaltReasons(snapshot, limits, now, agent) {
  const reasons = [];
  if(!isPlainObject(snapshot)) {
    return ['missing broker snapshot'];
  }
  if(snapshot.agentId !== agent.id) {
    // Positions, orders and counts are one agent's own.
    return [`the snapshot is not the ${agent.id} agent's`];
  }
  if(snapshot.killSwitchActive !== false) {
    reasons.push('kill switch active (or kill-switch state unknown)');
  }
  if(!snapshot.accountGuard || snapshot.accountGuard.ok !== true) {
    const why = snapshot.accountGuard && Array.isArray(snapshot.accountGuard.reasons) ? snapshot.accountGuard.reasons.join('; ') : 'not run';
    reasons.push(`account checks failed: ${why}`);
  }
  const takenAt = Date.parse(snapshot.takenAt);
  const snapshotAgeSec = (now.getTime() - takenAt) / 1000;
  if(!Number.isFinite(takenAt) || snapshotAgeSec > limits.maxSnapshotAgeSeconds || takenAt > now.getTime() + 5000) {
    reasons.push('broker snapshot is stale or has an invalid timestamp');
  }
  const {clock} = snapshot;
  if(!clock || clock.is_open !== true) {
    reasons.push('market is not open (regular hours only)');
  } else {
    const nextClose = Date.parse(clock.next_close);
    if(!Number.isFinite(nextClose)) {
      reasons.push('market close time unknown');
    } else if((nextClose - now.getTime()) / 60000 < limits.noSellsMinutesBeforeClose) {
      reasons.push(`within ${limits.noSellsMinutesBeforeClose} minutes of market close`);
    }
  }
  const settled = num(snapshot.settledCashUsd);
  if(!Number.isFinite(settled) || settled < 0) {
    reasons.push('settled cash unknown or negative');
  }
  if(!Array.isArray(snapshot.positions) || !Array.isArray(snapshot.openOrders)) {
    reasons.push('positions or open orders unknown');
  }
  return reasons;
}

/**
 * @description Why the snapshot's sleeve can't be used for buys, or null when it can. No coercion: cash must be a
 *   finite number and `known` exactly true.
 * @param {*} sleeve snapshot.sleeve ({known, reasons, cashUsd, equityUsd}).
 * @returns {(string|null)} reason, or null when the sleeve is usable
 */
function sleeveUnknownReason(sleeve) {
  if(!isPlainObject(sleeve)) {
    return 'missing from snapshot';
  }
  if(sleeve.known !== true) {
    const listed = Array.isArray(sleeve.reasons) ? sleeve.reasons.filter(r => typeof r === 'string') : [];
    return listed.length ? listed.join('; ') : 'not computed';
  }
  if(typeof sleeve.cashUsd !== 'number' || !Number.isFinite(sleeve.cashUsd)) {
    return 'sleeve cash is not a finite number';
  }
  return null;
}

/**
 * @description Checks that halt buys only (sells continue). Missing buy-only state fails closed here.
 * @param {Object} snapshot Broker snapshot (already passed batchHaltReasons).
 * @param {Object} limits Frozen limits.
 * @param {Date} now Current time.
 * @returns {string[]} buy-halt reasons
 */
function buyHaltReasonsFor(snapshot, limits, now) {
  const reasons = [];
  if(!((Date.parse(snapshot.clock.next_close) - now.getTime()) / 60000 >= limits.noNewBuysMinutesBeforeClose)) {
    reasons.push(`within ${limits.noNewBuysMinutesBeforeClose} minutes of market close`);
  }
  if(snapshot.dailyHaltActive !== false) {
    reasons.push('trading halted for the day (daily loss limit) or halt state unknown');
  }
  const dayPnl = num(snapshot.dayPnlUsd);
  if(!Number.isFinite(dayPnl)) {
    reasons.push('day P&L unknown');
  } else if(dayPnl <= -limits.dailyLossLimitUsd) {
    reasons.push(`daily loss limit reached (day P&L ${dayPnl.toFixed(2)} <= -${limits.dailyLossLimitUsd})`);
  }
  if(snapshot.drawdownHaltActive !== false) {
    reasons.push('drawdown halt active (or drawdown state unknown); run cli.js resume after review');
  }
  const ordersToday = num(snapshot.ordersSubmittedToday);
  if(!Number.isInteger(ordersToday) || ordersToday < 0) {
    reasons.push('orders-submitted-today count unknown');
  }
  const week = snapshot.buySymbolsThisWeek;
  if(!Array.isArray(week) || !week.every(s => typeof s === 'string')) {
    reasons.push('buy symbols this week unknown');
  }
  if(!isPlainObject(snapshot.lossCooldownUntil)) {
    reasons.push('loss cooldown state unknown');
  }
  if(limits.rebuyCooldownMinutes !== null && !isPlainObject(snapshot.lossFillTimes)) {
    reasons.push('when losses were last taken is unknown');
  }
  if(!isPlainObject(snapshot.avgDollarVolume20d)) {
    reasons.push('average dollar volume data unknown');
  }
  if(typeof snapshot.todayEtDate !== 'string' || !DATE_RE.test(snapshot.todayEtDate)) {
    reasons.push('today\'s ET date unknown');
  }
  const why = sleeveUnknownReason(snapshot.sleeve);
  if(why) {
    reasons.push(`sleeve unknown: ${why}`);
  }
  if(!isPlainObject(snapshot.disputed)) {
    reasons.push('account check unknown');
  }
  if(Array.isArray(snapshot.buyHalts)) {
    reasons.push(...snapshot.buyHalts.map(String));
  }
  const unpriced = snapshot.positions.filter(p => p && p.market_value === null).map(p => p.symbol);
  if(unpriced.length && !why) { // an unknown sleeve already says so
    reasons.push(`no market value for ${unpriced.join(', ')}`);
  }
  return reasons;
}

/**
 * @description Shape validation of one intent. No coercion: wrong types are rejected.
 * @param {*} p Raw intent.
 * @returns {string[]} reasons
 */
function shapeReasons(p) {
  if(!isPlainObject(p)) {
    return ['malformed intent: not an object'];
  }
  const reasons = [];
  for(const k of Object.getOwnPropertyNames(p)) {
    if(!ALLOWED_INTENT_KEYS.has(k)) {
      reasons.push(`malformed intent: unexpected field "${String(k).slice(0, 40)}" (order type/class/margin/etc. are not controllable)`);
    }
  }
  if(Object.getPrototypeOf(p) !== Object.prototype && Object.getPrototypeOf(p) !== null) {
    reasons.push('malformed intent: unexpected prototype');
  }
  for(const k of REQUIRED_INTENT_KEYS) {
    if(!Object.prototype.hasOwnProperty.call(p, k)) {
      reasons.push(`malformed intent: missing "${k}"`);
    }
  }
  if(reasons.length) {
    return reasons;
  }

  const {symbol, side, qty, kind} = p;
  const limitPrice = p.limit_price;

  if(typeof side !== 'string') {
    reasons.push('malformed intent: side must be a string');
  } else if(SHORT_SIDES.has(side.toLowerCase())) {
    reasons.push('shorting is not allowed');
  } else if(side !== 'buy' && side !== 'sell') {
    reasons.push(`unsupported side "${side.slice(0, 20)}" (only "buy" or "sell")`);
  }

  if(typeof kind !== 'string' || (!BUY_KINDS.has(kind) && !SELL_KINDS.has(kind))) {
    reasons.push(`malformed intent: unsupported kind "${String(kind).slice(0, 20)}"`);
  } else if(side === 'buy' && !BUY_KINDS.has(kind)) {
    reasons.push(`malformed intent: kind "${kind}" is not a buy kind`);
  } else if(side === 'sell' && !SELL_KINDS.has(kind)) {
    reasons.push(`malformed intent: kind "${kind}" is not a sell kind`);
  }

  if(typeof symbol !== 'string') {
    reasons.push('malformed intent: symbol must be a string');
  } else if(OPTION_SYMBOL_RE.test(symbol)) {
    reasons.push('options are not allowed');
  } else if(CRYPTO_HINT_RE.test(symbol)) {
    reasons.push('crypto is not allowed');
  } else if(!SYMBOL_RE.test(symbol)) {
    reasons.push(`invalid symbol "${symbol.slice(0, 20)}" (plain uppercase US equity symbols only)`);
  }

  if(typeof qty !== 'number' || !Number.isFinite(qty)) {
    reasons.push('malformed intent: qty must be a finite number');
  } else if(qty <= 0) {
    reasons.push('qty must be positive');
  } else {
    const dp = side === 'sell' ? QTY_DECIMALS.sell : QTY_DECIMALS.buy;
    if(!hasAtMostDecimals(qty, dp)) {
      reasons.push(`qty ${qty} has more than ${dp} decimal places`);
    }
  }

  if(typeof limitPrice !== 'number' || !Number.isFinite(limitPrice)) {
    reasons.push('malformed intent: limit_price must be a finite number');
  } else if(limitPrice <= 0) {
    reasons.push('limit_price must be positive');
  } else if(limitPrice > MAX_PRICE) {
    reasons.push('limit_price is implausibly large');
  }

  if(typeof p.plan_entry_id !== 'string' || p.plan_entry_id === '' || p.plan_entry_id.length > MAX_PLAN_ENTRY_ID_LENGTH) {
    reasons.push(`malformed intent: plan_entry_id must be a non-empty string of at most ${MAX_PLAN_ENTRY_ID_LENGTH} chars`);
  }
  if(typeof p.rationale !== 'string') {
    reasons.push('malformed intent: rationale must be a string');
  }

  const hasConfidence = Object.prototype.hasOwnProperty.call(p, 'confidence') && p.confidence !== undefined;
  if(hasConfidence) {
    if(typeof p.confidence !== 'number' || !Number.isFinite(p.confidence)) {
      reasons.push('malformed intent: confidence must be a number');
    } else if(p.confidence < 0 || p.confidence > 1) {
      reasons.push('malformed intent: confidence must be between 0 and 1');
    }
  } else if(side === 'buy') {
    reasons.push('malformed intent: confidence is required for buys');
  }
  return reasons;
}

/**
 * @description Builds the per-batch accounting state from the snapshot.
 * @param {Object} snapshot Broker snapshot.
 * @returns {Object} state
 */
function initialState(snapshot) {
  const positions = new Map();
  let longMarketValue = 0;
  const badPositions = [];
  for(const pos of snapshot.positions) {
    const qty = pos ? num(pos.qty) : NaN;
    // null: an agent's own shares that Alpaca has no price for. Unlike garbage it stops buys only (buyHaltReasonsFor).
    const mv = pos && pos.market_value === null ? 0 : num(pos && pos.market_value);
    if(!pos || typeof pos.symbol !== 'string' || !Number.isFinite(qty) || !Number.isFinite(mv)) {
      badPositions.push('unparseable position');
    } else {
      if(qty < 0 || pos.side === 'short' || mv < 0) {
        badPositions.push(`short position in ${pos.symbol}`);
      }
      if(pos.asset_class && pos.asset_class !== 'us_equity') {
        badPositions.push(`non-equity position ${pos.symbol} (${pos.asset_class})`);
      }
      if(positions.has(pos.symbol)) {
        badPositions.push(`duplicate position rows for ${pos.symbol}`);
      }
      longMarketValue += Math.max(mv, 0);
      positions.set(pos.symbol, pos);
    }
  }
  const openBuyNotionalBySymbol = new Map();
  const openOrderSymbols = new Set();
  // Symbols with an open order that is not certainly a buy: an own open buy does not stand in a sell's way (conflicts.js
  // cancels it first), an own open sell does.
  const openSellSymbols = new Set();
  const openBuySymbols = new Set(); // symbols with an open order that is not certainly a sell
  let openBuyNotional = 0;
  for(const o of snapshot.openOrders) {
    if(!o || typeof o.symbol !== 'string') {
      badPositions.push('unparseable open order');
    } else {
      openOrderSymbols.add(o.symbol);
      // Fail closed: anything that is not explicitly a sell is counted as a buy (shared rule in sleeve.js).
      if(o.side !== 'buy') {
        openSellSymbols.add(o.symbol);
      }
      if(o.side !== 'sell') {
        openBuySymbols.add(o.symbol);
        const n = openBuyNotionalOf(o);
        openBuyNotional += n;
        openBuyNotionalBySymbol.set(o.symbol, (openBuyNotionalBySymbol.get(o.symbol) || 0) + n);
      }
    }
  }
  const ordersToday = num(snapshot.ordersSubmittedToday);
  const week = Array.isArray(snapshot.buySymbolsThisWeek) ? snapshot.buySymbolsThisWeek : [];
  // Buy cash = min(settled cash, sleeve cash). Both already net out open buys, so nothing is subtracted here.
  // An unusable sleeve leaves NaN, which rejects every buy (and buyHaltReasons halts them anyway).
  const settledCash = num(snapshot.settledCashUsd);
  const sleeveCash = sleeveUnknownReason(snapshot.sleeve) === null ? snapshot.sleeve.cashUsd : NaN;
  const cashRemaining = Math.min(settledCash, sleeveCash);
  return {
    positions,
    badPositions,
    deployed: longMarketValue + openBuyNotional,
    openBuyNotionalBySymbol,
    openOrderSymbols,
    openSellSymbols,
    openBuySymbols,
    cashRemaining,
    // Which figure caps buy cash (only names it in the rejection; both shrink by the same buys, so it never changes).
    cashBoundBySleeve: sleeveCash <= settledCash + EPS,
    // Unknown count halts buys (buyHaltReasons). Sells are exempt from maxOrdersPerDay (see evaluate for whether they count).
    ordersSoFar: Number.isInteger(ordersToday) && ordersToday >= 0 ? ordersToday : 0,
    symbolsInBatch: new Set(),
    newPositionsInBatch: 0,
    buySymbolsThisWeek: new Set(week),
    newWeeklySymbolsInBatch: new Set(),
    // null = unknown: sells fail closed (sellReasons); buys do not depend on it.
    boughtToday: Array.isArray(snapshot.symbolsBoughtToday) ? new Set(snapshot.symbolsBoughtToday) : null,
  };
}

/**
 * @description Reasons from the reference quote for a symbol.
 * @param {Object} snapshot Broker snapshot.
 * @param {string} symbol Symbol.
 * @param {Object} limits Frozen limits.
 * @param {Date} now Current time.
 * @param {string} side 'buy' or 'sell'.
 * @returns {{ref: number, reasons: string[]}} reference price and reasons
 */
function quoteCheck(snapshot, symbol, limits, now, side) {
  const reasons = [];
  const maxAge = side === 'sell' ? limits.maxSellQuoteAgeSeconds : limits.maxQuoteAgeSeconds;
  const quote = own(snapshot.quotes, symbol);
  const ref = quote ? num(quote.price) : NaN;
  const quoteTs = quote ? Date.parse(quote.timestamp) : NaN;
  if(!Number.isFinite(ref) || ref <= 0) {
    reasons.push('no reference price');
  } else if(!Number.isFinite(quoteTs) || (now.getTime() - quoteTs) / 1000 > maxAge) {
    reasons.push('reference price is stale');
  } else if(quoteTs > now.getTime() + 5000) {
    reasons.push('reference price timestamp is in the future');
  }
  return {ref, reasons};
}

/**
 * @description Why a symbol may not be bought yet after a loss on it (limits.rebuyCooldownMinutes), from when that loss filled.
 * @param {string} symbol Symbol.
 * @param {Object} snapshot Snapshot (lossFillTimes; unknown ones halt all buys, see buyHaltReasonsFor).
 * @param {Object} limits Frozen limits.
 * @param {Date} now Current time.
 * @returns {string[]} reasons
 */
function rebuyReasons(symbol, {lossFillTimes}, {rebuyCooldownMinutes: minutes}, now) {
  const at = own(lossFillTimes, symbol);
  if(minutes === null || at === undefined) {
    return [];
  }
  const until = typeof at === 'string' ? Date.parse(at) + (minutes * 60000) : NaN;
  if(Number.isNaN(until)) {
    return [`loss time of ${symbol} is invalid`];
  }
  return now.getTime() < until ? [`loss rebuy cooldown until ${new Date(until).toISOString()}`] : [];
}

/**
 * @description Why a symbol may not be bought yet after a loss on it: until a date (lossCooldownUntil) or for some
 *   minutes.
 * @param {string} symbol Symbol.
 * @param {Object} snapshot Snapshot (lossCooldownUntil, lossFillTimes, todayEtDate).
 * @param {Object} limits Frozen limits.
 * @param {Date} now Current time.
 * @returns {string[]} reasons
 */
function cooldownReasons(symbol, snapshot, limits, now) {
  const reasons = [];
  const cooldowns = snapshot.lossCooldownUntil;
  if(isPlainObject(cooldowns) && Object.prototype.hasOwnProperty.call(cooldowns, symbol)) {
    const until = cooldowns[symbol];
    if(typeof until !== 'string' || !DATE_RE.test(until)) {
      reasons.push(`loss cooldown state for ${symbol} is invalid`);
    } else if(until > snapshot.todayEtDate) {
      reasons.push(`loss rebuy cooldown until ${until}`);
    }
  }
  reasons.push(...rebuyReasons(symbol, snapshot, limits, now));
  return reasons;
}

/**
 * @description Buy-specific reasons (eligibility, confidence, sizing, cash, caps, cooldown).
 * @param {Object} ctx {p, asset, ref, qty, notional, snapshot, limits, state, now}
 * @returns {string[]} reasons
 */
function buyReasons({p, asset, ref, qty, notional, snapshot, limits, state, now}) {
  const reasons = [];
  const {symbol, confidence} = p;
  if(asset) {
    if(!hasAssetName(asset.name)) {
      reasons.push('asset name unknown (needed for the leveraged/inverse and exclusion checks)');
    }
    if(typeof asset.fractionable !== 'boolean') {
      reasons.push('asset fractionable flag unknown');
    }
    if(Number.isFinite(ref) && ref > 0) {
      const adv = own(snapshot.avgDollarVolume20d, symbol);
      reasons.push(...eligibilityReasons({symbol, asset, price: ref, avgDollarVolume20d: adv}, limits));
    }
    const fractionalOk = limits.allowFractional === true && asset.fractionable === true;
    if(!fractionalOk && !Number.isInteger(qty)) {
      reasons.push('whole shares only for this buy (fractional disabled or asset not fractionable)');
    }
  }
  if(!(confidence >= limits.minConfidenceForBuy)) {
    reasons.push(`confidence ${confidence} below minConfidenceForBuy ${limits.minConfidenceForBuy}`);
  }
  if(!Number.isFinite(notional) || notional > limits.maxNotionalPerOrderUsd + EPS) {
    reasons.push(`notional ${notional.toFixed(2)} exceeds maxNotionalPerOrderUsd ${limits.maxNotionalPerOrderUsd}`);
  }
  if(!(notional >= limits.minOrderNotionalUsd - EPS)) {
    reasons.push(`notional ${notional.toFixed(2)} below minOrderNotionalUsd ${limits.minOrderNotionalUsd}`);
  }
  const spendable = state.cashRemaining - limits.cashReserveUsd;
  if(!(notional <= spendable + EPS)) {
    const which = state.cashBoundBySleeve ? 'sleeve' : 'settled';
    reasons.push(`notional ${notional.toFixed(2)} exceeds ${which} cash available ${Math.max(spendable, 0).toFixed(2)} (after reserve)`);
  }
  if(!(state.deployed + notional <= limits.maxDeployedCapitalUsd + EPS)) {
    reasons.push(`would deploy ${(state.deployed + notional).toFixed(2)} > maxDeployedCapitalUsd ${limits.maxDeployedCapitalUsd}`);
  }
  const held = state.positions.get(symbol);
  const existing = (held ? Math.max(num(held.market_value), 0) : 0) + (state.openBuyNotionalBySymbol.get(symbol) || 0);
  const maxPos = maxPositionUsdFor(confidence, limits);
  if(!(existing + notional <= maxPos + EPS)) {
    reasons.push(`position would be ${(existing + notional).toFixed(2)} > ${maxPos.toFixed(2)} allowed at confidence ${confidence}`);
  }
  // An open buy of a symbol that is not held is a position to be.
  const opening = [...state.openBuySymbols].filter(s => s !== symbol && !state.positions.has(s)).length;
  if(!held && state.positions.size + opening + state.newPositionsInBatch >= limits.maxOpenPositions) {
    reasons.push(`maxOpenPositions (${limits.maxOpenPositions}) reached`);
  }
  if(limits.maxNewBuysPerWeek !== null && !state.buySymbolsThisWeek.has(symbol)
    && !(state.buySymbolsThisWeek.size + state.newWeeklySymbolsInBatch.size < limits.maxNewBuysPerWeek)) {
    reasons.push(`maxNewBuysPerWeek (${limits.maxNewBuysPerWeek}) reached`);
  }
  reasons.push(...cooldownReasons(symbol, snapshot, limits, now));
  return reasons;
}

/**
 * @description Sell-specific reasons (held, available qty, fractional rule, same-day sell).
 * @param {Object} ctx {symbol, qty, limitPrice, asset, limits, state, snapshot}
 * @returns {string[]} reasons
 */
function sellReasons({symbol, qty, limitPrice, asset, limits, state, snapshot}) {
  const reasons = [];
  const held = state.positions.get(symbol);
  if(held) {
    const heldQty = num(held.qty);
    const avail = num(held.qty_available);
    if(held.side && held.side !== 'long') {
      reasons.push('position is not long');
    }
    if(Number.isFinite(avail)) {
      const available = Math.min(avail, heldQty);
      if(!(qty <= available)) {
        reasons.push(`sell qty ${qty} exceeds held available ${Math.max(available, 0)}`);
      }
    } else {
      reasons.push('position qty_available unknown');
    }
    const positionFractional = !Number.isInteger(heldQty);
    const assetFractional = limits.allowFractional === true && !!asset && asset.fractionable === true;
    // What is left of a whole position without the fraction bought today, when it is not known whether fractions are taken.
    const isUnknown = !asset || typeof asset.fractionable !== 'boolean';
    const isOlderRemainder = () => limits.blockSameDaySells && qty === sellableToday(held, snapshot, limitPrice);
    const fractionalOk = positionFractional || assetFractional
      || (limits.allowFractional === true && isUnknown && isOlderRemainder());
    if(!fractionalOk && !Number.isInteger(qty)) {
      reasons.push('whole shares only for this sell (whole-share position of a non-fractionable asset)');
    }
  } else {
    reasons.push('cannot sell a symbol that is not held (no shorting)');
  }
  if(limits.blockSameDaySells && state.boughtToday === null) {
    reasons.push('bought-today state unknown');
  } else if(limits.blockSameDaySells) {
    const unheld = state.boughtToday.has(symbol) ? 0 : null;
    const allowed = held ? sellableToday(held, snapshot, limitPrice) : unheld;
    if(allowed === 0) {
      reasons.push(SAME_DAY_REASON);
    } else if(allowed !== null && !(qty <= allowed)) {
      reasons.push(`sell qty ${qty} exceeds the ${allowed} held since before today: ${SAME_DAY_REASON}`);
    }
  }
  return reasons;
}

/**
 * @description Evaluates intents against the limits and a code-built broker snapshot.
 * @param {*} input Expected {intents: [...]}, treated as fully untrusted.
 * @param {Object} snapshot Built by code from the broker.
 * @param {Object} limits Frozen limits from limits.js.
 * @param {Object} [opts] Options.
 * @param {Date} [opts.now] Current time.
 * @param {string} [opts.cycleId] Cycle id (used in clientOrderId).
 * @param {Object} [opts.agent] Profile from getAgent (its prefix starts clientOrderId). Default swing; anything that is
 *   not a known profile object throws, and so do limits that are not that agent's (limits.js assertLimitsOf).
 * @returns {{approved: Object[], rejected: Object[], haltReasons: string[], buyHaltReasons: string[]}} result
 */
function evaluate(input, snapshot, limits, {now = new Date(), cycleId = 'cycle', agent = getAgent('swing')} = {}) {
  const approved = [];
  const rejected = [];

  if(!limits || !Object.isFrozen(limits)) {
    throw new Error('risk gate requires frozen, validated limits');
  }
  assertLimitsOf(agent, limits);

  if(!isPlainObject(input) || !Array.isArray(input.intents)) {
    return {
      approved,
      rejected: [{intent: input, reasons: ['malformed output: expected an object with an "intents" array']}],
      haltReasons: [],
      buyHaltReasons: [],
    };
  }
  const {intents} = input;

  const haltReasons = batchHaltReasons(snapshot, limits, now, agent);
  if(haltReasons.length) {
    return {approved, rejected: intents.map(p => ({intent: p, reasons: ['batch halted', ...haltReasons]})), haltReasons, buyHaltReasons: []};
  }

  const state = initialState(snapshot);
  if(state.badPositions.length) {
    const reasons = [`account holds disallowed positions: ${state.badPositions.join(', ')}`];
    return {approved, rejected: intents.map(p => ({intent: p, reasons: ['batch halted', ...reasons]})), haltReasons: reasons, buyHaltReasons: []};
  }
  const buyHaltReasons = buyHaltReasonsFor(snapshot, limits, now);

  let buysSeen = 0;
  intents.forEach((p, index) => {
    // Whatever is not plainly a sell counts as a buy.
    buysSeen += own(p, 'side') === 'sell' ? 0 : 1;
    if(own(p, 'side') !== 'sell' && buysSeen > limits.maxProposalsPerCycle) {
      rejected.push({intent: p, reasons: [`more than maxProposalsPerCycle (${limits.maxProposalsPerCycle}) intents`]});
      return;
    }
    const reasons = shapeReasons(p);
    if(reasons.length) {
      rejected.push({intent: p, reasons});
      return;
    }
    const {symbol, side, qty, kind} = p;
    if(side === 'buy' && buyHaltReasons.length) {
      rejected.push({intent: p, reasons: ['buys halted', ...buyHaltReasons]});
      return;
    }

    const dispute = own(snapshot.disputed, symbol);
    if(dispute !== undefined && (side === 'buy' || dispute === 'short')) {
      reasons.push(`account check: symbol ${dispute}`);
    }
    const buyBlock = side === 'buy' ? own(snapshot.buyBlocks, symbol) : undefined;
    if(buyBlock !== undefined) {
      reasons.push(`not bought: ${buyBlock}`);
    }
    if(state.symbolsInBatch.has(symbol)) {
      reasons.push('duplicate symbol in this cycle');
    }
    if((side === 'sell' ? state.openSellSymbols : state.openOrderSymbols).has(symbol)) {
      reasons.push('an open order already exists for this symbol');
    }
    // Sells (stops, targets, exits, trims) are never blocked by the daily order cap; they still count toward swing's.
    if(side === 'buy' && state.ordersSoFar >= limits.maxOrdersPerDay) {
      reasons.push(`maxOrdersPerDay (${limits.maxOrdersPerDay}) reached`);
    }

    const asset = own(snapshot.assets, symbol) || null;
    if(!isPlainObject(asset)) {
      if(side === 'buy') {
        reasons.push('asset metadata unavailable');
      }
    } else if(side === 'sell' ? asset.tradable === false : asset.tradable !== true) {
      reasons.push('asset is not tradable');
    }

    const {ref, reasons: quoteReasons} = quoteCheck(snapshot, symbol, limits, now, side);
    reasons.push(...quoteReasons);

    let limitPrice = side === 'buy' ? floorCents(p.limit_price) : ceilCents(p.limit_price);
    if(limitPrice <= 0) {
      reasons.push('limit_price rounds to zero');
    }
    if(Number.isFinite(ref) && ref > 0) {
      if(side === 'buy' && limitPrice > ref * (1 + limits.maxLimitDeviationPct)) {
        reasons.push(`buy limit ${limitPrice} more than ${limits.maxLimitDeviationPct * 100}% above reference ${ref}`);
      }
      // Exactly at the band is allowed, whatever floating point makes of it.
      if(side === 'sell' && limitPrice < (ref * (1 - limits.maxSellDeviationPct)) - EPS) {
        reasons.push(`sell limit ${limitPrice} more than ${limits.maxSellDeviationPct * 100}% below reference ${ref}`);
      }
    }
    limitPrice = Number(limitPrice.toFixed(2));
    const notional = qty * limitPrice;

    const assetOrNull = isPlainObject(asset) ? asset : null;
    if(side === 'buy') {
      const ctx = {p, asset: assetOrNull, ref, qty, notional, snapshot, limits, state, now};
      reasons.push(...buyReasons(ctx));
    } else {
      const ctx = {symbol, qty, limitPrice, asset: assetOrNull, limits, state, snapshot};
      reasons.push(...sellReasons(ctx));
    }

    if(reasons.length) {
      rejected.push({intent: p, reasons});
      return;
    }

    const order = Object.freeze({
      symbol,
      side,
      qty,
      limitPrice,
      notional: Number(notional.toFixed(2)),
      type: 'limit',
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: ref,
      clientOrderId: buildClientOrderId(cycleId, kind, index, agent),
      kind,
      planEntryId: p.plan_entry_id,
      rationale: p.rationale.slice(0, 2000),
    });
    approvedRegistry.add(order);
    approved.push(order);

    state.symbolsInBatch.add(symbol);
    state.ordersSoFar += side === 'sell' && agent.capCountsBuysOnly ? 0 : 1;
    if(side === 'buy') {
      state.cashRemaining -= notional;
      state.deployed += notional;
      if(!state.positions.has(symbol)) {
        state.newPositionsInBatch += 1;
      }
      if(!state.buySymbolsThisWeek.has(symbol)) {
        state.newWeeklySymbolsInBatch.add(symbol);
      }
    }
  });

  return {approved, rejected, haltReasons: [], buyHaltReasons};
}

/**
 * @description Short text for a refusal message. Never throws, whatever the value.
 * @param {*} v Untrusted value.
 * @returns {string} The string (at most 20 chars) or, for a non-string, its type.
 */
const shown = v => (typeof v === 'string' ? `"${v.slice(0, 20)}"` : typeof v);

// The only open-order fields a cancel decision uses.
const CANCEL_FACTS = Object.freeze(['id', 'client_order_id', 'symbol', 'side', 'status']);

/**
 * @description Copies the fields a cancel decision uses, reading each exactly once, so a getter or proxy cannot show
 *   the checks one value and the issued cancel another.
 * @param {*} entry Open order from the broker (untrusted).
 * @returns {Object} Plain copy. Absent fields are undefined.
 */
const copyCancelFacts = entry => Object.fromEntries(CANCEL_FACTS.map(key => [key, own(entry, key)]));

/**
 * @description Finds the one openOrders entry an order refers to: same order id AND same client_order_id.
 * @param {*} order Caller's order. Only its id and client_order_id are read, once each.
 * @param {*} openOrders Open orders from the broker.
 * @returns {{entry: (Object|null), reason: (string|null)}} a copy of the matching entry, or why there is none
 */
function findOpenOrder(order, openOrders) {
  if(!Array.isArray(openOrders)) {
    return {entry: null, reason: 'open orders unknown'};
  }
  const id = own(order, 'id');
  const clientOrderId = own(order, 'client_order_id');
  if(typeof id !== 'string' || !ORDER_ID_RE.test(id)) {
    return {entry: null, reason: 'order id is not a lowercase UUID'};
  }
  const sameId = Array.from(openOrders, copyCancelFacts).filter(o => o.id === id);
  if(sameId.length > 1) {
    return {entry: null, reason: 'more than one open order has this id'};
  }
  const [entry] = sameId;
  if(!entry || typeof clientOrderId !== 'string' || entry.client_order_id !== clientOrderId) {
    return {entry: null, reason: 'order is not in the open orders (id and client_order_id must both match)'};
  }
  return {entry, reason: null};
}

/**
 * @description The decision behind approveCancel. May throw on hostile input (a throwing getter, a revoked proxy).
 * @param {Object} input Untrusted input {order, reason, openOrders}.
 * @returns {{cancel: (Object|null), reasons: string[]}} see approveCancel
 */
function decideCancel(input) {
  const reason = own(input, 'reason');
  const {entry, reason: notFound} = findOpenOrder(own(input, 'order'), own(input, 'openOrders'));
  if(!entry) {
    return {cancel: null, reasons: [notFound]};
  }
  const {id: orderId, client_order_id: clientOrderId, symbol, side, status} = entry;
  const reasons = [];

  const tag = ORDER_PREFIX_RE.exec(clientOrderId);
  if(!tag) {
    reasons.push('order is not tagged swg- or day- (unattributed orders are never cancelled)');
  }
  if(status === 'pending_cancel') {
    reasons.push('a cancel is already pending for this order');
  } else if(!OPEN_ORDER_STATUSES.has(status)) {
    reasons.push(`order status ${shown(status)} is not open`);
  }
  if(typeof symbol !== 'string' || symbol === '') {
    reasons.push('order symbol unknown');
  }
  const rule = CANCEL_RULES.get(reason);
  if(!rule) {
    reasons.push(`unsupported cancel reason ${shown(reason)}`);
  } else if(side !== rule.side || !tag || !rule.prefixes.includes(tag[1])) {
    reasons.push(`${reason} may only cancel a ${rule.prefixes.map(p => `${p}-`).join(' or ')} ${rule.side}`);
  }
  if(reasons.length) {
    return {cancel: null, reasons};
  }
  const cancel = Object.freeze({orderId, clientOrderId, symbol, side, reason});
  cancelRegistry.add(cancel);
  return {cancel, reasons};
}

/**
 * @description Decides whether one open order may be cancelled. Never throws on bad input: it refuses. Every fact
 *   (side, status, client_order_id, symbol) comes from the openOrders entry, read exactly once, never from the
 *   caller's order.
 * @param {Object} input Untrusted input.
 * @param {Object} input.order Order to cancel (its id and client_order_id select the openOrders entry).
 * @param {string} input.reason wash_conflict | entry_expired | reprice_exit.
 * @param {Object[]} input.openOrders Open orders from the broker.
 * @returns {{cancel: (Object|null), reasons: string[]}} a frozen, registered
 *   {orderId, clientOrderId, symbol, side, reason}, or null and why not
 */
function approveCancel(input) {
  try {
    return decideCancel(input);
  } catch(err) {
    // The error text is untrusted, so it is not repeated.
    return {cancel: null, reasons: ['the order or open orders could not be read']};
  }
}

module.exports = {
  evaluate,
  isGateApproved,
  approveCancel,
  isGateApprovedCancel,
  buyHaltReasonsFor,
  cooldownReasons,
  shapeReasons,
  maxPositionUsdFor,
  buildClientOrderId,
  hasAtMostDecimals,
  QTY_DECIMALS,
  OPTION_SYMBOL_RE,
};
