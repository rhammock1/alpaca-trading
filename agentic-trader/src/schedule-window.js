/*
 * Trading-window gate for the scheduled monitor (`cli.js monitor --in-window`).
 * Mon-Fri 09:40-15:40 ET inclusive. Market holidays are not handled here: the risk gate halts orders when the market is closed.
 */

const fs = require('fs');
const path = require('path');
const {ET_TZ, etDate} = require('./time');
const {STATE_DIR, REPORT_DIR} = require('./paths');

const WINDOW_START = '09:40';
const WINDOW_END = '15:40';
const REPORT_START = '16:20'; // Mon-Fri 16:20-23:59 ET
const REVIEW_START = '18:00'; // Sunday 18:00-23:59 ET
const DAY_END = '23:59';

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
 * @description Whether the scheduled end-of-day report should run now.
 * @param {Date} date
 * @param {boolean} reportExists Today's (ET) report file already exists.
 * @returns {{due: boolean, reason?: string}}
 */
function reportDue(date, reportExists) {
  const {weekday, time} = etClock(date);
  if(weekday === 'Sat' || weekday === 'Sun' || time < REPORT_START || time > DAY_END) {
    return {due: false, reason: 'outside_window'};
  }
  return reportExists ? {due: false, reason: 'already_done'} : {due: true};
}

/**
 * @description Whether the scheduled weekly review should run now (Sunday only).
 * @param {Date} date
 * @param {boolean} alreadyReviewed A non-dry review already saved a plan today (ET).
 * @returns {{due: boolean, reason?: string}}
 */
function reviewDue(date, alreadyReviewed) {
  const {weekday, time} = etClock(date);
  if(weekday !== 'Sun' || time < REVIEW_START || time > DAY_END) {
    return {due: false, reason: 'outside_window'};
  }
  return alreadyReviewed ? {due: false, reason: 'already_done'} : {due: true};
}

/**
 * @description True if reports/<ET date>.md exists.
 * @param {Date} [date]
 * @param {string} [reportDir]
 * @returns {boolean}
 */
function reportExistsToday(date = new Date(), reportDir = REPORT_DIR) {
  return fs.existsSync(path.join(reportDir, `${etDate(date)}.md`));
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

module.exports = {
  inTradingWindow,
  etClock,
  reportDue,
  reviewDue,
  reportExistsToday,
  reviewedToday,
  WINDOW_START,
  WINDOW_END,
  REPORT_START,
  REVIEW_START,
};
