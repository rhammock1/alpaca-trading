/*
 * GET /v1/overview: the sleeve's value, day change, since-start return vs SPY with the daily series, status, tiles and
 * allocation. Money is swing's sleeve (swing-state.js); `paperAccountEquity` is the only raw-account figure. See
 * server/API.md.
 */

const fs = require('fs');
const path = require('path');
const {activeKillSwitch} = require('../../src/agents');
const {num} = require('../../src/sleeve');
const {readCloses, sleeveDayPnl} = require('../../src/sleeve-close');
const {etDate} = require('../../src/time');
const {cents, pct, numOrNull, weekStartDate} = require('../state-read');
const {readBaseline, readSleeveRecord, readHalts, lastMonitorRun, readSpend} = require('../state-read');
const {bookingOf} = require('../booking');
const {readCalendar} = require('../day-state');
const {readSwing, buysThisWeek} = require('../swing-state');
const {LIVE_TTL_MS} = require('../upstream');

const REPORT_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const DAILY_BARS_TTL_MS = 3600e3;
const QUOTE_TTL_MS = 30e3;
const NO_BASELINE_MESSAGE = 'Starts after the first daily report';

/**
 * @description The sleeve's recorded equity by ET date: what the daily reports wrote, and the recorded closes, which are
 *   better. A file that cannot be read says nothing.
 * @param {Object} cache State cache.
 * @param {string} reportsDir Reports directory.
 * @param {string} stateDir State directory.
 * @returns {Map<string, number>} equity by date
 */
function recordedEquity(cache, reportsDir, stateDir) {
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(reportsDir);
  } catch(err) {
    // no reports yet
  }
  for(const [name, day] of names.map(n => REPORT_FILE_RE.exec(n)).filter(Boolean)) {
    let report = null;
    try {
      report = cache.json(path.join(reportsDir, name));
    } catch(err) {
      // half written, or damaged
    }
    if(report && report.day === day && num(report.sleeveEquityUsd) > 0) {
      out.set(day, num(report.sleeveEquityUsd));
    }
  }
  try {
    readCloses(stateDir).forEach(c => out.set(c.date, c.equityUsd));
  } catch(err) {
    // the day P&L says so
  }
  return out;
}

/**
 * @description Trader % series by ET date: the sleeve's recorded equity since the baseline date (which is 0%), and its equity
 *   now as today's point.
 * @param {Map<string, number>} recorded From recordedEquity.
 * @param {{date: string, equity: number}} baseline Baseline.
 * @param {string} today ET date.
 * @param {(number|null)} equityNow Sleeve equity; null when unknown, or when today has no point.
 * @returns {Map<string, number>} percent by date
 */
function traderSeries(recorded, baseline, today, equityNow) {
  const out = new Map([...recorded].filter(([date]) => date > baseline.date && date <= today)
    .map(([date, equity]) => [date, pct(equity / baseline.equity - 1)]));
  if(equityNow !== null) {
    out.set(today, pct(equityNow / baseline.equity - 1));
  }
  return out.set(baseline.date, 0);
}

/**
 * @description SPY % series by ET date from daily bars, with today's point from the latest trade when newer.
 * @param {Object[]} bars SPY daily bars.
 * @param {(Object|null)} trade Latest SPY trade {t, p}.
 * @param {{date: string, spyPrice: number}} baseline
 * @returns {{series: Map<string, number>, latestPrice: (number|null)}}
 */
function spySeries(bars, trade, baseline) {
  const out = new Map();
  let latestPrice = null;
  for(const b of Array.isArray(bars) ? bars : []) {
    const date = b && typeof b.t === 'string' ? etDate(new Date(b.t)) : '';
    const c = num(b && b.c);
    if(date >= baseline.date && Number.isFinite(c) && c > 0) {
      out.set(date, pct(c / baseline.spyPrice - 1));
      latestPrice = c;
    }
  }
  const p = num(trade && trade.p);
  const t = trade && typeof trade.t === 'string' ? new Date(trade.t) : null;
  if(Number.isFinite(p) && p > 0 && t && !Number.isNaN(t.getTime()) && etDate(t) >= baseline.date) {
    out.set(etDate(t), pct(p / baseline.spyPrice - 1));
    latestPrice = p;
  }
  return {series: out, latestPrice};
}

