/*
 * GET /v1/status: both agents at a glance. Per agent its state (running, halted (a halt, or books that can't be read),
 * kill_switch, not_started, stale (outside a window too: by the last one that ended)), its last and next run (an estimate,
 * server/run-times.js), its halts; both sleeves together, total and today; what the owner must look at now
 * (server/alerts.js), urgent first and then newest first, at most MAX_ALERTS; and what comes up next. Each agent's figures
 * come from its own files and Alpaca's prices. Kill switch files are only looked for. Nothing is written. See server/API.md.
 */

const {activeKillSwitch} = require('../../src/agents');
const {redactClip} = require('../../src/journal');
const {etInstant} = require('../../src/market-calendar');
const {sleeveDayPnl} = require('../../src/sleeve-close');
const {etDate} = require('../../src/time');
const {shortDate} = require('../activity-text');
const {agentAlerts, booksAlert, killSwitchAlert, mostSevereFirst, noRunText, staleAlert} = require('../alerts');
const {MIN_HOLDING_USD, NOT_STARTED, hasStarted, isDust, isRunnerJob, nextSession, readCalendar} = require('../day-state');
const {nextRunOf, SCHEDULES, staleness} = require('../run-times');
const {addDays, cents, pct, journalDay, lastDays, numOrNull, readHalts, readPlan, readSleeveRecord} = require('../state-read');
const {readAgent} = require('../swing-state');
const {LIVE_TTL_MS} = require('../upstream');
const {holdingRows, limitsOf} = require('./day');

const MAX_ALERTS = 10;
const RUN_LOOKBACK_DAYS = 7;
const REVIEW_TIME = '18:00';
// The first scheduled tick after 18:00 comes within 30 minutes.
const REVIEW_GRACE_MS = 30 * 60e3;
const SWING_NOT_STARTED = 'the swing trader has not started: it has no ledger or cost basis yet';
// Journal events that mark a scheduled run's start and end, and others that show a run came (it found the lock taken).
const RUN_EVENTS = Object.freeze({
  swing: {start: r => r.event === 'monitor_start', end: r => r.event === 'monitor_end', seen: r => r.event === 'skip_locked'},
  // The runner's (day-runner.js job 'run'), not a planning session's, the daily report's or a rehearsal's.
  day: {
    start: r => r.event === 'day_run_start' && isRunnerJob(r),
    end: r => r.event === 'day_run_end' && isRunnerJob(r),
    seen: r => r.event === 'day_run_skipped',
  },
});

/**
 * @description An instant's ms, or NaN.
 * @param {*} ts ISO time.
 * @returns {number} ms
 */
const msOf = ts => (typeof ts === 'string' ? Date.parse(ts) : NaN);

/**
 * @description What the journal of the last week says of an agent's scheduled runs (dry runs left out): when the last one
 *   ended, when the run whose phase launchd keeps started, and the last sign of any.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir Journal directory.
 * @param {string} today ET date.
 * @param {string} agent Agent id.
 * @returns {{lastRunAt: (string|null), phaseMs: number, lastSeenMs: number}} facts; NaN when not known
 */
function runFacts(journals, logDir, today, agent) {
  const kinds = RUN_EVENTS[agent];
  const all = lastDays(today, RUN_LOOKBACK_DAYS).reverse().flatMap(day => journalDay(journals, logDir, day));
  const dry = new Set(all.filter(r => r.mode === 'dry-run').map(r => r.cycleId));
  const records = all.filter(r => !dry.has(r.cycleId) && !Number.isNaN(msOf(r.ts)));
  const last = test => records.filter(test).pop();
  const end = last(kinds.end);
  const start = last(kinds.start);
  const seen = last(kinds.seen);
  let phase = start;
  if(end && !(start && msOf(start.ts) > msOf(end.ts))) {
    phase = records.find(r => kinds.start(r) && r.cycleId === end.cycleId) || end;
  }
  const times = [end, start, seen].filter(Boolean).map(r => msOf(r.ts));
  return {
    lastRunAt: end ? end.ts : null,
    phaseMs: phase ? msOf(phase.ts) : NaN,
    lastSeenMs: times.length ? Math.max(...times) : NaN,
  };
}

/**
 * @description Whether an agent's runs have stopped coming (run-times.js staleness). A started agent with no run on record in
 *   the last week is never taken as running.
 * @param {Object} p {agent, lastSeenMs, now, rows}.
 * @returns {{stale: boolean, day: (string|null), isOpen: boolean}} as staleness
 */
