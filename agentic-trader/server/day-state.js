/*
 * The day trader's part of the account, for the app: what it holds and the facts recorded at each buy, its trades, its planning
 * sessions, its runs and its Claude spend. Everything comes from the day agent's own files (agents/day/{state,logs,reports} and
 * its config.json), the way server/swing-state.js reads swing's; Alpaca supplies prices and the open orders that carry the
 * day agent's prefix.
 *
 * The day agent's own modules that trade, plan or report (day-session.js, day-executor.js, day-report.js) load the broker, the
 * gate or Claude, so their few pure rules that the app needs are restated here: a holding without an exit record is sold the
 * day it was bought with a stop 5% under its cost (day-executor.js defaultFacts); when it is sold from (day-session.js sellByOf);
 * how many calls a day's marks count (callsOf); the config's caps (dayConfig). Nothing here writes, creates or locks anything.
 */

const fs = require('fs');
const path = require('path');
const {redactClip} = require('../src/journal');
const {holdingsOf, isPrice, tightenFacts} = require('../src/holdings');
const {LEDGER_FILE} = require('../src/lots');
const {EXIT_MINUTES, closeOf, coversDay, deadlineOf, etInstant, isHorizon, sessionStarts, tradingDays} = require('../src/market-calendar');
const {loadOrderPlans} = require('../src/order-plan');
const {num} = require('../src/sleeve');
const {ET_TZ, etDate, etMonth} = require('../src/time');
const {journalDay, lastDays} = require('./state-read');

