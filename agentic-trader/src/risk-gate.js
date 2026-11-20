/*
 * DETERMINISTIC RISK GATE
 *
 * Every order the system submits must come out of evaluate(). The LLM only produces "proposals";
 * this module decides, using plain code, frozen limits and a broker snapshot built by code (never by
 * the LLM), whether each proposal becomes an order.
 *
 * Allowed:
 *   - BUY  of an allowlisted, active, tradable US equity/ETF, whole shares, limit order, regular hours,
 *          paid only from estimated settled, non-margin cash, within all budget limits.
 *   - SELL of shares already held long, whole shares, up to the held (available) quantity.
 * Rejected: everything else (shorting, options, crypto, margin, fractional/notional, market orders,
 *          extended hours, unknown fields, malformed values...).
 *
 * Approved orders are frozen objects registered in a private WeakSet. The broker refuses any order
 * object that isGateApproved() does not recognise, so the only path to the order API goes through here.
 */

const {SYMBOL_RE} = require('./limits');

const approvedRegistry = new WeakSet();

const ALLOWED_PROPOSAL_KEYS = new Set(['symbol', 'side', 'qty', 'limit_price', 'rationale', 'confidence']);
const REQUIRED_PROPOSAL_KEYS = ['symbol', 'side', 'qty', 'limit_price'];
const OPTION_SYMBOL_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const CRYPTO_HINT_RE = /\/|^(BTC|ETH|SOL|DOGE|LTC|XRP|USDT|USDC|AVAX|SHIB|ADA)(USD|USDT|USDC)?$|(USD|USDT|USDC)$/;
const SHORT_SIDES = new Set(['short', 'sell_short', 'short_sell', 'sellshort', 'sell short']);
const BLOCKED_EXCHANGES = new Set(['OTC', 'CRYPTO']);
const MAX_PRICE = 1000000;

/**
 * @description True if obj was produced by this gate's evaluate() in this process.
 * @param {Object} obj
 * @returns {boolean}
 */
function isGateApproved(obj) {
  return !!obj && typeof obj === 'object' && approvedRegistry.has(obj);
}

/**
 * @description Money rounding helpers that never make a buy more expensive or a sell cheaper.
 */
const floorCents = x => Math.floor((x * 100) + 1e-9) / 100;
const ceilCents = x => Math.ceil((x * 100) - 1e-9) / 100;

/**
 * @description Parses a numeric string/number from the broker. Returns NaN on garbage.
 * @param {*} v
 * @returns {number}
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
 * @description Checks that apply to the whole batch. Any reason here halts every proposal.
 * @param {Object} snapshot
 * @param {Object} limits
 * @param {Date} now
 * @returns {string[]} halt reasons
 */
function batchHaltReasons(snapshot, limits, now) {
  const reasons = [];
  if(!snapshot || typeof snapshot !== 'object') {
    return ['missing broker snapshot'];
  }
  if(snapshot.killSwitchActive !== false) {
    reasons.push('kill switch active (or kill-switch state unknown)');
  }
  if(snapshot.dailyHaltActive !== false) {
    reasons.push('trading halted for the day (daily loss limit) or halt state unknown');
  }
  if(!snapshot.accountGuard || snapshot.accountGuard.ok !== true) {
    const why = snapshot.accountGuard && Array.isArray(snapshot.accountGuard.reasons) ? snapshot.accountGuard.reasons.join('; ') : 'not run';
    reasons.push(`account checks failed: ${why}`);
  }
  const takenAt = Date.parse(snapshot.takenAt);
  if(!Number.isFinite(takenAt) || (now.getTime() - takenAt) / 1000 > limits.maxSnapshotAgeSeconds || takenAt > now.getTime() + 5000) {
    reasons.push('broker snapshot is stale or has an invalid timestamp');
  }
  const dayPnl = num(snapshot.dayPnlUsd);
  if(!Number.isFinite(dayPnl)) {
    reasons.push('day P&L unknown');
  } else if(dayPnl <= -limits.dailyLossLimitUsd) {
    reasons.push(`daily loss limit reached (day P&L ${dayPnl.toFixed(2)} <= -${limits.dailyLossLimitUsd})`);
  }
  const {clock} = snapshot;
  if(!clock || clock.is_open !== true) {
    reasons.push('market is not open (regular hours only)');
  } else {
    const nextClose = Date.parse(clock.next_close);
    if(!Number.isFinite(nextClose)) {
      reasons.push('market close time unknown');
    } else if((nextClose - now.getTime()) / 60000 < limits.noNewOrdersMinutesBeforeClose) {
      reasons.push(`within ${limits.noNewOrdersMinutesBeforeClose} minutes of market close`);
    }
  }
  const settled = num(snapshot.settledCashUsd);
  if(!Number.isFinite(settled) || settled < 0) {
    reasons.push('settled cash unknown or negative');
  }
  const ordersToday = num(snapshot.ordersSubmittedToday);
  if(!Number.isInteger(ordersToday) || ordersToday < 0) {
    reasons.push('orders-submitted-today count unknown');
  }
  if(!Array.isArray(snapshot.positions) || !Array.isArray(snapshot.openOrders)) {
    reasons.push('positions or open orders unknown');
  }
  return reasons;
}

