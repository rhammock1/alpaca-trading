/*
 * Today's numbers for a symbol, for the day agent's planning sessions: from 5-minute bars (broker.getIntradayBars) and the
 * daily bars before today. Pure: no clock reads. Nothing here throws on bad data; a value is null when what it is made
 * of is missing, zero, stale or thin.
 *
 *   gapPct       the opening bar's open against the previous close
 *   dayChangePct the last bar's close against the previous close
 *   vsVwapPct    the last bar's close against today's volume-weighted average price; needs 6 bars
 *   relVolume    today's volume over the average day's, scaled to how much of the session has elapsed (1: as usual)
 *   trend30mPct  over the last 30 minutes' bars, first open to last close; needs 3 of them
 *   range10dPct  high to low of the 10 trading days before today, of the previous close
 *
 * A suspected split (a price 40% or more under the previous close) has no gapPct and dayChangePct. Only bars of today's
 * regular session count. Without one in the last 15 minutes (of the session, after its close) all but range10dPct are
 * null.
 */

const {isSplitSized} = require('./executor');
const {etDate} = require('./time');

const MINUTE_MS = 60000;
const BAR_MS = 5 * MINUTE_MS;
const STALE_MS = 15 * MINUTE_MS;
const TREND_MS = 30 * MINUTE_MS;
const TREND_MIN_BARS = 3;
const VWAP_MIN_BARS = 6;
// A bar's average price is within its range, give or take Alpaca's rounding.
const VW_TOLERANCE = 0.001;
const RANGE_DAYS = 10;
const VOLUME_DAYS = 20;
const VOLUME_MIN_DAYS = 15;
const NOTHING = Object.freeze({gapPct: null, dayChangePct: null, vsVwapPct: null, relVolume: null, trend30mPct: null});

/**
 * @description True for a number above 0.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is a finite one
 */
const isPositive = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * @description A number to 2 decimals.
 * @param {number} v Number.
 * @returns {number|null} null when it is not finite
 */
const round2 = v => (Number.isFinite(v) ? Number(v.toFixed(2)) : null);

/**
 * @description Percent change.
 * @param {number} last Latest value.
 * @param {*} base Reference value.
 * @returns {number|null} null when there is no usable reference
 */
const pctChange = (last, base) => (isPositive(base) ? round2(((last / base) - 1) * 100) : null);

/**
 * @description A bar's start.
 * @param {*} b Bar.
 * @returns {number} ms, NaN when it has none
 */
const startOf = b => (b && typeof b === 'object' && typeof b.t === 'string' && b.t.includes('T') ? Date.parse(b.t) : NaN);

/**
 * @description The instant of a Date.
 * @param {*} d Candidate.
 * @returns {number} ms, NaN when it is not a valid one
 */
const msOf = d => (d instanceof Date ? d.getTime() : NaN);

/**
 * @description Whether a 5-minute bar makes sense: prices and a volume above 0, its open, close and average price within
 *   its range.
 * @param {Object} b Bar.
 * @returns {boolean} whether it does
 */
function isSound({o, h, l, c, v, vw}) {
  if(![o, h, l, c, v].every(isPositive) || h < Math.max(o, c) || l > Math.min(o, c)) {
    return false;
  }
  const hasAverage = vw !== undefined && vw !== null;
  return !hasAverage || (isPositive(vw) && vw >= l * (1 - VW_TOLERANCE) && vw <= h * (1 + VW_TOLERANCE));
}

/**
 * @description The sound bars that began within a stretch of time, oldest first, each start once (the later in the list).
 * @param {*} bars Bars, untrusted.
 * @param {number} from ms.
 * @param {number} to ms, exclusive.
 * @returns {Object[]} bars with their start, `at`
 */
function barsWithin(bars, from, to) {
  const byStart = new Map();
  for(const b of Array.isArray(bars) ? bars : []) {
    const at = startOf(b);
    if(at >= from && at < to && isSound(b)) {
      byStart.set(at, {...b, at});
    }
  }
  return [...byStart.values()].sort((a, b) => a.at - b.at);
}