function staleOf(p) {
  const s = staleness(p);
  return {...s, stale: s.stale || !Number.isFinite(p.lastSeenMs)};
}

/**
 * @description One agent's block.
 * @param {Object} p {agent, started, cache, journals, stateDir, logDir, killSwitchPath, now, today, rows, alertCount,
 *   booksProblem (readAgent's problem: its books cannot be read or do not agree, or null)}.
 * @returns {Object} block
 */
function agentStatus(p) {
  const {agent, started, cache, journals, stateDir, logDir, killSwitchPath, now, today, rows, alertCount} = p;
  const {booksProblem} = p;
  const isKilled = activeKillSwitch(killSwitchPath) !== null;
  const {halts} = readHalts(cache, stateDir, today, killSwitchPath);
  const facts = runFacts(journals, logDir, today, agent);
  const next = nextRunOf({agent, phaseMs: facts.phaseMs, now, rows});
  const minutes = SCHEDULES[agent].everyMs / 60e3;
  const haltReasons = halts.map(h => h.reason);
  const stale = staleOf({agent, lastSeenMs: facts.lastSeenMs, now, rows});
  let state = 'running';
  let stateReason = null;
  if(!started) {
    state = 'not_started';
    stateReason = agent === 'day' ? NOT_STARTED : SWING_NOT_STARTED;
  } else if(isKilled) {
    state = 'kill_switch';
    stateReason = halts.find(h => h.kind === 'kill_switch').reason;
  } else if(halts.length || booksProblem) {
    state = 'halted';
    const reasons = halts.length ? [`${haltReasons.join('; ')} (sells go on)`] : [];
    if(booksProblem) {
      reasons.push(`its books can't be read: ${booksProblem}; no buys until they are fixed`);
    }
    stateReason = reasons.join('; ');
  } else if(stale.stale) {
    stateReason = `${noRunText({...stale, lastSeenMs: facts.lastSeenMs, now})}; one is due every ${minutes} minutes while its `
      + 'window is open';
    state = 'stale';
  }
  return {
    started,
    state,
    stateReason,
    killSwitch: isKilled,
    haltReasons,
    lastRunAt: facts.lastRunAt,
    nextRunAt: next.at,
    nextRunIsEstimate: true,
    nextRunBasis: next.basis,
    nextRunUnknownReason: next.unknownReason,
    everyMinutes: minutes,
    alerts: alertCount,
  };
}

/**
 * @description One agent's sleeve and its day: readAgent's, and sleeve-close's day P&L.
 * @param {Object} p {agentId, cache, journals, stateDir, logDir, today, positions (null: Alpaca could not be read), orders}.
 * @returns {Object} {read (readAgent's), equityUsd, todayUsd, unknownReason}
 */
function sleeveOf({agentId, cache, journals, stateDir, logDir, today, positions, orders}) {
  const read = readAgent({
    agentId,
    cache,
    journals,
    stateDir,
    logDir,
    today,
    alpacaPositions: positions || [],
    openOrders: orders || [],
  });
  if(positions === null) {
    return {read, equityUsd: null, todayUsd: null, unknownReason: 'Alpaca could not be reached'};
  }
  const {sleeve} = read;
  const day = sleeveDayPnl(stateDir, sleeve, today);
  return {
    read,
    equityUsd: sleeve.known ? sleeve.equityUsd : null,
    todayUsd: Number.isFinite(day.pnlUsd) ? day.pnlUsd : null,
    unknownReason: read.unknownReason || day.reason,
  };
}

/**
 * @description Both sleeves together. A figure of either that is unknown makes the sum unknown, with the reason.
 * @param {Object<string, Object>} parts Agent -> {equityUsd, todayUsd, unknownReason, startingCapitalUsd}.
 * @returns {Object} combined block
 */
function combinedOf(parts) {
  const list = Object.values(parts);
  const sum = key => (list.every(p => p[key] !== null) ? list.reduce((s, p) => s + p[key], 0) : null);
  const equity = sum('equityUsd');
  const today = sum('todayUsd');
  const prior = equity !== null && today !== null ? equity - today : null;
  const reasons = Object.entries(parts).filter(([, p]) => p.equityUsd === null || p.todayUsd === null)
    .map(([agent, p]) => `${agent}: ${p.unknownReason || 'unknown'}`);
  return {
    agents: Object.keys(parts),
    startingCapitalUsd: sum('startingCapitalUsd'),
    equityUsd: equity === null ? null : cents(equity),
    todayUsd: today === null ? null : cents(today),
    todayPct: prior > 0 ? pct(today / prior) : null,
    unknownReason: reasons.length ? reasons.join('; ') : null,
  };
}

