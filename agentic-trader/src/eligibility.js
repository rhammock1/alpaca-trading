/*
 * Eligibility rules: which securities the code allows a plan to buy (replaces a static symbol allowlist).
 * Pure functions. Missing or malformed inputs fail closed (ineligible with a reason).
 */

const ALLOWED_EXCHANGES = Object.freeze(['NYSE', 'NASDAQ', 'ARCA', 'BATS', 'AMEX']);

const LEVERAGED_DENYLIST = Object.freeze(new Set([
  'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'UPRO', 'SPXU', 'SPXL', 'SPXS', 'SDS', 'SSO', 'QLD', 'TNA', 'TZA', 'UVXY',
  'SVXY', 'VXX', 'LABU', 'LABD', 'FAS', 'FAZ', 'NUGT', 'DUST', 'TSLL', 'NVDL', 'NVDU', 'TECL', 'TECS', 'FNGU',
  'FNGD', 'YINN', 'YANG', 'DXD', 'QID', 'SDOW', 'UDOW', 'SRTY', 'URTY', 'SH', 'PSQ', 'DOG', 'RWM', 'SPDN',
]));

// Errs toward rejection on purpose (e.g. "Short Treasury" funds match): when in doubt, reject.
const LEVERAGED_NAME_RE = new RegExp(
  '(?<![\\w-])-[123]x\\b|'
  + '\\b(?:[23]x|ultra\\w*|bull\\w*|bear\\w*|inverse\\w*|leverag\\w*|short\\w*|vix|volatility)\\b',
  'i',
);

/**
 * @description True when the symbol or fund name indicates a leveraged or inverse product.
 * @param {string} symbol Uppercase ticker.
 * @param {string|null|undefined} assetName Asset name, if known.
 * @returns {boolean} Whether the security should be rejected as leveraged/inverse.
 */
function isLeveragedOrInverse(symbol, assetName) {
  if(LEVERAGED_DENYLIST.has(symbol)) {
    return true;
  }
  return typeof assetName === 'string' && LEVERAGED_NAME_RE.test(assetName);
}

/**
 * @description All reasons a security is ineligible; an empty array means eligible.
 * @param {{symbol: string, asset: object, price: number, avgDollarVolume20d: number}} candidate Candidate data.
 * @param {object} limits Frozen limits from validateLimits.
 * @returns {string[]} Human-readable reasons.
 */
function eligibilityReasons({symbol, asset, price, avgDollarVolume20d}, limits) {
  const reasons = [];
  const a = asset || {};
  if(a.class !== 'us_equity') {
    reasons.push(`asset class is not us_equity (${a.class})`);
  }
  if(a.status !== 'active') {
    reasons.push(`asset is not active (${a.status})`);
  }
  if(a.tradable !== true) {
    reasons.push('asset is not tradable');
  }
  if(!ALLOWED_EXCHANGES.includes(a.exchange)) {
    reasons.push(`exchange not allowed (${a.exchange})`);
  }
  if(!Number.isFinite(price)) {
    reasons.push('price unknown');
  } else if(price < limits.minSharePriceUsd) {
    reasons.push(`price ${price} below minimum ${limits.minSharePriceUsd}`);
  }
  if(!Number.isFinite(avgDollarVolume20d)) {
    reasons.push('average dollar volume unknown');
  } else if(avgDollarVolume20d < limits.minAvgDollarVolumeUsd) {
    reasons.push(`average dollar volume ${avgDollarVolume20d} below minimum ${limits.minAvgDollarVolumeUsd}`);
  }
  if(limits.symbolDenylist.includes(symbol)) {
    reasons.push('symbol is on the denylist');
  }
  if(isLeveragedOrInverse(symbol, a.name)) {
    reasons.push('leveraged or inverse product');
  }
  return reasons;
}

module.exports = {eligibilityReasons, isLeveragedOrInverse, ALLOWED_EXCHANGES, LEVERAGED_DENYLIST};
