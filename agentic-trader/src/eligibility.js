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

// Compiled matchers per frozen nameDenylist array (an unfrozen list could change, so it is never cached).
const matcherCache = new WeakMap();

/**
 * @description Case-insensitive whole-word/phrase matcher for one denied term. Regex metacharacters are literal, any
 *   run of whitespace matches a space, and the neighbours must not be letters or digits ("Defensive" is not "defense").
 * @param {string} term Denied term.
 * @returns {RegExp} matcher (stateless: no g or y flag)
 */
function termMatcher(term) {
  const body = term.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu');
}

/**
 * @description Denied terms that appear in an asset name. A missing or non-string name matches nothing (the risk gate
 *   separately rejects buys with an unknown name).
 * @param {*} assetName Asset name.
 * @param {string[]} terms limits.nameDenylist.
 * @returns {string[]} matching terms
 */
function deniedNameTerms(assetName, terms) {
  let matchers = matcherCache.get(terms);
  if(!matchers) {
    matchers = terms.map(term => ({term, re: termMatcher(term)}));
    if(Object.isFrozen(terms)) {
      matcherCache.set(terms, matchers);
    }
  }
  return typeof assetName === 'string' ? matchers.filter(m => m.re.test(assetName)).map(m => m.term) : [];
}

/**
 * @description The owner's exclusions only: why a symbol or asset name is denied (empty means not denied).
 * @param {{symbol: string, name: *}} security Symbol and asset name (name may be unknown).
 * @param {Object} limits Frozen limits.
 * @returns {string[]} reasons
 */
function deniedReasons({symbol, name}, limits) {
  const reasons = limits.symbolDenylist.includes(symbol) ? ['symbol is on the denylist'] : [];
  return reasons.concat(deniedNameTerms(name, limits.nameDenylist).map(t => `name matches denied term "${t}"`));
}

/**
 * @description True when a symbol or asset name is excluded by the owner's lists.
 * @param {{symbol: string, name: *}} security Symbol and asset name (name may be unknown).
 * @param {Object} limits Frozen limits.
 * @returns {boolean} whether it is denied
 */
const isDenied = (security, limits) => deniedReasons(security, limits).length > 0;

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
  reasons.push(...deniedReasons({symbol, name: a.name}, limits));
  if(isLeveragedOrInverse(symbol, a.name)) {
    reasons.push('leveraged or inverse product');
  }
  return reasons;
}

module.exports = {eligibilityReasons, isDenied, isLeveragedOrInverse, ALLOWED_EXCHANGES, LEVERAGED_DENYLIST};