/**
 * @description The weekly review of swing: Sunday 18:00 ET (scheduled ticks until 23:59). Today's, once past its first ticks
 *   without a plan saved, is `failed` (a review_end with an error or halt today) or `missed`; otherwise the next one is `due`.
 * @param {Object} plan Swing's plan, or null.
 * @param {Object[]} records Swing's journal of today.
 * @param {Date} now Clock reading.
 * @returns {Object} coming-up item
 */
function nextReview(plan, records, now) {
  const today = etDate(now);
  const isReviewed = !!plan && typeof plan.reviewId === 'string' && etDate(new Date(plan.createdAt)) === today;
  const item = (day, state, detail) => ({
    agent: 'swing',
    kind: 'swing_review',
    title: 'Swing weekly review',
    detail,
    at: etInstant(day, REVIEW_TIME).toISOString(),
    state,
  });
  const isSunday = day => new Date(`${day}T12:00:00Z`).getUTCDay() === 0;
  if(isSunday(today) && !isReviewed && now.getTime() >= etInstant(today, REVIEW_TIME).getTime() + REVIEW_GRACE_MS) {
    const failed = records.filter(r => r.event === 'review_end' && r.mode !== 'dry-run' && (r.error || r.halted)).pop();
    return failed ? item(today, 'failed', `today's review failed: ${redactClip(String(failed.error || failed.halted), 150)}`)
      : item(today, 'missed', 'no plan saved today; the schedule tries until 23:59');
  }
  for(let i = isSunday(today) && isReviewed ? 1 : 0; i < 8; i += 1) {
    const day = addDays(today, i);
    if(isSunday(day)) {
      return item(day, 'due', `plan for the week of ${shortDate(addDays(day, 1))}`);
    }
  }
  return null;
}

/**
 * @description What comes up next: today's same-day sells of the day trader, the next weekly review, the next planning session.
 * @param {Object} p {now, today, swingPlan, swingRecords (today's journal), day (null: not started), rows}.
 * @returns {{items: Object[], unknownReason: (string|null)}} items, soonest first
 */
function comingUp({now, today, swingPlan, swingRecords, day, rows}) {
  const items = [];
  let unknownReason = null;
  if(day && day.rows) {
    const sells = day.rows.filter(h => typeof h.sellFrom === 'string' && etDate(new Date(h.sellFrom)) === today && !h.flags.dust);
    if(sells.length) {
      const symbols = sells.map(h => h.symbol);
      items.push({
        agent: 'day',
        kind: 'same_day_sells',
        title: `${sells.length} same-day holding${sells.length === 1 ? '' : 's'} sell`,
        detail: symbols.join(', '),
        at: sells.map(h => h.sellFrom).sort()[0],
        count: sells.length,
        symbols,
      });
    }
  } else if(day) {
    unknownReason = 'the day trader\'s holdings are not known (Alpaca could not be reached)';
  }
  const review = nextReview(swingPlan, swingRecords, now);
  if(review) {
    items.push(review);
  }
  if(day) {
    const session = nextSession(rows, now);
    items.push({
      agent: 'day',
      kind: 'day_session',
      title: 'Day planning session',
      detail: session.id ? `the ${session.id} session` : session.unknownReason,
      at: session.at,
    });
  }
  items.sort((a, b) => (a.at === null) - (b.at === null) || String(a.at).localeCompare(String(b.at)));
  return {items, unknownReason};
}

/**
 * @description The symbols an agent holds, by its own books, without the day trader's dust (by its price, or, unpriced, by its
 *   value at cost).
 * @param {string} agent Agent id.
 * @param {Object[]} positions readAgent's positions (its own shares; Alpaca's prices when known).
 * @returns {string[]} symbols, sorted
 */
function heldOf(agent, positions) {
  const isHeld = (p) => {
    const qty = numOrNull(p.qty);
    const value = {price: numOrNull(p.current_price), avg: numOrNull(p.avg_entry_price)};
    // Without a price (Alpaca not reached), the value at cost says whether it is dust.
    const isTinyAtCost = value.avg !== null && qty * value.avg < MIN_HOLDING_USD - 1e-9;
    const isTiny = value.price === null ? isTinyAtCost : isDust(qty, value);
    return qty !== null && qty > 0 && !(agent === 'day' && isTiny);
  };
  return (Array.isArray(positions) ? positions : []).filter(isHeld).map(p => p.symbol).sort();
}

