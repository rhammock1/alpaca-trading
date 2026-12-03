/*
 * The read-only state endpoints (overview, holdings, symbol detail, plan, activity of either agent or both, status of both, and
 * the day trader's overview, holdings, trades, sessions and symbol detail) bound to mtime-keyed state caches
 * (createStateRoutes), and the market-data and device-registration endpoints (createMarketRoutes), all on one Alpaca read
 * cache when given the same `upstream` (createUpstream). Pass both as createApp({routes}).
 */

const {getAgent} = require('../../src/agents');
const {loadLimits} = require('../../src/limits');
const {StateCache} = require('../state-cache');
const {createUpstream} = require('../upstream');
const {overview} = require('./overview');
const {holdings} = require('./holdings');
const {symbolDetail} = require('./symbols');
const {planView} = require('./plan');
const {activity} = require('./activity');
const {status} = require('./status');
const {dayOverview, dayHoldings, dayTrades, daySessions, daySymbol} = require('./day');
const {bars} = require('./bars');
const {quotes} = require('./quotes');
const {sparklines} = require('./sparklines');
const {registerDevice} = require('./devices');

const JOURNAL_CACHE_DAYS = 64;

/**
 * @description The day agent's limits, read again on every call (they are small and chmod 444).
 * @returns {Object} validated limits; throws when they cannot be loaded
 */
const loadDayLimits = () => loadLimits({agent: getAgent('day')}).limits;

/**
 * @description Builds the state route handlers.
 * @param {Object} [opts] upstream: the Alpaca cache, shared with createMarketRoutes (startServer passes one to both; default:
 *   a new one). For tests: killSwitchPath and dayKillSwitchPath (a path or a list; default: each agent's, the shared
 *   one included); the day agent's dayStateDir (for swing's overview and holdings only its record of cancelled buys and its calendar are read), dayLogDir,
 *   dayReportsDir and dayConfigPath (default: its profile's); dayLimits (its limits, or a function that loads them).
 * @returns {Object<string, Function>} handlers keyed by route name
 */
function createStateRoutes({
  killSwitchPath = getAgent('swing').killSwitchPaths,
  dayKillSwitchPath = getAgent('day').killSwitchPaths,
  dayStateDir = getAgent('day').stateDir,
  dayLogDir = getAgent('day').logDir,
  dayReportsDir = getAgent('day').reportDir,
  dayConfigPath = getAgent('day').configPath,
  dayLimits = loadDayLimits,
  upstream = createUpstream(),
} = {}) {
  const deps = Object.freeze({
    cache: new StateCache(),
    journals: new StateCache({maxEntries: JOURNAL_CACHE_DAYS}),
    upstream,
    killSwitchPath,
    dayKillSwitchPath,
    dayStateDir,
  });
  const dayDeps = Object.freeze({
    cache: new StateCache(),
    journals: new StateCache({maxEntries: JOURNAL_CACHE_DAYS}),
    upstream,
    killSwitchPath: dayKillSwitchPath,
    dirs: Object.freeze({
      stateDir: dayStateDir,
      logDir: dayLogDir,
      reportsDir: dayReportsDir,
      configPath: dayConfigPath,
    }),
    limits: dayLimits,
  });
  const statusDeps = Object.freeze({swing: deps, day: dayDeps, upstream});
  return {
    overview: ctx => overview(ctx, deps),
    holdings: ctx => holdings(ctx, deps),
    symbol: ctx => symbolDetail(ctx, deps),
    plan: ctx => planView(ctx, deps),
    activity: ctx => activity(ctx, deps, dayDeps),
    status: ctx => status(ctx, statusDeps),
    dayOverview: ctx => dayOverview(ctx, dayDeps),
    dayHoldings: ctx => dayHoldings(ctx, dayDeps),
    dayTrades: ctx => dayTrades(ctx, dayDeps),
    daySessions: ctx => daySessions(ctx, dayDeps),
    daySymbol: ctx => daySymbol(ctx, dayDeps),
  };
}

/**
 * @description Builds the bars, quotes, sparklines and devices handlers.
 * @param {{upstream?: Object, lockfPath?: string, lockWaitS?: number}} [opts] upstream: the Alpaca cache, shared with
 *   createStateRoutes (default: a new one); devices-lock overrides for tests.
 * @returns {Object<string, Function>} handlers keyed by route name
 */
function createMarketRoutes({upstream = createUpstream(), lockfPath, lockWaitS} = {}) {
  const deps = Object.freeze({upstream, lockfPath, lockWaitS});
  return {
    bars: ctx => bars(ctx, deps),
    quotes: ctx => quotes(ctx, deps),
    sparklines: ctx => sparklines(ctx, deps),
    devices: ctx => registerDevice(ctx, deps),
  };
}

module.exports = {createStateRoutes, createMarketRoutes};
