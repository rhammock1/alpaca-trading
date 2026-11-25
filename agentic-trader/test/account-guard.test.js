const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {checkAccount, isPaperMode} = require('../src/account-guard');
const {buildSnapshot} = require('../src/cycle');
const {evaluate} = require('../src/risk-gate');
const {FixtureBroker} = require('../src/fixture-broker');
const {Journal, readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');
const {sessionFor} = require('./swing-fixture');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));

/**
 * @description A healthy account, with overrides (undefined removes the key).
 * @param {Object} [o] Overrides.
 * @returns {Object} account
 */
function account(o = {}) {
  const out = {
    status: 'ACTIVE',
    currency: 'USD',
    multiplier: '1',
    shorting_enabled: false,
    cash: '1000',
    buying_power: '1000',
    pattern_day_trader: false,
    trading_blocked: false,
    account_blocked: false,
    trade_suspended_by_user: false,
    daytrade_count: 0,
    short_market_value: '0',
    ...o,
  };
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}

const FLAGS = [
  [{pattern_day_trader: true}, /pattern_day_trader/],
  [{pattern_day_trader: 'true'}, /pattern_day_trader/],
  [{pattern_day_trader: null}, /pattern_day_trader/],
  [{pattern_day_trader: undefined}, /pattern_day_trader/],
  [{daytrade_count: 3}, /daytrade_count/],
  [{daytrade_count: '7'}, /daytrade_count/],
];

test('paper mode: day-trade flags are warnings, whether or not same-day sells are blocked', () => {
  for(const [o, re] of FLAGS) {
    for(const blockSameDaySells of [true, false]) {
      const r = checkAccount(account(o), {blockSameDaySells, paper: true});
      assert.deepEqual(r.reasons, [], JSON.stringify(o));
      assert.equal(r.ok, true);
      assert.match(r.warnings.join('; '), re);
      assert.match(r.warnings.join('; '), /paper/);
    }
  }
  assert.deepEqual(checkAccount(account(), {paper: true}), {ok: true, reasons: [], warnings: []});
  assert.equal(checkAccount(account({daytrade_count: 'lots'}), {paper: true}).warnings.length, 1, 'unreadable count');
  assert.equal(checkAccount(account({daytrade_count: undefined}), {paper: true}).warnings.length, 0);
});

test('any other mode keeps the refusals exactly', () => {
  for(const opts of [{}, {paper: false}, {paper: 'yes'}, {paper: 1}]) {
    for(const [o] of FLAGS) {
      const r = checkAccount(account(o), {blockSameDaySells: false, ...opts});
      assert.equal(r.ok, false, JSON.stringify([o, opts]));
    }
    const absent = checkAccount(account({pattern_day_trader: undefined}), {blockSameDaySells: true, ...opts});
    assert.deepEqual(absent, {
      ok: true,
      reasons: [],
      warnings: ['broker did not report pattern_day_trader; relying on blockSameDaySells (no day trades possible)'],
    });
  }
  assert.deepEqual(checkAccount(account({pattern_day_trader: true})).reasons, ['account is flagged as pattern day trader (pattern_day_trader=true)']);
  assert.deepEqual(checkAccount(account({daytrade_count: 3})).reasons, ['daytrade_count is 3 (PDT threshold risk)']);
});

test('paper mode changes no other check', () => {
  const others = [{multiplier: '2'}, {shorting_enabled: true}, {cash: '-1'}, {cash: 'x'}, {trading_blocked: true},
    {account_blocked: true}, {trade_suspended_by_user: true}, {status: 'INACTIVE'}, {buying_power: '2000'},
    {short_market_value: '-5'}, {currency: 'EUR'}];
  for(const o of others) {
    assert.deepEqual(checkAccount(account(o), {paper: true}).reasons, checkAccount(account(o)).reasons);
    assert.equal(checkAccount(account(o), {paper: true}).ok, false, JSON.stringify(o));
  }
  assert.equal(checkAccount(null, {paper: true}).ok, false);
});

test('isPaperMode needs mode paper and live explicitly off', () => {
  assert.equal(isPaperMode(makeLimits()), true);
  for(const bad of [null, {}, {mode: 'paper'}, {mode: 'paper', liveTrading: {}}, {mode: 'paper', liveTrading: {enabled: true}},
    {mode: 'live', liveTrading: {enabled: false}}]) {
    assert.equal(isPaperMode(bad), false, JSON.stringify(bad));
  }
});

test('a flagged paper account still trades, and the warning is journaled once a day', async () => {
  const logDir = tmp();
  const stateDir = tmp();
  const limits = makeLimits();
  const journal = new Journal({cycleId: 't', dir: logDir, echo: false});
  const snap = async (acct) => {
    const broker = new FixtureBroker({account: acct});
    const opts = {symbols: [], accountGuard: {reasons: []}, journal, stateDir, logDir, killSwitchPath: path.join(stateDir, 'KS')};
    return buildSnapshot(await sessionFor(broker, {stateDir, logDir}), limits, opts);
  };
  const first = await snap({pattern_day_trader: true, daytrade_count: 3});
  assert.equal(first.accountGuard.ok, true, JSON.stringify(first.accountGuard));
  await snap({pattern_day_trader: true, daytrade_count: 4});
  const warned = readJournal(etDate(), logDir).filter(r => r.event === 'account_guard_warning');
  assert.equal(warned.length, 2, JSON.stringify(warned));
  assert.match(warned[0].warning, /pattern_day_trader/);
  assert.match(warned[1].warning, /daytrade_count/);
  assert.equal(fs.existsSync(path.join(stateDir, 'alerts.json')), false);
});

test('takenAt is set before the first account read, so slow reads make the snapshot stale', async () => {
  const limits = makeLimits();
  const real = Date;
  const broker = new FixtureBroker({clock: {is_open: true, next_close: new Date(Date.now() + 36e5).toISOString()}});
  let firstReadAt = null;
  let offset = 0;
  class SlowDate extends real {
    /** @param {...*} a Date arguments. */
    constructor(...a) {
      super(...a.length ? a : [real.now() + offset]);
    }

    /** @returns {number} Shifted clock. */
    static now() {
      return real.now() + offset;
    }
  }
  const slow = (m) => {
    const inner = broker[m].bind(broker);
    broker[m] = async (...a) => {
      firstReadAt = firstReadAt === null ? Date.now() : firstReadAt;
      await null;
      offset = (limits.maxSnapshotAgeSeconds + 1) * 1000; // every read was retried until the limit passed
      return inner(...a);
    };
  };
  const dirs = {stateDir: tmp(), logDir: tmp()};
  const session = await sessionFor(broker, dirs); // the sync, before anything is slow
  ['getClock', 'getAccount', 'getPositions', 'getOpenOrders', 'getOrdersSince', 'getFillActivitiesSince'].forEach(slow);
  global.Date = SlowDate;
  let snapshot;
  let result;
  try {
    const journal = {write: () => {}};
    const opts = {symbols: [], accountGuard: {reasons: []}, journal, ...dirs, killSwitchPath: path.join(dirs.stateDir, 'KS')};
    snapshot = await buildSnapshot(session, limits, opts);
    result = evaluate({intents: []}, snapshot, limits, {now: new Date()});
  } finally {
    global.Date = real;
  }
  assert.ok(Date.parse(snapshot.takenAt) <= firstReadAt, `${snapshot.takenAt} vs ${new Date(firstReadAt).toISOString()}`);
  assert.ok(result.haltReasons.some(r => /stale/.test(r)), JSON.stringify(result.haltReasons));
});