/**
 * @description Shape validation of one raw LLM proposal. No coercion: wrong types are rejected.
 * @param {*} p
 * @param {Object} limits
 * @returns {string[]} reasons
 */
function shapeReasons(p, limits) {
  if(!p || typeof p !== 'object' || Array.isArray(p)) {
    return ['malformed proposal: not an object'];
  }
  const reasons = [];
  const keys = Object.getOwnPropertyNames(p);
  for(const k of keys) {
    if(!ALLOWED_PROPOSAL_KEYS.has(k)) {
      reasons.push(`malformed proposal: unexpected field "${String(k).slice(0, 40)}" (order type/class/margin/etc. are not LLM-controllable)`);
    }
  }
  if(Object.getPrototypeOf(p) !== Object.prototype && Object.getPrototypeOf(p) !== null) {
    reasons.push('malformed proposal: unexpected prototype');
  }
  for(const k of REQUIRED_PROPOSAL_KEYS) {
    if(!Object.prototype.hasOwnProperty.call(p, k)) {
      reasons.push(`malformed proposal: missing "${k}"`);
    }
  }
  if(reasons.length) {
    return reasons;
  }

  const {symbol, side, qty} = p;
  const limitPrice = p.limit_price;

  if(typeof side !== 'string') {
    reasons.push('malformed proposal: side must be a string');
  } else if(SHORT_SIDES.has(side.toLowerCase())) {
    reasons.push('shorting is not allowed');
  } else if(side !== 'buy' && side !== 'sell') {
    reasons.push(`unsupported side "${side.slice(0, 20)}" (only "buy" or "sell")`);
  }

  if(typeof symbol !== 'string') {
    reasons.push('malformed proposal: symbol must be a string');
  } else if(OPTION_SYMBOL_RE.test(symbol)) {
    reasons.push('options are not allowed');
  } else if(CRYPTO_HINT_RE.test(symbol)) {
    reasons.push('crypto is not allowed');
  } else if(!SYMBOL_RE.test(symbol)) {
    reasons.push(`invalid symbol "${symbol.slice(0, 20)}" (plain uppercase US equity symbols only)`);
  }

  if(typeof qty !== 'number' || !Number.isFinite(qty)) {
    reasons.push('malformed proposal: qty must be a finite number');
  } else if(qty <= 0) {
    reasons.push('qty must be positive');
  } else if(!Number.isInteger(qty)) {
    reasons.push('fractional shares are not allowed (whole shares only)');
  } else if(qty > limits.maxSharesPerOrder) {
    reasons.push(`qty ${qty} exceeds maxSharesPerOrder ${limits.maxSharesPerOrder}`);
  }

  if(typeof limitPrice !== 'number' || !Number.isFinite(limitPrice)) {
    reasons.push('malformed proposal: limit_price must be a finite number');
  } else if(limitPrice <= 0) {
    reasons.push('limit_price must be positive');
  } else if(limitPrice > MAX_PRICE) {
    reasons.push('limit_price is implausibly large');
  }

  if('confidence' in p && p.confidence !== undefined && (typeof p.confidence !== 'number' || !Number.isFinite(p.confidence))) {
    reasons.push('malformed proposal: confidence must be a number');
  }
  if('rationale' in p && p.rationale !== undefined && typeof p.rationale !== 'string') {
    reasons.push('malformed proposal: rationale must be a string');
  }
  return reasons;
}

/**
 * @description Builds the per-batch accounting state from the snapshot.
 * @param {Object} snapshot
 * @returns {Object}
 */
