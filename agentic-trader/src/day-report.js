/*
 * The day agent's daily report (`cli.js report --agent day`): what it holds and traded, what that made and what Claude cost, the
 * account check, both sleeves, halts and alerts. After the session has ended it records the sleeve's close, by swing's rules
 * (report.js, sleeve-close.js): without one the next day's P&L is unknown and buys halt. It places and cancels nothing, and a kill
 * switch does not stop it.
 *
 * Under the account lock it syncs and reconciles as a run does; while another run keeps the lock it reads in memory. The ledger's
 * lots give the trades (day-trades.js). Swing's sleeve is read from its files; nothing of swing's is written. State that cannot be
 * read is said to be unknown and the rest is reported; what cannot be read from Alpaca fails the report, and the schedule tries
 * again. It also sends what other runs could not: pending alerts, and the losses that were held back to be grouped.
 */

const fs = require('fs');
const path = require('path');
const {activeKillSwitch, getAgent} = require('./agents');
const {otherStateDirFor} = require('./account-session');
const {overdueNow, tellPastDeadline} = require('./day-overdue');
const {createDayRun} = require('./day-run');
const {MIN_HOLDING_USD, defaultFacts} = require('./day-executor');
const {buildDayReport, reportJson} = require('./day-report-text');
const {callsOf, dayConfig, readMarks, sellByOf, sessionsFor} = require('./day-session');
const {loadDayCalendar} = require('./day-state');
const {statsOf, tradesOf} = require('./day-trades');
const {loadDayLimits} = require('./day-pass');
const {readJournal, redactClip} = require('./journal');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {readLosses} = require('./loss-alerts');
const {readLedger} = require('./lots');
const {EXIT_MINUTES, coversDay, isHorizon} = require('./market-calendar');
const {notifyOnce, NO_NOTIFY} = require('./notify');
const {readPending} = require('./pending-alerts');
const {HALT_EVENTS, readAccount, readMarket, sleeveFigures, summariseJournal, topReasons, uniq} = require('./report');
const {alertNoClose, isPhoneDue, recordClose} = require('./report');
const {isHoliday, readCloses, sessionEnded, sleeveDayPnl} = require('./sleeve-close');
const {SpendTracker} = require('./spend');
const {etDate} = require('./time');

// Nothing waits for this report: its alerts have all the time they may take.
const ALERTS_MS = 10 * 60e3;
// Journal events of the day agent's own that are listed under "Alerts", besides swing's.
const ALERT_EVENTS = new Set([...HALT_EVENTS, 'alert_given_up', 'alert_state_write_failed',
  'alpaca_clock_contradicted', 'at_risk_unknown',
  'buys_left_for_next_run', 'cancel_refused', 'day_calendar_unread', 'day_config_unreadable', 'day_marks_unreadable',
  'day_run_error', 'day_run_expired', 'day_run_unreadable', 'day_run_write_failed', 'day_session_failed',
  'day_session_spawn_failed', 'denylists_differ', 'denylists_unread', 'exit_facts_unusable', 'exit_not_replaced', 'exits_at_risk', 'exits_blocked_by_lock',
  'exits_failed', 'held_past_deadline', 'loss_alert_failed', 'order_plan_unreadable', 'order_plan_write_failed', 'resell_failed',
  'sells_left_for_next_run', 'skip_locked', 'tighten_failed']);
// A price under this share of the cost may be a split or a bad tick, and says nothing about dust.
const MIN_PRICE_OF_COST = 0.6;
const DAY_EVENT_TYPES = new Set(['calendar_unreadable', 'dust', 'exit_blocked', 'exit_records_unread', 'exit_resting',
  'holding_overdue', 'no_exit_record', 'suspected_split_or_bad_tick']);

/**
 * @description A number from a decimal string.
 * @param {*} v Value.
 * @returns {number|null} number, null when it is not one
 */
