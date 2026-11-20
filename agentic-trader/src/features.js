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

/**
 * @description Computes features from daily bars (oldest to newest).
 *   ATR14% is the simple (not Wilder) mean of true range over the last 14 bars divided by the last close, x100.
 *   volTrendPct is the 5-bar vs 60-bar average volume change. from52wHighPct uses the max high over up to the
 *   last 252 bars and needs at least 200 bars. avgDollarVolume20d is the mean of close x volume over 20 bars.
 * @param {Array<{c: number, h: number, l: number, v: number, t: string}>} rawBars Daily bars.
 * @returns {Object} features
 */
function computeFeatures(rawBars) {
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
  const avgDollarVolume20d = n >= 20 ? mean(bars.slice(-20).map(b => Number(b.c) * Number(b.v))) : null;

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

module.exports = {computeFeatures};
