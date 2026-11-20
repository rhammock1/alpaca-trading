const fs = require('fs');
const path = require('path');
const {validateLimits} = require('../src/limits');

const NOW = new Date('2026-11-16T16:00:00.000Z'); // Monday 11:00 ET

/**
 * @description Limits from the real risk-limits.json, with optional overrides.
 */
function makeLimits(overrides = {}) {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'limit-presets', 'standard.json'), 'utf8'));
  return validateLimits({...raw, ...overrides});
}

/**
 * @description A healthy, open-market snapshot. Cash $10k, holds 3 MSFT and 2.5 AAPL.
 */
function makeSnapshot(overrides = {}) {
  const ts = new Date(NOW.getTime() - 30e3).toISOString();
  const base = {
    takenAt: new Date(NOW.getTime() - 10e3).toISOString(),
    killSwitchActive: false,
    dailyHaltActive: false,
    accountGuard: {ok: true, reasons: []},
    clock: {is_open: true, next_close: new Date(NOW.getTime() + (5 * 3600e3)).toISOString()},
    account: {},
    positions: [
      {symbol: 'MSFT', qty: '3', qty_available: '3', side: 'long', asset_class: 'us_equity', market_value: '1260'},
      {symbol: 'AAPL', qty: '2.5', qty_available: '2.5', side: 'long', asset_class: 'us_equity', market_value: '575'},
    ],
    openOrders: [],
    ordersSubmittedToday: 0,
    symbolsBoughtToday: [],
    settledCashUsd: 10000,
    assets: {},
    quotes: {},
    dayPnlUsd: 0,
  };
  const prices = {SPY: 600, QQQ: 520, MSFT: 420, AAPL: 230, NVDA: 180, JPM: 250, XOM: 110, COST: 900, ZZZZ: 10, PENNY: 2};
  for(const [s, p] of Object.entries(prices)) {
    base.assets[s] = {class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ'};
    base.quotes[s] = {price: p, timestamp: ts};
  }
  return {...base, ...overrides};
}

module.exports = {NOW, makeLimits, makeSnapshot};
