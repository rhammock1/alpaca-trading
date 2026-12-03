/*
 * GET /v1/day/overview, /v1/day/holdings, /v1/day/trades, /v1/day/sessions and /v1/day/symbols/:symbol: the day trader's
 * sleeve, holdings, trades, planning sessions and symbol detail, from its own files (server/day-state.js) and Alpaca's prices.
 * Nothing of swing's or the owner's is read. See server/API.md.
 */

const {agentOfClientOrderId} = require('../../src/agents');
const {tradesOf, statsOf} = require('../../src/day-trades');
const {SYMBOL_RE} = require('../../src/limits');
const {closeOf, coversDay, tradingDays} = require('../../src/market-calendar');
const {num} = require('../../src/sleeve');
const {sleeveDayPnl} = require('../../src/sleeve-close');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {bookingOf} = require('../booking');
const {orderKind, shortDate} = require('../activity-text');
const {
  NOT_STARTED, OVERDUE_MS, callsOf, callsOfDay, drawdownReason, exitTrouble, factsOf, hasStarted, holdingsBySymbol,
  isDust,
  journalCostUsd, lastRun, nextRun, nextSession, ordersOf, readCalendar, readDayConfig, readKept, readMarks,
  readOrderPlans, readSpend, sessionOfEntry, sessionRows,
} = require('../day-state');
const {cents, pct, numOrNull, addDays, journalDay, journalDaysSince, readHalts, readPlan} = require('../state-read');
const {entryFor, entryView, headlinesFor, namesFor, positionView, readCikMap, readSleeveRecord} = require('../state-read');
const {readAgent, withBooking} = require('../swing-state');
const {LIVE_TTL_MS} = require('../upstream');
const {rangeOf} = require('./holdings');
const {recordedEquity, spySeries, traderSeries} = require('./overview');

const DAILY_BARS_TTL_MS = 3600e3;
const QUOTE_TTL_MS = 30e3;
const ORDER_LOOKBACK_DAYS = 31;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @description The day agent's limits, or why they cannot be had.
 * @param {Object} deps Route deps.
 * @returns {Object|null} limits
 */
function limitsOf(deps) {
  try {
    return typeof deps.limits === 'function' ? deps.limits() : deps.limits || null;
  } catch(err) {
    return null;
  }
}

/**
 * @description The ET date a request asks for (?date=), today by default. Anything but a real YYYY-MM-DD is 400.
 * @param {Object} ctx Request context.
 * @param {string} today ET date.
 * @returns {string} ET date
 */
function dateOf(ctx, today) {
  const date = ctx.query.get('date');
  if(date === null || date === '') {
    return today;
  }
  const isReal = DATE_RE.test(date) && !Number.isNaN(Date.parse(`${date}T12:00:00Z`))
    && new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) === date;
  if(!isReal) {
    throw clientError(400, 'invalid date');
  }
  return date;
}

/**
 * @description The day agent's part of the account now: books, positions, sleeve, its open orders.
 * @param {Object} p {deps, today, alpacaPositions, openOrders}.
 * @returns {Object} readAgent's result
 */
const readDay = ({deps, today, alpacaPositions, openOrders}) => readAgent({
  agentId: 'day',
  cache: deps.cache,
  journals: deps.journals,
  stateDir: deps.dirs.stateDir,
  logDir: deps.dirs.logDir,
  today,
  alpacaPositions,
  openOrders,
});

/**
 * @description Whether the day agent's unbooked fills are being booked by its next run, or a real gap (server/booking.js).
 * @param {Object} p {deps, day (readDay's), today, now}.
 * @returns {Object} bookingOf's result
 */
const dayBooking = ({deps, day, today, now}) => bookingOf({
  agent: 'day',
  read: day,
  journals: deps.journals,
  logDir: deps.dirs.logDir,
  today,
  now,
  rows: readCalendar(deps.cache, deps.dirs.stateDir).rows,
});

