/**
 * @file Plan executor: converts a validated plan plus a code-built snapshot into order intents and events.
 * Pure: no I/O, no clock reads (callers pass `today`), no mutation of inputs. The risk gate decides which intents
 * actually become orders.
 */
const {maxPositionUsdFor} = require('./risk-gate');
const {sellableToday} = require('./same-day');
const {assertLimitsOf} = require('./limits');
const {getAgent} = require('./agents');

const SPLIT_RATIO = 0.6;
const RATIONALE_MAX = 300;

/**
 * @description Floors a number to a number of decimals, guarding against binary float noise.
 * @param {number} n Value.
 * @param {number} dp Decimals.
 * @returns {number} floored value
 */
function floorTo(n, dp) {
  const f = 10 ** dp;
  return Math.floor((n * f) + 1e-9) / f;
}

/**
 * @description Floors a price to whole cents (used for buy limits).
 * @param {number} n Price.
 * @returns {number} price in cents precision
 */
function floorCents(n) {
  return floorTo(n, 2);
}

/**
 * @description Ceils a price to whole cents (used for sell limits).
 * @param {number} n Price.
 * @returns {number} price in cents precision
 */
function ceilCents(n) {
  return Math.ceil((n * 100) - 1e-9) / 100;
}

/**
 * @description Parses a possibly-string number.
 * @param {*} v Value.
 * @returns {number} number, NaN when not numeric
 */
function num(v) {
  if(typeof v === 'number') {
    return v;
  }
  return typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
}

/**
 * @description Builds an intent with the exact keys the risk gate accepts.
 * @param {Object} f Fields.
 * @returns {Object} intent
 */
function makeIntent({symbol, side, qty, limit, kind, entry}) {
  const out = {
    symbol,
    side,
    qty,
    limit_price: limit,
    kind,
    plan_entry_id: entry.id,
    rationale: String(entry.thesis || '').slice(0, RATIONALE_MAX) || `${kind} ${symbol}`,
  };
  if(side === 'buy') {
    out.confidence = entry.confidence;
  }
  return out;
}

/**
 * @description Whether a price is so far under the previous close that a split or a bad tick is suspected.
 * @param {number} ref Price.
 * @param {number} prevClose Previous close.
 * @returns {boolean} whether it is; not without a usable previous close
 */
const isSplitSized = (ref, prevClose) => Number.isFinite(prevClose) && prevClose > 0 && ref <= SPLIT_RATIO * prevClose;

/**
 * @description Split/bad-tick guard: whether a price has collapsed versus the previous close.
 * @param {Object} snapshot Snapshot (snapshots).
 * @param {string} symbol Symbol.
 * @param {number} ref Price.
 * @returns {{isSuspected: boolean, prevClose: number}} whether a split or bad tick is suspected, and the previous close
 */
function isSuspectedSplit(snapshot, symbol, ref) {
  const prevClose = num((((snapshot.snapshots || {})[symbol] || {}).prevDailyBar || {}).c);
  return {isSuspected: isSplitSized(ref, prevClose), prevClose};
}

/**
 * @description The limit price and quantity of a buy.
 * @param {Object} o {want (USD), ref (price), max (highest limit price), fractionable, limits}.
 * @returns {{limit: number, qty: number}} limit price and quantity (0: too little for a share)
 */
function entrySize({want, ref, max, fractionable, limits}) {
  const limit = Math.min(max, floorCents(ref * (1 + limits.maxLimitDeviationPct)));
  return {limit, qty: fractionable ? floorTo(want / limit, 4) : Math.floor(want / limit)};
}

/**
 * @description Converts the plan into intents and events.
 * @param {Object} plan Validated plan.
 * @param {Object} snapshot Snapshot (positions, openOrders, quotes, assets, snapshots, todayEtDate).
 * @param {Object} limits Frozen limits.
 * @param {Object} [opts] Options.
 * @param {string} [opts.today] ET date YYYY-MM-DD (defaults to snapshot.todayEtDate).
 * @param {Object} [opts.agent] Profile from getAgent, whose limits these must be. Default swing.
 * @returns {{intents: Object[], events: Object[]}} intents and events
 */
