/* Alpaca's calendar rows for tests, with the holidays and half days of late 2026. */

const HALF_DAYS = new Map([['2026-11-27', '13:00'], ['2026-12-24', '13:00']]);
const HOLIDAYS = new Set(['2026-11-26', '2026-12-25', '2027-01-01']);

/**
 * @description Calendar rows for a range.
 * @param {string} start First day.
 * @param {string} end Last day.
 * @returns {Object[]} rows
 */
function rowsFor(start, end) {
  const out = [];
  for(let t = Date.parse(`${start}T12:00:00Z`); t <= Date.parse(`${end}T12:00:00Z`); t += 86400e3) {
    const date = new Date(t).toISOString().slice(0, 10);
    if(new Date(t).getUTCDay() % 6 !== 0 && !HOLIDAYS.has(date)) {
      out.push({date, open: '09:30', close: HALF_DAYS.get(date) || '16:00', settlement_date: '2026-12-01'});
    }
  }
  return out;
}

module.exports = {rowsFor};
