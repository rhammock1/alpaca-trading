const fs = require('fs');
const path = require('path');
const {validateLimits} = require('../src/limits');
const {getAgent} = require('../src/agents');

const NOW = new Date('2026-11-16T16:00:00.000Z'); // Monday 11:00 ET

/**
 * @description Limits from the standard preset, with optional overrides.
 * @param {Object} [overrides] Keys to replace.
 * @returns {Object} frozen limits
 */
function makeLimits(overrides = {}) {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'limit-presets', 'standard.json'), 'utf8'));
  return validateLimits({...raw, ...overrides});
}

/**
 * @description The day agent's limits, with optional overrides.
 * @param {Object} [overrides] Keys to replace.
 * @returns {Object} frozen limits
 */
function makeDayLimits(overrides = {}) {
  const agent = getAgent('day');
  return validateLimits({...JSON.parse(fs.readFileSync(agent.limitsPath, 'utf8')), ...overrides}, {agent});
}

/**
 * @description What submitApproved is told about the close: five hours away.
 * @returns {Object} {snapshot, limits}
 */
const openMarket = () => ({
  snapshot: {
    takenAt: new Date().toISOString(),
    clock: {is_open: true, next_close: new Date(Date.now() + (5 * 3600e3)).toISOString()},
  },
  limits: makeLimits(),
});

/**
 * @description A healthy, open-market snapshot. Cash $10k (settled and sleeve), holds 1 MSFT ($420) and 0.5 AAPL
 *   ($115), so $535 of the standard $1000 budget is deployed. Every symbol is fractionable except ZZZZ.
 * @param {Object} [overrides] Top-level fields to replace.
 * @returns {Object} snapshot
 */
function makeSnapshot(overrides = {}) {
  const ts = new Date(NOW.getTime() - 30e3).toISOString();
  const base = {
    agentId: 'swing',
    takenAt: new Date(NOW.getTime() - 10e3).toISOString(),
    killSwitchActive: false,
    dailyHaltActive: false,
    accountGuard: {ok: true, reasons: []},
    clock: {is_open: true, next_close: new Date(NOW.getTime() + (5 * 3600e3)).toISOString()},
    account: {},
    positions: [
      {symbol: 'MSFT', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '420'},
      {symbol: 'AAPL', qty: '0.5', qty_available: '0.5', side: 'long', asset_class: 'us_equity', market_value: '115'},
    ],
    openOrders: [],
    ordersSubmittedToday: 0,
    symbolsBoughtToday: [],
    settledCashUsd: 10000,
    assets: {},
    quotes: {},
    dayPnlUsd: 0,
    drawdownHaltActive: false,
    buySymbolsThisWeek: [],
    lossCooldownUntil: {},
    avgDollarVolume20d: {},
    todayEtDate: '2026-11-16',
    sleeve: {known: true, reasons: [], cashUsd: 10000, equityUsd: 10535},
    disputed: {},
    buyBlocks: {},
    buyHalts: [],
  };
  const prices = {SPY: 600, QQQ: 520, MSFT: 420, AAPL: 230, NVDA: 180, JPM: 250, XOM: 110, COST: 900, ZZZZ: 10};
  prices.PENNY = 2;
  for(const [s, p] of Object.entries(prices)) {
    base.assets[s] = {class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ', name: s, fractionable: s !== 'ZZZZ'};
    base.avgDollarVolume20d[s] = 5e8;
    base.quotes[s] = {price: p, timestamp: ts};
  }
  return {...base, ...overrides};
}

module.exports = {NOW, makeLimits, makeDayLimits, makeSnapshot, openMarket};
