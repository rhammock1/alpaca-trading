/*
 * Swing on the day agent's market, for tests of both. No network, Keychain or phone.
 */
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {StubDecisionEngine} = require('../decision-engine');
const {migratedState, tmp} = require('./exchange');
const {hold, writePlan} = require('./account-run-helpers');
const {makeLimits} = require('./helpers');

/**
 * @description Swing buying MSFT and NVDA a few days ago.
 * @param {Object} ex Exchange.
 */
function swingHolds(ex) {
  const at = new Date(Date.now() - (3 * 86400e3));
  ex.trade({tag: 'swg-a-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400, at});
  ex.trade({tag: 'swg-a-entry-1', symbol: 'NVDA', side: 'buy', qty: 2, price: 180, at});
}

/**
 * @description Swing on the same exchange.
 * @param {Object} ex Exchange.
 * @param {Object} o {dayDir, entries}.
 * @returns {Object} {dirs, notes, deps, run, sent}
 */
function swingBeside(ex, {dayDir = null, entries = [hold('MSFT', 350, 500), hold('NVDA', 100, 500)]}) {
  const dirs = {stateDir: migratedState(ex, 'swing'), logDir: tmp()};
  const notes = [];
  writePlan(dirs, entries);
  const deps = {
    broker: ex,
    engine: new StubDecisionEngine(),
    anthropicKey: null,
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'x'},
    sources: {domains: ['sec.gov'], sha256: 'y'},
    config: {llm: {}, web: {}, notify: {paths: []}},
    notify: (message, opts) => {
      notes.push({message, ...opts});
    },
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    accountLock: {waitMs: 0},
    otherStateDir: dayDir,
  };
  const mine = () => ex.submitted.filter(o => o.clientOrderId.startsWith('swg-'));
  return {
    dirs,
    notes,
    deps,
    run: () => runMonitor({dirs, deps}),
    sent: () => mine().map(o => [o.symbol, o.side, o.kind, o.qty, o.limitPrice]),
  };
}

module.exports = {swingBeside, swingHolds};