/**
 * @description Handler for GET /v1/status.
 * @param {Object} ctx Request context.
 * @param {{swing: Object, day: Object, upstream: Object}} deps swing's route deps, the day trader's, an Alpaca cache.
 * @returns {Promise<{status: number, body: Object}>} response
 */
async function status(ctx, {swing, day, upstream}) {
  const now = ctx.now();
  const today = etDate(now);
  const {alpaca} = ctx;
  const up = upstream.session(ctx.now);
  let positions = null;
  let orders = null;
  try {
    [positions, orders] = await Promise.all([
      up.get('positions', LIVE_TTL_MS, () => alpaca.getPositions()),
      up.get('open-orders', LIVE_TTL_MS, () => alpaca.getOpenOrders()),
    ]);
  } catch(err) {
    positions = null;
  }
  const of = ({cache, journals, killSwitchPath}, stateDir, logDir) => ({
    stateDir,
    logDir,
    cache,
    journals,
    killSwitchPath,
  });
  const dirs = {
    swing: of(swing, ctx.stateDir, ctx.logDir),
    day: of(day, day.dirs.stateDir, day.dirs.logDir),
  };
  const started = {swing: hasStarted(dirs.swing.stateDir), day: hasStarted(dirs.day.stateDir)};
  const {rows} = readCalendar(day.cache, day.dirs.stateDir);
  const sleeves = {};
  const alerts = [];
  for(const agent of ['swing', 'day']) {
    const d = dirs[agent];
    const s = sleeveOf({agentId: agent, ...d, today, positions, orders});
    sleeves[agent] = s;
    const killed = readHalts(d.cache, d.stateDir, today, d.killSwitchPath).halts.find(h => h.kind === 'kill_switch');
    const {lastSyncAt, books} = s.read;
    const killSwitch = !!killed;
    const isStarted = started[agent];
    alerts.push(...agentAlerts({agent, ...d, now, today, rows, books, lastSyncAt, started: isStarted, killSwitch}));
    if(started[agent]) {
      const facts = runFacts(d.journals, d.logDir, today, agent);
      const stale = staleOf({agent, lastSeenMs: facts.lastSeenMs, now, rows});
      if(stale.stale) {
        const everyMinutes = SCHEDULES[agent].everyMs / 60e3;
        alerts.push(staleAlert({...stale, agent, lastSeenMs: facts.lastSeenMs, everyMinutes, now}));
      }
      if(s.read.problem) {
        alerts.push(booksAlert({agent, problem: s.read.problem}));
      }
      const killAlert = killed && killSwitchAlert({
        agent,
        held: heldOf(agent, s.read.positions),
        since: killed.since,
        file: killed.reason.split(' ')[0],
      });
      if(killAlert) {
        alerts.push(killAlert);
      }
    }
  }
  alerts.sort(mostSevereFirst);
  const agents = Object.fromEntries(['swing', 'day'].map(agent => [agent, agentStatus({
    agent,
    started: started[agent],
    ...dirs[agent],
    now,
    today,
    rows,
    alertCount: alerts.filter(a => a.agent === agent).length,
    booksProblem: started[agent] ? sleeves[agent].read.problem : null,
  })]));
  const dayLimits = limitsOf(day);
  const dayRecord = readSleeveRecord(day.cache, day.dirs.stateDir);
  const capital = {
    swing: numOrNull(ctx.limits.sleeveStartingCapitalUsd),
    day: numOrNull(dayRecord ? dayRecord.startingCapitalUsd : dayLimits && dayLimits.sleeveStartingCapitalUsd),
  };
  const parts = Object.fromEntries(['swing', 'day'].filter(a => started[a] || a === 'swing')
    .map(a => [a, {...sleeves[a], startingCapitalUsd: capital[a]}]));
  const dayRows = started.day && positions !== null
    ? holdingRows({deps: day, day: sleeves.day.read, names: {}, now, today}).rows : null;
  const coming = comingUp({
    now,
    today,
    swingPlan: readPlan(swing.cache, ctx.stateDir).plan,
    swingRecords: journalDay(swing.journals, ctx.logDir, today),
    day: started.day ? {rows: dayRows} : null,
    rows,
  });
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      stale: up.stale,
      ...up.staleFields(),
      agents,
      combined: combinedOf(parts),
      alerts: alerts.slice(0, MAX_ALERTS),
      alertsTotal: alerts.length,
      comingUp: coming.items,
      comingUpUnknownReason: coming.unknownReason,
    },
  };
}

module.exports = {status, runFacts, MAX_ALERTS};