function numOrNull(v) {
  const n = v === null || v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * @description Whether a position is worth less than Alpaca's smallest order, at a price that is no suspected split.
 * @param {number|null} qty Quantity.
 * @param {{price: (number|null), avg: (number|null)}} o Price now, and average cost.
 * @returns {boolean} whether it is
 */
const isDust = (qty, {price, avg}) => qty !== null && price !== null && avg !== null && price > avg * MIN_PRICE_OF_COST
  && qty * price < MIN_HOLDING_USD - 1e-9;

/**
 * @description What is held, and when and where it is to be sold, as the executor has it.
 * @param {Object} o {own (readAccount's), calendar, limits, now (Date), today}.
 * @returns {Object[]} rows for the report; isLagging: its latest fills are not in the books (qty null: nor is it)
 */
function positionRows({own, calendar, limits, now, today}) {
  const holdings = new Map(own.session.view.holdings().map(h => [h.symbol, h]));
  const {lagging} = own;
  const missing = (lagging || []).filter(s => !own.positions.some(p => p.symbol === s));
  const unheld = missing.map(symbol => ({symbol, qty: null, price: null, plUsd: null, isLagging: true}));
  const rows = own.positions.map((pos) => {
    const unknown = {symbol: pos.symbol, firstFillTime: null, stop: null, target: null, horizon: null};
    const h = holdings.get(pos.symbol) || unknown;
    const isRecorded = isHorizon(h.horizon);
    const facts = isRecorded ? h : defaultFacts(h, pos, today);
    const unrecorded = h.isUnread ? 'exit records unreadable' : 'no exit record';
    const sellBy = sellByOf({...h, horizon: facts.horizon}, calendar, limits);
    const lateMs = now.getTime() - Date.parse(sellBy);
    const [avg, qty] = [numOrNull(pos.avg_entry_price), numOrNull(pos.qty)];
    const overdue = lateMs >= EXIT_MINUTES * 60e3 ? 'OVERDUE' : 'due';
    return {
      symbol: pos.symbol,
      qty: pos.qty,
      boughtAt: h.firstFillTime,
      avg,
      price: numOrNull(pos.current_price),
      plUsd: numOrNull(pos.unrealized_pl),
      costUsd: avg === null || qty === null ? NaN : avg * qty,
      horizon: facts.horizon,
      note: isRecorded ? null : unrecorded,
      sellBy,
      lateness: lateMs >= 0 ? overdue : null,
      isAssumed: !coversDay(etDate(new Date(h.firstFillTime)), calendar),
      stop: facts.stop,
      target: facts.target,
      isLagging: lagging === null || lagging.includes(pos.symbol),
      isDust: isDust(qty, {price: numOrNull(pos.current_price), avg}),
    };
  });
  return [...rows, ...unheld];
}

/**
 * @description Why the books do not have all there is, if they do not.
 * @param {{own: (Object|null), problem: (string|null)}} books From readBooks.
 * @returns {string|null} reason
 */
function gapOf({own, problem}) {
  if(problem !== null) {
    return `newer fills are missing (${problem})`;
  }
  if(own.lagging === null) {
    return 'fills of an unknown symbol are missing';
  }
  return own.lagging.length ? `fills of ${[...own.lagging].sort().join(', ')} are missing` : null;
}

/**
 * @description The trades, from ledger lines.
 * @param {Object[]|null} lines Ledger lines; null: they could not be read.
 * @param {string} day ET date.
 * @returns {Object|null} {bought (symbols), today, month, ever (statsOf), sold (trades something of which was sold today),
 *   adjustments (today's), excess}
 */
function tradeFacts(lines, day) {
  if(!lines) {
    return null;
  }
  const isToday = time => etDate(new Date(time)) === day;
  const {trades, adjustments, excess} = tradesOf(lines);
  const buys = lines.filter(l => l.type === 'fill' && l.side === 'buy' && isToday(l.time));
  const orders = new Map(buys.map(l => [l.orderId, l.symbol]));
  return {
    bought: [...orders.values()],
    today: statsOf(trades, d => d === day),
    month: statsOf(trades, d => d.slice(0, 7) === day.slice(0, 7)),
    ever: statsOf(trades, () => true),
    sold: trades.filter(t => t.sales.some(s => isToday(s.closedAt))),
    adjustments: adjustments.filter(a => isToday(a.closedAt)),
    excess,
  };
}

/**
 * @description The day's planning sessions, from their marks and the journal.
 * @param {Object} o {records (today's), stateDir, day, calendar, config}.
 * @returns {Object} {calls, maxCalls, rehearsals, isUnread, unanswered, accepted, rejected, rows ({id, outcome, accepted, rejected}),
 *   topRejections}; of buys
 */
function sessionFacts({records, stateDir, day, calendar, config}) {
  const asked = records.filter(r => r.event === 'llm_decision' && typeof r.session === 'string');
  const sessionOf = new Map(asked.map(r => [r.cycleId, r.session]));
  const isBuy = a => !!a && a.action === 'buy';
  const accepted = records.filter(r => r.event === 'plan_accepted' && isBuy(r.entry));
  const rejected = records.filter(r => r.event === 'plan_rejected' && isBuy(r.action));
  const of = (list, id) => list.filter(r => sessionOf.get(r.cycleId) === id).length;
  let marks = null;
  let rehearsals = {calls: 0, costUsd: 0};
  try {
    ({sessions: marks, rehearsals} = readMarks(stateDir, day));
  } catch(err) {
    // said below
  }
  const said = (event, id) => {
    const last = records.filter(r => r.event === event && r.session === id).pop();
    return last ? String(last.reason) : null;
  };
  const outcomeOf = (id) => {
    const mark = marks && Object.prototype.hasOwnProperty.call(marks, id) ? marks[id] : null;
    const failed = said('day_session_failed', id);
    const skipped = said('day_session_skipped', id);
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
    return marks === null && asked.some(r => r.session === id) ? 'held (session marks unreadable)' : 'not held';
  };
  const row = coversDay(day, calendar) ? calendar.find(r => r.date === day) : null;
  const known = [...sessionsFor(row).map(s => s.id), ...Object.keys(marks || {}), ...asked.map(r => r.session)];
  const ids = uniq(known).sort();
  return {
    calls: marks === null ? asked.length : callsOf({sessions: marks, rehearsals}),
    rehearsals,
    maxCalls: config.llm.maxCallsPerDay,
    isUnread: marks === null,
    unanswered: Object.values(marks || {}).filter(m => m.outcome === undefined).length,
    accepted: accepted.length,
    rejected: rejected.length,
    rows: ids.map(id => ({id, outcome: outcomeOf(id), accepted: of(accepted, id), rejected: of(rejected, id)})),
    topRejections: topReasons(rejected.flatMap(r => (Array.isArray(r.reasons) ? r.reasons : [])), 3),
  };
}

/**
 * @description Swing's sleeve at its last close, from its files.
 * @param {string|null} dir Swing's state directory.
 * @returns {{close: (Object|null), record: (Object|null), text: string}} close: {date, equityUsd}; text: why there is none
 */
function swingSleeve(dir) {
  const none = text => ({close: null, record: null, text});
  if(!dir || !fs.existsSync(dir)) {
    return none('no state directory');
  }
  try {
    const loaded = loadSleeve(dir);
    if(!loaded || !loaded.sleeve) {
      return none('not started');
    }
    const [close] = readCloses(dir);
    return close ? {close, record: loaded.sleeve, text: ''} : none('no close on record yet');
  } catch(err) {
    return none(`unknown (${redactClip(err.message, 100)})`);
  }
}

/**
 * @description The kill switch that is on.
 * @param {Object} run Run state.
 * @returns {string|null} its name, null when none is
 */
function activeName({killSwitchPath}) {
  const killSwitch = activeKillSwitch(killSwitchPath);
  return killSwitch && path.basename(killSwitch);
}

/**
 * @description What is held past its deadline.
 * @param {Object} run Run state.
 * @returns {string[]|null} symbols; null: the books cannot be read
 */
function overdueSymbols(run) {
  try {
    return overdueNow(run).symbols;
  } catch(err) {
    run.journal.write('at_risk_unknown', {error: `holdings past their deadline: ${redactClip(err.message, 150)}`});
    return null;
  }
}

/**
 * @description What keeps the agent from trading now.
 * @param {Object} run Run state.
 * @param {string} day ET date.
 * @returns {string[]} lines
 */
function haltLines(run, day) {
  const isThere = name => fs.existsSync(path.join(run.stateDir, name));
  const killSwitch = activeName(run);
  return [
    ...killSwitch ? [`${killSwitch} is on: nothing is bought or sold, open positions included`] : [],
    ...run.buyHalts.map(why => `No buys: ${why}`),
    ...isThere('drawdown-halt.json') ? ['Drawdown halt: no buys until `resume --agent day`'] : [],
    ...isThere(`halt-${day}.json`) ? ['Daily loss halt: no buys today'] : [],
  ];
}

/**
 * @description What a journal record says happened.
 * @param {Object} r Record.
 * @returns {string} text, '' when it says nothing more
 */
function detailOf(r) {
  if(r.dayPnlUsd !== undefined) {
    return `day P&L $${Number(r.dayPnlUsd).toFixed(2)}`;
  }
  if(r.exits && typeof r.exits === 'object') {
    return Object.entries(r.exits).map(([s, why]) => `${s} (${why})`).join(', ');
  }
  const symbols = Array.isArray(r.symbols) ? r.symbols.join(', ') : r.symbol;
  const why = r.reason || r.error || r.message || (r.detail && typeof r.detail === 'object' && r.detail.reason);
  return [symbols, why].filter(x => typeof x === 'string' && x).join(': ');
}

/**
 * @description What went wrong today, each thing once.
 * @param {Object[]} records Today's journal.
 * @returns {Object[]} {name, detail (the last), n, lastAt}
 */
function alertFacts(records) {
  const found = new Map();
  for(const r of records) {
    const isTyped = r.event === 'day_event' && DAY_EVENT_TYPES.has(r.type);
    if(isTyped || ALERT_EVENTS.has(r.event)) {
      const name = isTyped ? r.type : r.event;
      const key = `${name} ${r.symbol || ''}`;
      const {n = 0} = found.get(key) || {};
      found.set(key, {name, detail: detailOf(r), n: n + 1, lastAt: r.ts});
    }
  }
  return [...found.values()];
}

/**
 * @description The books: the account as it is, or why they cannot be had.
 * @param {Object} run Run state.
 * @returns {Promise<{own: (Object|null), problem: (string|null), lines: (Object[]|null)}>} own: readAccount's; lines: the ledger's
 */
async function readBooks(run) {
  const {broker, journal, stateDir, logDir, limits, deps, deadlines, alerts, notify, agent} = run;
  const where = {broker, journal, stateDir, logDir, otherStateDir: deps.otherStateDir, limits, deadlines, agent};
  try {
    // --no-notify: what is said once a day is only journaled, as by swing's.
    const alertCtx = {...run, isDry: run.isSilent};
    const own = await readAccount({...where, alertCtx, alerts, notify, lockOpts: deps.accountLock});
    run.session = own.session;
    return {own, problem: null, lines: own.session.view.ledgerLines()};
  } catch(err) {
    if(err.code !== 'SYNC_FAILED') {
      throw err;
    }
    let lines = null;
    try {
      lines = readLedger(stateDir);
    } catch(e) {
      // the problem says so
    }
    return {own: null, problem: redactClip(err.message, 200), lines};
  }
}

/**
 * @description Everything the report says.
 * @param {Object} run Run state.
 * @param {Object} o {day, calendar}.
 * @returns {Promise<Object>} facts
 */
async function gatherFacts(run, {day, calendar}) {
  const {stateDir, logDir, journal, limits, deps, agent} = run;
  const config = dayConfig(run.config);
  const {own, problem, lines} = await readBooks(run);
  const {sleeve, sleeveState} = own ? sleeveFigures({stateDir, account: own})
    : {sleeve: {known: false, reasons: [problem], cashUsd: null, equityUsd: null}, sleeveState: null};
  const {pnlUsd: dayPnlUsd, reason: dayPnlReason} = sleeveDayPnl(stateDir, sleeve, day);
  const now = new Date();
  const records = readJournal(day, logDir);
  const j = summariseJournal(records);
  const spend = new SpendTracker({monthlyCapUsd: config.llm.monthlySpendCapUsd, dir: stateDir, journal}).read();
  const sessions = sessionFacts({records, stateDir, day, calendar, config});
  const {otherStateDir = otherStateDirFor(agent, stateDir)} = deps;
  return {
    day,
    problem,
    gap: gapOf({own, problem}),
    isToday: time => etDate(new Date(time)) === day,
    positions: own ? positionRows({own, calendar, limits, now, today: day}) : null,
    trades: tradeFacts(lines, day),
    sessions,
    claude: {
      todayUsd: j.llmCostUsd + sessions.rehearsals.costUsd,
      // A call whose answer, or a count that cannot be read, may have cost more.
      todayIsLeast: sessions.isUnread || sessions.unanswered > 0,
      monthUsd: spend.unreadable ? null : spend.totalUsd,
      capUsd: config.llm.monthlySpendCapUsd,
      unanswered: sessions.unanswered,
    },
    check: own && {
      ...own.session.status(),
      disputed: own.disputed || {},
      hasOther: !!otherStateDir && fs.existsSync(otherStateDir),
    },
    sleeve,
    dayPnlUsd,
    dayPnlReason,
    record: sleeveState,
    swing: swingSleeve(otherStateDir),
    halts: haltLines(run, day),
    killSwitch: activeName(run),
    overdue: overdueSymbols(run),
    alerts: alertFacts(records),
    unsent: {alerts: readPending(stateDir).length, losses: readLosses(stateDir).pending.length},
    records,
    orders: {
      submitted: j.submitted.length,
      fills: j.fills.length,
      rejected: j.rejected,
      errors: j.orderErrors,
      topRejections: j.topRejections,
    },
  };
}

/**
 * @description Builds, writes and sends the report (see runDayReport).
 * @param {Object} run Run state.
 * @param {Object} o {day, reportDir, notify, scheduled, outcome} (outcome receives what alertNoClose needs, and isOver).
 * @returns {Promise<Object>} {md, lines, notified}, or {skipped, notified: null}
 */
async function reportBody(run, {day, reportDir, notify, scheduled, outcome}) {
  const {broker, journal} = run;
  Object.assign(run, loadDayLimits(run));
  const market = await readMarket(broker, day, journal);
  Object.assign(outcome, {isOver: sessionEnded(market, day)});
  if(scheduled && isHoliday(market, day)) {
    Object.assign(outcome, {isHoliday: true});
    journal.write('report_skipped_schedule', {reason: 'no_session'});
    return {skipped: 'no_session', notified: null};
  }
  const calendar = await loadDayCalendar(run);
  const facts = await gatherFacts(run, {day, calendar});
  const {sleeve, records, orders} = facts;
  const {md, phone} = buildDayReport(facts);
  fs.mkdirSync(reportDir, {recursive: true});
  writeFileAtomic(path.join(reportDir, `${day}.md`), md);
  const json = reportJson(facts, {sessionEnded: outcome.isOver});
  writeFileAtomic(path.join(reportDir, `${day}.json`), `${JSON.stringify(json, null, 2)}\n`);
  // Only now: a close on record is what keeps the schedule from making the report again.
  const closeRecorded = recordClose({market, sleeve, stateDir: run.stateDir, day, journal});
  const why = sleeve.known ? null : `the sleeve is unknown: ${sleeve.reasons[0]}`;
  Object.assign(outcome, {isDone: true, closeRecorded, why});
  let notified = null;
  if(notify && isPhoneDue(records, closeRecorded)) {
    notified = run.send(phone, {thread: 'report'});
    journal.write('notify', notified || {});
  }
  // A send that timed out may have arrived: a second copy of a report is worse than none.
  const isSent = notified !== null && !(notified && notified.sent === false && !notified.timedOut);
  journal.write('report', {day, submitted: orders.submitted, rejected: orders.rejected, closeRecorded, notified: isSent});
  return {md, lines: [phone], notified};
}

/**
 * @description Makes the day agent's daily report. Any failure is journaled (report_error), alerted once a day (unless notify is
 *   false) and rethrown. Whatever becomes of it, pending alerts and losses are sent.
 * @param {Object} [opts]
 * @param {boolean} [opts.notify] Send the phone summary and alerts (false: --no-notify).
 * @param {boolean} [opts.scheduled] A launchd run: does nothing on a weekday without a session.
 * @param {number} [opts.attempt] Which of the day's scheduled attempts this is.
 * @param {Object} [opts.dirs] {stateDir, logDir, reportDir}; tests only.
 * @param {Object} [opts.deps] See day-runner.js runDay; and now (only decides whether a scheduled attempt is the day's last).
 * @returns {Promise<Object>} {md, lines (the phone's), notified}, or {skipped, notified: null}
 */
async function runDayReport({notify = true, scheduled = false, attempt = 1, dirs = {}, deps = {}} = {}) {
  const agent = getAgent('day');
  const {stateDir = agent.stateDir, logDir = agent.logDir, reportDir = agent.reportDir} = dirs;
  const day = etDate();
  const muted = notify ? {} : {notify: () => NO_NOTIFY};
  const p = {job: 'daily report', idPrefix: 'dt', dryRun: false, offline: false, isQuiet: true, evenIfKilled: true};
  const {run, ended} = createDayRun({...p, dirs: {...dirs, stateDir, logDir, reportDir}, deps: {...deps, ...muted}});
  const {journal} = run;
  run.isSilent = !notify;
  run.budget.begin(ALERTS_MS);
  const outcome = {isHoliday: false, isDone: false, closeRecorded: false, why: null, isOver: false};
  run.alerts.drain({isLast: true});
  try {
    if(ended) {
      throw new Error('Alpaca paper credentials not found; cannot build report');
    }
    return await reportBody(run, {day, reportDir, notify, scheduled, outcome});
  } catch(err) {
    const message = redactClip(err && err.message ? err.message : err, 150);
    journal.write('report_error', {error: message});
    if(notify) {
      notifyOnce(run, `alerts-${day}.json`, 'report_failed', `Trader: daily report failed: ${message}`, 'Trader', {thread: 'ops'});
    }
    throw err;
  } finally {
    if(scheduled) {
      alertNoClose({ctx: {...run, isDry: !notify}, outcome, attempt, now: deps.now ? deps.now() : new Date()});
    }
    tellPastDeadline(run);
    run.losses.flush({isLast: outcome.isOver});
  }
}

module.exports = {runDayReport};
