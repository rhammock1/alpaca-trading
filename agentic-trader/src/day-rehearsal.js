/*
 * A rehearsal of a planning session (`cli.js day-session --rehearse`): the account and the market are read, Claude is really asked,
 * and what it proposes is validated and printed. It costs, and counts, as a session does: the usage file and the day's count of calls
 * (day-session.js) are all it writes. No plan, no marks, no journal, no orders, no cancels, no alerts, no account lock.
 *
 * Refused outside market hours unless asked for, while a kill switch is on, without Alpaca's keys (no fixture stands in for real
 * data), and for whatever keeps a session from being held. What halts buys now is printed and not shown to Claude; a sleeve that has
 * not started yet is taken as it would start.
 */

const {createDayRun} = require('./day-run');
const {rehearseDaySession} = require('./day-session');
const {look} = require('./day-planning');
const {loadDayCalendar} = require('./day-state');
const {redact, redactClip} = require('./journal');
const {loadSleeve} = require('./ledger');
const {loadSources} = require('./sources');
const {buyHaltReasonsFor} = require('./risk-gate');

const NOT_STARTED = /^sleeve not started/;

/**
 * @description A snapshot whose sleeve, should it not have started, is what it would start with.
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @returns {{snapshot: Object, assumed: (string|null)}} assumed: what was taken for granted
 */
function withSleeve({stateDir, limits}, snapshot) {
  const {sleeve: {known, reasons}} = snapshot;
  const loaded = loadSleeve(stateDir);
  const isNew = !known && !(loaded && loaded.sleeve) && reasons.length === 1 && NOT_STARTED.test(reasons[0]);
  if(!isNew) {
    return {snapshot, assumed: null};
  }
  const usd = limits.sleeveStartingCapitalUsd;
  const assumed = `the sleeve has not started: $${usd.toLocaleString('en-US')} in cash`;
  return {snapshot: {...snapshot, sleeve: {known: true, reasons: [], cashUsd: usd, equityUsd: usd}}, assumed};
}

/**
 * @description What halts buys now.
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @returns {string[]} reasons
 */
function haltsNow({buyHalts, limits, clockNow}, snapshot) {
  try {
    return [...new Set([...buyHalts, ...buyHaltReasonsFor(snapshot, limits, new Date(clockNow()))])];
  } catch(err) {
    return [`unknown: ${redactClip(err.message, 100)}`];
  }
}

/**
 * @description A proposal as it is printed.
 * @param {Object} e Plan entry.
 * @returns {Object} what matters of it
 */
const brief = ({symbol, action, horizon, targetUsd, confidence, entry, exitPlan, thesis, sources}) => (
  {symbol, action, horizon, targetUsd, confidence, entry, exitPlan, thesis, sources});

/**
 * @description Claude's usage, under names that redaction does not take for secrets.
 * @param {Object|null} u Usage as the API gives it.
 * @returns {Object|null} tokens, and web searches; null when it is not known
 */
const usageOf = u => u && {
  input: u.input_tokens,
  cacheWrite: u.cache_creation_input_tokens,
  cacheRead: u.cache_read_input_tokens,
  output: u.output_tokens,
  webSearches: u.server_tool_use && u.server_tool_use.web_search_requests,
};

/**
 * @description Everything of a rehearsal once it has begun.
 * @param {Object} run Run state.
 * @param {boolean} offHours Also while the market is closed.
 * @returns {Promise<Object>} see runRehearsal
 */
async function rehearse(run, offHours) {
  const {deps, config, stateDir, journal, alerts, killSwitchPath} = run;
  const startedMs = Date.now();
  const refuse = (reason, rest = {}) => ({status: 'refused', reason, ...rest});
  if(run.fixtureFallback) {
    return refuse('no alpaca credentials');
  }
  if(run.configError) {
    return refuse('config unreadable');
  }
  const {domains} = deps.sources || loadSources();
  const first = await look(run);
  if(first.done) {
    return refuse(first.done.halted);
  }
  const isOpen = first.snapshot.clock.is_open === true;
  if(!isOpen && !offHours) {
    return refuse('market_closed');
  }
  const halts = haltsNow(run, first.snapshot);
  const {snapshot, assumed} = withSleeve(run, first.snapshot);
  const {status, reason, costUsd, seen} = await rehearseDaySession({
    calendar: first.calendar || await loadDayCalendar(run),
    snapshot,
    holdings: first.holdings,
    broker: run.broker,
    limits: run.limits,
    domains,
    config,
    stateDir,
    journal,
    alerts,
    killSwitchPaths: killSwitchPath,
    deps,
  });
  const {context, accepted = [], rejected = [], tokens = null, callMs = null} = seen;
  return {
    status,
    ...reason === undefined ? {} : {reason},
    isMarketOpen: isOpen,
    halts,
    assumed,
    context: context ? {
      characters: JSON.stringify(context).length,
      candidates: context.candidates.length,
      holdings: context.holdings.length,
      newsItems: context.news.length,
      filings: context.filings.length,
    } : null,
    accepted: accepted.map(brief),
    rejected: rejected.map(({action: a, reasons}) => ({symbol: a && a.symbol, action: a && a.action, reasons})),
    usage: usageOf(tokens),
    costUsd,
    callMs,
    totalMs: Date.now() - startedMs,
  };
}

/**
 * @description Rehearses a planning session (see the top of this file). Never throws once it has begun.
 * @param {Object} [opts] Options.
 * @param {boolean} [opts.offHours] Also while the market is closed.
 * @param {Object} [opts.dirs] {stateDir, logDir}; tests only.
 * @param {Object} [opts.deps] See day-runner.js runDay; alpacaCredentials: instead of the .env's.
 * @returns {Promise<Object>} {status: rehearsed, refused or failed, reason?, isMarketOpen, halts, assumed, context (its size),
 *   accepted, rejected, usage (tokens), costUsd, callMs, totalMs}. Redacted.
 */
async function runRehearsal({offHours = false, dirs = {}, deps = {}} = {}) {
  const p = {job: 'rehearsal', idPrefix: 'dh', dryRun: true, offline: false, isQuiet: true};
  const {run, ended} = createDayRun({...p, dirs, deps});
  if(ended) {
    return {status: 'refused', reason: ended.halted};
  }
  try {
    return redact(await rehearse(run, offHours));
  } catch(err) {
    return {status: 'failed', reason: redactClip(err && err.message ? err.message : err, 200)};
  }
}

module.exports = {runRehearsal};
