/*
 * FRED macro series (fed funds, 10y yield, CPI YoY, unemployment). The API key travels only in the request
 * query string; it is registered as a secret and never appears in ids, returned rows or error messages.
 */

const {registerSecret} = require('../src/journal');

const FRED_URL = 'https://api.stlouisfed.org/fred/series/observations';
const SERIES = ['DFF', 'DGS10', 'CPIAUCSL', 'UNRATE'];

/**
 * @description Fetches the latest valid observations (newest first) for a series.
 * @param {string} series FRED series id.
 * @param {number} limit Observations to request.
 * @param {string} apiKey FRED key.
 * @param {Function} fetchImpl fetch.
 * @returns {Promise<Array<{date: string, value: number}>>} Valid (non-missing) observations, newest first.
 */
async function fetchSeries(series, limit, apiKey, fetchImpl) {
  const key = encodeURIComponent(apiKey);
  const query = `series_id=${series}&api_key=${key}&file_type=json&sort_order=desc&limit=${limit}`;
  const url = `${FRED_URL}?${query}`;
  let res;
  try {
    res = await fetchImpl(url, {signal: AbortSignal.timeout(20000)});
  } catch(err) {
    throw new Error(`FRED ${series} request failed (${err && err.name ? err.name : 'error'})`);
  }
  if(!res.ok) {
    throw new Error(`FRED ${series} request failed: HTTP ${res.status}`);
  }
  let body;
  try {
    body = await res.json();
  } catch(err) {
    throw new Error(`FRED ${series} returned unparseable JSON`);
  }
  return (body.observations || [])
    .filter(o => o && o.value !== '.' && o.value !== '' && Number.isFinite(Number(o.value)))
    .map(o => ({date: o.date, value: Number(o.value)}));
}

/**
 * @description Rounds to 2 decimals.
 * @param {number} n Number.
 * @returns {number} Rounded.
 */
const round2 = n => Number(n.toFixed(2));

/**
 * @description YoY percent of an observation vs the same month one year earlier (matched by date, not position).
 * @param {{date: string, value: number}} o Observation.
 * @param {Object<string, number>} byMonth value by YYYY-MM.
 * @returns {number|null} Percent or null if the year-ago month is absent.
 */
function yoyAt(o, byMonth) {
  const ago = byMonth[`${Number(o.date.slice(0, 4)) - 1}-${o.date.slice(5, 7)}`];
  return ago > 0 && o.value > 0 ? round2(((o.value / ago) - 1) * 100) : null;
}

/**
 * @description CPI year-over-year row for the newest observation; null if its year-ago month is missing.
 * @param {Array<{date: string, value: number}>} obs Valid observations, newest first.
 * @returns {{date: string, value: number, prior: number|null}|null} Row.
 */
function cpiYoY(obs) {
  const byMonth = {};
  obs.forEach((o) => {
    byMonth[o.date.slice(0, 7)] = o.value;
  });
  const value = obs.length ? yoyAt(obs[0], byMonth) : null;
  if(value === null) {
    return null;
  }
  return {date: obs[0].date, value, prior: obs.length > 1 ? yoyAt(obs[1], byMonth) : null};
}

/**
 * @description Latest macro readings. CPIAUCSL is converted to a year-over-year percent.
 * @param {Object} opts Options.
 * @param {string|null} opts.apiKey FRED key; without one returns [].
 * @param {Function} [opts.fetchImpl] fetch.
 * @param {Function} [opts.onSeriesError] (series, err) => void. When given, a failed series is reported and skipped
 *   (partial results); without it the first failure throws.
 * @returns {Promise<Array<{id: string, series: string, date: string, value: number, prior: number}>>} Rows.
 */
async function fetchMacro({apiKey, fetchImpl = globalThis.fetch, onSeriesError} = {}) {
  if(!apiKey) {
    return [];
  }
  registerSecret(apiKey);
  const out = [];
  for(const series of SERIES) {
    const isCpi = series === 'CPIAUCSL';
    let obs;
    try {
      // eslint-disable-next-line no-await-in-loop
      obs = await fetchSeries(series, isCpi ? 30 : 10, apiKey, fetchImpl);
    } catch(err) {
      if(!onSeriesError) {
        throw err;
      }
      onSeriesError(series, err);
      continue; // eslint-disable-line no-continue
    }
    let row = null;
    if(isCpi) {
      row = cpiYoY(obs);
    } else if(obs.length >= 2) {
      row = {date: obs[0].date, value: obs[0].value, prior: obs[1].value};
    }
    if(row) {
      out.push({id: `fred:${series}@${row.date}`, series, ...row});
    }
  }
  return out;
}

module.exports = {fetchMacro, SERIES};
