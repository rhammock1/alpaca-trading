/*
 * GET /v1/status: both agents at a glance. Per agent its state (running, halted, kill_switch, not_started, stale), its last and
 * next run (an estimate, server/run-times.js), its halts; both sleeves together, total and today; what the owner must look at
 * now (server/alerts.js), newest first, at most MAX_ALERTS; and what comes up next. Each agent's figures come from its own
 * files and Alpaca's prices. Kill switch files are only looked for. Nothing is written. See server/API.md.
 */

const {activeKillSwitch} = require('../../src/agents');
const {etInstant} = require('../../src/market-calendar');
const {sleeveDayPnl} = require('../../src/sleeve-close');
const {ET_TZ, etDate} = require('../../src/time');
const {shortDate} = require('../activity-text');
const {agentAlerts} = require('../alerts');
const {NOT_STARTED, hasStarted, nextSession, readCalendar} = require('../day-state');
const {isStale, nextRunOf, SCHEDULES} = require('../run-times');
const {addDays, cents, pct, journalDay, lastDays, numOrNull, readHalts, readPlan, readSleeveRecord} = require('../state-read');
const {readAgent} = require('../swing-state');
const {holdingRows, limitsOf} = require('./day');

const MAX_ALERTS = 10;
const RUN_LOOKBACK_DAYS = 7;
const REVIEW_TIME = '18:00';
const ET_TIME = new Intl.DateTimeFormat('en-US', {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const SWING_NOT_STARTED = 'the swing trader has not started: it has no ledger or cost basis yet';
// Journal events that mark a scheduled run's start and end, and others that show a run came (it found the lock taken).
const RUN_EVENTS = Object.freeze({
  swing: {start: r => r.event === 'monitor_start', end: r => r.event === 'monitor_end', seen: r => r.event === 'skip_locked'},
  day: {
    start: r => r.event === 'day_run_start' && r.job === 'runner',
    end: r => r.event === 'day_run_end' && r.job === 'runner',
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
  const records = lastDays(today, RUN_LOOKBACK_DAYS).reverse().flatMap(day => journalDay(journals, logDir, day))
    .filter(r => r.mode !== 'dry-run' && !Number.isNaN(msOf(r.ts)));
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
 * @description One agent's block.
 * @param {Object} p {agent, started, cache, journals, stateDir, logDir, killSwitchPath, now, today, rows, alertCount}.
 * @returns {Object} block
 */
function agentStatus(p) {
  const {agent, started, cache, journals, stateDir, logDir, killSwitchPath, now, today, rows, alertCount} = p;
  const isKilled = activeKillSwitch(killSwitchPath) !== null;
  const {halts} = readHalts(cache, stateDir, today, killSwitchPath);
  const facts = runFacts(journals, logDir, today, agent);
  const next = nextRunOf({agent, phaseMs: facts.phaseMs, now, rows});
  const minutes = SCHEDULES[agent].everyMs / 60e3;
  const haltReasons = halts.map(h => h.reason);
  let state = 'running';
  let stateReason = null;
  if(!started) {
    state = 'not_started';
    stateReason = agent === 'day' ? NOT_STARTED : SWING_NOT_STARTED;
  } else if(isKilled) {
    state = 'kill_switch';
    stateReason = halts.find(h => h.kind === 'kill_switch').reason;
  } else if(halts.length) {
    state = 'halted';
    stateReason = `${haltReasons.join('; ')} (sells go on)`;
  } else if(isStale({agent, lastSeenMs: facts.lastSeenMs, now, rows})) {
    state = 'stale';
    const since = Number.isNaN(facts.lastSeenMs) ? 'in the last week' : `since ${ET_TIME.format(new Date(facts.lastSeenMs))} ET`;
    stateReason = `no run ${since}; one is due every ${minutes} minutes while its window is open`;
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
 * @description When the next weekly review of swing is due: Sunday 18:00 ET, unless today's plan is saved.
 * @param {Object} plan Swing's plan, or null.
 * @param {Date} now Clock reading.
 * @returns {Object} coming-up item
 */
function nextReview(plan, now) {
  const today = etDate(now);
  const isReviewed = !!plan && typeof plan.reviewId === 'string' && etDate(new Date(plan.createdAt)) === today;
  for(let i = 0; i < 8; i += 1) {
    const day = addDays(today, i);
    const isSunday = new Date(`${day}T12:00:00Z`).getUTCDay() === 0;
    if(isSunday && !(i === 0 && (isReviewed || etDate(new Date(now.getTime() + 60e3)) !== today))) {
      return {
        agent: 'swing',
        kind: 'swing_review',
        title: 'Swing weekly review',
        detail: `plan for the week of ${shortDate(addDays(day, 1))}`,
        at: etInstant(day, REVIEW_TIME).toISOString(),
      };
    }
  }
  return null;
}

/**
 * @description What comes up next: today's same-day sells of the day trader, the next weekly review, the next planning session.
 * @param {Object} p {now, today, swingPlan, day (null: not started), rows}.
 * @returns {{items: Object[], unknownReason: (string|null)}} items, soonest first
 */
function comingUp({now, today, swingPlan, day, rows}) {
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
  const review = nextReview(swingPlan, now);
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
      up.get('positions', 0, () => alpaca.getPositions()),
      up.get('open-orders', 0, () => alpaca.getOpenOrders()),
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
    alerts.push(...agentAlerts({agent, ...d, now, today, books: s.read.books, lastSyncAt: s.read.lastSyncAt}));
  }
  alerts.sort((a, b) => String(b.since).localeCompare(String(a.since)) || a.agent.localeCompare(b.agent));
  const agents = Object.fromEntries(['swing', 'day'].map(agent => [agent, agentStatus({
    agent,
    started: started[agent],
    ...dirs[agent],
    now,
    today,
    rows,
    alertCount: alerts.filter(a => a.agent === agent).length,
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
    day: started.day ? {rows: dayRows} : null,
    rows,
  });
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      stale: up.stale,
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