/**
 * @description Builds the since-start block and daily series.
 * @param {Object} p {up, alpaca, baseline, sleeve, recorded, today}
 * @returns {Promise<{sinceStart: Object, series: Object[]}>}
 */
async function performance({up, alpaca, baseline, sleeve, recorded, today}) {
  if(!baseline) {
    return {
      sinceStart: {
        state: 'pending',
        message: NO_BASELINE_MESSAGE,
        startDate: null,
        traderPct: null,
        spyPct: null,
        spyPriceApprox: false,
      },
      series: [],
    };
  }
  const [bars, trades] = await Promise.all([
    up.get(
      `spy-daily:${baseline.date}:${today}`,
      DAILY_BARS_TTL_MS,
      () => alpaca.getBars(['SPY'], {timeframe: '1Day', start: `${baseline.date}T00:00:00Z`, feed: 'iex'}),
    ),
    up.get('latest:SPY', QUOTE_TTL_MS, () => alpaca.getLatestTrades(['SPY'])),
  ]);
  const spy = spySeries(bars && bars.SPY, trades && trades.trades && trades.trades.SPY, baseline);
  // Today has a point once SPY has traded: none on a weekend, or before the open.
  const equityNow = sleeve.known && spy.series.has(today) ? sleeve.equityUsd : null;
  const trader = traderSeries(recorded, baseline, today, equityNow);
  const dates = [...new Set([...trader.keys(), ...spy.series.keys()])].sort();
  const series = dates.map(date => ({
    date,
    traderPct: trader.has(date) ? trader.get(date) : null,
    spyPct: spy.series.has(date) ? spy.series.get(date) : null,
  }));
  return {
    sinceStart: {
      state: sleeve.known ? 'ok' : 'unknown',
      message: sleeve.known ? null : `Sleeve unknown (${sleeve.reasons.join('; ')})`,
      startDate: baseline.date,
      traderPct: sleeve.known ? pct(sleeve.equityUsd / baseline.equity - 1) : null,
      spyPct: spy.latestPrice === null ? null : pct(spy.latestPrice / baseline.spyPrice - 1),
      spyPriceApprox: baseline.spyPriceApprox,
    },
    series,
  };
}

/**
 * @description Allocation slots: positions by market value (largest first) plus cash, as % of sleeve equity.
 * @param {Object[]} positions
 * @param {Object} sleeve
 * @returns {Object[]}
 */
function allocation(positions, sleeve) {
  if(!sleeve.known || !(sleeve.equityUsd > 0)) {
    return [];
  }
  const rows = positions.map(p => ({label: p.symbol, kind: 'position', value: num(p.market_value)}))
    .filter(r => Number.isFinite(r.value)).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  const held = rows.reduce((a, r) => a + r.value, 0);
  rows.push({label: 'Cash', kind: 'cash', value: sleeve.equityUsd - held});
  const slot = r => ({label: r.label, kind: r.kind, valueUsd: cents(r.value), pct: pct(r.value / sleeve.equityUsd)});
  return rows.map(slot);
}

