/*
 * When each agent's scheduled run comes next, and whether its runs have stopped coming, from its journal and the trading
 * calendar the day runner keeps (the day agent's state/day-calendar.json). Estimates: launchd starts the jobs every
 * StartInterval seconds from when they were loaded, and a run does something only inside its gate.
 *
 *   swing monitor (monitor plist StartInterval 1800): Mon-Fri 09:40-15:40 ET (schedule-window.js inTradingWindow).
 *   day runner (runner plist StartInterval 300): Mon-Fri 09:28-16:02 ET and not past 2 minutes after the close
 *     (schedule-window.js dayRunDue).
 *
 * Both gates compare minutes, so the last minute of a window counts whole. Neither agent does anything on a day without a
 * session, and a half day ends at its close (swing's monitor runs then, but its gate halts every order), by the calendar.
 * A day the calendar does not cover is taken as a weekday with the full hours. The windows and intervals are restated here
 * (schedule-window.js does not export the day runner's); test/server-status.test.js checks them against the gates and the
 * plists. Nothing here reads or writes a file.
 */

const {closeOf, coversDay, etInstant, tradingDays} = require('../src/market-calendar');
const {etDate} = require('../src/time');
const {addDays} = require('./state-read');

const MINUTE_MS = 60e3;
const SEARCH_DAYS = 14;

const SCHEDULES = Object.freeze({
  swing: Object.freeze({everyMs: 1800e3, start: '09:40', end: '15:40', afterCloseMs: 0}),
  day: Object.freeze({everyMs: 300e3, start: '09:28', end: '16:02', afterCloseMs: 2 * MINUTE_MS}),
});

/**
 * @description Whether an ET date is a Saturday or a Sunday.
 * @param {string} day ET date.
 * @returns {boolean} whether it is
 */
const isWeekend = day => [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());

/**
 * @description An agent's run window on a day: from its first minute to the end of its last, or null on a day without a
 *   session (by the calendar; a weekend when the calendar does not cover the day).
 * @param {Object} schedule SCHEDULES entry.
 * @param {string} day ET date.
 * @param {Object[]|null} rows Calendar rows.
 * @returns {{openMs: number, endMs: number, isKnown: boolean}|null} window; isKnown: the calendar covers the day
 */
function windowOf(schedule, day, rows) {
  const isKnown = coversDay(day, rows);
  if(isKnown ? !tradingDays(rows).includes(day) : isWeekend(day)) {
    return null;
  }
  const close = isKnown ? closeOf(day, rows) : null;
  if(isKnown && close === null) {
    return null;
  }
  let endMs = etInstant(day, schedule.end).getTime();
  if(close) {
    endMs = Math.min(endMs, close.getTime() + schedule.afterCloseMs);
  }
  return {openMs: etInstant(day, schedule.start).getTime(), endMs: endMs + MINUTE_MS - 1, isKnown};
}

/**
 * @description When an agent's next scheduled run is, as an estimate. With a known run start, launchd's ticks keep its phase
 *   (last + n × interval) and the first one inside a window is the answer; without one, the next window's opening.
 * @param {Object} p {agent ('swing'|'day'), phaseMs (when a run last started, or null), now (Date), rows (calendar rows)}.
 * @returns {{at: (string|null), basis: (string|null), unknownReason: (string|null)}} next run; basis 'last_run' or
 *   'window_opens', with '_holidays_unknown' when the calendar did not cover a day up to that run (weekdays were assumed)
 */
function nextRunOf({agent, phaseMs, now, rows}) {
  const schedule = SCHEDULES[agent];
  const nowMs = now.getTime();
  const isPhase = Number.isFinite(phaseMs);
  const today = etDate(now);
  let isGuess = false;
  for(let i = 0; i < SEARCH_DAYS; i += 1) {
    const day = addDays(today, i);
    const w = windowOf(schedule, day, rows);
    isGuess = isGuess || !coversDay(day, rows);
    const suffix = isGuess ? '_holidays_unknown' : '';
    if(w !== null && w.endMs > nowMs) {
      const fromMs = Math.max(w.openMs, nowMs + 1);
      if(isPhase) {
        const at = phaseMs + (Math.max(Math.ceil((fromMs - phaseMs) / schedule.everyMs), 0) * schedule.everyMs);
        if(at <= w.endMs) {
          return {at: new Date(at).toISOString(), basis: `last_run${suffix}`, unknownReason: null};
        }
      } else if(nowMs < w.openMs) {
        return {at: new Date(w.openMs).toISOString(), basis: `window_opens${suffix}`, unknownReason: null};
      } else {
        const every = schedule.everyMs / MINUTE_MS;
        return {at: null, basis: null, unknownReason: `no run on record; it starts every ${every} minutes while the window is open`};
      }
    }
  }
  return {at: null, basis: null, unknownReason: `no run window in the next ${SEARCH_DAYS} days`};
}

/**
 * @description The window to judge whether an agent's runs have stopped: today's while it is open; outside a window, the most
 *   recent one that ended (today's after it, else that of the last day with one before today, within SEARCH_DAYS).
 * @param {Object} schedule SCHEDULES entry.
 * @param {Date} now Clock reading.
 * @param {Object[]|null} rows Calendar rows.
 * @returns {{day: string, openMs: number, endMs: number, isOpen: boolean}|null} window, or null when none is found
 */
function judgedWindow(schedule, now, rows) {
  const nowMs = now.getTime();
  const today = etDate(now);
  for(let i = 0; i < SEARCH_DAYS; i += 1) {
    const day = addDays(today, -i);
    const w = windowOf(schedule, day, rows);
    if(w !== null && w.openMs <= nowMs) {
      return {day, openMs: w.openMs, endMs: w.endMs, isOpen: nowMs <= w.endMs};
    }
  }
  return null;
}

/**
 * @description Whether an agent's runs have stopped coming, and by which window. While a window is open: it has been open for
 *   two intervals and no run was seen in the last two. Outside a window: the last one that ended saw no run in its last two
 *   intervals (a run seen since then counts too).
 * @param {Object} p {agent, lastSeenMs (the last sign of a run, or NaN/null), now, rows}.
 * @returns {{stale: boolean, day: (string|null), isOpen: boolean}} day: the ET date of the judged window
 */
function staleness({agent, lastSeenMs, now, rows}) {
  const schedule = SCHEDULES[agent];
  const w = judgedWindow(schedule, now, rows);
  const nowMs = now.getTime();
  if(w === null) {
    return {stale: false, day: null, isOpen: false};
  }
  const twoIntervals = 2 * schedule.everyMs;
  const isSeen = Number.isFinite(lastSeenMs);
  if(w.isOpen) {
    const stale = nowMs - w.openMs >= twoIntervals && (!isSeen || nowMs - lastSeenMs > twoIntervals);
    return {stale, day: w.day, isOpen: true};
  }
  return {stale: !isSeen || lastSeenMs < w.endMs - twoIntervals, day: w.day, isOpen: false};
}

/**
 * @description Whether an agent's runs have stopped coming (see staleness).
 * @param {Object} p {agent, lastSeenMs, now, rows}.
 * @returns {boolean} whether they have
 */
const isStale = p => staleness(p).stale;

module.exports = {SCHEDULES, isStale, nextRunOf, staleness, windowOf};