/**
 * @description Why the books do not have all there is (day-report.js gapOf): the books cannot be read, or fills of its orders
 *   are not in the ledger yet.
 * @param {Object} day readDay's.
 * @returns {string|null} reason
 */
function gapOf(day) {
  if(day.problem !== null) {
    return `newer fills may be missing (${day.problem})`;
  }
  return day.unbooked.length ? `fills of ${day.unbooked.join(', ')} are missing (until the day trader's next run)` : null;
}

/**
 * @description Whether a day's figures may lack fills the ledger does not have yet: those of the day of the last sync and later
 *   (any day, when when that was is not known).
 * @param {Object} day readDay's.
 * @param {string} date ET date.
 * @returns {boolean} whether they may
 */
const isGapDay = (day, date) => day.lastSyncAt === null || Number.isNaN(Date.parse(day.lastSyncAt))
  || date >= etDate(new Date(day.lastSyncAt));

/**
 * @description Whether a symbol's fills may be missing.
 * @param {Object} day readDay's.
 * @param {string} symbol Symbol.
 * @returns {boolean} whether they may
 */
const isLagging = (day, symbol) => day.unbooked.includes(symbol) || day.unbooked.includes('an unknown symbol');

/**
 * @description Holdings rows: each of the day agent's positions with its facts and what is wrong with its exit.
 * @param {Object} p {deps, day (readDay's), names, now, today}.
 * @returns {{rows: Object[], factsUnknownReason: (string|null)}} rows, soonest deadline first
 */
function holdingRows({deps, day, names, now, today}) {
  const {cache, journals, dirs} = deps;
  const limits = limitsOf(deps);
  const {rows: calendar} = readCalendar(cache, dirs.stateDir);
  const plans = readOrderPlans(cache, dirs.stateDir);
  const held = holdingsBySymbol(day.books.lines, plans.records);
  const isOurs = id => agentOfClientOrderId(id) === 'day';
  const {failing, blocked} = exitTrouble(journalDay(journals, dirs.logDir, today), isOurs);
  const maxTradingDays = limits && Number.isInteger(limits.maxHoldTradingDays) ? limits.maxHoldTradingDays : 2;
  const {plan} = readPlan(cache, dirs.stateDir);
  const entries = plan ? plan.entries : [];
  const kept = readKept(cache, dirs.stateDir);
  const rows = day.positions.map((p) => {
    const view = positionView(p, names[p.symbol] === undefined ? null : names[p.symbol]);
    const h = day.problem ? undefined : held.get(p.symbol);
    const {isUnread} = plans;
    const facts = factsOf({h, avg: view.avgCost, today, isUnread, rows: calendar, maxTradingDays, entries, kept});
    const sellFromMs = Date.parse(facts.sellFrom);
    const isResting = day.open.some(o => o.side === 'sell' && o.symbol === p.symbol);
    const found = blocked.get(p.symbol);
    const block = found && !!facts.boughtAt && Date.parse(found.at) >= Date.parse(facts.boughtAt) ? found : null;
    const isBlocked = !!block && block.isCurrent && !isResting;
    const fail = failing.get(p.symbol) || null;
    return {
      ...view,
      horizon: facts.horizon,
      factsRecorded: facts.factsRecorded,
      boughtAt: facts.boughtAt,
      sellFrom: facts.sellFrom,
      sellFromAssumed: facts.sellFromAssumed,
      stop: facts.stop,
      target: facts.target,
      entryId: facts.entryId,
      range: rangeOf(view.price, {stopPrice: facts.stop, targetPrice: facts.target}),
      flags: {
        belowStop: view.price !== null && facts.stop !== null && view.price <= facts.stop,
        exitResting: isResting,
        exitFailing: fail !== null,
        exitBlocked: isBlocked,
        dust: isDust(view.qty, {price: view.price, avg: view.avgCost}),
        due: !Number.isNaN(sellFromMs) && now.getTime() >= sellFromMs,
        overdue: !Number.isNaN(sellFromMs) && now.getTime() >= sellFromMs + OVERDUE_MS,
        lagging: isLagging(day, p.symbol),
      },
      exitFailingReason: fail && fail.reason,
      exitFailingSince: fail && fail.since,
      exitFailingCount: fail ? fail.count : 0,
      exitBlockedReason: isBlocked ? block.reason : null,
      exitBlockedAt: block ? block.at : null,
    };
  });
  rows.sort((a, b) => {
    const x = a.sellFrom === null ? Infinity : Date.parse(a.sellFrom);
    const y = b.sellFrom === null ? Infinity : Date.parse(b.sellFrom);
    return x - y || a.symbol.localeCompare(b.symbol);
  });
  return {rows, factsUnknownReason: plans.problem};
}