/**
 * @description Handler.
 * @param {Object} ctx Request context from server/app.js.
 * @param {Object} deps {cache, journals, upstream, killSwitchPath, dayKillSwitchPath, dayStateDir}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function overview(ctx, {cache, journals, upstream, killSwitchPath, dayKillSwitchPath, dayStateDir}) {
  const {stateDir, logDir, reportsDir, limits, config, alpaca} = ctx;
  const now = ctx.now();
  const today = etDate(now);
  const up = upstream.session(ctx.now);
  const [account, alpacaPositions, openOrders] = await Promise.all([
    up.get('account', LIVE_TTL_MS, () => alpaca.getAccount()),
    up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
    up.get('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders()),
  ]);
  const swing = readSwing({cache, journals, stateDir, logDir, today, alpacaPositions, openOrders});
  const {books, positions, problem, sleeve, unknownReason} = swing;
  const baseline = readBaseline(cache, stateDir, readSleeveRecord(cache, stateDir));
  const recorded = recordedEquity(cache, reportsDir, stateDir);
  const {sinceStart, series} = await performance({up, alpaca, baseline, sleeve, recorded, today});
  const day = sleeveDayPnl(stateDir, sleeve, today);
  const dayKnown = Number.isFinite(day.pnlUsd);
  const priorEquity = dayKnown ? sleeve.equityUsd - day.pnlUsd : NaN;
  const reserve = numOrNull(limits.cashReserveUsd) || 0;
  const {killSwitch, halts} = readHalts(cache, stateDir, today, killSwitchPath);
  const weekStart = weekStartDate(today);
  const week = buysThisWeek({books, journals, stateDir, dayStateDir, logDir, weekStart, today});
  const isValued = !problem && positions.every(p => p.market_value !== null);
  // The day runner's calendar says when swing's runs come too (server/run-times.js).
  const rows = dayStateDir ? readCalendar(cache, dayStateDir).rows : null;
  const {booking} = bookingOf({agent: 'swing', read: swing, journals, logDir, today, now, rows});
  const investedUsd = isValued ? cents(sleeve.marketValueUsd) : null;
  const body = {
    asOf: now.toISOString(),
    stale: false,
    sleeve: {
      state: sleeve.known ? 'ok' : 'unknown',
      reasons: sleeve.reasons,
      message: sleeve.known ? null : `Sleeve unknown (${sleeve.reasons.join('; ')})`,
      startingCapitalUsd: numOrNull(limits.sleeveStartingCapitalUsd),
      equityUsd: sleeve.known ? cents(sleeve.equityUsd) : null,
      cashUsd: sleeve.known ? cents(sleeve.cashUsd) : null,
      investedUsd,
      openBuyUsd: Number.isFinite(sleeve.openBuyUsd) ? cents(sleeve.openBuyUsd) : null,
      unknownReason,
    },
    today: {
      changeUsd: dayKnown ? cents(day.pnlUsd) : null,
      changePct: dayKnown && priorEquity > 0 ? pct(day.pnlUsd / priorEquity) : null,
      unknownReason: unknownReason || day.reason,
    },
    sinceStart,
    series,
    status: {
      mode: typeof limits.mode === 'string' ? limits.mode : 'paper',
      killSwitch,
      halts,
      lastMonitorRun: lastMonitorRun(journals, logDir, today),
      // An unknown sleeve stops buys, unless all it lacks are fills its next run books before it decides.
      sleeveStopsBuys: !sleeve.known && !(booking && swing.sleeveAsOfLastRun.known),
    },
    invested: {
      valueUsd: investedUsd,
      positions: problem ? null : positions.length,
      maxPositions: numOrNull(limits.maxOpenPositions),
      unknownReason: problem || (isValued ? null : 'a position has no Alpaca price'),
    },
    cash: {
      sleeveCashUsd: sleeve.known ? cents(sleeve.cashUsd) : null,
      reserveUsd: reserve,
      availableUsd: sleeve.known ? cents(Math.max(sleeve.cashUsd - reserve, 0)) : null,
    },
    spend: readSpend(cache, stateDir, now, config && config.llm && config.llm.monthlySpendCapUsd),
    buysThisWeek: {
      count: week.count,
      cap: numOrNull(limits.maxNewBuysPerWeek),
      symbols: week.symbols,
      weekStart,
      unknownReason: week.unknownReason,
    },
    allocation: allocation(positions, sleeve),
    paperAccountEquity: cents(account && account.equity),
    disputedSymbols: swing.disputed && Object.keys(swing.disputed).sort(),
    heldBackFills: swing.heldBack,
    killSwitches: {
      swing: activeKillSwitch(killSwitchPath) !== null,
      day: activeKillSwitch(dayKillSwitchPath) !== null,
    },
    booking,
  };
  body.stale = up.stale;
  Object.assign(body, up.staleFields());
  return {status: 200, body};
}

module.exports = {overview, recordedEquity, traderSeries, spySeries, NO_BASELINE_MESSAGE};
