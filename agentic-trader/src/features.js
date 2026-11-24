/*
 * Feature computation: compact per-symbol numbers from daily bars so the model reads summaries, not raw bars.
 * Pure functions. Fields lacking enough history are null.
 */

/**
 * @description Rounds to 2 decimals.
 * @param {number} x Value.
 * @returns {number} rounded
 */
const round2 = x => Number(x.toFixed(2));

/**
 * @description Arithmetic mean.
 * @param {number[]} xs Values.
 * @returns {number} mean
 */
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * @description Percent change of `last` versus `base`, rounded; null if base is not positive.
 * @param {number} last Latest value.
 * @param {number} base Reference value.
 * @returns {number|null} percent
 */
function pctChange(last, base) {
  return Number.isFinite(base) && base > 0 ? round2(((last / base) - 1) * 100) : null;
}

/**
 * @description Sorts bars by t and dedupes by t (keeping the last occurrence).
 * @param {Object[]} bars Raw bars.
 * @returns {Object[]} clean bars
 */
function cleanBars(bars) {
  const byT = new Map();
  for(const b of bars || []) {
    byT.set(b.t, b);
  }
  return [...byT.values()].sort((a, b) => (a.t < b.t ? -1 : Number(a.t > b.t)));
}

// New-listing exception (limits.newListingSymbols): fewest daily bars that make the dollar volume known.
const NEW_LISTING_MIN_BARS = 3;

/**
 * @description Average dollar volume of a new listing with fewer than 20 bars: the mean close x volume of all its bars
 *   from the first traded one (close and volume above 0) on, so later days without trades count as 0. Null (unknown) with
 *   fewer than 3 traded bars or any value that is not a finite, non-negative number.
 * @param {Object[]} bars Clean bars, fewer than 20.
 * @returns {number|null} average dollar volume
 */
function newListingDollarVolume(bars) {
  const ok = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if(!bars.every(b => ok(b.c) && ok(b.v))) {
    return null;
  }
  const traded = b => b.c > 0 && b.v > 0;
  if(bars.filter(traded).length < NEW_LISTING_MIN_BARS) {
    return null;
  }
  const avg = mean(bars.slice(bars.findIndex(traded)).map(b => b.c * b.v));
  return Number.isFinite(avg) ? avg : null;
}

/**
 * @description Computes features from daily bars (oldest to newest).
 *   ATR14% is the simple (not Wilder) mean of true range over the last 14 bars divided by the last close, x100.
 *   volTrendPct is the 5-bar vs 60-bar average volume change. from52wHighPct uses the max high over up to the
 *   last 252 bars and needs at least 200 bars. avgDollarVolume20d is the mean of close x volume over 20 bars
 *   (with newListing, over the bars available when there are 3 to 19 of them).
 * @param {Array<{c: number, h: number, l: number, v: number, t: string}>} rawBars Daily bars.
 * @param {Object} [opts] Options.
 * @param {boolean} [opts.newListing] Apply the new-listing volume exception.
 * @returns {Object} features
 */
function computeFeatures(rawBars, {newListing = false} = {}) {
  const bars = cleanBars(rawBars);
  const n = bars.length;
  const closes = bars.map(b => Number(b.c));
  const last = n && Number.isFinite(closes[n - 1]) ? closes[n - 1] : null;
  const ret = days => (last !== null && n >= days + 1 ? pctChange(last, closes[n - 1 - days]) : null);
  const vsSma = days => (last !== null && n >= days ? pctChange(last, mean(closes.slice(-days))) : null);

  let atr14Pct = null;
  if(n >= 15 && last > 0 && bars.slice(-15).every(b => Number.isFinite(b.h) && Number.isFinite(b.l))) {
    const trs = bars.slice(-14).map((b, i) => {
      const pc = closes[n - 15 + i];
      return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    });
    atr14Pct = round2((mean(trs) / last) * 100);
  }

  let volTrendPct = null;
  if(n >= 60) {
    const vols = bars.map(b => Number(b.v));
    volTrendPct = pctChange(mean(vols.slice(-5)), mean(vols.slice(-60)));
  }

  const high52 = n >= 200 ? Math.max(...bars.slice(-252).map(b => Number(b.h))) : null;
  const from52wHighPct = Number.isFinite(high52) && last !== null ? pctChange(last, high52) : null;
  let avgDollarVolume20d = newListing === true ? newListingDollarVolume(bars) : null;
  if(n >= 20) {
    avgDollarVolume20d = mean(bars.slice(-20).map(b => Number(b.c) * Number(b.v)));
  }

  return {
    last,
    ret5dPct: ret(5),
    ret20dPct: ret(20),
    ret60dPct: ret(60),
    vsSma50Pct: vsSma(50),
    vsSma200Pct: vsSma(200),
    atr14Pct,
    volTrendPct,
    from52wHighPct,
    avgDollarVolume20d,
  };
}

/**
 * @description computeFeatures for a symbol under the limits: the new-listing exception applies only to
 *   limits.newListingSymbols. Every path that feeds eligibility (candidates and the gate's snapshot) must use this.
 * @param {string} symbol Symbol.
 * @param {Object[]} bars Daily bars.
 * @param {Object} limits Frozen limits.
 * @returns {Object} features
 */
function featuresForSymbol(symbol, bars, limits) {
  return computeFeatures(bars, {newListing: limits.newListingSymbols.includes(symbol)});
}

module.exports = {computeFeatures, featuresForSymbol};