/**
 * @description The day agent's trades (day-trades.js), or null when its ledger cannot be read.
 * @param {Object} books readAgent's books.
 * @returns {Object[]|null} trades
 */
const tradesOfBooks = books => (books.summary === null ? null : tradesOf(books.lines).trades);

/**
 * @description Since the sleeve's start against SPY, and the daily series, as swing's overview has them. SPY's base is its
 *   close on the sleeve's start date.
 * @param {Object} p {up, alpaca, deps, record (the sleeve's), sleeve, today}.
 * @returns {Promise<{sinceStart: Object, series: Object[]}>} performance
 */
async function performance({up, alpaca, deps, record, sleeve, today}) {
  if(!record) {
    const pending = {state: 'pending', message: 'Starts when the day trader\'s sleeve does', startDate: null};
    return {sinceStart: {...pending, traderPct: null, spyPct: null, spyPriceApprox: false}, series: []};
  }
  const start = record.startDate;
  const [bars, trades] = await Promise.all([
    up.get(
      `spy-daily:${start}:${today}`, 
      DAILY_BARS_TTL_MS,
      () => alpaca.getBars(['SPY'], {timeframe: '1Day', start: `${start}T00:00:00Z`, feed: 'iex'}),
    ),
    up.get('latest:SPY', QUOTE_TTL_MS, () => alpaca.getLatestTrades(['SPY'])),
  ]);
  const spyBars = bars && Array.isArray(bars.SPY) ? bars.SPY : [];
  const baseBar = spyBars.find(b => b && typeof b.t === 'string' && etDate(new Date(b.t)) === start && num(b.c) > 0);
  const baseline = {date: start, equity: record.startingCapitalUsd, spyPrice: baseBar ? num(baseBar.c) : NaN};
  const spy = baseBar ? spySeries(spyBars, trades && trades.trades && trades.trades.SPY, baseline)
    : {series: new Map(), latestPrice: null};
  const equityNow = sleeve.known && spy.series.has(today) ? sleeve.equityUsd : null;
  const recorded = recordedEquity(deps.cache, deps.dirs.reportsDir, deps.dirs.stateDir);
  const trader = traderSeries(recorded, baseline, today, equityNow);
  const dates = [...new Set([...trader.keys(), ...spy.series.keys()])].sort();
  const series = dates.map(date => ({
    date,
    traderPct: trader.has(date) ? trader.get(date) : null,
    spyPct: spy.series.has(date) ? spy.series.get(date) : null,
  }));
  const message = sleeve.known ? null : `Sleeve unknown (${sleeve.reasons.join('; ')})`;
  return {
    sinceStart: {
      state: sleeve.known ? 'ok' : 'unknown',
      message,
      startDate: start,
      traderPct: sleeve.known ? pct(sleeve.equityUsd / record.startingCapitalUsd - 1) : null,
      spyPct: spy.latestPrice === null ? null : pct(spy.latestPrice / baseline.spyPrice - 1),
      spyPriceApprox: start === today,
    },
    series,
  };
}

