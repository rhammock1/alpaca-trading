/*
 * What the alert banner shows. Pure, no imports (unit-tested in Node by test/web-lib.test.js).
 */

const SEVERITY = Object.freeze({urgent: 0, warning: 1});
const AGENTS = Object.freeze(['swing', 'day']);
const SYMBOL_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;

/**
 * @description Alerts, most severe first, then newest first (an alert without a time last).
 * @param {Object[]} alerts /v1/status alerts.
 * @returns {Object[]} sorted copy
 */
export function bySeverity(alerts) {
  const t = a => (a.since ? Date.parse(a.since) : -Infinity);
  const rank = a => SEVERITY[a.severity] ?? 2;
  return [...alerts].sort((a, b) => rank(a) - rank(b) || t(b) - t(a));
}

/**
 * @description Where an alert leads: its holding when it names a valid symbol, else its agent's screen; the overview
 * for an agent it does not know.
 * @param {Object} alert Alert.
 * @returns {string} hash
 */
export function alertHref(alert) {
  if(!AGENTS.includes(alert.agent)) {
    return '#/overview';
  }
  return SYMBOL_RE.test(alert.symbol || '') ? `#/holding/${alert.agent}/${alert.symbol}` : `#/${alert.agent}`;
}

/**
 * @description The banner's alerts from this load's /v1/status, or, when that failed, from the last one that loaded
 * (marked with its time): a failed fetch never removes a banner.
 * @param {Object} o {result: api.get() result of /v1/status (or undefined), last: the last status body that loaded (or
 *   null), filter: which alerts this screen shows, total: function of the status giving how many there are in all
 *   (null: the filtered count)}
 * @returns { {alerts: Object[], more: number, failed: boolean, asOf: string|null} } banner state; asOf only when failed
 */
export function bannerState({result, last, filter, total}) {
  const failed = !result || !result.ok;
  const status = failed ? last : result.body;
  if(!status) {
    return {alerts: [], more: 0, failed, asOf: null};
  }
  const alerts = status.alerts.filter(filter);
  const count = total ? total(status) : alerts.length;
  return {alerts, more: alerts.length ? Math.max(0, count - 1) : 0, failed, asOf: failed ? status.asOf : null};
}
