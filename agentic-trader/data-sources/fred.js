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
  const url = `${FRED_URL}?series_id=${series}&api_key=${encodeURIComponent(apiKey)}&file_type=json&sort_order=desc&limit=${limit}`;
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
 * @description Latest macro readings. CPIAUCSL is converted to a year-over-year percent.
 * @param {Object} opts Options.
 * @param {string|null} opts.apiKey FRED key; without one returns [].
 * @param {Function} [opts.fetchImpl] fetch.
 * @returns {Promise<Array<{id: string, series: string, date: string, value: number, prior: number}>>} Rows.
 */
async function fetchMacro({apiKey, fetchImpl = globalThis.fetch} = {}) {
  if(!apiKey) {
    return [];
  }
  registerSecret(apiKey);
  const out = [];
  for(const series of SERIES) {
    const isCpi = series === 'CPIAUCSL';
    // eslint-disable-next-line no-await-in-loop
    const obs = await fetchSeries(series, isCpi ? 24 : 10, apiKey, fetchImpl);
    let row = null;
    if(isCpi) {
      if(obs.length >= 14 && obs[12].value > 0 && obs[13].value > 0) {
        row = {
          date: obs[0].date,
          value: round2(((obs[0].value / obs[12].value) - 1) * 100),
          prior: round2(((obs[1].value / obs[13].value) - 1) * 100),
        };
      }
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