/**
 * @description What keeps the day agent from buying: its kill switches, today's daily-loss halt, the drawdown halt, a
 *   calendar not on record, an unknown sleeve; and how much of the daily loss limit is used.
 *   The gate's reasons (risk-gate.js buyHaltReasonsFor) that the files can say, erring toward "not allowed".
 *   While new fills are being booked (server/booking.js), the gate's run books them before it decides: its sleeve, day P&L
 *   and drawdown are judged as of the last run then, and the fills stop nothing; dailyLoss's figures stay unknown.
 * @param {Object} o {deps, limits, today, now, sleeve, dayPnl (sleeveDayPnl's), disputed, positions, unknownReason, asOf
 *   ({sleeve, dayPnl, unknownReason} as of the last run, while fills are being booked; else null)}.
 * @returns {Object} buys block
 */
function buysOf(o) {
  const {deps, limits, today, now, disputed, positions, asOf} = o;
  const {sleeve: sleeveNow, dayPnl: dayPnlNow, unknownReason: why} = o;
  const {sleeve, dayPnl, unknownReason} = asOf || {sleeve: sleeveNow, dayPnl: dayPnlNow, unknownReason: why};
  const {cache, dirs, killSwitchPath} = deps;
  const {killSwitch, halts} = readHalts(cache, dirs.stateDir, today, killSwitchPath);
  const calendar = readCalendar(cache, dirs.stateDir);
  const isKnownDay = coversDay(today, calendar.rows);
  const pnlKnown = Number.isFinite(dayPnl.pnlUsd);
  const limit = limits ? numOrNull(limits.dailyLossLimitUsd) : null;
  const isAtLimit = pnlKnown && limit !== null && dayPnl.pnlUsd <= -limit && !halts.some(h => h.kind === 'daily_loss');
  const drawdown = limits && !halts.some(h => h.kind === 'drawdown')
    ? drawdownReason(cache, dirs.stateDir, sleeve.known ? sleeve.equityUsd : null, limits) : null;
  const close = isKnownDay ? closeOf(today, calendar.rows) : null;
  const beforeClose = limits ? limits.noNewBuysMinutesBeforeClose : null;
  const isLate = close !== null && beforeClose !== null && now < close && (close - now) / 60e3 < beforeClose;
  const unpriced = positions.filter(p => p.market_value === null).map(p => p.symbol);
  const reasons = [
    ...halts.map(h => h.reason),
    ...pnlKnown ? [] : [`day P&L unknown (${unknownReason || dayPnl.reason})`],
    ...isAtLimit ? [`daily loss limit reached (day P&L ${dayPnl.pnlUsd.toFixed(2)} <= -${limit})`] : [],
    ...drawdown ? [drawdown] : [],
    ...isLate ? [`within ${beforeClose} minutes of the close`] : [],
    ...isKnownDay ? [] : ['the trading calendar for today is not on record'],
    ...sleeve.known ? [] : [`the sleeve is unknown: ${unknownReason}`],
    ...disputed ? [] : ['account check unknown (no real run of the last week says)'],
    ...unpriced.length && sleeve.known ? [`no market value for ${unpriced.join(', ')}`] : [],
    ...limits ? [] : ['the day trader\'s risk limits cannot be read'],
  ];
  return {
    allowed: reasons.length === 0,
    reasons,
    killSwitch,
    halts,
    dailyLoss: {
      usedUsd: Number.isFinite(dayPnlNow.pnlUsd) ? cents(Math.max(0, -dayPnlNow.pnlUsd)) : null,
      limitUsd: limit,
      halted: halts.some(h => h.kind === 'daily_loss') || isAtLimit,
      unknownReason: Number.isFinite(dayPnlNow.pnlUsd) ? null : why || dayPnlNow.reason,
    },
    calendar: {known: isKnownDay, fetchedOn: calendar.fetchedOn},
    disputedSymbols: disputed && Object.keys(disputed).sort(),
  };
}

/**
 * @description The answer while the day agent has not started: every figure null, with the reason.
 * @param {Date} now Clock reading.
 * @returns {Object} body
 */
