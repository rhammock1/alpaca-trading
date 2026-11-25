/*
 * Account-level safety checks, run before every cycle.
 *
 * enforceAccountConfig(): via Alpaca's account configurations API, sets max_margin_multiplier="1",
 *   no_shorting=true (and max_options_trading_level=0 when that field exists), then re-reads to verify.
 * checkAccount(): pure function; refuses to trade on multiplier > 1, shorting enabled, negative cash,
 *   pattern-day-trader flag, blocked/inactive account, buying power above cash (margin present),
 *   short market value, or a day-trade count near the PDT threshold. In paper mode the day-trade flags only warn.
 * estimateSettledCash(): pure function; conservative estimate of settled, non-margin cash.
 */

/**
 * @param {*} v
 * @returns {number}
 */
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));

/**
 * @description Reads the account configuration, tightens it if needed (unless readOnly), and verifies.
 * @param {Object} broker
 * @param {Object} opts
 * @param {boolean} opts.readOnly - true in dry-run: report what would change, change nothing
 * @returns {Promise<{ok: boolean, reasons: string[], changed: Object|null, config: Object}>}
 */
async function enforceAccountConfig(broker, {readOnly}) {
  const reasons = [];
  let config = await broker.getAccountConfigurations();
  const patch = {};
  if(String(config.max_margin_multiplier) !== '1') {
    patch.max_margin_multiplier = '1';
  }
  if(config.no_shorting !== true) {
    patch.no_shorting = true;
  }
  if('max_options_trading_level' in config && Number(config.max_options_trading_level) !== 0) {
    patch.max_options_trading_level = 0;
  }
  let changed = null;
  if(Object.keys(patch).length) {
    if(readOnly) {
      reasons.push(`account configuration needs tightening (dry-run, not changed): ${JSON.stringify(patch)}`);
    } else {
      await broker.patchAccountConfigurations(patch);
      changed = patch;
      config = await broker.getAccountConfigurations();
    }
  }
  if(String(config.max_margin_multiplier) !== '1') {
    reasons.push(`max_margin_multiplier is ${config.max_margin_multiplier}, expected 1`);
  }
  if(config.no_shorting !== true) {
    reasons.push('no_shorting is not enabled');
  }
  if(config.suspend_trade === true) {
    reasons.push('trading is suspended in account configuration');
  }
  return {ok: reasons.length === 0, reasons, changed, config};
}

/**
 * @description Whether limits are for paper trading with live trading explicitly off. Anything unclear is not paper.
 * @param {Object} limits Limits.
 * @returns {boolean} paper mode
 */
const isPaperMode = limits => !!limits && limits.mode === 'paper' && !!limits.liveTrading
  && limits.liveTrading.enabled === false;

/**
 * @description The account's day-trade (PDT) flags. Alpaca has retired the rule and the flags are account-wide, so in
 *   paper mode they are warnings; same-day selling is governed by each agent's blockSameDaySells alone.
 * @param {Object} account Alpaca account.
 * @param {boolean} paper Paper mode.
 * @param {boolean} blockSameDaySells From the read-only limits.
 * @returns {{reasons: string[], warnings: string[]}} refusals and warnings
 */
function dayTradeFlags(account, paper, blockSameDaySells) {
  const reasons = [];
  const warnings = [];
  const flag = account.pattern_day_trader;
  const count = num(account.daytrade_count);
  if(paper) {
    if(flag === undefined) {
      warnings.push('pattern_day_trader was not reported (ignored in paper mode)');
    } else if(flag !== false) {
      warnings.push(`pattern_day_trader is ${JSON.stringify(flag)} (ignored in paper mode)`);
    }
    if(Number.isFinite(count) ? count >= 3 : 'daytrade_count' in account) {
      warnings.push(`daytrade_count is ${account.daytrade_count} (ignored in paper mode)`);
    }
    return {reasons, warnings};
  }
  if(flag === undefined) {
    if(blockSameDaySells) {
      warnings.push('broker did not report pattern_day_trader; relying on blockSameDaySells (no day trades possible)');
    } else {
      reasons.push('broker did not report pattern_day_trader and blockSameDaySells is off');
    }
  } else if(flag !== false) {
    reasons.push(`account is flagged as pattern day trader (pattern_day_trader=${JSON.stringify(flag)})`);
  }
  if(Number.isFinite(count) && count >= 3) {
    reasons.push(`daytrade_count is ${count} (PDT threshold risk)`);
  }
  return {reasons, warnings};
}

/**
 * @description Pure account-state validation.
 *   PDT outside paper mode: refuse if pattern_day_trader is true or any non-boolean value, or daytrade_count is 3 or
 *   more; when the field is absent, continue only if the read-only limits block same-day sells. In paper mode these
 *   are warnings (dayTradeFlags).
 * @param {Object} account - Alpaca /v2/account response
 * @param {Object} [opts]
 * @param {boolean} [opts.blockSameDaySells] - from the read-only limits
 * @param {boolean} [opts.paper] - isPaperMode(limits); only exactly true counts
 * @returns {{ok: boolean, reasons: string[], warnings: string[]}}
 */
