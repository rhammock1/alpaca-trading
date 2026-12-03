/*
 * Fills an agent's ledger does not have yet (swing-state.js unbookedOrders): being booked, or a real gap.
 *
 * Every run of an agent syncs its fills into its ledger before it decides anything (the day runner every 5 minutes, swing's
 * monitor every 30). So a fill that came after the start of its last finished run, while its runs come (run-times.js
 * staleness: one in the last two intervals of its window), is booked by its next run: the figures that need it stay unknown,
 * but nothing stops buys for it. Anything else is a real gap: a fill from before the start of the last finished run (which
 * should have booked it), a fill whose time is not known, or no run for two intervals.
 *
 * Reads only the agent's journal (through the journal-day cache). Nothing is written.
 */

const {ET_TZ, etDate} = require('../src/time');
const {isRunnerJob} = require('./day-state');
const {SCHEDULES, nextRunOf, staleness, windowOf} = require('./run-times');
const {journalDay, lastDays} = require('./state-read');

const RUN_LOOKBACK_DAYS = 7;
// When a run that starts at its tick has booked what came before it.
const BOOKED_WITHIN_MS = 60e3;
const ET_TIME = new Intl.DateTimeFormat('en-US', {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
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
 * @description "10:45 ET".
 * @param {number} ms Instant.
 * @returns {string} text
 */
const hhmm = ms => `${ET_TIME.format(new Date(ms))} ET`;

/**
 * @description "10:45 ET", with its ET date when that is not today: "2026-12-02 10:45 ET".
 * @param {number} ms Instant.
 * @param {string} today ET date.
 * @returns {string} text
 */
const whenText = (ms, today) => (etDate(new Date(ms)) === today ? hhmm(ms) : `${etDate(new Date(ms))} ${hhmm(ms)}`);

/**
 * @description What the journal of the last week says of an agent's scheduled runs (dry runs left out): when the last one
 *   ended and when that one started, when the run whose phase launchd keeps started, and the last sign of any.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir Journal directory.
 * @param {string} today ET date.
 * @param {string} agent Agent id.
 * @returns {{lastRunAt: (string|null), lastRunStartMs: number, phaseMs: number, lastSeenMs: number}} facts; NaN when not known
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
  const endStart = end ? records.find(r => kinds.start(r) && r.cycleId === end.cycleId) : undefined;
  let phase = start;
  if(end && !(start && msOf(start.ts) > msOf(end.ts))) {
    phase = endStart || end;
  }
  const times = [end, start, seen].filter(Boolean).map(r => msOf(r.ts));
  return {
    lastRunAt: end ? end.ts : null,
    lastRunStartMs: end ? msOf((endStart || end).ts) : NaN,
    phaseMs: phase ? msOf(phase.ts) : NaN,
    lastSeenMs: times.length ? Math.max(...times) : NaN,
  };
}

/**
 * @description Whether an agent's runs come (run-times.js staleness, by the last finished run). In the first two intervals of
 *   a window, before any run of it, by the window before: a gap left from the last session stays one.
 * @param {Object} p {agent, endMs (the last finished run's end), now, rows}.
 * @returns {boolean} whether they come
 */
function runsCome({agent, endMs, now, rows}) {
  if(!Number.isFinite(endMs)) {
    return false;
  }
  const s = staleness({agent, lastSeenMs: endMs, now, rows});
  if(s.stale || !s.isOpen) {
    return !s.stale;
  }
  const w = windowOf(SCHEDULES[agent], s.day, rows);
  return !w || endMs >= w.openMs || !staleness({agent, lastSeenMs: endMs, now: new Date(w.openMs - 1), rows}).stale;
}

/**
 * @description Whether an agent's unbooked fills are being booked, or a real gap.
 * @param {Object} p {agent, read (readAgent's), journals, logDir, today, now, rows (the calendar's)}.
 * @returns {{state: ('none'|'booking'|'gap'), booking: (Object|null), reason: (string|null), since: (string|null)}} booking
 *   {symbols, since (the earliest fill can be from), expectedBy (a minute after the start of the first run after the latest
 *   fill, or null; it can pass while that run has not finished)} only while they are being booked; reason and since only for
 *   a gap. state 'unknown' (no booking, no gap) when the agent's open orders were not read: a resting order would look
 *   unbooked.
 */
function bookingOf({agent, read, journals, logDir, today, now, rows}) {
  const orders = read.unbookedAt || [];
  if(!orders.length || !read.openKnown) {
    return {state: orders.length ? 'unknown' : 'none', booking: null, reason: null, since: null};
  }
  const facts = runFacts(journals, logDir, today, agent);
  const endMs = msOf(facts.lastRunAt);
  const startMs = facts.lastRunStartMs;
  const isComing = runsCome({agent, endMs, now, rows});
  const times = orders.map(o => o.atMs);
  const known = times.filter(Number.isFinite);
  const since = known.length ? new Date(Math.min(...known)).toISOString() : null;
  const older = orders.filter(o => o.isSeen || !(o.atMs > startMs)).map(o => o.symbol);
  if(isComing && !older.length) {
    const next = nextRunOf({agent, phaseMs: facts.phaseMs, now: new Date(Math.max(...known)), rows});
    const expectedBy = next.at ? new Date(Date.parse(next.at) + BOOKED_WITHIN_MS).toISOString() : null;
    return {state: 'booking', booking: {symbols: read.unbooked, since, expectedBy}, reason: null, since: null};
  }
  let reason;
  if(!Number.isFinite(endMs)) {
    reason = 'no run has finished in the last week';
  } else if(isComing || older.length) {
    reason = `fills of ${[...new Set(older)].sort().join(', ')} from before its last run are still not in its ledger after `
      + `its run at ${whenText(startMs, today)}`;
  } else {
    reason = `no run has finished since ${whenText(endMs, today)}; one is due every ${SCHEDULES[agent].everyMs / 60e3} minutes`;
  }
  return {state: 'gap', booking: null, reason, since};
}

module.exports = {bookingOf, runFacts, RUN_EVENTS};