const notStartedOverview = now => ({
  asOf: now.toISOString(),
  stale: false,
  started: false,
  unknownReason: NOT_STARTED,
  sleeve: null,
  today: null,
  sinceStart: null,
  series: [],
  positions: null,
  buys: null,
  booking: null,
  lastRun: null,
  nextSession: null,
  claude: null,
});

/**
 * @description Handler for GET /v1/day/overview.
 * @param {Object} ctx Request context.
 * @param {Object} deps Day route deps.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function dayOverview(ctx, deps) {
  const now = ctx.now();
  const today = etDate(now);
  const {cache, journals, dirs, upstream} = deps;
  if(!hasStarted(dirs.stateDir)) {
    return {status: 200, body: notStartedOverview(now)};
  }
  const {alpaca} = ctx;
  const up = upstream.session(ctx.now);
  const [alpacaPositions, openOrders] = await Promise.all([
    up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
    up.get('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders()),
  ]);
  const day = readDay({deps, today, alpacaPositions, openOrders});
  const {books, positions, problem, sleeve, unknownReason} = day;
  const limits = limitsOf(deps);
  const record = readSleeveRecord(cache, dirs.stateDir);
  const {sinceStart, series} = await performance({up, alpaca, deps, record, sleeve, today});
  const dayPnl = sleeveDayPnl(dirs.stateDir, sleeve, today);
  const dayKnown = Number.isFinite(dayPnl.pnlUsd);
  const priorEquity = dayKnown ? sleeve.equityUsd - dayPnl.pnlUsd : NaN;
  const trades = tradesOfBooks(books);
  const isValued = !problem && positions.every(p => p.market_value !== null);
  const dust = positions
    .filter(p => isDust(numOrNull(p.qty), {price: numOrNull(p.current_price), avg: numOrNull(p.avg_entry_price)}));
  const gap = gapOf(day);
  const {booking} = dayBooking({deps, day, today, now});
  const base = day.sleeveAsOfLastRun;
  const asOf = booking ? {
    sleeve: base,
    dayPnl: sleeveDayPnl(dirs.stateDir, base, today),
    unknownReason: base.known ? null : books.problem || base.reasons.join('; '),
  } : null;
  const records = journalDay(journals, dirs.logDir, today);
  const marks = readMarks(cache, dirs.stateDir, today);
  const config = readDayConfig(cache, dirs.configPath);
  const spend = readSpend(cache, dirs.stateDir, now);
  const todayCost = marks.rehearsals === null ? null : journalCostUsd(records) + marks.rehearsals.costUsd;
  const body = {
    asOf: now.toISOString(),
    stale: false,
    started: true,
    unknownReason: null,
    sleeve: {
      state: sleeve.known ? 'ok' : 'unknown',
      reasons: sleeve.reasons,
      message: sleeve.known ? null : `Sleeve unknown (${sleeve.reasons.join('; ')})`,
      startDate: record ? record.startDate : null,
      startingCapitalUsd: numOrNull(record ? record.startingCapitalUsd : limits && limits.sleeveStartingCapitalUsd),
      equityUsd: sleeve.known ? cents(sleeve.equityUsd) : null,
      cashUsd: sleeve.known ? cents(sleeve.cashUsd) : null,
      investedUsd: isValued ? cents(sleeve.marketValueUsd) : null,
      openBuyUsd: Number.isFinite(sleeve.openBuyUsd) ? cents(sleeve.openBuyUsd) : null,
      unknownReason,
    },
    today: {
      changeUsd: dayKnown ? cents(dayPnl.pnlUsd) : null,
      changePct: dayKnown && priorEquity > 0 ? pct(dayPnl.pnlUsd / priorEquity) : null,
      realizedUsd: trades === null || gap !== null ? null : cents(statsOf(trades, d => d === today).realizedUsd),
      unknownReason: unknownReason || dayPnl.reason || gap,
    },
    sinceStart,
    series,
    positions: {
      count: problem ? null : positions.length,
      dust: problem ? null : dust.length,
      max: limits ? numOrNull(limits.maxOpenPositions) : null,
      unknownReason: problem || (limits ? null : 'the day trader\'s risk limits cannot be read'),
    },
    buys: buysOf({deps, limits, today, now, sleeve, dayPnl, disputed: day.disputed, positions, unknownReason, asOf}),
    booking,
    lastRun: lastRun(journals, dirs.logDir, today),
    nextSession: nextSession(readCalendar(cache, dirs.stateDir).rows, now),
    claude: {
      month: spend.month,
      todayUsd: todayCost === null ? null : cents(todayCost),
      monthUsd: spend.spentUsd,
      capUsd: config.capUsd,
      unreadable: spend.unreadable,
      callsToday: callsOf(marks),
      maxCallsPerDay: config.maxCalls,
      unknownReason: [
        ...spend.unreadable ? [`anthropic-usage-${spend.month}.json is unreadable (the day trader takes its cap as reached)`] : [],
        ...marks.sessions === null || marks.rehearsals === null ? ['day-sessions.json or day-rehearsals.json is unreadable'] : [],
        ...config.unknownReason ? [config.unknownReason] : [],
      ].join('; ') || null,
    },
  };
  body.stale = up.stale;
  Object.assign(body, up.staleFields());
  return {status: 200, body};
}

/**
 * @description Handler for GET /v1/day/holdings.
 * @param {Object} ctx Request context.
 * @param {Object} deps Day route deps.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function dayHoldings(ctx, deps) {
  const now = ctx.now();
  const today = etDate(now);
  const base = {asOf: now.toISOString(), stale: false, sortedBy: 'sellFrom'};
  if(!hasStarted(deps.dirs.stateDir)) {
    const none = {positions: [], unknownReason: NOT_STARTED, factsUnknownReason: null, booking: null};
    return {status: 200, body: {...base, ...none, nextRunAt: null, nextRunUnknownReason: NOT_STARTED}};
  }
  const {alpaca} = ctx;
  const up = deps.upstream.session(ctx.now);
  const [alpacaPositions, openOrders] = await Promise.all([
    up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
    up.get('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders()),
  ]);
  const read = readDay({deps, today, alpacaPositions, openOrders});
  const {booking} = dayBooking({deps, day: read, today, now});
  const day = withBooking(read, booking, alpacaPositions);
  const names = await namesFor(up, alpaca, day.positions.map(p => p.symbol));
  const {rows, factsUnknownReason} = holdingRows({deps, day, names, now, today});
  const {rows: calendar} = readCalendar(deps.cache, deps.dirs.stateDir);
  const run = nextRun(journalDay(deps.journals, deps.dirs.logDir, today), calendar, now);
  return {
    status: 200,
    body: {
      ...base,
      stale: up.stale,
      ...up.staleFields(),
      positions: rows,
      unknownReason: gapOf(day),
      factsUnknownReason,
      nextRunAt: run.at,
      nextRunUnknownReason: run.unknownReason,
      booking,
    },
  };
}

/**
 * @description One FIFO lot closed by a sale, as the app shows it.
 * @param {Object} s lots.js closed row.
 * @returns {Object} lot
 */
