/*
 * Which API endpoint a web-app request is, and which recorded fixtures show that endpoint's responses. Shared by the
 * field check (test/web-fields.test.js) and the browser render check (test/web-render.js).
 */

const ENDPOINTS = Object.freeze([
  {key: '/v1/status', re: /^\/v1\/status$/, fixtures: ['status', 'status-alerts', 'status-not-started']},
  {key: '/v1/overview', re: /^\/v1\/overview$/, fixtures: ['overview', 'overview-unknown', 'overview-no-baseline', 'overview-daily-loss', 'overview-booking']},
  {key: '/v1/holdings', re: /^\/v1\/holdings$/, fixtures: ['holdings', 'holdings-booking']},
  {key: '/v1/plan', re: /^\/v1\/plan$/, fixtures: ['plan']},
  {key: '/v1/symbols/:symbol', re: /^\/v1\/symbols\/[^/?]+$/, fixtures: ['symbol-MSFT']},
  {key: '/v1/activity', re: /^\/v1\/activity(\?.*)?$/, fixtures: ['activity', 'activity-all', 'activity-day', 'activity-all-alerts']},
  {key: '/v1/bars/:symbol', re: /^\/v1\/bars\/[^/?]+(\?.*)?$/, fixtures: ['bars-MSFT-1D', 'bars-MSFT-1M']},
  {key: '/v1/quotes', re: /^\/v1\/quotes\?.*$/, fixtures: ['quotes', 'quotes-both', 'quotes-stale']},
  {key: '/v1/sparklines', re: /^\/v1\/sparklines\?.*$/, fixtures: ['sparklines-1D', 'sparklines-1M']},
  {key: '/v1/day/overview', re: /^\/v1\/day\/overview$/, fixtures: ['day-overview', 'day-overview-not-started', 'day-overview-booking']},
  {key: '/v1/day/holdings', re: /^\/v1\/day\/holdings$/, fixtures: ['day-holdings', 'day-holdings-booking']},
  {key: '/v1/day/trades', re: /^\/v1\/day\/trades(\?.*)?$/, fixtures: ['day-trades']},
  {key: '/v1/day/sessions', re: /^\/v1\/day\/sessions(\?.*)?$/, fixtures: ['day-sessions', 'day-sessions-2026-11-27']},
  {key: '/v1/day/symbols/:symbol', re: /^\/v1\/day\/symbols\/[^/?]+$/, fixtures: ['day-symbol-NVDA', 'day-symbol-XOM']},
]);

/**
 * @description The endpoint key of a request path (with its query), or null.
 * @param {string} url Path and query, e.g. /v1/day/sessions?date=2026-12-01.
 * @returns {string|null} key
 */
function endpointOf(url) {
  const hit = ENDPOINTS.find(e => e.re.test(url));
  return hit ? hit.key : null;
}

module.exports = {ENDPOINTS, endpointOf};
