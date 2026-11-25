/*
 * Trading-window gate for the scheduled monitor (`cli.js monitor --in-window`).
 * Mon-Fri 09:40-15:40 ET inclusive. Market holidays are not handled here: the risk gate halts orders when the market is closed.
 */

const fs = require('fs');
const path = require('path');
const {ET_TZ, etDate} = require('./time');
const {STATE_DIR, LOG_DIR} = require('./paths');
const {readJournal} = require('./journal');

const WINDOW_START = '09:40';
const WINDOW_END = '15:40';
const REPORT_START = '16:20'; // Mon-Fri 16:20-23:59 ET
const MAX_SCHEDULED_REPORT_ATTEMPTS = 4; // per ET day
const REVIEW_START = '18:00'; // Sunday 18:00-23:59 ET
const DAY_END = '23:59';
const MAX_SCHEDULED_REVIEW_ATTEMPTS = 2; // per ET day

/**
 * @description Weekday (Mon..Sun) and zero-padded 24h HH:MM of an instant in New York time.
 * @param {Date} [date]
 * @returns {{weekday: string, time: string}}
 */
function etClock(date = new Date()) {
  const fmt = {timeZone: ET_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};
  const parts = new Intl.DateTimeFormat('en-US', fmt).formatToParts(date);
  const get = t => parts.find(p => p.type === t).value;
  return {weekday: get('weekday'), time: `${get('hour')}:${get('minute')}`};
}

/**
 * @description True on Mon-Fri between 09:40 and 15:40 ET inclusive.
 * @param {Date} [date]
 * @returns {boolean}
 */
function inTradingWindow(date = new Date()) {
  const {weekday, time} = etClock(date);
  if(weekday === 'Sat' || weekday === 'Sun') {
    return false;
  }
  return time >= WINDOW_START && time <= WINDOW_END;
}

/**
 * @description Whether the scheduled end-of-day report should run now: until today's close is on record, so a report that
 *   failed, or was made before the close, is made again.
 * @param {Date} date
 * @param {boolean} closeRecorded See closeRecordedToday.
 * @param {number} [attempts] Scheduled attempts already started today (ET); capped at MAX_SCHEDULED_REPORT_ATTEMPTS.
 * @returns {{due: boolean, reason?: string}}
 */
function reportDue(date, closeRecorded, attempts = 0) {
  const {weekday, time} = etClock(date);
  if(weekday === 'Sat' || weekday === 'Sun' || time < REPORT_START || time > DAY_END) {
    return {due: false, reason: 'outside_window'};
  }
  if(closeRecorded) {
    return {due: false, reason: 'already_done'};
  }
  return attempts >= MAX_SCHEDULED_REPORT_ATTEMPTS ? {due: false, reason: 'attempts_exhausted'} : {due: true};
}

/**
 * @description Whether the scheduled weekly review should run now (Sunday only).
 * @param {Date} date
 * @param {boolean} alreadyReviewed A non-dry review already saved a plan today (ET).
 * @param {number} [attempts] Scheduled attempts already started today (ET); capped at MAX_SCHEDULED_REVIEW_ATTEMPTS.
 * @returns {{due: boolean, reason?: string}}
 */
function reviewDue(date, alreadyReviewed, attempts = 0) {
  const {weekday, time} = etClock(date);
  if(weekday !== 'Sun' || time < REVIEW_START || time > DAY_END) {
    return {due: false, reason: 'outside_window'};
  }
  if(alreadyReviewed) {
    return {due: false, reason: 'already_done'};
  }
  return attempts >= MAX_SCHEDULED_REVIEW_ATTEMPTS ? {due: false, reason: 'attempts_exhausted'} : {due: true};
}

/**
 * @description True if state/sleeve-close.json holds today's (ET) close, which a report writes only after the session.
 *   Read here, not through sleeve-close.js: the schedule gate loads no trading module. Unreadable file = false.
 * @param {Date} [date]
 * @param {string} [stateDir]
 * @returns {boolean}
 */
function closeRecordedToday(date = new Date(), stateDir = STATE_DIR) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, 'sleeve-close.json'), 'utf8')).date === etDate(date);
  } catch(err) {
    return false;
  }
}

/**
 * @description Number of scheduled report attempts in today's (ET) journal. cli.js writes one before each.
 * @param {Date} [date]
 * @param {string} [logDir]
 * @returns {number}
 */
function scheduledReportAttempts(date = new Date(), logDir = LOG_DIR) {
  return readJournal(etDate(date), logDir).filter(r => r.event === 'report_scheduled_attempt').length;
}

/**
 * @description True if state/plan.json was saved today (ET). Only non-dry reviews write plan.json (dry runs log
 * plan_dry_run and never save), so its createdAt is the robust "reviewed today" marker. Unreadable file = false.
 * @param {Date} [date]
 * @param {string} [stateDir]
 * @returns {boolean}
 */
function reviewedToday(date = new Date(), stateDir = STATE_DIR) {
  try {
    const plan = JSON.parse(fs.readFileSync(path.join(stateDir, 'plan.json'), 'utf8'));
    const created = new Date(plan.createdAt);
    return typeof plan.reviewId === 'string' && !Number.isNaN(created.getTime()) && etDate(created) === etDate(date);
  } catch(err) {
    return false;
  }
}

/**
 * @description Number of `review_scheduled_attempt` markers in today's (ET) journal. cli.js writes one just before
 * each scheduled review starts, so the count survives crashes mid-review.
 * @param {Date} [date]
 * @param {string} [logDir]
 * @returns {number}
 */
function scheduledReviewAttempts(date = new Date(), logDir = LOG_DIR) {
  return readJournal(etDate(date), logDir).filter(r => r.event === 'review_scheduled_attempt').length;
}

module.exports = {
  inTradingWindow,
  etClock,
  reportDue,
  reviewDue,
  closeRecordedToday,
  scheduledReportAttempts,
  reviewedToday,
  scheduledReviewAttempts,
  MAX_SCHEDULED_REVIEW_ATTEMPTS,
  MAX_SCHEDULED_REPORT_ATTEMPTS,
  WINDOW_START,
  WINDOW_END,
  REPORT_START,
  REVIEW_START,
};