const lotView = s => ({
  symbol: s.symbol,
  qty: numOrNull(s.qty),
  buyPrice: numOrNull(s.buyPrice),
  sellPrice: numOrNull(s.sellPrice),
  boughtAt: s.openedAt,
  soldAt: s.closedAt,
  heldMinutes: Math.round(s.heldMs / 60e3),
  pnlUsd: cents(s.pnlUsd),
  pnlPct: pct(num(s.sellPrice) / num(s.buyPrice) - 1),
  exitReason: s.exitReason || null,
  kind: s.kind || null,
});

/**
 * @description Handler for GET /v1/day/trades?date=.
 * @param {Object} ctx Request context.
 * @param {Object} deps Day route deps.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function dayTrades(ctx, deps) {
  const now = ctx.now();
  const date = dateOf(ctx, etDate(now));
  const empty = {lots: 0, finished: null, wins: null, losses: null, even: null, winRatePct: null, realizedUsd: null};
  const unknown = reason => ({
    status: 200,
    body: {asOf: now.toISOString(), date, lots: [], summary: empty, unknownReason: reason, booking: null},
  });
  if(!hasStarted(deps.dirs.stateDir)) {
    return unknown(NOT_STARTED);
  }
  const up = deps.upstream.session(ctx.now);
  // Its open orders say which fills are missing (a resting buy is none); without Alpaca, as before and no booking.
  const openOrders = await up.optional('open-orders', LIVE_TTL_MS, () => ctx.alpaca.getOpenOrders(), null);
  const day = readDay({deps, today: etDate(now), alpacaPositions: [], openOrders: openOrders || []});
  const read = openOrders ? day : {...day, openKnown: false};
  const trades = tradesOfBooks(day.books);
  if(trades === null) {
    return unknown(day.books.problem);
  }
  const gap = isGapDay(day, date) ? gapOf(day) : null;
  const lots = trades.flatMap(t => t.sales).filter(s => etDate(new Date(s.closedAt)) === date)
    .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt)).map(lotView);
  const stats = statsOf(trades, d => d === date);
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      date,
      lots,
      summary: gap ? {...empty, lots: lots.length} : {
        lots: lots.length,
        finished: stats.finished.length,
        wins: stats.wins,
        losses: stats.losses,
        even: stats.even,
        winRatePct: stats.winRate === null ? null : pct(stats.winRate),
        realizedUsd: cents(stats.realizedUsd),
      },
      unknownReason: gap,
      booking: dayBooking({deps, day: read, today: etDate(now), now}).booking,
    },
  };
}

/**
 * @description Handler for GET /v1/day/sessions?date=.
 * @param {Object} ctx Request context.
 * @param {Object} deps Day route deps.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function daySessions(ctx, deps) {
  const now = ctx.now();
  const date = dateOf(ctx, etDate(now));
  const {cache, journals, dirs} = deps;
  const body = {
    asOf: now.toISOString(),
    date,
    tradingDay: null,
    halfDay: null,
    close: null,
    sessions: [],
    calls: null,
    maxCalls: null,
    rehearsals: null,
    previousTradingDay: null,
    unknownReason: null,
    noSessionsReason: null,
  };
  if(!hasStarted(dirs.stateDir)) {
    return {status: 200, body: {...body, unknownReason: NOT_STARTED}};
  }
  const {rows} = readCalendar(cache, dirs.stateDir);
  body.maxCalls = readDayConfig(cache, dirs.configPath).maxCalls;
  if(!coversDay(date, rows)) {
    return {status: 200, body: {...body, unknownReason: `the trading calendar on record does not cover ${date}`}};
  }
  const row = rows.find(r => r.date === date);
  body.previousTradingDay = tradingDays(rows).filter(d => d < date).pop() || null;
  body.tradingDay = !!row;
  if(!row) {
    return {status: 200, body};
  }
  const close = closeOf(date, rows);
  body.close = close && close.toISOString();
  body.halfDay = row.close < '16:00';
  const record = readSleeveRecord(cache, dirs.stateDir);
  const startDate = record && typeof record.startDate === 'string' ? record.startDate : null;
  if(startDate && date < startDate) {
    const noSessionsReason = `the day sleeve started on ${shortDate(startDate)}; it had no sessions before`;
    return {status: 200, body: {...body, noSessionsReason}};
  }
  const records = journalDay(journals, dirs.logDir, date);
  const marks = readMarks(cache, dirs.stateDir, date);
  const isToday = date === etDate(now);
  // The marks are of one day: another's are none (as the day report reads them), today's may be unreadable (null).
  const sessions = isToday ? marks.rehearsals && marks.sessions : {};
  body.sessions = sessionRows({date, rows, records, sessions, now, isToday});
  // Another day's marks are gone: its calls are the journal's.
  body.calls = callsOfDay(isToday ? marks : {...marks, sessions: null}, records);
  body.rehearsals = isToday ? marks.rehearsals : null;
  if(isToday && (marks.sessions === null || marks.rehearsals === null)) {
    const files = [marks.sessions === null && 'day-sessions.json', marks.rehearsals === null && 'day-rehearsals.json'];
    const unreadable = files.filter(Boolean).join(' and ');
    body.unknownReason = `${unreadable} ${files.every(Boolean) ? 'are' : 'is'} unreadable: what came of today's sessions is `
      + 'from the journal';
  }
  return {status: 200, body};
}

/**
 * @description Handler for GET /v1/day/symbols/:symbol.
 * @param {Object} ctx Request context (params.symbol).
 * @param {Object} deps Day route deps.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function daySymbol(ctx, deps) {
  const symbol = String(ctx.params.symbol);
  if(!SYMBOL_RE.test(symbol)) {
    throw clientError(400, 'invalid symbol');
  }
  const now = ctx.now();
  const today = etDate(now);
  const {cache, journals, dirs} = deps;
  const base = {asOf: now.toISOString(), stale: false, symbol, name: null, position: null, plan: null};
  Object.assign(base, {orders: [], lotsToday: [], sources: [], nextRunAt: null});
  if(!hasStarted(dirs.stateDir)) {
    return {status: 200, body: {...base, nextRunUnknownReason: NOT_STARTED, unknownReason: NOT_STARTED}};
  }
  const {alpaca} = ctx;
  const up = deps.upstream.session(ctx.now);
  const [alpacaPositions, openOrders] = await Promise.all([
    up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
    up.get('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders()),
  ]);
  const day = readDay({deps, today, alpacaPositions, openOrders});
  const {plan} = readPlan(cache, dirs.stateDir);
  const e = entryFor(plan, symbol);
  const [names, headlines] = await Promise.all([namesFor(up, alpaca, [symbol]), headlinesFor(up, alpaca, e)]);
  const held = day.positions.some(p => p.symbol === symbol);
  const one = {...day, positions: day.positions.filter(p => p.symbol === symbol)};
  const {rows} = held ? holdingRows({deps, day: one, names, now, today}) : {rows: []};
  const trades = tradesOfBooks(day.books) || [];
  const lotsToday = trades.flatMap(t => t.sales)
    .filter(x => x.symbol === symbol && etDate(new Date(x.closedAt)) === today)
    .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt)).map(lotView);
  const run = nextRun(journalDay(journals, dirs.logDir, today), readCalendar(cache, dirs.stateDir).rows, now);
  const view = e ? {
    ...entryView(e, {cikMap: readCikMap(cache, dirs.stateDir), headlines}),
    horizon: e.horizon === undefined ? null : e.horizon,
    session: sessionOfEntry(e.id),
  } : null;
  const record = readSleeveRecord(cache, dirs.stateDir);
  const yearAgo = addDays(today, -ORDER_LOOKBACK_DAYS);
  const from = record && record.startDate > yearAgo ? record.startDate : yearAgo;
  const records = journalDaysSince(dirs.logDir, from).filter(d => d <= today)
    .flatMap(d => journalDay(journals, dirs.logDir, d));
  const orders = ordersOf(records, symbol, {
    isOurs: id => agentOfClientOrderId(id) === 'day',
    kindOf: orderKind,
    openIds: new Set(day.open.map(o => o.id)),
  });
  return {
    status: 200,
    body: {
      ...base,
      stale: up.stale,
      ...up.staleFields(),
      name: names[symbol],
      position: rows[0] || null,
      plan: view,
      orders,
      lotsToday,
      sources: view ? view.sources : [],
      nextRunAt: run.at,
      nextRunUnknownReason: run.unknownReason,
      unknownReason: gapOf(day),
    },
  };
}

module.exports = {dayOverview, dayHoldings, dayTrades, daySessions, daySymbol, holdingRows, limitsOf};
