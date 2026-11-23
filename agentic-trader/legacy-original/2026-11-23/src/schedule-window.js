/*
 * Trading-window gate for the scheduled monitor (`cli.js monitor --in-window`).
 * Mon-Fri 09:40-15:40 ET inclusive. Market holidays are not handled here: the risk gate halts orders when the market is closed.
 */

const {ET_TZ} = require('./time');

const WINDOW_START = '09:40';
const WINDOW_END = '15:40';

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

module.exports = {inTradingWindow, etClock, WINDOW_START, WINDOW_END};