function planIntents(plan, snapshot, limits, {today = snapshot.todayEtDate, agent = getAgent('swing')} = {}) {
  assertLimitsOf(agent, limits);
  const intents = [];
  const events = [];
  const positions = new Map();
  for(const p of snapshot.positions || []) {
    positions.set(p.symbol, p);
  }
  const openSell = new Set();
  const openAny = new Set();
  const openBuyUsd = new Map();
  for(const o of snapshot.openOrders || []) {
    openAny.add(o.symbol);
    if(o.side === 'sell') {
      openSell.add(o.symbol);
    } else {
      const rem = Math.max(num(o.qty) - (num(o.filled_qty) || 0), 0);
      const usd = rem * num(o.limit_price);
      openBuyUsd.set(o.symbol, (openBuyUsd.get(o.symbol) || 0) + (Number.isFinite(usd) ? usd : 0));
    }
  }
  const sold = new Set();
  const bought = new Set();
  const noQuote = new Set();
  const blocked = new Set();
  const event = (type, symbol, detail = {}) => events.push({type, symbol, detail});
  const active = (plan.entries || []).filter(e => e.status === 'active');
  // A 'filled' buy/add is the held position its exitPlan protects: stops, targets and review dates keep applying
  // until a review or check-in replaces the entry. Only 'active' entries can buy or explicitly sell.
  const protecting = (plan.entries || []).filter(e => e.status === 'active' || e.status === 'filled');

  /**
   * @description Shares of a position to plan a sell of: what is available, less what was bought today where that must stay
   *   (it is sold the next day). With nothing older that Alpaca would take, all of it, for the gate to refuse and say so.
   * @param {Object} pos Position.
   * @param {number} limit Limit price.
   * @returns {number} quantity
   */
  const sellable = (pos, limit) => {
    if(!limits.blockSameDaySells) {
      return num(pos.qty_available);
    }
    const older = sellableToday(pos, snapshot, limit);
    const remainder = older === 0 ? sellableToday(pos, snapshot) : 0;
    if(remainder > 0) {
      event('older_remainder_too_small', pos.symbol, {qty: remainder, limit});
    }
    return older || num(pos.qty_available);
  };

  /**
   * @description Emits a sell intent for a symbol unless one is already open or produced.
   * @param {Object} entry Plan entry.
   * @param {string} kind Intent kind.
   * @param {number} qty Quantity.
   * @param {number} limit Limit price.
   * @returns {void}
   */
  const sell = (entry, kind, qty, limit) => {
    if(openSell.has(entry.symbol) || sold.has(entry.symbol)) {
      return;
    }
    if(!(qty > 0)) {
      event('zero_qty_skipped', entry.symbol, {kind, qty});
      return;
    }
    sold.add(entry.symbol);
    intents.push(makeIntent({symbol: entry.symbol, side: 'sell', qty, limit, kind, entry}));
  };

  /**
   * @description Quote reference price for a symbol, emitting no_quote when unusable.
   * @param {string} symbol Symbol.
   * @returns {number|null} price or null
   */
  const refFor = (symbol) => {
    const price = num(((snapshot.quotes || {})[symbol] || {}).price);
    if(!Number.isFinite(price) || price <= 0) {
      if(!noQuote.has(symbol)) {
        noQuote.add(symbol);
        event('no_quote', symbol);
      }
      return null;
    }
    return price;
  };

  /**
   * @description Split/bad-tick guard: true (and emits an event) when ref collapsed versus the previous close.
   * @param {string} symbol Symbol.
   * @param {number} ref Reference price.
   * @returns {boolean} whether a split or bad tick is suspected
   */
  const suspectedSplit = (symbol, ref) => {
    const {isSuspected, prevClose} = isSuspectedSplit(snapshot, symbol, ref);
    if(isSuspected) {
      event('suspected_split_or_bad_tick', symbol, {ref, prevClose});
      blocked.add(symbol);
      return true;
    }
    return false;
  };

  /**
   * @description Handles an explicit exit or trim entry.
   * @param {Object} e Plan entry.
   * @returns {void}
   */
  const explicitSell = (e) => {
    const pos = positions.get(e.symbol);
    if(!pos) {
      return;
    }
    const ref = refFor(e.symbol);
    if(ref === null) {
      return;
    }
    const limit = ceilCents(ref * (1 - limits.maxSellDeviationPct));
    const avail = sellable(pos, limit);
    if(e.action === 'exit') {
      sell(e, 'exit', avail, limit);
      return;
    }
    const excess = num(pos.market_value) - e.targetUsd;
    if(Number.isFinite(excess) && excess > 0 && !suspectedSplit(e.symbol, ref)) {
      const fractional = !Number.isInteger(num(pos.qty)) || ((snapshot.assets || {})[e.symbol] || {}).fractionable;
      const raw = excess / ref;
      sell(e, 'trim', Math.min(fractional ? floorTo(raw, 4) : Math.floor(raw), avail), limit);
    }
  };

  /**
   * @description Handles a buy/add entry.
   * @param {Object} e Plan entry.
   * @returns {void}
   */
  const entryBuy = (e) => {
    const {symbol} = e;
    if(!e.entry || typeof e.entry.validUntil !== 'string') {
      return;
    }
    if(sold.has(symbol)) {
      event('buy_skipped_sell_pending', symbol, {kind: e.action});
      return;
    }
    if(blocked.has(symbol)) {
      return;
    }
    if(today > e.entry.validUntil) {
      event('entry_expired', symbol, {validUntil: e.entry.validUntil});
      return;
    }
    const ref = openAny.has(symbol) || bought.has(symbol) ? null : refFor(symbol);
    if(ref === null) {
      return;
    }
    const max = e.entry.limitPriceMax;
    if(ref > max) {
      event('entry_not_reached', symbol, {ref, limitPriceMax: max});
      return;
    }
    const pos = positions.get(symbol);
    const existing = (pos ? Math.max(num(pos.market_value), 0) : 0) + (openBuyUsd.get(symbol) || 0);
    const want = Math.min(e.targetUsd, maxPositionUsdFor(e.confidence, limits)) - existing;
    if(!(want >= limits.minOrderNotionalUsd)) {
      event('below_min_order', symbol, {want, min: limits.minOrderNotionalUsd});
      return;
    }
    const {fractionable} = (snapshot.assets || {})[symbol] || {};
    const {limit, qty} = entrySize({want, ref, max, fractionable, limits});
    if(qty > 0) {
      bought.add(symbol);
      intents.push(makeIntent({symbol, side: 'buy', qty, limit, kind: e.action === 'add' ? 'add' : 'entry', entry: e}));
    }
  };

  /**
   * @description Handles stop/target triggers for a held position with an exit plan.
   * @param {Object} e Plan entry.
   * @param {Object} pos Held position.
   * @returns {void}
   */
  const exitPlanSell = (e, pos) => {
    const {symbol} = e;
    const ref = refFor(symbol);
    const {stopPrice, targetPrice} = e.exitPlan;
    const hitStop = ref !== null && Number.isFinite(stopPrice) && ref <= stopPrice;
    const hitTarget = ref !== null && !hitStop && Number.isFinite(targetPrice) && ref >= targetPrice;
    if(!hitStop && !hitTarget) {
      return;
    }
    if(suspectedSplit(symbol, ref)) {
      return;
    }
    const kind = hitStop ? 'stop' : 'target';
    if(hitStop) {
      event('stop_hit', symbol, {ref, stopPrice});
    } else {
      event('target_hit', symbol, {ref, targetPrice});
    }
    if(sold.has(symbol)) {
      return;
    }
    // A resting sell of the symbol (e.g. an unfilled earlier one above the market) blocks this exit: the risk gate refuses a
    // second sell. Surface it instead of failing quietly. A resting buy does not: it is cancelled first (conflicts.js).
    if(openSell.has(symbol)) {
      event('stop_suppressed_open_order', symbol, {kind, ref, openSell: true});
      return;
    }
    // Targets are priced like stops (marketable sell limit) so a target exit fills instead of resting above the market.
    const limit = ceilCents(ref * (1 - limits.maxSellDeviationPct));
    sell(e, kind, sellable(pos, limit), limit);
  };

  // Sells for the whole plan first (explicit exit/trim win over stop/target), then buys, so the result does not
  // depend on entry order and a symbol never gets a buy and a sell in the same run.
  active.filter(x => x.action === 'exit' || x.action === 'trim').forEach(explicitSell);
  for(const e of protecting) {
    const pos = positions.get(e.symbol);
    if(e.exitPlan && e.exitPlan.reviewBy && e.exitPlan.reviewBy <= today) {
      event('review_due', e.symbol, {reviewBy: e.exitPlan.reviewBy});
    }
    if(pos && e.exitPlan && e.action !== 'exit') {
      exitPlanSell(e, pos);
    }
  }
  active.filter(x => x.action === 'buy' || x.action === 'add').forEach(entryBuy);
  return {intents, events};
}

module.exports = {planIntents, entrySize, makeIntent, isSplitSized, isSuspectedSplit, num, floorCents, ceilCents};
