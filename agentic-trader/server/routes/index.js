/*
 * The read-only state endpoints (overview, holdings, symbol detail, plan, activity) bound to one shared mtime-keyed
 * state cache and one Alpaca read cache. Pass the result as createApp({routes}). Bars, quotes and devices are not here.
 */

const {KILL_SWITCH_PATH} = require('../../src/paths');
const {StateCache} = require('../state-cache');
const {createUpstream} = require('../upstream');
const {overview} = require('./overview');
const {holdings} = require('./holdings');
const {symbolDetail} = require('./symbols');
const {planView} = require('./plan');
const {activity} = require('./activity');

const JOURNAL_CACHE_DAYS = 64;

/**
 * @description Builds the state route handlers.
 * @param {{killSwitchPath?: string}} [opts] killSwitchPath for tests; defaults to agentic-trader/KILL_SWITCH.
 * @returns {Object<string, Function>} handlers keyed by route name
 */
function createStateRoutes({killSwitchPath = KILL_SWITCH_PATH} = {}) {
  const deps = Object.freeze({
    cache: new StateCache(),
    journals: new StateCache({maxEntries: JOURNAL_CACHE_DAYS}),
    upstream: createUpstream(),
    killSwitchPath,
  });
  return {
    overview: ctx => overview(ctx, deps),
    holdings: ctx => holdings(ctx, deps),
    symbol: ctx => symbolDetail(ctx, deps),
    plan: ctx => planView(ctx, deps),
    activity: ctx => activity(ctx, deps),
  };
}

module.exports = {createStateRoutes};