function checkAccount(account, {blockSameDaySells = false, paper = false} = {}) {
  const reasons = [];
  const warnings = [];
  if(!account || typeof account !== 'object') {
    return {ok: false, reasons: ['account unavailable'], warnings};
  }
  const multiplier = num(account.multiplier);
  const cash = num(account.cash);
  const buyingPower = num(account.buying_power);
  if(!(multiplier === 1)) {
    reasons.push(`account multiplier is ${account.multiplier} (must be 1, no margin)`);
  }
  if(account.shorting_enabled !== false) {
    reasons.push('shorting is enabled on the account');
  }
  if(!Number.isFinite(cash)) {
    reasons.push('cash balance unknown');
  } else if(cash < 0) {
    reasons.push(`cash balance is negative (${cash})`);
  }
  const dayTrades = dayTradeFlags(account, paper === true, blockSameDaySells);
  reasons.push(...dayTrades.reasons);
  warnings.push(...dayTrades.warnings);
  if(account.trading_blocked === true || account.account_blocked === true || account.trade_suspended_by_user === true) {
    reasons.push('account trading is blocked or suspended');
  }
  if(account.status !== 'ACTIVE') {
    reasons.push(`account status is ${account.status}`);
  }
  if(Number.isFinite(buyingPower) && Number.isFinite(cash) && buyingPower > cash + 0.01) {
    reasons.push(`buying power ${buyingPower} exceeds cash ${cash}: margin is available on the account`);
  }
  const shortMv = num(account.short_market_value);
  if(Number.isFinite(shortMv) && shortMv !== 0) {
    reasons.push(`short market value is ${shortMv}`);
  }
  if(account.currency && account.currency !== 'USD') {
    reasons.push(`account currency ${account.currency}`);
  }
  if(Number(account.options_trading_level) > 0) {
    warnings.push(`options_trading_level is ${account.options_trading_level} at the broker; the gate rejects all options regardless`);
  }
  return {ok: reasons.length === 0, reasons, warnings};
}

/**
 * @description Conservative estimate of settled, non-margin cash available for new buys.
 *   min(cash - open buy notional, buying_power, non_marginable_buying_power) minus proceeds of sells
 *   filled within the lookback window (unsettled under T+1, with a weekend/holiday buffer) minus pending
 *   transfers out.
 * @param {Object} account
 * @param {Object[]} fillActivities - Alpaca FILL activities in the lookback window
 * @param {Object[]} openOrders
 * @returns {{settledCashUsd: number, detail: Object}}
 */
function estimateSettledCash(account, fillActivities, openOrders) {
  const cash = num(account.cash);
  const bp = num(account.buying_power);
  const nmbp = num(account.non_marginable_buying_power);
  let openBuys = 0;
  for(const o of openOrders || []) {
    // Fail closed: anything that is not explicitly a sell is counted as a buy.
    if(!o) {
      openBuys = Infinity;
    } else if(o.side !== 'sell') {
      const remaining = Math.max(num(o.qty) - (num(o.filled_qty) || 0), 0);
      const px = num(o.limit_price);
      const n = Number.isFinite(remaining) && Number.isFinite(px) ? remaining * px : num(o.notional);
      openBuys += Number.isFinite(n) ? n : Infinity;
    }
  }
  let unsettledSales = 0;
  for(const a of fillActivities || []) {
    if(!a || typeof a !== 'object') {
      unsettledSales = Infinity; // an unreadable row: fail closed for buys
    } else if(a.side === 'sell' || a.side === 'sell_short') {
      const v = num(a.qty) * num(a.price);
      unsettledSales += Number.isFinite(v) ? v : Infinity;
    }
  }
  const pendingOut = Number.isFinite(num(account.pending_transfer_out)) ? num(account.pending_transfer_out) : 0;
  const candidates = [cash - openBuys, bp, nmbp].filter(x => Number.isFinite(x) || x === -Infinity);
  let settled = candidates.length ? Math.min(...candidates) : NaN;
  settled = settled - unsettledSales - pendingOut;
  if(!Number.isFinite(cash)) {
    settled = NaN;
  }
  return {
    settledCashUsd: Number.isFinite(settled) ? Math.max(settled, 0) : settled === -Infinity ? 0 : NaN,
    detail: {cash, buyingPower: bp, nonMarginableBuyingPower: nmbp, openBuyNotional: openBuys, unsettledSales, pendingOut},
  };
}

module.exports = {enforceAccountConfig, checkAccount, isPaperMode, estimateSettledCash};
