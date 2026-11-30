/*
 * The read-only state endpoints (overview, holdings, symbol detail, plan, activity) bound to one shared mtime-keyed
 * state cache and one Alpaca read cache (createStateRoutes), and the market-data and device-registration endpoints
 * (createMarketRoutes). Pass both as createApp({routes}).
 */

const {getAgent} = require('../../src/agents');
const {StateCache} = require('../state-cache');
const {createUpstream} = require('../upstream');
const {overview} = require('./overview');
const {holdings} = require('./holdings');
const {symbolDetail} = require('./symbols');
const {planView} = require('./plan');
const {activity} = require('./activity');
const {bars} = require('./bars');
const {quotes} = require('./quotes');
const {registerDevice} = require('./devices');

const JOURNAL_CACHE_DAYS = 64;

/**
 * @description Builds the state route handlers.
 * @param {Object} [opts] For tests: killSwitchPath and dayKillSwitchPath (a path or a list; default: each agent's, the shared
 *   one included), and dayStateDir (the day agent's, or null; of it only its record of cancelled buys is read, for swing's).
 * @returns {Object<string, Function>} handlers keyed by route name
 */
function createStateRoutes({
  killSwitchPath = getAgent('swing').killSwitchPaths,
  dayKillSwitchPath = getAgent('day').killSwitchPaths,
  dayStateDir = getAgent('day').stateDir,
} = {}) {
  const deps = Object.freeze({
    cache: new StateCache(),
    journals: new StateCache({maxEntries: JOURNAL_CACHE_DAYS}),
    upstream: createUpstream(),
    killSwitchPath,
    dayKillSwitchPath,
    dayStateDir,
  });
  return {
    overview: ctx => overview(ctx, deps),
    holdings: ctx => holdings(ctx, deps),
    symbol: ctx => symbolDetail(ctx, deps),
    plan: ctx => planView(ctx, deps),
    activity: ctx => activity(ctx, deps),
  };
}

/**
 * @description Builds the bars, quotes and devices handlers with their own Alpaca market-data cache.
 * @param {{lockfPath?: string, lockWaitS?: number}} [opts] Devices-lock overrides for tests.
 * @returns {Object<string, Function>} handlers keyed by route name
 */
function createMarketRoutes({lockfPath, lockWaitS} = {}) {
  const deps = Object.freeze({upstream: createUpstream(), lockfPath, lockWaitS});
  return {
    bars: ctx => bars(ctx, deps),
    quotes: ctx => quotes(ctx, deps),
    devices: ctx => registerDevice(ctx, deps),
  };
}

module.exports = {createStateRoutes, createMarketRoutes};