/**
 * @description The change over the last 30 minutes' bars.
 * @param {Object[]} bars Today's bars.
 * @returns {number|null} percent, null with fewer than 3
 */
function trendOf(bars) {
  const last = bars[bars.length - 1];
  const recent = bars.filter(b => b.at > last.at - TREND_MS);
  return recent.length < TREND_MIN_BARS ? null : pctChange(last.c, recent[0].o);
}

/**
 * @description The last price against the average price of the day.
 * @param {Object[]} bars Today's bars.
 * @returns {number|null} percent, null with fewer than 6
 */
function vsVwapOf(bars) {
  if(bars.length < VWAP_MIN_BARS) {
    return null;
  }
  const priceOf = ({vw, h, l, c}) => (isPositive(vw) ? vw : (h + l + c) / 3);
  const volume = bars.reduce((sum, b) => sum + b.v, 0);
  const value = bars.reduce((sum, b) => sum + (priceOf(b) * b.v), 0);
  return pctChange(bars[bars.length - 1].c, value / volume);
}

/**
 * @description High to low of the last 10 days, of the previous close.
 * @param {*} priorDays The bars of the 10 trading days before today.
 * @param {*} prevClose Previous close.
 * @returns {number|null} percent, null without 10 usable ones
 */
function rangeOf(priorDays, prevClose) {
  const days = (Array.isArray(priorDays) ? priorDays : []).slice(-RANGE_DAYS);
  const isUsable = d => !!d && isPositive(d.h) && isPositive(d.l) && d.h >= d.l;
  if(days.length < RANGE_DAYS || !days.every(isUsable) || !isPositive(prevClose)) {
    return null;
  }
  return round2(((Math.max(...days.map(d => d.h)) - Math.min(...days.map(d => d.l))) / prevClose) * 100);
}

/**
 * @description Today's bars.
 * @param {*} bars5m 5-minute bars, untrusted.
 * @param {{now: Date, session: ({open: Date, close: Date}|null)}} o See intradayFeatures.
 * @returns {{bars: Object[], openMs: number, closeMs: number, untilMs: number}|null} bars until now (or the close); null
 *   without a session under way or over today, or a bar in its last 15 minutes
 */
function readToday(bars5m, {now, session}) {
  const [nowMs, openMs, closeMs] = [now, (session || {}).open, (session || {}).close].map(msOf);
  if(!(openMs < closeMs) || !(nowMs > openMs) || etDate(now) !== etDate(session.open)) {
    return null;
  }
  const untilMs = Math.min(nowMs, closeMs);
  const bars = barsWithin(bars5m, openMs, untilMs);
  const isStale = !bars.length || untilMs - bars[bars.length - 1].at > STALE_MS;
  return isStale ? null : {bars, openMs, closeMs, untilMs};
}

/**
 * @description Whether today's first or last price suggests a split, or a bad tick (executor.js isSplitSized).
 * @param {*} bars5m 5-minute bars, untrusted.
 * @param {*} prevClose The previous trading day's close.
 * @param {{now: Date, session: ({open: Date, close: Date}|null)}} o See intradayFeatures.
 * @returns {boolean} whether it does; not when one of them is unknown
 */
function isSplitSuspected(bars5m, prevClose, o) {
  const today = readToday(bars5m, o);
  return !!today && [today.bars[0].o, today.bars[today.bars.length - 1].c].some(p => isSplitSized(p, prevClose));
}

/**
 * @description Today's numbers.
 * @param {*} bars5m 5-minute bars {t, o, h, l, c, v, vw?} in any order, untrusted: malformed ones, and those outside
 *   today's session, are dropped.
 * @param {*} prevClose The previous trading day's close.
 * @param {*} adv Average daily volume, in shares.
 * @param {Object} [o]
 * @param {Date} [o.now] Clock reading.
 * @param {{open: Date, close: Date}|null} [o.session] Today's session (market-calendar.js openOf, closeOf).
 * @param {Object[]} [o.priorDays] The bars of the 10 trading days before today, oldest first (dailyInputs).
 * @returns {{gapPct: (number|null), dayChangePct: (number|null), vsVwapPct: (number|null), relVolume: (number|null),
 *   trend30mPct: (number|null), range10dPct: (number|null)}} see the top of this file
 */