function initialState(snapshot) {
  const positions = new Map();
  let longMarketValue = 0;
  const badPositions = [];
  for(const pos of snapshot.positions) {
    const qty = pos ? num(pos.qty) : NaN;
    const mv = pos ? num(pos.market_value) : NaN;
    if(!pos || typeof pos.symbol !== 'string' || !Number.isFinite(qty) || !Number.isFinite(mv)) {
      badPositions.push('unparseable position');
      continue;
    }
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
  const openBuyNotionalBySymbol = new Map();
  const openOrderSymbols = new Set();
  let openBuyNotional = 0;
  for(const o of snapshot.openOrders) {
    if(!o || typeof o.symbol !== 'string') {
      badPositions.push('unparseable open order');
      continue;
    }
    openOrderSymbols.add(o.symbol);
    // Fail closed: anything that is not explicitly a sell is counted as a buy.
    if(o.side !== 'sell') {
      // Remaining unfilled quantity at its limit price (or the conservative notional if no limit).
      const remaining = Math.max(num(o.qty) - (num(o.filled_qty) || 0), 0);
      const px = num(o.limit_price);
      const notional = Number.isFinite(px) && Number.isFinite(remaining) ? remaining * px : num(o.notional);
      const n = Number.isFinite(notional) ? notional : Infinity;
      openBuyNotional += n;
      openBuyNotionalBySymbol.set(o.symbol, (openBuyNotionalBySymbol.get(o.symbol) || 0) + n);
    }
  }
  return {
    positions,
    badPositions,
    deployed: longMarketValue + openBuyNotional,
    openBuyNotionalBySymbol,
    openOrderSymbols,
    cashRemaining: num(snapshot.settledCashUsd),
    ordersSoFar: num(snapshot.ordersSubmittedToday),
    symbolsInBatch: new Set(),
    newPositionsInBatch: 0,
    boughtToday: new Set(Array.isArray(snapshot.symbolsBoughtToday) ? snapshot.symbolsBoughtToday : []),
  };
}

/**
 * @description Evaluates raw LLM output against the limits and a code-built broker snapshot.
 * @param {*} llmOutput - expected {proposals: [...]}, treated as fully untrusted
 * @param {Object} snapshot - built by code from the broker; see cycle.js buildSnapshot()
 * @param {Object} limits - frozen limits from limits.js
 * @param {Object} [opts]
 * @param {Date} [opts.now]
 * @param {string} [opts.cycleId]
 * @returns {{approved: Object[], rejected: Object[], haltReasons: string[]}}
 */
function evaluate(llmOutput, snapshot, limits, {now = new Date(), cycleId = 'cycle'} = {}) {
  const approved = [];
  const rejected = [];

  if(!limits || !Object.isFrozen(limits)) {
    throw new Error('risk gate requires frozen, validated limits');
  }

  let proposals;
  if(!llmOutput || typeof llmOutput !== 'object' || Array.isArray(llmOutput) || !Array.isArray(llmOutput.proposals)) {
    return {approved, rejected: [{proposal: llmOutput, reasons: ['malformed LLM output: expected an object with a "proposals" array']}], haltReasons: []};
  } else {
    proposals = llmOutput.proposals;
  }

  const haltReasons = batchHaltReasons(snapshot, limits, now);
  if(haltReasons.length) {
    return {approved, rejected: proposals.map(p => ({proposal: p, reasons: ['batch halted', ...haltReasons]})), haltReasons};
  }

  const state = initialState(snapshot);
  if(state.badPositions.length) {
    const reasons = [`account holds disallowed positions: ${state.badPositions.join(', ')}`];
    return {approved, rejected: proposals.map(p => ({proposal: p, reasons: ['batch halted', ...reasons]})), haltReasons: reasons};
  }

  proposals.forEach((p, index) => {
    const reasons = [];
    if(index >= limits.maxProposalsPerCycle) {
      rejected.push({proposal: p, reasons: [`more than maxProposalsPerCycle (${limits.maxProposalsPerCycle}) proposals`]});
      return;
    }
    reasons.push(...shapeReasons(p, limits));
    if(reasons.length) {
      rejected.push({proposal: p, reasons});
      return;
    }
    const {symbol, side, qty} = p;

    if(state.symbolsInBatch.has(symbol)) {
      reasons.push('duplicate symbol in this cycle');
    }
    if(state.openOrderSymbols.has(symbol)) {
      reasons.push('an open order already exists for this symbol');
    }
    if(state.ordersSoFar >= limits.maxOrdersPerDay) {
      reasons.push(`maxOrdersPerDay (${limits.maxOrdersPerDay}) reached`);
    }

    const asset = snapshot.assets && Object.prototype.hasOwnProperty.call(snapshot.assets, symbol) ? snapshot.assets[symbol] : null;
    if(!asset) {
      reasons.push('asset metadata unavailable');
    } else {
      if(asset.class !== 'us_equity') {
        reasons.push(`asset class ${asset.class} is not us_equity`);
      }
      if(asset.status !== 'active' || asset.tradable !== true) {
        reasons.push('asset is not active/tradable');
      }
      if(BLOCKED_EXCHANGES.has(asset.exchange)) {
        reasons.push(`exchange ${asset.exchange} not allowed`);
      }
    }

    const quote = snapshot.quotes && Object.prototype.hasOwnProperty.call(snapshot.quotes, symbol) ? snapshot.quotes[symbol] : null;
    const ref = quote ? num(quote.price) : NaN;
    const quoteTs = quote ? Date.parse(quote.timestamp) : NaN;
    if(!Number.isFinite(ref) || ref <= 0) {
      reasons.push('no reference price');
    } else if(!Number.isFinite(quoteTs) || (now.getTime() - quoteTs) / 1000 > limits.maxQuoteAgeSeconds) {
      reasons.push('reference price is stale');
    } else if(quoteTs > now.getTime() + 5000) {
      reasons.push('reference price timestamp is in the future');
    } else if(ref < limits.minSharePriceUsd) {
      reasons.push(`price ${ref} below minSharePriceUsd ${limits.minSharePriceUsd}`);
    }

    let limitPrice = side === 'buy' ? floorCents(p.limit_price) : ceilCents(p.limit_price);
    if(limitPrice <= 0) {
      reasons.push('limit_price rounds to zero');
    }
    if(Number.isFinite(ref) && ref > 0) {
      if(side === 'buy' && limitPrice > ref * (1 + limits.maxLimitDeviationPct)) {
        reasons.push(`buy limit ${limitPrice} more than ${limits.maxLimitDeviationPct * 100}% above reference ${ref}`);
      }
      if(side === 'sell' && limitPrice < ref * (1 - limits.maxLimitDeviationPct)) {
        reasons.push(`sell limit ${limitPrice} more than ${limits.maxLimitDeviationPct * 100}% below reference ${ref}`);
      }
    }
    limitPrice = Number(limitPrice.toFixed(2));
    const notional = qty * limitPrice;

    if(side === 'buy') {
      if(!limits.symbolAllowlist.includes(symbol)) {
        reasons.push('symbol not in symbolAllowlist');
      }
      if(!Number.isFinite(notional) || notional > limits.maxNotionalPerOrderUsd) {
        reasons.push(`notional ${notional.toFixed(2)} exceeds maxNotionalPerOrderUsd ${limits.maxNotionalPerOrderUsd}`);
      }
      const spendable = state.cashRemaining - limits.cashReserveUsd;
      if(!(notional <= spendable)) {
        reasons.push(`notional ${notional.toFixed(2)} exceeds settled cash available ${Math.max(spendable, 0).toFixed(2)} (after reserve)`);
      }
      if(!(state.deployed + notional <= limits.maxDeployedCapitalUsd)) {
        reasons.push(`would deploy ${(state.deployed + notional).toFixed(2)} > maxDeployedCapitalUsd ${limits.maxDeployedCapitalUsd}`);
      }
      const held = state.positions.get(symbol);
      const existing = (held ? Math.max(num(held.market_value), 0) : 0) + (state.openBuyNotionalBySymbol.get(symbol) || 0);
      const maxPos = limits.maxPositionPctOfBudget * limits.maxDeployedCapitalUsd;
      if(!(existing + notional <= maxPos)) {
        reasons.push(`position would be ${(existing + notional).toFixed(2)} > ${(limits.maxPositionPctOfBudget * 100).toFixed(0)}% of budget (${maxPos.toFixed(2)})`);
      }
      if(!held && state.positions.size + state.newPositionsInBatch >= limits.maxOpenPositions) {
        reasons.push(`maxOpenPositions (${limits.maxOpenPositions}) reached`);
      }
    } else if(side === 'sell') {
      const held = state.positions.get(symbol);
      if(!held) {
        reasons.push('cannot sell a symbol that is not held (no shorting)');
      } else {
        const heldQty = num(held.qty);
        const available = Number.isFinite(num(held.qty_available)) ? Math.min(num(held.qty_available), heldQty) : heldQty;
        const wholeAvailable = Math.floor(available + 1e-9);
        if(held.side && held.side !== 'long') {
          reasons.push('position is not long');
        }
        if(!(qty <= wholeAvailable)) {
          reasons.push(`sell qty ${qty} exceeds held available whole shares ${Math.max(wholeAvailable, 0)}`);
        }
      }
      if(limits.blockSameDaySells && state.boughtToday.has(symbol)) {
        reasons.push('shares bought today cannot be sold today (day-trade / PDT avoidance)');
      }
    }

    if(reasons.length) {
      rejected.push({proposal: p, reasons});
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
      clientOrderId: `agt-${cycleId}-${index}`.slice(0, 48),
      rationale: typeof p.rationale === 'string' ? p.rationale.slice(0, 2000) : '',
    });
    approvedRegistry.add(order);
    approved.push(order);

    state.symbolsInBatch.add(symbol);
    state.ordersSoFar += 1;
    if(side === 'buy') {
      state.cashRemaining -= notional;
      state.deployed += notional;
      if(!state.positions.has(symbol)) {
        state.newPositionsInBatch += 1;
      }
    }
  });

  return {approved, rejected, haltReasons: []};
}

module.exports = {evaluate, isGateApproved, shapeReasons, OPTION_SYMBOL_RE};