const NOT_STARTED = 'the day trader has not started: it has no ledger or cost basis yet';
const CALENDAR_FILE = 'day-calendar.json';
const MARKS_FILE = 'day-sessions.json';
const REHEARSALS_FILE = 'day-rehearsals.json';
const ORDER_PLAN_FILE = 'order-plan.json';
// The day agent's hard caps (day-session.js), whatever its config says.
const MAX_CALLS_PER_DAY = 5;
const MAX_MONTHLY_USD = 30;
// Outcomes of sessions in which Claude was not asked (day-session.js).
const NO_CALL_OUTCOMES = new Set(['skipped_cost', 'skipped_empty', 'skipped_late']);
// A holding without an exit record keeps a stop this far under its cost (day-executor.js).
const DEFAULT_STOP_PCT = 0.05;
// Alpaca refuses a smaller order; a price under this share of the cost may be a split (day-executor.js, day-report.js).
const MIN_HOLDING_USD = 1.05;
const MIN_PRICE_OF_COST = 0.6;
// A session not begun this long after its start is missed (day-session.js).
const LATE_MS = 20 * 60e3;
const RUN_LOOKBACK_DAYS = 7;
// The day runner (launchd StartInterval) and its window (schedule-window.js DAY_RUN_START, DAY_RUN_END, AFTER_CLOSE_MS).
const RUN_EVERY_MS = 5 * 60e3;
const RUN_WINDOW_START = '09:28';
const RUN_WINDOW_END = '16:02';
const AFTER_CLOSE_MS = 2 * 60e3;
// A holding is overdue this long after it is to be sold from.
const OVERDUE_MS = EXIT_MINUTES * 60e3;
const ET_TIME = new Intl.DateTimeFormat('en-GB', {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const SESSION_ID_RE = /^\d{2}:\d{2}$/;

/**
 * @description True for a plain object.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @description A finite number, or null.
 * @param {*} v Candidate.
 * @returns {number|null} number
 */
const finiteOrNull = (v) => {
  const n = num(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * @description The id of the planning session that starts at an instant: its New York time.
 * @param {Date} at Start.
 * @returns {string} 'HH:MM'
 */
const sessionIdOf = at => ET_TIME.format(at);

/**
 * @description Whether the day agent has started: it has a ledger or a cost basis.
 * @param {string} stateDir The day agent's state directory.
 * @returns {boolean} whether it has
 */
const hasStarted = stateDir => [LEDGER_FILE, 'cost-basis.json'].some(name => fs.existsSync(path.join(stateDir, name)));

/**
 * @description A small JSON state file, or what it is when it cannot be read.
 * @param {Object} cache State cache.
 * @param {string} file Path.
 * @returns {{value: *, isMissing: boolean, isUnread: boolean}} value: undefined unless read
 */
function readJson(cache, file) {
  try {
    const value = cache.json(file);
    return {value, isMissing: value === undefined, isUnread: false};
  } catch(err) {
    return {value: undefined, isMissing: false, isUnread: true};
  }
}

/**
 * @description Alpaca's calendar as the day runner kept it (state/day-calendar.json).
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @returns {{fetchedOn: (string|null), rows: (Object[]|null)}} rows null: there is none, or it cannot be read
 */
function readCalendar(cache, stateDir) {
  const {value} = readJson(cache, path.join(stateDir, CALENDAR_FILE));
  return {
    fetchedOn: isObj(value) && typeof value.fetchedOn === 'string' ? value.fetchedOn : null,
    rows: isObj(value) && Array.isArray(value.rows) ? value.rows : null,
  };
}

/**
 * @description The next planning session after an instant, by the calendar on record.
 * @param {Object[]|null} rows Calendar rows.
 * @param {Date} now Clock reading.
 * @returns {{id: (string|null), at: (string|null), unknownReason: (string|null)}} next session
 */
function nextSession(rows, now) {
  const today = etDate(now);
  if(!coversDay(today, rows)) {
    return {id: null, at: null, unknownReason: 'the trading calendar for today is not on record (the day runner keeps it)'};
  }
  for(const day of tradingDays(rows).filter(d => d >= today)) {
    const at = sessionStarts(day, rows).find(d => d > now);
    if(at) {
      return {id: sessionIdOf(at), at: at.toISOString(), unknownReason: null};
    }
  }
  return {id: null, at: null, unknownReason: 'the calendar on record does not reach the next session'};
}

/**
 * @description The caps of a day config (day-session.js dayConfig): at most $30 a month and 5 calls a day; one that is not a
 *   number allows none; one that is not given is the most.
 * @param {*} raw config.json's contents.
 * @returns {{capUsd: number, maxCalls: number}} caps
 */
function configCaps(raw) {
  const given = isObj(raw) && isObj(raw.llm) ? raw.llm : {};
  const {monthlySpendCapUsd: cap = MAX_MONTHLY_USD, maxCallsPerDay: calls = MAX_CALLS_PER_DAY} = given;
  return {
    capUsd: Number.isFinite(cap) && cap >= 0 ? Math.min(cap, MAX_MONTHLY_USD) : 0,
    maxCalls: Number.isInteger(calls) && calls >= 0 ? Math.min(calls, MAX_CALLS_PER_DAY) : 0,
  };
}

/**
 * @description The day agent's caps from its config.json (configCaps).
 * @param {Object} cache State cache.
 * @param {string} configPath Its config.json.
 * @returns {{capUsd: (number|null), maxCalls: (number|null), unknownReason: (string|null)}} caps
 */
function readDayConfig(cache, configPath) {
  const {value, isMissing} = readJson(cache, configPath);
  if(!isMissing && !isObj(value)) {
    return {capUsd: null, maxCalls: null, unknownReason: 'the day trader\'s config.json is unreadable'};
  }
  return {...configCaps(value), unknownReason: null};
}

/**
 * @description This ET month's Claude spend, from the usage file (spend.js) read without its tracker, whose constructor makes
 *   the directory. A file that is not a non-negative total is unreadable: the day agent treats that as its cap reached.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {Date} now Clock reading.
 * @returns {{month: string, spentUsd: (number|null), unreadable: boolean}} spend
 */
function readSpend(cache, stateDir, now) {
  const month = etMonth(now);
  const {value, isMissing} = readJson(cache, path.join(stateDir, `anthropic-usage-${month}.json`));
  if(isMissing) {
    return {month, spentUsd: 0, unreadable: false};
  }
  const isUsable = isObj(value) && Number.isFinite(value.totalUsd) && value.totalUsd >= 0;
  return {month, spentUsd: isUsable ? Math.round(value.totalUsd * 100) / 100 : null, unreadable: !isUsable};
}

/**
 * @description A day's planning-session marks and rehearsals (day-session.js readMarks), as they are on disk.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {string} day ET date.
 * @returns {{sessions: (Object|null), rehearsals: ({calls: number, costUsd: number}|null), isToday: boolean}} sessions and
 *   rehearsals null when their file cannot be read; isToday: the files are of that day
 */
function readMarks(cache, stateDir, day) {
  const marks = readJson(cache, path.join(stateDir, MARKS_FILE));
  const rehearsed = readJson(cache, path.join(stateDir, REHEARSALS_FILE));
  const m = marks.value;
  const isMarks = isObj(m) && typeof m.date === 'string' && isObj(m.sessions) && Object.values(m.sessions).every(isObj);
  const r = rehearsed.value;
  const isRehearsals = isObj(r) && typeof r.date === 'string' && Number.isInteger(r.calls) && r.calls >= 0
    && Number.isFinite(r.costUsd);
  let sessions = null;
  if(marks.isMissing) {
    sessions = {};
  } else if(isMarks) {
    sessions = m.date === day ? m.sessions : {};
  }
  let rehearsals = null;
  if(rehearsed.isMissing) {
    rehearsals = {calls: 0, costUsd: 0};
  } else if(isRehearsals) {
    rehearsals = r.date === day ? {calls: r.calls, costUsd: r.costUsd} : {calls: 0, costUsd: 0};
  }
  return {sessions, rehearsals, isToday: isMarks && m.date === day};
}

/**
 * @description How many Claude calls a day's marks and rehearsals count (day-session.js callsOf).
 * @param {{sessions: (Object|null), rehearsals: (Object|null)}} marks From readMarks.
 * @returns {number|null} calls; null when a file cannot be read
 */
function callsOf({sessions, rehearsals}) {
  if(sessions === null || rehearsals === null) {
    return null;
  }
  return rehearsals.calls + Object.values(sessions).filter(m => !NO_CALL_OUTCOMES.has(m.outcome)).length;
}

/**
 * @description The calls of a day as the day report counts them (day-report.js sessionFacts): its marks and rehearsals, or,
 *   when the marks cannot be read (or are not of that day), the llm_decision records that name a session.
 * @param {{sessions: (Object|null), rehearsals: (Object|null)}} marks The day's marks (sessions null: none to go by).
 * @param {Object[]} records The day's journal.
 * @returns {number} calls
 */
function callsOfDay(marks, records) {
  if(marks.sessions === null || marks.rehearsals === null) {
    return records.filter(r => r.event === 'llm_decision' && typeof r.session === 'string').length;
  }
  return callsOf(marks);
}

/**
 * @description The exit records (order-plan.json), cached by mtime.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @returns {{records: Map<string, Object>, isUnread: boolean, problem: (string|null)}} problem: why the facts may not be on
 *   record
 */
function readOrderPlans(cache, stateDir) {
  const loaded = cache.read(path.join(stateDir, ORDER_PLAN_FILE), () => {
    let isDamaged = false;
    const {records, isUnread} = loadOrderPlans(stateDir, {
      write: () => {
        isDamaged = true;
      },
    });
    return {records, isUnread, isDamaged};
  });
  if(!loaded) {
    return {records: new Map(), isUnread: false, problem: null};
  }
  const problem = loaded.isUnread || loaded.isDamaged
    ? `${ORDER_PLAN_FILE} is unreadable: exits go by the rule for holdings without a record` : null;
  return {records: loaded.records, isUnread: loaded.isUnread, problem};
}

/**
 * @description When a holding is to be sold from (day-session.js sellByOf): 30 minutes before the close of its last day.
 * @param {{firstFillTime: string, horizon: (string|null), shortenedAt: (string|null)}} h Holding.
 * @param {Object[]|null} rows Calendar rows.
 * @param {number} maxTradingDays limits.maxHoldTradingDays.
 * @returns {{at: string, isAssumed: boolean}} ISO time; isAssumed: the calendar does not say, so it is the earliest it can be
 */
function sellFromOf({firstFillTime, horizon, shortenedAt}, rows, maxTradingDays) {
  const of = name => deadlineOf(firstFillTime, name, rows, {maxTradingDays});
  const shortenedMs = horizon === 'same_day' ? Date.parse(shortenedAt) : NaN;
  const isLater = !Number.isNaN(shortenedMs) && etDate(new Date(shortenedMs)) > etDate(new Date(firstFillTime));
  if(isLater) {
    const two = of('two_day');
    return {at: new Date(Math.min(two.at.getTime(), shortenedMs)).toISOString(), isAssumed: two.isAssumed};
  }
  const d = of(isHorizon(horizon) ? horizon : 'same_day');
  return {at: d.at.toISOString(), isAssumed: d.isAssumed};
}

/**
 * @description The facts of a holding without a readable record (day-executor.js defaultFacts): same_day, a stop 5% under
 *   average cost (or a higher one on record), the target on record; two_day for one bought before today while the records
 *   cannot be read.
 * @param {Object} h Holding {stop, target, isUnread, firstFillTime}.
 * @param {*} avg Average cost.
 * @param {string} today ET date.
 * @returns {{horizon: string, stop: (number|null), target: (number|null)}} facts
 */
function defaultFacts({stop, target, isUnread, firstFillTime}, avg, today) {
  const stops = [num(avg) * (1 - DEFAULT_STOP_PCT), stop].filter(isPrice);
  const boughtMs = Date.parse(firstFillTime);
  const isOlder = (Number.isNaN(boughtMs) ? '' : etDate(new Date(boughtMs))) < today;
  return {
    horizon: isUnread && isOlder ? 'two_day' : 'same_day',
    stop: stops.length ? Math.max(...stops) : null,
    target: isPrice(target) ? target : null,
  };
}

/**
 * @description The facts that hold for a holding now, as the executor has them (day-executor.js factsNow): those on record (or
 *   the defaults), tightened by what the last run kept (day-run.json) and by the plan's holds and trims made after it was bought.
 * @param {Object} p {h (holding, with isUnread), avg, today, entries (the plan's), kept (day-run.json's item for it, or
 *   undefined)}.
 * @returns {{horizon: string, stop: (number|null), target: (number|null), shortenedAt: (string|null|undefined)}} facts
 */
function factsNow({h, avg, today, entries, kept}) {
  const {horizon, stop, target} = h;
  const recorded = isHorizon(horizon) ? {horizon, stop, target} : defaultFacts(h, avg, today);
  let facts = recorded;
  let shortenedAt = h.shortenedAt || null;
  const tighten = (next, at) => {
    const res = tightenFacts(facts, next);
    ({facts} = res);
    if(res.changes.some(x => x.field === 'horizon')) {
      shortenedAt = at;
    }
  };
  if(kept) {
    tighten(kept, kept.shortenedAt);
  }
  const boughtMs = Date.parse(h.firstFillTime);
  const isLater = e => e.symbol === h.symbol && (e.status === 'active' || e.status === 'filled')
    && (e.action === 'hold' || e.action === 'trim') && Date.parse(e.createdAt) > boughtMs;
  for(const e of (entries || []).filter(isLater)) {
    const {stopPrice, targetPrice} = e.exitPlan || {};
    tighten({horizon: e.horizon, stop: stopPrice, target: targetPrice}, e.createdAt);
  }
  return {...facts, shortenedAt};
}

/**
 * @description What the last day run kept of each holding's tightened facts (state/day-run.json `tightened`), by symbol.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @returns {Map<string, Object>} symbol -> item {symbol, firstFillTime, horizon?, stop?, target?, shortenedAt?}
 */
function readKept(cache, stateDir) {
  const {value} = readJson(cache, path.join(stateDir, 'day-run.json'));
  const list = isObj(value) && value.v === 1 && Array.isArray(value.tightened) ? value.tightened : [];
  return new Map(list.filter(x => isObj(x) && typeof x.symbol === 'string' && typeof x.firstFillTime === 'string')
    .map(x => [x.symbol, x]));
}

/**
 * @description The facts that hold for a holding (factsNow), and when it is to be sold from.
 * @param {Object} p {h (holdingsOf's, or undefined), avg (average cost, or null), today, isUnread, rows, maxTradingDays, entries
 *   (the plan's), kept (readKept's)}.
 * @returns {Object} {horizon, factsRecorded, stop, target, boughtAt, sellFrom, sellFromAssumed, entryId}
 */
function factsOf({h, avg, today, isUnread, rows, maxTradingDays, entries = [], kept = new Map()}) {
  if(!h) {
    const none = {horizon: null, factsRecorded: false, stop: null, target: null, boughtAt: null};
    return {...none, sellFrom: null, sellFromAssumed: null, entryId: null};
  }
  const item = kept.get(h.symbol);
  const own = item && item.firstFillTime === h.firstFillTime ? item : undefined;
  const {shortenedAt, ...facts} = factsNow({h: {...h, isUnread}, avg, today, entries, kept: own});
  const sellFrom = sellFromOf({...h, horizon: facts.horizon, shortenedAt}, rows, maxTradingDays);
  return {
    ...facts,
    factsRecorded: isHorizon(h.horizon),
    boughtAt: h.firstFillTime,
    sellFrom: sellFrom.at,
    sellFromAssumed: sellFrom.isAssumed,
    entryId: h.planEntryId,
  };
}

/**
 * @description What the drawdown state says of buys (cycle.js readDrawdownState), in words: the halt file; a high-water mark
 *   that cannot be read; equity unknown against one; equity at or under it by drawdownHaltPct. null: it does not stop them.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {*} equity Sleeve equity (null: unknown).
 * @param {Object} limits Limits {drawdownHaltPct}.
 * @returns {string|null} reason
 */
function drawdownReason(cache, stateDir, equity, limits) {
  if(fs.existsSync(path.join(stateDir, 'drawdown-halt.json'))) {
    return 'drawdown halt active';
  }
  const {value, isMissing, isUnread} = readJson(cache, path.join(stateDir, 'equity-hwm.json'));
  if(isMissing) {
    return null;
  }
  if(isUnread || value === null || value === undefined) {
    return 'drawdown state unknown (equity-hwm.json cannot be read)';
  }
  const {hwm} = value;
  let eq = NaN;
  if(typeof equity === 'number' || (typeof equity === 'string' && equity.trim() !== '')) {
    eq = Number(equity);
  }
  if(!Number.isFinite(hwm) || hwm <= 0) {
    return 'drawdown state unknown (equity-hwm.json has no usable high-water mark)';
  }
  if(!Number.isFinite(eq)) {
    return 'drawdown state unknown (the sleeve\'s equity is unknown)';
  }
  const pct = Math.round(limits.drawdownHaltPct * 1000) / 10;
  return eq <= hwm * (1 - limits.drawdownHaltPct) ? `drawdown halt: equity is ${pct}% or more under its high-water mark` : null;
}

/**
 * @description Whether buys are stopped by the drawdown state (cycle.js readDrawdownState). See drawdownReason.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {*} equity Sleeve equity (null: unknown).
 * @param {Object} limits Limits {drawdownHaltPct}.
 * @returns {boolean} whether they are
 */
const drawdownHalted = (cache, stateDir, equity, limits) => drawdownReason(cache, stateDir, equity, limits) !== null;

/**
 * @description The day agent's holdings with their facts, by symbol.
 * @param {Object[]} lines Its ledger lines.
 * @param {Map<string, Object>} records Its exit records.
 * @returns {Map<string, Object>} symbol -> holdingsOf's row
 */
const holdingsBySymbol = (lines, records) => new Map(holdingsOf(lines, records).map(h => [h.symbol, h]));

/**
 * @description Whether a holding is worth less than Alpaca's smallest order, at a price that is no suspected split.
 * @param {number|null} qty Quantity.
 * @param {{price: (number|null), avg: (number|null)}} o Price now, and average cost.
 * @returns {boolean} whether it is dust (day-report.js isDust)
 */
const isDust = (qty, {price, avg}) => qty !== null && price !== null && avg !== null && price > avg * MIN_PRICE_OF_COST
  && qty * price < MIN_HOLDING_USD - 1e-9;

/**
 * @description The latest end of a day run in the last week.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir Journal directory.
 * @param {string} today ET date.
 * @returns {Object|null} {at, job, mode, ok, halted, error, submitted}
 */
function lastRun(journals, logDir, today) {
  for(const day of lastDays(today, RUN_LOOKBACK_DAYS)) {
    const ends = journalDay(journals, logDir, day).filter(r => r.event === 'day_run_end');
    if(ends.length) {
      const r = ends[ends.length - 1];
      const errors = Array.isArray(r.errors) ? r.errors : [];
      const halted = typeof r.halted === 'string' ? r.halted : null;
      let error = typeof r.error === 'string' ? r.error : null;
      if(error === null && errors.length) {
        error = String(errors[0]);
      }
      return {
        at: typeof r.ts === 'string' ? r.ts : null,
        job: typeof r.job === 'string' ? r.job : null,
        mode: typeof r.mode === 'string' ? r.mode : null,
        ok: !halted && error === null,
        halted,
        error: error === null ? null : redactClip(error, 200),
        submitted: finiteOrNull(r.submitted),
      };
    }
  }
  return null;
}

/**
 * @description What today's journal says went wrong with exits, by symbol.
 *   - failing: in the last real run's exits_failed; since the first of the unbroken run of real runs that failed it, and how many.
 *   - blocked: the last exit_blocked day_event (journaled once a day); current only while no own sell of the symbol was sent or
 *     filled after it (the caller also checks that none rests).
 * @param {Object[]} records Today's journal, in file order.
 * @param {Function} isOurs Client order id => whether it is the day agent's.
 * @returns {{failing: Map<string, Object>, blocked: Map<string, Object>}} failing {reason, since, count}; blocked {reason, at,
 *   isCurrent}
 */
function exitTrouble(records, isOurs) {
  const runs = records.filter(r => r.event === 'day_run_end' && r.mode === 'paper').map(r => r.cycleId);
  const failedIn = new Map(runs.map(id => [id, new Map()]));
  records.filter(r => r.event === 'exits_failed' && failedIn.has(r.cycleId) && isObj(r.exits)).forEach((r) => {
    Object.entries(r.exits).forEach(([s, why]) => failedIn.get(r.cycleId).set(s, {why: String(why), at: String(r.ts)}));
  });
  const failing = new Map();
  const last = runs.length ? failedIn.get(runs[runs.length - 1]) : new Map();
  for(const [symbol, {why}] of last) {
    let count = 0;
    let since = null;
    for(let i = runs.length - 1; i >= 0 && failedIn.get(runs[i]).has(symbol); i -= 1) {
      count += 1;
      since = failedIn.get(runs[i]).get(symbol).at;
    }
    failing.set(symbol, {reason: redactClip(why, 150), since, count});
  }
  const blocked = new Map();
  records.forEach((r) => {
    if(r.event === 'day_event' && r.type === 'exit_blocked' && typeof r.symbol === 'string') {
      const why = isObj(r.detail) && typeof r.detail.reason === 'string' ? r.detail.reason : 'refused';
      blocked.set(r.symbol, {reason: redactClip(why, 150), at: String(r.ts), isCurrent: true});
    } else if((r.event === 'order_submitted' || r.event === 'fill') && r.side === 'sell' && blocked.has(r.symbol)
      && isOurs(r.clientOrderId)) {
      blocked.get(r.symbol).isCurrent = false;
    }
  });
  return {failing, blocked};
}

// The jobs of createDayRun (day-run.js) that are not the runner's (day-runner.js job 'run').
const NOT_RUNNER_JOBS = new Set(['planning session', 'daily report', 'rehearsal']);

/**
 * @description Whether a day_run_start or day_run_end record is the runner's: its job is none of the planning session's, the
 *   daily report's or a rehearsal's.
 * @param {Object} r Journal record.
 * @returns {boolean} whether it is
 */
const isRunnerJob = r => typeof r.job === 'string' && !NOT_RUNNER_JOBS.has(r.job);

/**
 * @description When the day runner runs next. launchd starts it every 5 minutes (runner plist StartInterval 300) from when it
 *   was loaded, and a run does something only on a weekday from 09:28 to 16:02 ET and not 2 minutes past the close
 *   (schedule-window.js dayRunDue). Its ticks keep the phase of its last start.
 * @param {Object[]} records Today's journal.
 * @param {Object[]|null} rows Calendar rows.
 * @param {Date} now Clock reading.
 * @returns {{at: (string|null), unknownReason: (string|null)}} next run
 */
function nextRun(records, rows, now) {
  const starts = records.filter(r => r.event === 'day_run_start' && isRunnerJob(r) && r.mode !== 'dry-run'
    && !Number.isNaN(Date.parse(r.ts)));
  if(!starts.length) {
    return {at: null, unknownReason: 'the day runner has not run today'};
  }
  const base = Date.parse(starts[starts.length - 1].ts);
  const tick = from => base + (Math.max(Math.ceil((from - base) / RUN_EVERY_MS), 0) * RUN_EVERY_MS);
  const today = etDate(now);
  const days = tradingDays(rows);
  if(!days || !coversDay(today, rows)) {
    return {at: null, unknownReason: 'the trading calendar for today is not on record'};
  }
  for(const day of days.filter(d => d >= today)) {
    const open = etInstant(day, RUN_WINDOW_START).getTime();
    const end = Math.min(etInstant(day, RUN_WINDOW_END).getTime(), closeOf(day, rows).getTime() + AFTER_CLOSE_MS);
    const at = tick(Math.max(open, now.getTime() + 1));
    if(at < end + 60e3) {
      return {at: new Date(at).toISOString(), unknownReason: null};
    }
  }
  return {at: null, unknownReason: 'the calendar on record does not reach the next run'};
}

/**
 * @description The day's Claude spend in the journal (its planning sessions' calls).
 * @param {Object[]} records The day's journal.
 * @returns {number} dollars
 */
const journalCostUsd = records => records.filter(r => r.event === 'llm_decision')
  .reduce((sum, r) => sum + (isObj(r.meta) && Number.isFinite(r.meta.costUsd) ? r.meta.costUsd : 0), 0);

/**
 * @description The planning session a plan entry came from, by its id (day-session.js: dyYYYYMMDD-HHMM-n).
 * @param {string} id Entry id.
 * @returns {string|null} session id
 */
function sessionOfEntry(id) {
  const m = /^dy\d{8}-(\d{2})(\d{2})-\d+$/.exec(String(id));
  return m ? `${m[1]}:${m[2]}` : null;
}

/**
 * @description What became of a planning session, in the day report's words (day-report.js sessionFacts outcomeOf).
 * @param {Object} p {id, marks (the day's sessions, or null when they cannot be read), records (the day's journal), asked (its
 *   llm_decision records with a session)}.
 * @returns {string} outcome
 */
function sessionOutcome({id, marks, records, asked}) {
  const said = (event) => {
    const last = records.filter(r => r.event === event && r.session === id).pop();
    return last ? String(last.reason) : null;
  };
  const mark = marks && Object.prototype.hasOwnProperty.call(marks, id) ? marks[id] : null;
  const failed = said('day_session_failed');
  const skipped = said('day_session_skipped');
  if(mark && mark.outcome === undefined) {
    return 'begun, no answer (its process ended)';
  }
  if(failed !== null) {
    return `failed: ${failed}`;
  }
  if(mark && mark.outcome !== 'skipped') {
    const outcome = String(mark.outcome);
    return outcome.startsWith('skipped') ? `skipped: ${skipped || outcome}` : outcome;
  }
  if(skipped !== null) {
    return `skipped: ${skipped}`;
  }
  if(mark) {
    // Marked exactly "skipped" and nothing journaled: the kill switch appeared during the call (day-session.js
    // saveAnswer). The day report says "not held" here; the call was made and cost money (a known difference).
    return 'skipped: kill_switch';
  }
  return marks === null && asked.some(r => r.session === id) ? 'held (session marks unreadable)' : 'not held';
}

/**
 * @description The state of a planning session from its outcome (sessionOutcome), its time and, on a day whose marks are gone,
 *   its day_session_end record.
 * @param {Object} p {outcome, at (Date or null), next (the following session's start, or the close), end (its last
 *   day_session_end, or undefined), now}.
 * @returns {{state: string, reason: (string|null)}} state: done, failed, skipped, missed, running, next or planned
 */
function sessionState({outcome, at, next, end, now}) {
  const clip = v => (v === null || v === undefined ? null : redactClip(String(v), 150));
  const skippedFor = why => ({state: why === 'missed' ? 'missed' : 'skipped', reason: clip(why)});
  if(outcome === 'begun, no answer (its process ended)') {
    return next !== null && now < next ? {state: 'running', reason: null} : {state: 'failed', reason: outcome};
  }
  if(outcome.startsWith('failed: ')) {
    return {state: 'failed', reason: clip(outcome.slice(8))};
  }
  if(outcome.startsWith('skipped: ')) {
    const why = outcome.slice(9);
    return skippedFor(why.startsWith('skipped_') ? why.slice(8) : why);
  }
  if(outcome === 'held (session marks unreadable)') {
    return {state: 'done', reason: 'session marks unreadable'};
  }
  if(outcome !== 'not held') {
    if(outcome === 'saved') {
      return {state: 'done', reason: null};
    }
    return outcome === 'failed' ? {state: 'failed', reason: null} : {state: 'skipped', reason: clip(outcome)};
  }
  if(end && end.status === 'saved') {
    return {state: 'done', reason: null};
  }
  if(end && end.status === 'failed') {
    return {state: 'failed', reason: clip(end.reason)};
  }
  if(end && end.status === 'skipped') {
    return skippedFor(end.reason === undefined ? null : String(end.reason));
  }
  if(at === null || at <= now) {
    return at === null || now - at > LATE_MS ? {state: 'missed', reason: null} : {state: 'next', reason: null};
  }
  return {state: 'planned', reason: null};
}

/**
 * @description A day's planning sessions: by the calendar, and any other the marks or the journal name.
 * @param {Object} p {date, rows (calendar), records (the day's journal), sessions (its marks: {} on a day they are not of, null
 *   when they cannot be read), now, isToday}.
 * @returns {Object[]} {id, at, state, reason, accepted, rejected, acceptedBuys, rejectedBuys, actions, costUsd}, in order
 */
function sessionRows({date, rows, records, sessions, now, isToday}) {
  const starts = sessionStarts(date, rows);
  const close = closeOf(date, rows);
  const asked = records.filter(r => r.event === 'llm_decision' && typeof r.session === 'string');
  // As the day report counts them: each call's session, by its run.
  const sessionOf = new Map(asked.map(r => [r.cycleId, r.session]));
  const isBuy = a => isObj(a) && a.action === 'buy';
  const named = [...Object.keys(sessions || {}), ...records.map(r => r.session)].filter(s => SESSION_ID_RE.test(s));
  const ids = [...new Set([...starts.map(sessionIdOf), ...named])].sort();
  const out = ids.map((id) => {
    const i = starts.findIndex(d => sessionIdOf(d) === id);
    const at = i === -1 ? null : starts[i];
    const next = i === -1 ? null : starts[i + 1] || close;
    const outcome = sessionOutcome({id, marks: sessions, records, asked});
    const end = records.filter(r => r.event === 'day_session_end' && r.session === id).pop();
    const {state, reason} = sessionState({outcome, at, next, end, now});
    const of = event => records.filter(r => r.event === event && sessionOf.get(r.cycleId) === id);
    const calls = asked.filter(r => r.session === id);
    const isUncalled = ['skipped', 'missed', 'planned', 'next'].includes(state);
    const hasCalls = calls.length > 0;
    const actions = of('plan_accepted').map(r => (isObj(r.entry) ? r.entry : {}))
      .map(e => ({symbol: typeof e.symbol === 'string' ? e.symbol : null, action: typeof e.action === 'string' ? e.action : null}));
    let costUsd = null;
    if(hasCalls) {
      costUsd = Math.round(journalCostUsd(calls) * 100) / 100;
    } else if(isUncalled) {
      costUsd = 0;
    }
    const isCounted = hasCalls || isUncalled;
    return {
      id,
      at: at && at.toISOString(),
      state,
      reason,
      accepted: isCounted ? actions.length : null,
      rejected: isCounted ? of('plan_rejected').length : null,
      acceptedBuys: of('plan_accepted').filter(r => isBuy(r.entry)).length,
      rejectedBuys: of('plan_rejected').filter(r => isBuy(r.action)).length,
      actions,
      costUsd,
    };
  });
  // Of today's sessions still to come, the first is next.
  const first = out.find(s => s.state === 'planned');
  if(isToday && first && !out.some(s => s.state === 'next')) {
    first.state = 'next';
  }
  return out;
}

/**
 * @description The day agent's own orders of a symbol, from its journal: what it sent, what filled and what was refused,
 *   oldest first.
 * @param {Object[]} records Journal records, oldest first.
 * @param {string} symbol Symbol.
 * @param {Object} p {isOurs (client order id => boolean), kindOf (client order id => kind), openIds (Set of its open orders' ids)}.
 * @returns {Object[]} {orderId, kind, side, qty, limitPrice, submittedAt, status, filledQty, filledAvgPrice, filledAt, error}
 */
function ordersOf(records, symbol, {isOurs, kindOf, openIds}) {
  const byId = new Map();
  const loose = [];
  const blank = r => ({
    orderId: typeof r.orderId === 'string' ? r.orderId : null,
    kind: kindOf(r.clientOrderId) || null,
    side: r.side === 'sell' ? 'sell' : 'buy',
    qty: null,
    limitPrice: null,
    submittedAt: String(r.ts),
    status: 'submitted',
    filledQty: null,
    filledAvgPrice: null,
    filledAt: null,
    error: null,
  });
  const orderOf = (r) => {
    if(!byId.has(r.orderId)) {
      byId.set(r.orderId, blank(r));
    }
    return byId.get(r.orderId);
  };
  for(const r of records.filter(x => x.symbol === symbol && isOurs(x.clientOrderId))) {
    if(r.event === 'order_submitted' && typeof r.orderId === 'string') {
      const sent = {qty: finiteOrNull(r.qty), limitPrice: finiteOrNull(r.limitPrice), submittedAt: String(r.ts)};
      Object.assign(orderOf(r), sent);
    } else if(r.event === 'fill' && typeof r.orderId === 'string') {
      Object.assign(orderOf(r), {
        status: r.status === 'filled' ? 'filled' : 'partially_filled',
        filledQty: finiteOrNull(r.filledQty),
        filledAvgPrice: finiteOrNull(r.filledAvgPrice),
        filledAt: typeof r.filledAt === 'string' ? r.filledAt : null,
      });
    } else if(r.event === 'order_cancelled' && typeof r.orderId === 'string') {
      orderOf(r).status = 'cancelled';
    } else if(r.event === 'order_error') {
      loose.push({...blank(r), status: r.maybeSent ? 'unknown' : 'refused', error: redactClip(String(r.error), 200)});
    }
  }
  const all = [...byId.values()].map(o => (o.status === 'submitted' && openIds.has(o.orderId) ? {...o, status: 'open'} : o));
  return [...all, ...loose].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

module.exports = {
  LATE_MS,
  MIN_HOLDING_USD,
  MIN_PRICE_OF_COST,
  NOT_STARTED,
  OVERDUE_MS,
  callsOf,
  callsOfDay,
  configCaps,
  defaultFacts,
  drawdownHalted,
  drawdownReason,
  exitTrouble,
  factsNow,
  factsOf,
  hasStarted,
  holdingsBySymbol,
  isDust,
  isRunnerJob,
  journalCostUsd,
  lastRun,
  nextRun,
  nextSession,
  ordersOf,
  readCalendar,
  readDayConfig,
  readKept,
  readMarks,
  readOrderPlans,
  readSpend,
  sellFromOf,
  sessionIdOf,
  sessionOfEntry,
  sessionOutcome,
  sessionRows,
  sessionState,
};
