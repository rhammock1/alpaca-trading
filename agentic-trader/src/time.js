/*
 * Small date helpers. All "trading day" bookkeeping uses the America/New_York calendar date,
 * regardless of the Mac's local timezone.
 */

const ET_TZ = 'America/New_York';

/**
 * @description Returns YYYY-MM-DD for the given instant in New York time.
 * @param {Date} [date]
 * @returns {string}
 */
function etDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone: ET_TZ, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(date);
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * @description Returns YYYY-MM for the given instant in New York time.
 * @param {Date} [date]
 * @returns {string}
 */
function etMonth(date = new Date()) {
  return etDate(date).slice(0, 7);
}

/**
 * @description Returns the UTC instant of 00:00 New York time on the ET date of `date`.
 * @param {Date} [date]
 * @returns {Date}
 */
function etMidnight(date = new Date()) {
  const day = etDate(date);
  // Try both possible UTC offsets for New York (EST -5, EDT -4) and keep the one that maps back to `day` 00:00.
  for(const offset of [4, 5]) {
    const candidate = new Date(`${day}T${String(offset).padStart(2, '0')}:00:00.000Z`);
    const hour = new Intl.DateTimeFormat('en-US', {timeZone: ET_TZ, hour: '2-digit', hourCycle: 'h23'}).format(candidate);
    if(etDate(candidate) === day && Number(hour) === 0) {
      return candidate;
    }
  }
  return new Date(`${day}T05:00:00.000Z`);
}

module.exports = {etDate, etMonth, etMidnight, ET_TZ};
