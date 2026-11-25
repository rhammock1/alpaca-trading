/*
 * GET /v1/overview: the sleeve's value, day change, since-start return vs SPY with the daily series, status, tiles and
 * allocation. Money is the trader's sleeve; `paperAccountEquity` is the only raw-account figure. See server/API.md.
 */

const {num} = require('../../src/sleeve');
const {etDate} = require('../../src/time');
const {cents, pct, numOrNull, addDays, readSleeve} = require('../state-read');
const {readBaseline, readSleeveRecord, readHalts, lastMonitorRun, buysThisWeek, readSpend} = require('../state-read');

const HISTORY_TTL_MS = 5 * 60e3;
const DAILY_BARS_TTL_MS = 3600e3;
const QUOTE_TTL_MS = 30e3;
const NO_BASELINE_MESSAGE = 'Starts after the first daily report';

/**
 * @description Trader % series by ET date from Alpaca daily portfolio history. Sleeve equity_t = startingCapital +
 *   (account equity_t - account equity at the baseline date), because only the trader trades the account. The anchor
 *   is the last point on or before the baseline date (the first point when there is none).
 * @param {Object} history Alpaca portfolio history.
 * @param {{date: string, equity: number}} baseline
 * @returns {Map<string, number>}
 */
function traderSeries(history, baseline) {
  const ts = Array.isArray(history && history.timestamp) ? history.timestamp : [];
  const eq = Array.isArray(history && history.equity) ? history.equity : [];
  const points = ts.map((t, i) => ({date: etDate(new Date(num(t) * 1000)), equity: num(eq[i])}))
    .filter(p => Number.isFinite(p.equity) && p.equity > 0 && /^\d{4}-\d{2}-\d{2}$/.test(p.date));
  const out = new Map();
  if(!points.length) {
    return out;
  }
  const before = points.filter(p => p.date <= baseline.date);
  const anchor = before.length ? before[before.length - 1] : points[0];
  for(const p of points) {
    if(p.date >= baseline.date) {
      out.set(p.date, pct((baseline.equity + (p.equity - anchor.equity)) / baseline.equity - 1));
    }
  }
  return out;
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
 * @param {Object} p {up, alpaca, baseline, sleeve, now, today}
 * @returns {Promise<{sinceStart: Object, series: Object[]}>}
 */
async function performance({up, alpaca, baseline, sleeve, now, today}) {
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
  const [history, bars, trades] = await Promise.all([
    up.get(`history:${baseline.date}:${today}`, HISTORY_TTL_MS, () => alpaca.getPortfolioHistory({
      timeframe: '1D',
      start: `${addDays(baseline.date, -7)}T00:00:00Z`,
      end: now.toISOString(),
      intraday_reporting: 'market_hours',
      pnl_reset: 'no_reset',
    })),
    up.get(
      `spy-daily:${baseline.date}:${today}`, 
      DAILY_BARS_TTL_MS,
      () => alpaca.getBars(['SPY'], {timeframe: '1Day', start: `${baseline.date}T00:00:00Z`, feed: 'iex'}),
    ),
    up.get('latest:SPY', QUOTE_TTL_MS, () => alpaca.getLatestTrades(['SPY'])),
  ]);
  const trader = traderSeries(history, baseline);
  const spy = spySeries(bars && bars.SPY, trades && trades.trades && trades.trades.SPY, baseline);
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
 * @param {Object} deps {cache, journals, upstream, killSwitchPath}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function overview(ctx, {cache, journals, upstream, killSwitchPath}) {
  const {stateDir, logDir, limits, config} = ctx;
  const {alpaca} = ctx;
  const now = ctx.now();
  const today = etDate(now);
  const up = upstream.session(ctx.now);
  const [account, positions, openOrders] = await Promise.all([
    up.get('account', 0, () => alpaca.getAccount()),
    up.get('positions', 0, () => alpaca.getPositions()),
    up.get('open-orders', 0, () => alpaca.getOpenOrders()),
  ]);
  const posList = Array.isArray(positions) ? positions : [];
  const sleeve = readSleeve(cache, stateDir, posList, Array.isArray(openOrders) ? openOrders : []);
  const baseline = readBaseline(cache, stateDir, readSleeveRecord(cache, stateDir));
  const {sinceStart, series} = await performance({up, alpaca, baseline, sleeve, now, today});
  const dayChange = num(account && account.equity) - num(account && account.last_equity);
  const priorEquity = sleeve.known ? sleeve.equityUsd - dayChange : NaN;
  const dayKnown = sleeve.known && Number.isFinite(dayChange);
  const reserve = numOrNull(limits.cashReserveUsd) || 0;
  const {killSwitch, halts} = readHalts(cache, stateDir, today, killSwitchPath);
  const week = buysThisWeek(journals, logDir, today);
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
      investedUsd: cents(sleeve.marketValueUsd),
      openBuyUsd: Number.isFinite(sleeve.openBuyUsd) ? cents(sleeve.openBuyUsd) : null,
    },
    today: {
      changeUsd: dayKnown ? cents(dayChange) : null,
      changePct: dayKnown && priorEquity > 0 ? pct(dayChange / priorEquity) : null,
    },
    sinceStart,
    series,
    status: {
      mode: typeof limits.mode === 'string' ? limits.mode : 'paper',
      killSwitch,
      halts,
      lastMonitorRun: lastMonitorRun(journals, logDir, today),
    },
    invested: {
      valueUsd: cents(sleeve.marketValueUsd),
      positions: posList.length,
      maxPositions: numOrNull(limits.maxOpenPositions),
    },
    cash: {
      sleeveCashUsd: sleeve.known ? cents(sleeve.cashUsd) : null,
      reserveUsd: reserve,
      availableUsd: sleeve.known ? cents(Math.max(sleeve.cashUsd - reserve, 0)) : null,
    },
    spend: readSpend(cache, stateDir, now, config && config.llm && config.llm.monthlySpendCapUsd),
    buysThisWeek: {
      count: week.symbols.length,
      cap: numOrNull(limits.maxNewBuysPerWeek),
      symbols: week.symbols,
      weekStart: week.weekStart,
    },
    allocation: allocation(posList, sleeve),
    paperAccountEquity: cents(account && account.equity),
  };
  body.stale = up.stale;
  return {status: 200, body};
}

module.exports = {overview, traderSeries, spySeries, NO_BASELINE_MESSAGE};