function intradayFeatures(bars5m, prevClose, adv, {now, session, priorDays} = {}) {
  const none = {...NOTHING, range10dPct: rangeOf(priorDays, prevClose)};
  const today = readToday(bars5m, {now, session});
  if(!today) {
    return none;
  }
  const {bars, openMs, closeMs, untilMs} = today;
  const [first, last] = [bars[0], bars[bars.length - 1]];
  const elapsed = (untilMs - openMs) / (closeMs - openMs);
  const volume = bars.reduce((sum, b) => sum + b.v, 0);
  const isSplit = isSplitSuspected(bars5m, prevClose, {now, session});
  return {
    ...none,
    gapPct: !isSplit && first.at < openMs + BAR_MS ? pctChange(first.o, prevClose) : null,
    dayChangePct: isSplit ? null : pctChange(last.c, prevClose),
    vsVwapPct: vsVwapOf(bars),
    relVolume: isPositive(adv) ? round2(volume / (adv * elapsed)) : null,
    trend30mPct: trendOf(bars),
  };
}

/**
 * @description The average daily volume in shares.
 * @param {Object[]} days The bars there are of the last 20 trading days.
 * @returns {number|null} shares, null with fewer than 15, or a volume that is not usable
 */
function averageVolume(days) {
  if(days.length < VOLUME_MIN_DAYS || !days.every(d => d.v === 0 || isPositive(d.v))) {
    return null;
  }
  const avg = days.reduce((sum, d) => sum + d.v, 0) / days.length;
  return isPositive(avg) ? avg : null;
}

/**
 * @description Daily bars by their New York date; those without a readable time are dropped.
 * @param {*} dailyBars Daily bars, untrusted.
 * @param {string} from The first day that is wanted, ET date.
 * @returns {Map<string, Object>} bars (the later in the list when a day has two)
 */
function barsByDate(dailyBars, from) {
  const fromMs = Date.parse(from);
  const byDate = new Map();
  for(const b of Array.isArray(dailyBars) ? dailyBars : []) {
    const at = startOf(b);
    if(at >= fromMs) {
      byDate.set(etDate(new Date(at)), b);
    }
  }
  return byDate;
}

/**
 * @description The date of the newest daily bar.
 * @param {*} dailyBars Daily bars, untrusted.
 * @param {string} today ET date: later ones do not count.
 * @returns {string|null} ET date, null when there is none
 */
function newestDate(dailyBars, today) {
  const starts = (Array.isArray(dailyBars) ? dailyBars : []).map(startOf).filter(at => !Number.isNaN(at));
  const newest = starts.sort((x, y) => y - x).find(at => etDate(new Date(at)) <= today);
  return newest === undefined ? null : etDate(new Date(newest));
}

/**
 * @description What intradayFeatures needs from daily bars: of the trading days before today alone.
 * @param {*} dailyBars Daily bars, untrusted; today's own may be among them.
 * @param {{previousDays: string[]}} o The trading days before today that are known, oldest first. The average needs 20 of
 *   them, the range 10.
 * @returns {{prevClose: (number|null), adv: (number|null), priorDays: Object[]}} prevClose: the previous trading day's;
 *   priorDays: the bars of the last 10, none unless all are there
 */
function dailyInputs(dailyBars, {previousDays}) {
  const [range, volume] = [previousDays.slice(-RANGE_DAYS), previousDays.slice(-VOLUME_DAYS)];
  const byDate = barsByDate(dailyBars, volume[0]);
  const barsOf = days => days.map(d => byDate.get(d)).filter(b => b !== undefined);
  const [last] = barsOf(previousDays.slice(-1));
  const priorDays = barsOf(range);
  return {
    prevClose: last && isPositive(last.c) ? last.c : null,
    adv: volume.length === VOLUME_DAYS ? averageVolume(barsOf(volume)) : null,
    priorDays: priorDays.length === RANGE_DAYS ? priorDays : [],
  };
}

module.exports = {dailyInputs, intradayFeatures, isSplitSuspected, newestDate};
