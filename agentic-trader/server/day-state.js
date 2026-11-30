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
const {holdingsOf, isPrice} = require('../src/holdings');
const {LEDGER_FILE} = require('../src/lots');
const {closeOf, coversDay, deadlineOf, isHorizon, sessionStarts, tradingDays} = require('../src/market-calendar');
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
 * @description The day agent's caps from its config.json, as day-session.js dayConfig reads them: at most $30 a month and 5
 *   calls a day; a cap that is not a number allows none.
 * @param {Object} cache State cache.
 * @param {string} configPath Its config.json.
 * @returns {{capUsd: (number|null), maxCalls: (number|null), unknownReason: (string|null)}} caps
 */
function readDayConfig(cache, configPath) {
  const {value, isMissing} = readJson(cache, configPath);
  if(!isMissing && !isObj(value)) {
    return {capUsd: null, maxCalls: null, unknownReason: 'the day trader\'s config.json is unreadable'};
  }
  const llm = isObj(value) && isObj(value.llm) ? value.llm : {};
  const {monthlySpendCapUsd: cap = MAX_MONTHLY_USD, maxCallsPerDay: calls = MAX_CALLS_PER_DAY} = llm;
  return {
    capUsd: Number.isFinite(cap) && cap >= 0 ? Math.min(cap, MAX_MONTHLY_USD) : 0,
    maxCalls: Number.isInteger(calls) && calls >= 0 ? Math.min(calls, MAX_CALLS_PER_DAY) : 0,
    unknownReason: null,
  };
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
 * @description The facts that hold for a holding: those recorded at its buys, or, without a record, the rule for that (day-executor.js
 *   defaultFacts): sold the day it was bought (two days when the records cannot be read and it is older), with a stop 5% under its
 *   cost.
 * @param {Object} p {h (holdingsOf's, or undefined), avg (average cost, or null), today, isUnread, rows, maxTradingDays}.
 * @returns {Object} {horizon, factsRecorded, stop, target, boughtAt, sellFrom, sellFromAssumed, entryId}
 */
function factsOf({h, avg, today, isUnread, rows, maxTradingDays}) {
  if(!h) {
    const none = {horizon: null, factsRecorded: false, stop: null, target: null, boughtAt: null};
    return {...none, sellFrom: null, sellFromAssumed: null, entryId: null};
  }
  const isRecorded = isHorizon(h.horizon);
  let facts = {horizon: h.horizon, stop: h.stop, target: h.target};
  if(!isRecorded) {
    const stops = [avg === null ? NaN : avg * (1 - DEFAULT_STOP_PCT), h.stop].filter(isPrice);
    const isOlder = etDate(new Date(h.firstFillTime)) < today;
    facts = {
      horizon: isUnread && isOlder ? 'two_day' : 'same_day',
      stop: stops.length ? Math.round(Math.max(...stops) * 1e6) / 1e6 : null,
      target: isPrice(h.target) ? h.target : null,
    };
  }
  const sellFrom = sellFromOf({...h, horizon: facts.horizon}, rows, maxTradingDays);
  return {
    ...facts,
    factsRecorded: isRecorded,
    boughtAt: h.firstFillTime,
    sellFrom: sellFrom.at,
    sellFromAssumed: sellFrom.isAssumed,
    entryId: h.planEntryId,
  };
}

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
 * @param {number|null} price Price now.
 * @param {number|null} avg Average cost.
 * @returns {boolean} whether it is dust
 */
const isDust = (qty, price, avg) => qty !== null && price !== null && avg !== null && price > avg * MIN_PRICE_OF_COST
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
 * @description What today's journal says went wrong with exits: the exits the last real run could not send, and the exits
 *   that were refused today (day_event exit_blocked, journaled once a day).
 * @param {Object[]} records Today's journal.
 * @returns {{failing: Map<string, string>, blocked: Map<string, {reason: string, at: string}>}} by symbol
 */
function exitTrouble(records) {
  const ends = records.filter(r => r.event === 'day_run_end' && r.mode === 'paper');
  const last = ends[ends.length - 1];
  const failing = new Map();
  records.filter(r => last && r.event === 'exits_failed' && r.cycleId === last.cycleId && isObj(r.exits))
    .forEach(r => Object.entries(r.exits).forEach(([s, why]) => failing.set(s, redactClip(String(why), 150))));
  const blocked = new Map();
  records.filter(r => r.event === 'day_event' && r.type === 'exit_blocked' && typeof r.symbol === 'string').forEach((r) => {
    const why = isObj(r.detail) && typeof r.detail.reason === 'string' ? r.detail.reason : 'refused';
    blocked.set(r.symbol, {reason: redactClip(why, 150), at: String(r.ts)});
  });
  return {failing, blocked};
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
 * @description What became of one planning session.
 * @param {Object} p {id, at (Date or null), next (the following session's start, or the close), mark (or undefined), records
 *   (the day's journal), now}.
 * @returns {{state: string, reason: (string|null)}} state: done, failed, skipped, missed, running, next or planned
 */
function sessionState({id, at, next, mark, records, now}) {
  const last = event => records.filter(r => r.event === event && r.session === id).pop();
  const said = event => (last(event) ? redactClip(String(last(event).reason), 150) : null);
  const outcome = (status, reason) => {
    if(status === 'saved') {
      return {state: 'done', reason: null};
    }
    if(status === 'failed') {
      return {state: 'failed', reason: said('day_session_failed') || reason};
    }
    const why = said('day_session_skipped') || reason;
    return {state: why === 'missed' ? 'missed' : 'skipped', reason: why};
  };
  if(mark) {
    if(mark.outcome === undefined) {
      const isAlive = next !== null && now < next;
      return isAlive ? {state: 'running', reason: null} : {state: 'failed', reason: 'begun, no answer (its process ended)'};
    }
    const text = String(mark.outcome);
    return outcome(text.startsWith('skipped') ? 'skipped' : text, text.startsWith('skipped_') ? text.slice(8) : null);
  }
  const end = records.filter(r => r.event === 'day_session_end' && r.session === id && r.status !== 'none'
    && r.status !== 'dry_run').pop();
  if(end) {
    return outcome(String(end.status), end.reason === undefined ? null : redactClip(String(end.reason), 150));
  }
  if(last('day_session_failed')) {
    return outcome('failed', null);
  }
  if(last('day_session_skipped')) {
    return outcome('skipped', null);
  }
  if(at === null) {
    return {state: 'missed', reason: null};
  }
  if(at > now) {
    return {state: 'planned', reason: null};
  }
  return now - at > LATE_MS ? {state: 'missed', reason: null} : {state: 'next', reason: null};
}

/**
 * @description A day's planning sessions: by the calendar, and any other the marks or the journal name.
 * @param {Object} p {date, rows (calendar), records (the day's journal), sessions (its marks, or null), now}.
 * @returns {Object[]} {id, at, state, reason, accepted, rejected, actions, costUsd}, in order
 */
function sessionRows({date, rows, records, sessions, now}) {
  const starts = sessionStarts(date, rows);
  const close = closeOf(date, rows);
  const asked = records.filter(r => r.event === 'llm_decision' && typeof r.session === 'string');
  const named = [...Object.keys(sessions || {}), ...records.map(r => r.session)].filter(s => SESSION_ID_RE.test(s));
  const ids = [...new Set([...starts.map(sessionIdOf), ...named])].sort();
  const out = ids.map((id) => {
    const i = starts.findIndex(d => sessionIdOf(d) === id);
    const at = i === -1 ? null : starts[i];
    const next = i === -1 ? null : starts[i + 1] || close;
    const mark = sessions && Object.prototype.hasOwnProperty.call(sessions, id) ? sessions[id] : undefined;
    const {state, reason} = sessionState({id, at, next, mark, records, now});
    const cycles = new Set(asked.filter(r => r.session === id).map(r => r.cycleId));
    const of = event => records.filter(r => r.event === event && cycles.has(r.cycleId));
    const isUncalled = ['skipped', 'missed', 'planned', 'next'].includes(state);
    const hasCalls = cycles.size > 0;
    const actions = of('plan_accepted').map(r => (isObj(r.entry) ? r.entry : {}))
      .map(e => ({symbol: typeof e.symbol === 'string' ? e.symbol : null, action: typeof e.action === 'string' ? e.action : null}));
    let costUsd = null;
    if(hasCalls) {
      costUsd = Math.round(journalCostUsd(asked.filter(r => r.session === id)) * 100) / 100;
    } else if(isUncalled) {
      costUsd = 0;
    }
    return {
      id,
      at: at && at.toISOString(),
      state,
      reason,
      accepted: hasCalls || isUncalled ? actions.length : null,
      rejected: hasCalls || isUncalled ? of('plan_rejected').length : null,
      actions,
      costUsd,
    };
  });
  // Of the sessions still to come, the first is next.
  const first = out.find(s => s.state === 'planned');
  if(first && !out.some(s => s.state === 'next')) {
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
  NOT_STARTED,
  callsOf,
  exitTrouble,
  factsOf,
  hasStarted,
  holdingsBySymbol,
  isDust,
  journalCostUsd,
  lastRun,
  nextSession,
  ordersOf,
  readCalendar,
  readDayConfig,
  readMarks,
  readOrderPlans,
  readSpend,
  sellFromOf,
  sessionOfEntry,
  sessionRows,
};
