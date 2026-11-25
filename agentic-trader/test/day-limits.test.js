/*
 * The limits that differ per agent: the day agent's file, what only a sandbox-only agent may have, and that swing decides as it
 * did. Fixture broker and temp directories only: no network, Keychain, phone or real state.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {getAgent, sandboxOnlyReasons} = require('../src/agents');
const {assertLimitsOf, loadLimits, validateLimits, LimitsError} = require('../src/limits');
const {applyPreset} = require('../src/limits-cli');
const {evaluate} = require('../src/risk-gate');
const {planIntents, ceilCents} = require('../src/executor');
const {openAccountSession} = require('../src/account-session');
const {buildSnapshot, submitApproved} = require('../src/cycle');
const {createAgentView} = require('../src/agent-view');
const {runLedger} = require('../src/ledger-cli');
const {runMonitor: runMonitorOn} = require('../src/monitor');
const {sleeveContext} = require('../src/sleeve');
const {createApp} = require('../server/app');
const {Journal} = require('../src/journal');
const {lossFillTimes, reconcileFillsAndLedger} = require('../src/ledger');
const {runMonitor, runWeeklyReview, runReport} = require('./swing-fixture');
const {NOW, makeLimits, makeDayLimits, makeSnapshot} = require('./helpers');
const h = require('./account-run-helpers');
const {Exchange, migratedState, swingOn, daysAgo, tmp} = require('./exchange');

const ROOT = path.join(__dirname, '..');
const PRESETS = ['conservative', 'standard', 'aggressive'];
const swing = getAgent('swing');
const day = getAgent('day');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const preset = name => readJson(path.join(ROOT, 'limit-presets', `${name}.json`));
const dayFile = () => readJson(day.limitsPath);
const SWING_VALUES = {
  maxSellDeviationPct: 0.01,
  maxSellQuoteAgeSeconds: 900,
  noNewBuysMinutesBeforeClose: 15,
  noSellsMinutesBeforeClose: 15,
  rebuyCooldownMinutes: null,
  maxHoldTradingDays: null,
};
// What only a sandbox-only agent may have.
const BELOW_FLOORS = [{lossRebuyCooldownDays: 30}, {blockSameDaySells: false}, {maxNewBuysPerWeek: null}];

const dayLimits = makeDayLimits();
const swingLimits = makeLimits();
const MINUTE = 60e3;

/**
 * @description A buy intent ($60 of SPY).
 * @param {Object} [o] Overrides.
 * @returns {Object} intent
 */
const buy = (o = {}) => ({
  symbol: 'SPY',
  side: 'buy',
  qty: 0.1,
  limit_price: 600,
  kind: 'entry',
  plan_entry_id: 'p1',
  confidence: 0.9,
  rationale: 'r',
  ...o,
});

/**
 * @description A sell intent (the 1 MSFT held).
 * @param {Object} [o] Overrides.
 * @returns {Object} intent
 */
const sell = (o = {}) => ({
  symbol: 'MSFT',
  side: 'sell',
  qty: 1,
  limit_price: 420,
  kind: 'stop',
  plan_entry_id: 'p2',
  rationale: 'r',
  ...o,
});

/**
 * @description Evaluates for the day agent.
 * @param {Object[]} intents Intents.
 * @param {Object} [over] Snapshot overrides.
 * @param {Object} [limits] Limits.
 * @returns {Object} gate result
 */
const onDay = (intents, over = {}, limits = dayLimits) =>
  evaluate({intents}, makeSnapshot({agentId: 'day', lossFillTimes: {}, ...over}), limits, {now: NOW, agent: day});

/**
 * @description Evaluates for swing.
 * @param {Object[]} intents Intents.
 * @param {Object} [over] Snapshot overrides.
 * @param {Object} [limits] Limits.
 * @returns {Object} gate result
 */
const onSwing = (intents, over = {}, limits = swingLimits) =>
  evaluate({intents}, makeSnapshot(over), limits, {now: NOW});
const sides = res => res.approved.map(a => a.side);
const why = res => res.rejected.map(r => r.reasons.join('; ')).join(' | ');
const later = minutes => new Date(NOW.getTime() + (minutes * MINUTE)).toISOString();
const closesIn = minutes => ({clock: {is_open: true, next_close: later(minutes)}});

/**
 * @description A read-only limits file in a temp directory.
 * @param {Object} limits Content.
 * @returns {string} path
 */
function limitsFile(limits) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'day-limits-')), 'risk-limits.json');
  fs.writeFileSync(file, JSON.stringify(limits));
  fs.chmodSync(file, 0o444);
  return file;
}

// ---------------------------------------------------------------- the files

test('the day agent\'s limits file: read-only, loads, and has the values the owner approved', () => {
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(day.limitsPath).mode & 0o777, 0o444);
  const {limits, path: from} = loadLimits({agent: day});
  assert.equal(from, path.join(ROOT, 'agents', 'day', 'risk-limits.json'));
  const isShared = key => ['_comment', 'symbolDenylist', 'nameDenylist', 'newListingSymbols'].includes(key);
  const values = Object.fromEntries(Object.entries(limits).filter(([key]) => !isShared(key)));
  assert.deepEqual(values, {
    version: 2,
    mode: 'paper',
    maxDeployedCapitalUsd: 1000,
    sleeveStartingCapitalUsd: 1000,
    maxPositionPctOfBudget: 0.1,
    maxNotionalPerOrderUsd: 100,
    minOrderNotionalUsd: 20,
    maxOpenPositions: 25,
    maxNewBuysPerWeek: null,
    maxOrdersPerDay: 50,
    maxProposalsPerCycle: 10,
    dailyLossLimitUsd: 75,
    drawdownHaltPct: 0.25,
    lossRebuyCooldownDays: 0,
    rebuyCooldownMinutes: 30,
    maxHoldTradingDays: 2,
    minConfidenceForBuy: 0.6,
    minAvgDollarVolumeUsd: 20000000,
    minSharePriceUsd: 5,
    allowFractional: true,
    cashReserveUsd: 10,
    maxLimitDeviationPct: 0.01,
    maxSellDeviationPct: 0.02,
    maxQuoteAgeSeconds: 300,
    maxSellQuoteAgeSeconds: 900,
    maxSnapshotAgeSeconds: 180,
    noNewBuysMinutesBeforeClose: 60,
    noSellsMinutesBeforeClose: 1,
    blockSameDaySells: false,
    unsettledLookbackDays: 4,
    liveTrading: {enabled: false},
  });
  assert.ok(Object.isFrozen(limits));
});

test('the exclusions and the new listings of the day agent are swing\'s, to the letter', () => {
  const files = [readJson(swing.limitsPath), ...PRESETS.map(preset)];
  for(const key of ['symbolDenylist', 'nameDenylist', 'newListingSymbols']) {
    assert.ok(dayFile()[key].length);
    files.forEach(f => assert.deepEqual(dayFile()[key], f[key], key));
  }
  for(const key of ['minAvgDollarVolumeUsd', 'minSharePriceUsd', 'minConfidenceForBuy', 'allowFractional', 'maxLimitDeviationPct']) {
    files.filter(f => f.maxNotionalPerOrderUsd === 350).forEach(f => assert.equal(dayFile()[key], f[key], key));
  }
});

test('every swing preset has the new keys, with what swing did before them; the file is the standard preset, byte for byte', () => {
  for(const name of PRESETS) {
    const raw = preset(name);
    assert.deepEqual(Object.fromEntries(Object.keys(SWING_VALUES).map(key => [key, raw[key]])), SWING_VALUES, name);
    assert.equal(preset(name).maxLimitDeviationPct, 0.01, name);
    assert.equal(typeof preset(name).maxNewBuysPerWeek, 'number');
    assert.ok(Object.isFrozen(validateLimits(preset(name))));
  }
  assert.deepEqual(
    fs.readFileSync(swing.limitsPath),
    fs.readFileSync(path.join(ROOT, 'limit-presets', 'standard.json')),
  );
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(swing.limitsPath).mode & 0o777, 0o444);
});

test('the day agent\'s config example has no limits in it', () => {
  const config = readJson(path.join(ROOT, 'agents', 'day', 'config.example.json'));
  assert.deepEqual([config.llm.model, config.llm.planningEffort, config.llm.monthlySpendCapUsd], ['claude-opus-5-5', 'medium', 30]);
  assert.deepEqual([config.llm.maxCallsPerDay, config.web.planningSearchMaxUses, config.universe.pinnedSymbols], [5, 2, ['ANT']]);
  assert.deepEqual(Object.keys(config).filter(k => k in dayFile() && k !== '_comment'), []);
});

// ---------------------------------------------------------------- what the loader takes

test('unknown and missing keys are refused for both agents, and so is the key that the two close limits replaced', () => {
  for(const [agent, raw] of [[swing, preset('standard')], [day, dayFile()]]) {
    for(const key of Object.keys(SWING_VALUES)) {
      const missing = {...raw};
      delete missing[key];
      assert.throws(() => validateLimits(missing, {agent}), new RegExp(`missing key "${key}"`), key);
      assert.throws(() => loadLimits({agent, filePath: limitsFile(missing)}), new RegExp(`missing key "${key}"`), key);
    }
    for(const key of ['maxHoldDays', 'noNewOrdersMinutesBeforeClose']) {
      assert.throws(() => validateLimits({...raw, [key]: 15}, {agent}), new RegExp(`unknown key "${key}"`));
    }
  }
});

test('values below swing\'s floors are refused for swing, one by one, and accepted for the day agent', () => {
  for(const over of BELOW_FLOORS) {
    const [key] = Object.keys(over);
    const about = new RegExp(`"${key}".*sandbox-only`);
    const raw = {...preset('standard'), ...over};
    assert.throws(() => validateLimits(raw), about, 'no agent named: swing');
    assert.throws(() => validateLimits(raw, {agent: swing}), about);
    assert.throws(() => loadLimits({filePath: limitsFile(raw)}), about);
    assert.throws(() => loadLimits({filePath: limitsFile(raw)}), LimitsError);
    const own = {...dayFile(), ...over};
    assert.equal(validateLimits(own, {agent: day})[key], over[key]);
    assert.equal(loadLimits({agent: day, filePath: limitsFile(own)}).limits[key], over[key]);
  }
  assert.throws(() => loadLimits({filePath: limitsFile(dayFile())}), /lossRebuy.*blockSameDay.*maxNewBuys/s);
});

test('who may have them goes by the profile object itself, never by what one looks like', () => {
  for(const over of BELOW_FLOORS) {
    for(const agent of [{...day}, {...swing, sandboxOnly: true}, {sandboxOnly: true}, 'day', null]) {
      assert.throws(() => validateLimits({...dayFile(), ...over}, {agent}), /known agent profile/);
      assert.throws(() => sandboxOnlyReasons(agent, over), /known agent profile/);
    }
    assert.equal(sandboxOnlyReasons(swing, {...preset('standard'), ...over}).length, 1);
    assert.deepEqual(sandboxOnlyReasons(day, over), []);
    // A file cannot say it about itself.
    assert.throws(() => validateLimits({...preset('standard'), ...over, sandboxOnly: true}), /unknown key "sandboxOnly"/);
  }
  assert.deepEqual(sandboxOnlyReasons(swing, swingLimits), []);
});

test('the gate refuses to run swing with them, however the limits were made', () => {
  for(const over of BELOW_FLOORS) {
    const limits = Object.freeze({...swingLimits, ...over});
    assert.throws(() => onSwing([sell()], {}, limits), /sandbox-only/, JSON.stringify(over));
    assert.throws(() => evaluate({intents: []}, makeSnapshot(), limits, {now: NOW, agent: swing}), /sandbox-only/);
  }
  assert.throws(() => onSwing([sell()], {}, dayLimits), /sandbox-only/, 'a caller that forgets the agent');
});

test('a sandbox-only agent is still never live, and the caps in the code hold for it too', () => {
  for(const over of [{mode: 'live'}, {liveTrading: {enabled: true}}]) {
    assert.throws(() => loadLimits({agent: day, filePath: limitsFile({...dayFile(), ...over})}), /sandbox-only/);
  }
  const high = {maxOrdersPerDay: 51, maxOpenPositions: 26, maxPositionPctOfBudget: 0.6, maxSellDeviationPct: 0.051};
  for(const over of Object.entries(high).map(([k, v]) => ({[k]: v}))) {
    assert.throws(() => validateLimits({...dayFile(), ...over}, {agent: day}), new RegExp(Object.keys(over)[0]));
  }
});

test('each new key is checked', () => {
  const bad = (over, agent, raw) => assert.throws(
    () => validateLimits({...raw, ...over}, {agent}),
    new RegExp(Object.keys(over)[0]),
    JSON.stringify(over),
  );
  for(const [agent, raw] of [[swing, preset('standard')], [day, dayFile()]]) {
    for(const v of [0, -0.01, 0.06, '0.01', null, NaN]) {
      bad({maxSellDeviationPct: v}, agent, raw);
    }
    for(const key of ['noNewBuysMinutesBeforeClose', 'noSellsMinutesBeforeClose']) {
      for(const v of [-1, '15', null, NaN, Infinity]) {
        bad({[key]: v}, agent, raw);
      }
    }
    // Where sells have stopped, buys have too.
    bad({noNewBuysMinutesBeforeClose: raw.noSellsMinutesBeforeClose - 0.5}, agent, raw);
    for(const v of [0, -5, 0.5, 1441, '30', NaN, false]) {
      bad({rebuyCooldownMinutes: v}, agent, raw);
    }
    for(const v of [0, 3, 1.5, '2', NaN, true]) {
      bad({maxHoldTradingDays: v}, agent, raw);
    }
    for(const v of ['10', 0, 31, 1.5, false]) {
      bad({maxNewBuysPerWeek: v}, agent, raw);
    }
    for(const v of [-1, 366, 1.5, null]) {
      bad({lossRebuyCooldownDays: v}, agent, raw);
    }
    bad({blockSameDaySells: null}, agent, raw);
  }
  bad({maxHoldTradingDays: 2}, swing, preset('standard')); // nothing would hold swing to it
  bad({maxHoldTradingDays: null}, day, dayFile());
  bad({rebuyCooldownMinutes: null}, day, dayFile()); // it would have no cooldown at all
  const slow = {...dayFile(), rebuyCooldownMinutes: null, lossRebuyCooldownDays: 31};
  assert.equal(validateLimits(slow, {agent: day}).rebuyCooldownMinutes, null);
  assert.equal(validateLimits({...preset('standard'), rebuyCooldownMinutes: 30}).rebuyCooldownMinutes, 30, 'only ever stricter');
});

// ---------------------------------------------------------------- near the close

test('near the close: swing stops everything in the last 15 minutes, as before', () => {
  for(const [minutes, ok] of [[15, true], [14.99, false], [10, false], [0, false]]) {
    const res = onSwing([buy(), sell()], closesIn(minutes));
    assert.deepEqual(sides(res).sort(), ok ? ['buy', 'sell'] : [], String(minutes));
    assert.deepEqual(res.haltReasons, ok ? [] : ['within 15 minutes of market close']);
    assert.deepEqual(res.buyHaltReasons, []);
  }
});

test('near the close: day buys stop for the last 60 minutes, its sells only for the last one', () => {
  const small = () => buy({qty: 0.15});
  const cases = [[60, true, true], [59.99, false, true], [15, false, true], [1, false, true], [0.99, false, false]];
  for(const [minutes, buys, sells] of cases) {
    const res = onDay([small(), sell()], closesIn(minutes));
    assert.deepEqual(sides(res).sort(), [...buys ? ['buy'] : [], ...sells ? ['sell'] : []], `${minutes} ${why(res)}`);
    assert.deepEqual(res.haltReasons, sells ? [] : ['within 1 minutes of market close']);
    assert.deepEqual(res.buyHaltReasons, buys || !sells ? [] : ['within 60 minutes of market close']);
  }
});

test('near the close: the clock\'s own close counts, so a half day stops earlier; an unknown close stops everything', () => {
  // The day after Thanksgiving closes at 13:00 ET.
  const at = time => new Date(`2026-11-27T${time}-05:00`);
  const halfDay = (time, agent, limits) => {
    const now = at(time);
    const fresh = ([s, q]) => [s, {...q, timestamp: now.toISOString()}];
    const quotes = Object.fromEntries(Object.entries(makeSnapshot().quotes).map(fresh));
    const clock = {is_open: true, next_close: at('13:00:00').toISOString()};
    const snapshot = makeSnapshot({agentId: agent.id, takenAt: now.toISOString(), clock, quotes, todayEtDate: '2026-11-27', lossFillTimes: {}});
    return sides(evaluate({intents: [buy({qty: 0.15}), sell()]}, snapshot, limits, {now, agent})).sort();
  };
  assert.deepEqual(halfDay('11:59:59', day, dayLimits), ['buy', 'sell']);
  assert.deepEqual(halfDay('12:00:01', day, dayLimits), ['sell']);
  assert.deepEqual(halfDay('12:58:59', day, dayLimits), ['sell']);
  assert.deepEqual(halfDay('12:59:01', day, dayLimits), []);
  assert.deepEqual(halfDay('12:44:59', swing, swingLimits), ['buy', 'sell']);
  assert.deepEqual(halfDay('12:45:01', swing, swingLimits), []);
  const unknown = [{is_open: true}, {is_open: true, next_close: 'soon'}, {is_open: false, next_close: later(90)}, null];
  for(const clock of unknown) {
    assert.deepEqual(sides(onDay([buy({qty: 0.15}), sell()], {clock})), [], JSON.stringify(clock));
  }
});

// ---------------------------------------------------------------- price bands

test('the sell band is 2% for day and 1% for swing, the buy band 1% for both, exactly at the band included', () => {
  const at = price => [sell({limit_price: price})]; // reference 420
  assert.deepEqual(sides(onDay(at(411.6))), ['sell']);
  assert.match(why(onDay(at(411.59))), /more than 2% below reference/);
  assert.deepEqual(sides(onSwing(at(415.8))), ['sell']);
  assert.match(why(onSwing(at(415.79))), /more than 1% below reference/);
  assert.match(why(onSwing(at(411.6))), /more than 1% below reference/);
  for(const run of [onDay, onSwing]) {
    assert.deepEqual(sides(run([buy({limit_price: 606})])), ['buy']);
    assert.match(why(run([buy({limit_price: 606.01})])), /more than 1% above reference/);
  }
});

test('a sell priced at the band is allowed at every price, whatever floating point makes of it', () => {
  const ts = new Date(NOW.getTime() - 30e3).toISOString();
  for(let cents = 101; cents < 60000; cents += 37) {
    const price = cents / 100;
    for(const [run, pct] of [[onDay, 0.02], [onSwing, 0.01]]) {
      const res = run([sell({limit_price: ceilCents(price * (1 - pct))})], {quotes: {MSFT: {price, timestamp: ts}}});
      assert.equal(res.approved.length, 1, `${price} ${why(res)}`);
    }
  }
});

test('what the executor sells is priced by the sell band, what it buys by the other', () => {
  const entry = {id: 'e', thesis: 't', confidence: 0.9, status: 'active', entry: null, targetUsd: null};
  const exits = {stopPrice: 430, targetPrice: 900, reviewBy: '2026-12-31'};
  const plans = [
    {...entry, symbol: 'MSFT', action: 'hold', exitPlan: exits},
    {...entry, symbol: 'MSFT', action: 'exit', exitPlan: null},
    {...entry, symbol: 'SPY', action: 'buy', targetUsd: 60, entry: {limitPriceMax: 700, validUntil: '2026-12-31'}, exitPlan: exits},
  ];
  for(const [agent, limits, sellAt] of [[day, dayLimits, 411.6], [swing, swingLimits, 415.8]]) {
    const prices = plans.map(e => planIntents({entries: [e]}, makeSnapshot(), limits, {agent}).intents[0].limit_price);
    assert.deepEqual(prices, [sellAt, sellAt, 606]);
  }
});

test('the second look at a stop uses the sell band, for how near the prices are and for the price', async () => {
  const run = async (second, over) => {
    const broker = new h.LiveBroker({positions: [h.position('MSFT', 1, 400, 400)], prices: {MSFT: 400}});
    const reads = [369, second].map((p, i) => ({
      latestTrade: {p, t: new Date(Date.now() - ((30 - (10 * i)) * 1000)).toISOString()},
      prevDailyBar: {c: p},
    }));
    broker.getSnapshots = async () => ({MSFT: reads.length > 1 ? reads.shift() : reads[0]});
    const s = h.setup({broker, limits: {limits: makeLimits(over), sha256: 'x'}});
    s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
    h.writePlan(s.dirs, [h.hold('MSFT', 370, 500)]);
    await runMonitor(s);
    return broker.submitted.map(o => o.limitPrice);
  };
  // 375 is above the stop, and 1.6% from 369.
  assert.deepEqual(await run(375, {}), []);
  assert.deepEqual(await run(375, {maxSellDeviationPct: 0.02}), [ceilCents(375 * 0.98)]);
  assert.deepEqual(await run(368, {maxSellDeviationPct: 0.02}), [ceilCents(368 * 0.98)]);
  assert.deepEqual(await run(368, {}), [ceilCents(368 * 0.99)]);
});

// ---------------------------------------------------------------- counting

test('the batch cap is for buys, for both agents: sells neither use it up nor are stopped by it', () => {
  const symbols = ['XOM', 'JPM', 'NVDA', 'COST'];
  const position = {qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '10'};
  const held = symbols.map(symbol => ({symbol, ...position}));
  const {quotes} = makeSnapshot();
  const sells = symbols.map(symbol => sell({symbol, limit_price: quotes[symbol].price}));
  const buys = ['SPY', 'AAPL', 'MSFT'].map(symbol => buy({symbol, qty: 30 / quotes[symbol].price, limit_price: quotes[symbol].price}))
    .map(i => ({...i, qty: Math.floor(i.qty * 1e4) / 1e4}));
  const two = {maxProposalsPerCycle: 2};
  for(const [run, limits] of [[onDay, makeDayLimits(two)], [onSwing, makeLimits(two)]]) {
    for(const intents of [[...sells, ...buys], [...buys, ...sells]]) {
      const res = run(intents, {positions: held}, limits);
      assert.equal(sides(res).filter(s => s === 'sell').length, 4, why(res));
      assert.deepEqual(res.approved.filter(a => a.side === 'buy').map(a => a.symbol), ['SPY', 'AAPL']);
      assert.match(why(res), /more than maxProposalsPerCycle \(2\)/);
    }
    // Whatever is not plainly a sell counts as a buy.
    const odd = run([null, {side: 'x'}, buys[0]], {}, limits);
    assert.match(odd.rejected.at(-1).reasons.join(), /maxProposalsPerCycle/);
  }
});

test('the daily order cap: the day agent\'s sells do not use it up in a batch, swing\'s still do', () => {
  const batch = [sell(), buy({qty: 0.15})];
  assert.deepEqual(sides(onDay(batch, {ordersSubmittedToday: 49})), ['sell', 'buy']);
  assert.deepEqual(sides(onSwing(batch, {ordersSubmittedToday: 5})), ['sell']);
  assert.match(why(onDay(batch, {ordersSubmittedToday: 50})), /maxOrdersPerDay \(50\) reached/);
  const buys = [buy({qty: 0.1}), buy({symbol: 'QQQ', limit_price: 520, qty: 0.1})];
  assert.deepEqual(sides(onDay(buys, {ordersSubmittedToday: 49})), ['buy'], 'buys of the batch count');
  for(const n of [undefined, null, 'x', -1, 1.5]) {
    const res = onDay(batch, {ordersSubmittedToday: n});
    assert.deepEqual(sides(res), ['sell'], String(n));
    assert.match(res.buyHaltReasons.join(), /orders-submitted-today count unknown/);
  }
});

/**
 * @description A snapshot of one agent's on an exchange.
 * @param {Exchange} ex Exchange.
 * @param {string} id Agent id.
 * @param {Object} [o] {stateDir, logDir}.
 * @returns {Promise<Object>} snapshot
 */
async function snapshotOf(ex, id, {stateDir = migratedState(ex, id), logDir = tmp()} = {}) {
  const agent = getAgent(id);
  const limits = id === 'day' ? dayLimits : swingLimits;
  const journal = {write: () => {}};
  const alertCtx = {stateDir, journal, isDry: true, notify: () => {}};
  const where = {broker: ex, agent, stateDir, otherStateDir: null, logDir};
  const session = await openAccountSession({...where, journal, alertCtx, persist: true});
  const opts = {symbols: [], accountGuard: {reasons: []}, journal, stateDir, logDir, persistHalt: false};
  return buildSnapshot(session, limits, {...opts, killSwitchPath: path.join(tmp(), 'KILL_SWITCH'), deferBars: true});
}

test('the daily order count: the day agent\'s are its buys, less those rejected or cancelled with nothing filled', async () => {
  const at = new Date();
  const count = async (id, change = () => {}) => {
    const prefix = getAgent(id).prefix.slice(0, 3);
    const ex = new Exchange({prices: {SPY: 600, MSFT: 400}});
    ex.trade({tag: `${prefix}-c0-entry-0`, symbol: 'SPY', side: 'buy', qty: 3, price: 600, at: daysAgo(4)});
    const logDir = tmp();
    const journal = new Journal({cycleId: 'c', dir: logDir, echo: false});
    const place = (side, n, over = {}) => {
      const tag = `${prefix}-c${n}-x-0`;
      const o = ex.place({tag, symbol: 'SPY', side, qty: 0.1, limit: 600, at});
      journal.write('order_submitted', {orderId: o.id, clientOrderId: tag, symbol: 'SPY', side});
      return Object.assign(o, over);
    };
    place('buy', 1); // open
    ex.fill(place('buy', 2));
    change(place, journal, ex);
    return (await snapshotOf(ex, id, {logDir})).ordersSubmittedToday;
  };
  const cases = [
    ['nothing more', () => {}, 2, 2],
    ['a sell, filled', (place, j, ex) => ex.fill(place('sell', 3)), 2, 3],
    ['an open sell', place => place('sell', 3), 2, 3],
    ['a rejected buy', place => place('buy', 3, {status: 'rejected'}), 2, 3],
    ['a rejected buy, nothing said of what filled', place => place('buy', 3, {status: 'rejected', filled_qty: null}), 2, 3],
    ['a rejected sell', place => place('sell', 3, {status: 'rejected'}), 2, 3],
    ['a cancelled buy', place => place('buy', 3, {status: 'canceled'}), 2, 3],
    ['a cancelled sell', place => place('sell', 3, {status: 'canceled'}), 2, 3],
    ['a cancel request', (place, j) => j.write('conflict_cancelled', {orderId: 'x', side: 'buy'}), 2, 2],
    ['a buy that Alpaca refused', (place, j) => j.write('order_error', {clientOrderId: 'x', symbol: 'SPY', side: 'buy'}), 2, 2],
    ['a cancelled buy, filled in part', (place, j, ex) => {
      const o = place('buy', 3);
      ex.fill(o, {qty: 0.05});
      o.status = 'canceled';
    }, 3, 3],
    ['a cancelled buy, unknown how much it filled', place => place('buy', 3, {status: 'canceled', filled_qty: null}), 3, 3],
    ['an expired buy', place => place('buy', 3, {status: 'expired'}), 3, 3],
    ['a submitted buy that Alpaca does not list', (place, j) => j.write('order_submitted', {orderId: 'new', side: 'buy'}), 3, 3],
    ['one that does not say what it is', (place, j) => j.write('order_submitted', {orderId: 'new'}), 3, 3],
    ['a submitted sell that Alpaca does not list', (place, j) => j.write('order_submitted', {orderId: 'new', side: 'sell'}), 2, 3],
  ];
  for(const [name, change, onDayCount, onSwingCount] of cases) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual([await count('day', change), await count('swing', change)], [onDayCount, onSwingCount], name);
  }
});

test('the day agent has no weekly cap on buys; swing\'s holds', () => {
  const week = Array.from({length: 40}, (_, i) => `W${String.fromCharCode(65 + (i % 26))}${i < 26 ? 'A' : 'B'}`);
  assert.deepEqual(sides(onDay([buy()], {buySymbolsThisWeek: week})), ['buy']);
  assert.match(why(onSwing([buy()], {buySymbolsThisWeek: week})), /maxNewBuysPerWeek \(10\) reached/);
  assert.match(onDay([buy()], {buySymbolsThisWeek: undefined}).buyHaltReasons.join(), /buy symbols this week unknown/);
});

// ---------------------------------------------------------------- rebuying after a loss

test('after a loss the day agent waits 30 minutes from the fill to buy the symbol again', () => {
  const ago = minutes => ({lossFillTimes: {SPY: new Date(NOW.getTime() - (minutes * MINUTE)).toISOString()}});
  const run = over => onDay([buy()], over);
  assert.deepEqual(sides(run({})), ['buy']);
  for(const minutes of [-1, 0, 5, 29.99]) {
    assert.match(why(run(ago(minutes))), /loss rebuy cooldown until 2026-11-16T/, String(minutes));
  }
  assert.deepEqual(sides(run(ago(30))), ['buy']);
  assert.deepEqual(sides(run(ago(600))), ['buy']);
  assert.deepEqual(sides(run({lossFillTimes: {QQQ: NOW.toISOString()}})), ['buy'], 'another symbol');
  // Swing has none, and needs no such state.
  assert.deepEqual(sides(onSwing([buy()], ago(1))), ['buy']);
  assert.deepEqual(sides(onSwing([buy()], {lossFillTimes: null})), ['buy']);
  // With one, it would be held to it.
  assert.match(why(onSwing([buy()], ago(1), makeLimits({rebuyCooldownMinutes: 30}))), /loss rebuy cooldown/);
});

test('unknown losses stop the day agent\'s buys and not its sells', () => {
  for(const times of [undefined, null, [], 'x']) {
    const res = onDay([buy(), sell()], {lossFillTimes: times});
    assert.deepEqual(sides(res), ['sell'], String(times));
    assert.match(res.buyHaltReasons.join(), /when losses were last taken is unknown/);
  }
  for(const when of [null, 5, 'noon', '', {}]) {
    const res = onDay([buy(), sell()], {lossFillTimes: {SPY: when}});
    assert.deepEqual(sides(res), ['sell'], String(when));
    assert.match(why(res), /loss time of SPY is invalid/);
  }
  // Nor may it buy while swing's kind of cooldown state cannot be read.
  assert.deepEqual(sides(onDay([buy(), sell()], {lossCooldownUntil: null})), ['sell']);
});

test('a loss is a sale under the average cost, as small as it may be; one of unknown cost counts as one', () => {
  const line = (symbol, side, qty, price, minute) => ({
    symbol,
    side,
    qty: String(qty),
    price: String(price),
    transaction_time: `2026-11-16T15:${String(minute).padStart(2, '0')}:00.123456789Z`,
  });
  const times = lines => lossFillTimes(lines);
  const at = minute => `2026-11-16T15:${String(minute).padStart(2, '0')}:00.123456789Z`;
  assert.deepEqual(times([]), {});
  assert.deepEqual(times([line('SPY', 'buy', 1, 600, 1), line('SPY', 'sell', 0.5, 601, 2)]), {}, 'a gain');
  assert.deepEqual(times([line('SPY', 'buy', 1, 600, 1), line('SPY', 'sell', 1, 600, 2)]), {}, 'even');
  assert.deepEqual(times([line('SPY', 'buy', 0.1, 600.1, 1), line('SPY', 'buy', 0.2, 600.1, 2), line('SPY', 'sell', 0.3, 600.1, 3)]), {});
  assert.deepEqual(times([line('SPY', 'buy', 1, 600, 1), line('SPY', 'sell', 0.01, 599.9, 2)]), {SPY: at(2)}, 'a tenth of a cent');
  const halves = [line('SPY', 'sell', 0.5, 595, 5), line('SPY', 'sell', 0.5, 700, 9)];
  const twice = [line('SPY', 'buy', 2, 600, 1), line('SPY', 'sell', 1, 590, 2), ...halves];
  assert.deepEqual(times(twice), {SPY: at(5)}, 'the last loss, not the gain after it');
  assert.deepEqual(times([line('SPY', 'sell', 1, 600, 2)]), {SPY: at(2)}, 'no known cost');
  assert.deepEqual(times([line('SPY', 'buy', 1, 600, 1), line('SPY', 'sell', 2, 700, 2)]), {SPY: at(2)}, 'some of it without a known cost');
  const bought = [line('SPY', 'buy', 1, 600, 1), line('SPY', 'buy', 1, 500, 2)];
  const averaged = [...bought, line('SPY', 'sell', 1, 560, 3), line('SPY', 'sell', 1, 540, 4)];
  assert.deepEqual(times(averaged), {SPY: at(4)});
  const pair = [line('SPY', 'buy', 1, 600, 1), line('QQQ', 'buy', 1, 500, 1)];
  const both = [...pair, line('QQQ', 'sell', 1, 400, 3), line('SPY', 'sell', 1, 590, 4)];
  assert.deepEqual(times(both), {QQQ: at(3), SPY: at(4)});
});

test('the snapshot takes losses from the agent\'s own ledger, by when they filled', async () => {
  const ex = new Exchange({prices: {SPY: 600, MSFT: 400, NVDA: 180}});
  const minutesAgo = n => new Date(Date.now() - (n * MINUTE));
  const round = (prefix, symbol, cost, price, soldMinutesAgo) => {
    ex.trade({tag: `${prefix}-c1-entry-0`, symbol, side: 'buy', qty: 0.1, price: cost, at: daysAgo(1)});
    ex.trade({tag: `${prefix}-c2-stop-0`, symbol, side: 'sell', qty: 0.1, price, at: minutesAgo(soldMinutesAgo)});
  };
  round('day', 'SPY', 600, 590, 12);
  round('day', 'MSFT', 400, 410, 12);
  round('swg', 'NVDA', 180, 100, 5); // swing's loss
  const [spySale] = ex.state.fills.filter(f => f.symbol === 'SPY' && f.side === 'sell');
  const own = await snapshotOf(ex, 'day');
  assert.deepEqual(own.lossFillTimes, {SPY: spySale.transaction_time});
  assert.equal((await snapshotOf(ex, 'swing')).lossFillTimes, null, 'swing has no such cooldown');
  const intents = ['SPY', 'MSFT', 'NVDA'].map(symbol => buy({symbol, qty: 0.15, limit_price: ex.state.prices[symbol]}));
  const gate = (snapshot, now) => {
    const {agentId, lossFillTimes: lossTimes} = snapshot;
    const ready = makeSnapshot({agentId, lossFillTimes: lossTimes, takenAt: now.toISOString(), positions: []});
    const timestamp = now.toISOString();
    const quotes = Object.fromEntries(intents.map(i => [i.symbol, {price: i.limit_price, timestamp}]));
    const clock = {is_open: true, next_close: new Date(now.getTime() + (3 * 3600e3)).toISOString()};
    const {approved} = evaluate({intents}, {...ready, quotes, clock}, dayLimits, {now, agent: day});
    return approved.map(a => a.symbol).sort();
  };
  assert.deepEqual(gate(own, new Date()), ['MSFT', 'NVDA'], 'a gain, and another agent\'s loss');
  assert.deepEqual(gate(own, minutesAgo(-17.5)), ['MSFT', 'NVDA']);
  assert.deepEqual(gate(own, minutesAgo(-18.5)), ['MSFT', 'NVDA', 'SPY'], '30 minutes after it filled');
});

test('a ledger whose losses cannot be worked out leaves them unknown', async () => {
  const ex = new Exchange({prices: {SPY: 600}});
  ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 600, at: daysAgo(1)});
  const agent = day;
  const stateDir = migratedState(ex, 'day');
  const written = [];
  const journal = {write: (event, data) => written.push([event, data])};
  const alertCtx = {stateDir, journal, isDry: true, notify: () => {}};
  const logDir = tmp();
  const where = {broker: ex, agent, stateDir, otherStateDir: null, logDir};
  const session = await openAccountSession({...where, journal, alertCtx, persist: true});
  await session.check();
  const fills = [{symbol: 'SPY', side: 'sell', qty: '1', price: '1', transaction_time: 'noon'}];
  const view = {...session.view, ledgerFills: () => fills};
  const killSwitchPath = path.join(tmp(), 'KILL_SWITCH');
  const opts = {symbols: [], accountGuard: {reasons: []}, journal, stateDir, logDir, killSwitchPath};
  const snapshot = await buildSnapshot({...session, view}, dayLimits, {...opts, persistHalt: false, deferBars: true});
  assert.equal(snapshot.lossFillTimes, null);
  assert.ok(written.some(([event, data]) => event === 'context_error' && data.source === 'losses'));
});

// ---------------------------------------------------------------- same-day sells

test('same-day sells: off for the day agent, also when what was bought today is unknown; swing still blocks them', () => {
  const today = {symbolsBoughtToday: ['MSFT']};
  const unknown = [{symbolsBoughtToday: undefined}, today, {...today, boughtTodayQty: {MSFT: '1'}}];
  for(const over of unknown) {
    assert.deepEqual(sides(onDay([sell()], over)), ['sell'], JSON.stringify(over));
    assert.equal(onSwing([sell()], over).approved.length, 0);
    const exit = {id: 'e', symbol: 'MSFT', action: 'exit', thesis: 't', confidence: 0.9, status: 'active', exitPlan: null};
    const {intents} = planIntents({entries: [exit]}, makeSnapshot(over), dayLimits, {agent: day});
    assert.deepEqual(intents.map(i => i.qty), [1]);
  }
  // A day file with the rule on is held to it.
  assert.equal(onDay([sell()], unknown[2], makeDayLimits({blockSameDaySells: true})).approved.length, 0);
});

// ---------------------------------------------------------------- sizes

test('day buys are at most $100, scaled by confidence, from $20', () => {
  const xom = (usd, confidence) => buy({symbol: 'XOM', limit_price: 110, qty: Math.floor((usd / 110) * 1e4) / 1e4, confidence});
  const at = (usd, confidence) => onDay([xom(usd, confidence)]);
  assert.deepEqual(sides(at(100, 0.9)), ['buy']);
  assert.match(why(at(101, 0.9)), /maxNotionalPerOrderUsd 100/);
  assert.deepEqual(sides(at(25, 0.6)), ['buy']);
  assert.match(why(at(26, 0.6)), /position would be/);
  assert.match(why(at(25, 0.59)), /below minConfidenceForBuy 0.6/);
  assert.match(why(at(19, 0.9)), /below minOrderNotionalUsd 20/);
  const old = makeSnapshot().quotes.XOM;
  const stale = {...makeSnapshot().quotes, XOM: {...old, timestamp: later(-5.02)}};
  assert.match(why(onDay([buy({symbol: 'XOM', limit_price: 110, qty: 0.5})], {quotes: stale})), /reference price is stale/);
});

// ---------------------------------------------------------------- the commands

test('limits use is refused for the day agent, which has no presets', async () => {
  const limitsPath = limitsFile(dayFile());
  const before = fs.readFileSync(limitsPath);
  const args = {presetName: 'standard', isTTY: true, confirm: async () => 'standard', agent: day, limitsPath};
  await assert.rejects(applyPreset(args), (err) => {
    assert.ok(err instanceof LimitsError);
    assert.match(err.message, /the day agent has no presets/);
    return err.message.includes(limitsPath);
  });
  assert.deepEqual(fs.readFileSync(limitsPath), before);
  // Nor can a preset give swing what only a sandbox-only agent may have.
  for(const over of BELOW_FLOORS) {
    const presetsDir = tmp();
    fs.writeFileSync(path.join(presetsDir, 'loose.json'), JSON.stringify({...preset('standard'), ...over}));
    const own = limitsFile(preset('standard'));
    const loose = {presetName: 'loose', isTTY: true, confirm: async () => 'loose', limitsPath: own, presetsDir};
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(applyPreset(loose), /sandbox-only/);
    assert.deepEqual(readJson(own), preset('standard'));
  }
});

test('cli: limits show prints an agent\'s checked limits and changes nothing; limits use refuses the day agent', () => {
  const files = [swing.limitsPath, day.limitsPath];
  const before = files.map(f => fs.readFileSync(f));
  const logs = path.join(ROOT, 'agents', 'day', 'logs');
  const opts = {encoding: 'utf8', timeout: 30000, input: '', env: {PATH: process.env.PATH, HOME: tmp()}};
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), 'limits', ...args], opts);
  for(const [args, agent] of [[['show'], swing], [['show', '--agent', 'swing'], swing], [['show', '--agent', 'day'], day]]) {
    const r = cli(...args);
    assert.equal(r.status, 0, r.stderr);
    const shown = JSON.parse(r.stdout);
    const loaded = loadLimits({agent});
    assert.deepEqual([shown.agent, shown.path, shown.sha256], [agent.id, agent.limitsPath, loaded.sha256]);
    assert.deepEqual(shown.limits, JSON.parse(JSON.stringify(loaded.limits)));
  }
  const r = cli('use', 'standard', '--agent', 'day');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the day agent has no presets/);
  for(const args of [['show', 'standard'], ['show', 'day'], [], ['use'], ['list']]) {
    assert.match(cli(...args).stderr, /usage: limits use <preset> \| limits show/, args.join(' '));
  }
  assert.deepEqual(files.map(f => fs.readFileSync(f)), before);
  assert.equal(fs.existsSync(logs), false);
});

// ---------------------------------------------------------------- swing as before

test('swing decides as it did: the same reasons and orders in every case the new keys touch', () => {
  const bought = {symbolsBoughtToday: ['MSFT'], boughtTodayQty: {MSFT: '1'}};
  const cooling = {lossCooldownUntil: {SPY: '2026-12-17'}};
  const until = {lossCooldownUntil: {SPY: '2026-11-16'}};
  const cases = [
    [[buy()], {}, 'buy', ''],
    [[sell()], {}, 'sell', ''],
    [[sell({limit_price: 415.8})], {}, 'sell', ''],
    [[sell({limit_price: 415.79})], {}, '', 'sell limit 415.79 more than 1% below reference 420'],
    [[buy({limit_price: 606.01})], {}, '', 'buy limit 606.01 more than 1% above reference 600'],
    [[buy(), sell()], closesIn(14), '', 'batch halted; within 15 minutes of market close | batch halted; within 15 minutes of market close'],
    [[sell()], bought, '', 'shares bought today cannot be sold today (day-trade / PDT avoidance)'],
    [[sell()], {symbolsBoughtToday: null}, '', 'bought-today state unknown'],
    [[buy()], cooling, '', 'loss rebuy cooldown until 2026-12-17'],
    [[buy()], until, 'buy', ''],
    [[buy()], {lossFillTimes: {SPY: NOW.toISOString()}}, 'buy', ''],
    [[buy()], {ordersSubmittedToday: 6}, '', 'maxOrdersPerDay (6) reached'],
    [[sell(), buy()], {ordersSubmittedToday: 5}, 'sell', 'maxOrdersPerDay (6) reached'],
    [[buy()], {buySymbolsThisWeek: 'ABCDEFGHIJ'.split('')}, '', 'maxNewBuysPerWeek (10) reached'],
  ];
  for(const [intents, over, approved, reasons] of cases) {
    const res = onSwing(intents, over);
    assert.deepEqual([sides(res).join(), why(res)], [approved, reasons], JSON.stringify(over));
  }
});

// ---------------------------------------------------------------- whose limits, whose snapshot (fix round 1, I1)

test('I1: limits are only good for the agent they were validated for, in the gate, the executor and everything else', async () => {
  const session = agent => ({agent});
  const snapshotFor = agent => makeSnapshot({agentId: agent && agent.id});
  const uses = {
    gate: (agent, limits) => evaluate({intents: []}, snapshotFor(agent), limits, {now: NOW, agent}),
    executor: (agent, limits) => planIntents({entries: []}, snapshotFor(agent), limits, {agent}),
    sleeve: (agent, limits) => sleeveContext(snapshotFor(agent), limits, agent),
    snapshot: (agent, limits) => buildSnapshot(session(agent), limits, {symbols: []}),
    check: (agent, limits) => assertLimitsOf(agent, limits),
  };
  const tight = makeDayLimits({lossRebuyCooldownDays: 31, blockSameDaySells: true, maxNewBuysPerWeek: 10});
  const wrong = [
    [day, swingLimits, /are the swing agent's/],
    [swing, dayLimits, /sandbox-only|are the day agent's/],
    [swing, tight, /are the day agent's/],
    [day, Object.freeze({...dayLimits}), /not from validateLimits/],
    [swing, Object.freeze({...swingLimits}), /not from validateLimits/],
  ];
  for(const [name, use] of Object.entries(uses)) {
    for(const [agent, limits, message] of wrong) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(async () => use(agent, limits), message, `${name} ${agent.id}`);
    }
    for(const agent of [{...day}, 'day', null]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(async () => use(agent, dayLimits), /known agent profile/, name);
    }
  }
  for(const name of ['gate', 'executor', 'sleeve', 'check']) {
    assert.doesNotThrow(() => uses[name](day, dayLimits), name);
    assert.doesNotThrow(() => uses[name](swing, swingLimits), name);
  }
  // The reviewer's probe: $300 of a symbol just sold at a loss, on swing's limits.
  const over = {agentId: 'day', lossFillTimes: {SPY: NOW.toISOString()}};
  const probe = () => evaluate({intents: [buy({qty: 0.5})]}, makeSnapshot(over), swingLimits, {now: NOW, agent: day});
  assert.throws(probe, /swing agent's/);
});

test('I1: the gate takes only the agent\'s own snapshot, or it stops everything', () => {
  for(const agentId of ['swing', 'DAY', undefined, null, day]) {
    const res = onDay([buy({qty: 0.1}), sell()], {agentId});
    assert.deepEqual([sides(res), res.haltReasons], [[], ['the snapshot is not the day agent\'s']], String(agentId));
  }
  const res = onSwing([buy(), sell()], {agentId: 'day'});
  assert.deepEqual([sides(res), res.haltReasons], [[], ['the snapshot is not the swing agent\'s']]);
});

test('I1: a run, a report, the books and the server refuse another agent\'s limits', async () => {
  const limits = {limits: dayLimits, sha256: 'x'};
  const m = h.setup({limits});
  h.writePlan(m.dirs, []);
  assert.equal((await runMonitor(m)).halted, 'limits or sources unreadable');
  assert.match(h.events(m.dirs, 'abort')[0].error, /day agent's|sandbox-only/);
  assert.equal((await runWeeklyReview(h.setup({limits}))).halted, 'limits or sources unreadable');
  await assert.rejects(runReport(h.setup({limits})), /day agent's|sandbox-only/);
  assert.throws(() => createApp({token: 'x', logDir: tmp(), limits: dayLimits, journal: {write: () => {}}}), /day agent's|sandbox-only/);

  const ex = new Exchange({prices: {SPY: 600}});
  ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 1, price: 600, at: daysAgo(1)});
  const stateDir = migratedState(ex, 'day');
  const ledger = path.join(stateDir, 'ledger.jsonl');
  const before = fs.readFileSync(ledger, 'utf8');
  const deps = {
    broker: ex,
    dirs: {stateDir, otherStateDir: null, logDir: tmp(), reportDir: tmp()},
    print: () => {},
    confirm: async text => /Type "([^"]+)"/.exec(text)[1],
    notify: () => ({sent: true}),
    lock: {waitMs: 0},
  };
  const args = ['adjust', '--symbol', 'SPY', '--side', 'sell', '--qty', '1', '--price', '590', '--reason', 'r'];
  const adjust = (own) => {
    const loadOwn = () => ({limits: own});
    return runLedger({agent: day, args, isTTY: true, deps: {...deps, loadLimits: loadOwn}});
  };
  await assert.rejects(adjust(swingLimits), /swing agent's/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), before, 'nothing is appended');
  assert.equal(await adjust(dayLimits), 0);

  const view = createAgentView({broker: ex, agent: day, stateDir});
  await view.sync({persist: true});
  const books = {broker: view, journal: {write: () => {}}, stateDir, notify: () => {}};
  const reconcile = own => reconcileFillsAndLedger({...books, limits: own});
  await assert.rejects(reconcile(swingLimits), /swing agent's/);
  await reconcile(dayLimits);
});

// ---------------------------------------------------------------- the close, at submission (I2)

/**
 * @description submitApproved over a fake clock.
 * @param {Object} o {orders (their sides), minutes (left when the snapshot was taken), takes (minutes each submit takes), agent limits,
 *   clock (overrides), closing, skew (Alpaca's clock, minutes ahead), snap (snapshot overrides)}.
 * @returns {Promise<Object>} {sent, events, notes, notSent}
 */
async function submitNear({orders, minutes, takes = 0, limits = dayLimits, clock = {}, closing, skew = 0, snap = {}}) {
  let at = NOW.getTime();
  const out = {sent: [], events: [], notes: [], notSent: []};
  const approved = orders.map((side, i) => ({symbol: `S${i}`, side, kind: side === 'sell' ? 'stop' : 'entry', clientOrderId: `c${i}`}));
  const snapshot = {
    takenAt: NOW.toISOString(),
    clock: {is_open: true, next_close: later(minutes), timestamp: later(skew), ...clock},
    ...snap,
  };
  await submitApproved({
    approved,
    broker: {
      submitOrder: async (a) => {
        at += takes * MINUTE;
        out.sent.push(a.symbol);
        return {id: a.symbol};
      },
    },
    journal: {write: (event, data) => out.events.push({event, ...data})},
    cycleStartedAt: NOW.getTime(),
    now: () => at,
    killSwitchPath: path.join(tmp(), 'KS'),
    notify: (message, opts, meta) => out.notes.push({message, ...opts, ...meta}),
    onNotSent: a => out.notSent.push(a.symbol),
    closing: closing === undefined ? {snapshot, limits} : closing,
  });
  return out;
}

test('I2: nothing is submitted in an agent\'s last minutes, however long the orders before it took', async () => {
  const day3 = await submitNear({orders: ['sell', 'sell', 'sell'], minutes: 2.5, takes: 1});
  assert.deepEqual([day3.sent, day3.notSent], [['S0', 'S1'], ['S2']], '0.5 minutes left');
  assert.deepEqual(day3.events.filter(e => e.event === 'order_not_sent_near_close').map(e => [e.symbol, e.side, e.kind]), [['S2', 'sell', 'stop']]);
  assert.equal(day3.notes.length, 1);
  assert.match(day3.notes[0].message, /stop sell of S2 not sent: within 1 minutes of market close/);
  assert.deepEqual([day3.notes[0].priority, day3.notes[0].durable], ['high', true]);
  // Buys end sooner; the sells after them still go.
  const mixed = await submitNear({orders: ['buy', 'buy', 'sell', 'buy'], minutes: 60.5, takes: 1});
  assert.deepEqual([mixed.sent, mixed.notSent], [['S0', 'S2'], ['S1', 'S3']]);
  assert.equal(mixed.notes.length, 1, 'one alert for the buys');
  assert.match(mixed.notes[0].message, /S1, S3 .*not sent: within 60 minutes of market close/);
  const swing15 = await submitNear({orders: ['sell', 'buy'], minutes: 15.5, takes: 1, limits: swingLimits});
  assert.deepEqual(swing15.sent, ['S0']);
  assert.deepEqual((await submitNear({orders: ['sell', 'buy'], minutes: 15, limits: swingLimits})).sent, ['S0', 'S1']);
  // After the close: nothing.
  assert.deepEqual((await submitNear({orders: ['sell', 'buy'], minutes: 1, takes: 1})).sent, ['S0']);
  for(const minutes of [0, -1, -500]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual((await submitNear({orders: ['sell', 'buy'], minutes})).sent, [], String(minutes));
  }
});

test('I2: the time is Alpaca\'s clock plus what has passed, or this Mac\'s if that is later; unknown sends nothing', async () => {
  const one = over => submitNear({orders: ['sell'], minutes: 3, ...over}).then(r => r.sent.length);
  assert.equal(await one({}), 1);
  assert.equal(await one({skew: 2.5}), 0, 'Alpaca is ahead: half a minute left');
  assert.equal(await one({skew: -2.5}), 1, 'Alpaca is behind: this Mac\'s');
  assert.equal(await one({minutes: 0.5, skew: -10}), 0);
  assert.equal(await one({clock: {timestamp: undefined}}), 1, 'no timestamp: this Mac\'s');
  assert.equal(await one({minutes: 0.5, clock: {timestamp: undefined}}), 0);
  const limits = dayLimits;
  const unknown = [
    ...[{next_close: undefined}, {next_close: 'x'}, {is_open: false}, {is_open: undefined}].map(clock => ({clock})),
    ...[null, {}, {snapshot: {}, limits}, {snapshot: {clock: null}, limits}].map(closing => ({closing})),
  ];
  for(const over of unknown) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await one(over), 0, JSON.stringify(over));
  }
  // Alpaca's is moved on by what has passed since the snapshot began.
  const slow = await submitNear({orders: ['sell', 'sell'], minutes: 5, takes: 2, skew: 2.5});
  assert.deepEqual(slow.sent, ['S0'], 'Alpaca: 2.5 minutes left, then 0.5');
});

test('I2: what has passed counts from when the clock\'s answer arrived, so a slow read of it counts once', async () => {
  const one = over => submitNear({orders: ['sell'], ...over}).then(r => r.sent.length);
  // The snapshot began 2 minutes before the answer came; Alpaca's timestamp already has them.
  const slow = {takenAt: later(-2), clockReadAt: later(0)};
  assert.equal(await one({minutes: 2, snap: {...slow, clockReadAt: undefined}}), 0, 'no arrival time: from when the snapshot began');
  assert.equal(await one({minutes: 2, snap: {...slow, clockReadAt: 'x'}}), 0, 'unreadable: the same');
  assert.equal(await one({minutes: 2, snap: slow}), 1);
  // Still the later of Alpaca's and this Mac's.
  assert.equal(await one({minutes: 2, skew: 1.5, snap: slow}), 0);
  assert.equal(await one({minutes: 0.5, skew: -5, snap: slow}), 0);
  const two = await submitNear({orders: ['sell', 'sell'], minutes: 4, skew: 1, takes: 2.5, snap: slow});
  assert.deepEqual(two.sent, ['S0'], 'time after the arrival counts');
});

test('I2: the snapshot says when the clock\'s answer arrived', async () => {
  const ex = new Exchange({prices: {SPY: 600}});
  const read = ex.getClock.bind(ex);
  let answered = null;
  ex.getClock = async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 60);
    });
    answered = Date.now();
    return read();
  };
  const snap = await snapshotOf(ex, 'swing');
  assert.ok(Date.parse(snap.clockReadAt) >= answered, `${snap.clockReadAt} vs ${answered}`);
  assert.ok(Date.parse(snap.takenAt) < answered);
});

test('I2: the sell window is never under a minute, so a sell sent in it arrives before the close', () => {
  for(const [agent, raw] of [[swing, preset('standard')], [day, dayFile()]]) {
    for(const v of [0, 0.5, 0.99]) {
      assert.throws(() => validateLimits({...raw, noSellsMinutesBeforeClose: v}, {agent}), /noSellsMinutesBeforeClose/);
    }
    assert.equal(validateLimits({...raw, noSellsMinutesBeforeClose: 1}, {agent}).noSellsMinutesBeforeClose, 1);
  }
});

test('I2: no buy is cancelled for a sell that is too late to go', async (t) => {
  const run = async (minutes, dryRun = false) => {
    t.mock.timers.reset();
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    const ex = new Exchange({prices: {SPY: 560, MSFT: 400}});
    ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
    const s = swingOn(ex);
    s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
    ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
    h.writePlan(s.dirs, [h.hold('SPY', 570, 700)]);
    ex.state.clock = {is_open: true, next_close: new Date(Date.now() + ((minutes + 1) * MINUTE)).toISOString()};
    // A minute passes between the gate's approval and the submit.
    const log = t.mock.method(console, 'log', (text) => {
      if(/"gate_approved"/.test(text)) {
        t.mock.timers.setTime(Date.now() + MINUTE);
      }
    });
    await runMonitorOn({...s, dryRun});
    log.mock.restore();
    return {ex, s};
  };
  const late = await run(14.5);
  assert.deepEqual([late.ex.sent, late.ex.cancelled], [[], []]);
  assert.equal(h.events(late.s.dirs, 'order_not_sent_near_close').length, 1);
  const told = late.s.notes.filter(n => /stop sell of SPY not sent: within 15 minutes/.test(n.message));
  assert.equal(told.length, 1, JSON.stringify(late.s.notes));
  const dry = await run(14.5, true);
  assert.equal(h.events(dry.s.dirs, 'order_not_sent_near_close').length, 1);
  assert.deepEqual(dry.s.notes, [], 'a dry run alerts nobody');
  const fine = await run(30);
  assert.deepEqual([fine.ex.sent.length, fine.ex.cancelled.length], [1, 1]);
});

// ---------------------------------------------------------------- open positions (I3)

test('I3: open buys of symbols that are not held count as positions, for both agents; those of held ones do not', () => {
  const open = (symbol, side = 'buy') => ({symbol, side, qty: '0.1', filled_qty: '0', limit_price: '10'});
  const four = {maxOpenPositions: 4};
  for(const [run, limits] of [[onDay, makeDayLimits(four)], [onSwing, makeLimits(four)]]) {
    const at = (openOrders, intents = [buy({qty: 0.1})]) => run(intents, {openOrders}, limits); // MSFT and AAPL are held
    assert.deepEqual(sides(at([open('XOM')])), ['buy']);
    assert.match(why(at([open('XOM'), open('JPM')])), /maxOpenPositions \(4\) reached/);
    assert.deepEqual(sides(at([open('XOM'), open('XOM')])), ['buy'], 'a symbol once');
    assert.deepEqual(sides(at([open('XOM'), open('MSFT')])), ['buy'], 'held already');
    assert.deepEqual(sides(at([open('XOM'), open('MSFT', 'sell')])), ['buy'], 'a sell opens nothing');
    assert.match(why(at([open('XOM'), open('JPM', undefined)])), /maxOpenPositions/, 'a side unknown counts as a buy');
    const two = [buy({qty: 0.1}), buy({symbol: 'QQQ', limit_price: 520, qty: 0.1})];
    assert.deepEqual(sides(at([open('XOM')], two)), ['buy'], 'with those of the batch');
  }
  // The reviewer's case: 24 holdings and 10 resting entries.
  const row = i => ({qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '1', symbol: `H${String.fromCharCode(65 + i)}`});
  const positions = Array.from({length: 24}, (_, i) => row(i));
  const resting = Array.from({length: 10}, (_, i) => open(`E${String.fromCharCode(65 + i)}`));
  assert.match(why(onDay([buy({qty: 0.05})], {positions, openOrders: resting})), /maxOpenPositions \(25\) reached/);
  assert.deepEqual(sides(onDay([buy({qty: 0.05})], {positions})), ['buy']);
});

// ---------------------------------------------------------------- quote age, asset data, floors, costs

test('sells have a quote age limit of their own: 15 minutes for both agents; buys keep theirs', () => {
  for(const name of PRESETS) {
    assert.deepEqual([preset(name).maxSellQuoteAgeSeconds, preset(name).maxQuoteAgeSeconds], [900, 900]);
  }
  assert.deepEqual([dayFile().maxSellQuoteAgeSeconds, dayFile().maxQuoteAgeSeconds], [900, 300]);
  const aged = (seconds) => {
    const timestamp = later(-seconds / 60);
    const rows = Object.entries(makeSnapshot().quotes).map(([s, q]) => [s, {...q, timestamp}]);
    return {quotes: Object.fromEntries(rows)};
  };
  for(const [run, seconds, expected] of [
    [onDay, 300, 'buy,sell'], [onDay, 301, 'sell'], [onDay, 900, 'sell'], [onDay, 901, ''],
    [onSwing, 900, 'buy,sell'], [onSwing, 901, ''],
  ]) {
    const res = run([buy({qty: 0.15}), sell()], aged(seconds));
    assert.equal(sides(res).sort().join(), expected, `${seconds} ${why(res)}`);
  }
  for(const [agent, raw] of [[swing, preset('standard')], [day, dayFile()]]) {
    for(const v of [0, -1, 3601, '900', null]) {
      assert.throws(() => validateLimits({...raw, maxSellQuoteAgeSeconds: v}, {agent}), /maxSellQuoteAgeSeconds/);
    }
    const missing = {...raw};
    delete missing.maxSellQuoteAgeSeconds;
    assert.throws(() => validateLimits(missing, {agent}), /missing key "maxSellQuoteAgeSeconds"/);
  }
});

test('a sell is refused for its asset only when Alpaca says it is not tradable; a buy needs it to say that it is', () => {
  const base = makeSnapshot().assets;
  for(const asset of [undefined, null, {}, {class: 'us_equity'}, {tradable: null}, {tradable: 'x'}, {tradable: true}]) {
    const assets = {...base, MSFT: asset, SPY: asset};
    for(const run of [onDay, onSwing]) {
      const res = run([sell(), buy({qty: 0.15})], {assets});
      assert.deepEqual(sides(res), ['sell'], JSON.stringify(asset));
    }
  }
  const halted = {...base, MSFT: {...base.MSFT, tradable: false}};
  assert.match(why(onSwing([sell()], {assets: halted})), /asset is not tradable/);
});

test('the fractional older remainder of a whole position is sold also when it is not known whether the asset is fractionable', () => {
  const partly = {symbolsBoughtToday: ['MSFT'], boughtTodayQty: {MSFT: '0.5'}};
  const base = makeSnapshot().assets;
  const at = (asset, qty, over = partly, limits = swingLimits) =>
    onSwing([sell({qty})], {...over, assets: {...base, MSFT: asset}}, limits);
  for(const asset of [undefined, {}, {tradable: true}, {tradable: true, fractionable: 'x'}]) {
    assert.deepEqual(sides(at(asset, 0.5)), ['sell'], JSON.stringify(asset));
    assert.match(why(at(asset, 0.25)), /whole shares only/, 'only the whole remainder');
    assert.match(why(at(asset, 0.6)), /held since before today/);
    assert.match(why(at(asset, 0.5, {})), /whole shares only/, 'nothing was bought today: there is no remainder');
  }
  assert.match(why(at({tradable: true, fractionable: false}, 0.5)), /whole shares only/, 'known not to be');
  assert.match(why(at({}, 0.5, partly, makeLimits({allowFractional: false}))), /whole shares only/);
});

test('a sell that went out without all the asset data is journaled', async () => {
  const run = async (asset) => {
    const broker = new h.LiveBroker({positions: [h.position('MSFT', 1, 400, 360)], prices: {MSFT: 360}});
    broker.getAsset = async () => asset;
    const s = h.setup({broker});
    s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
    h.writePlan(s.dirs, [h.hold('MSFT', 370, 500)]);
    await runMonitor(s);
    assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
    return h.events(s.dirs, 'sell_without_asset_data').length;
  };
  assert.equal(await run({class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ', fractionable: true, name: 'M'}), 0);
  assert.equal(await run({class: 'us_equity', status: 'active'}), 1);
});

test('swing\'s floors hold against values that are missing or of another type, not only low ones', () => {
  const sound = {lossRebuyCooldownDays: 31, blockSameDaySells: true, maxNewBuysPerWeek: 10};
  assert.deepEqual(sandboxOnlyReasons(swing, sound), []);
  for(const [key, values] of Object.entries({
    lossRebuyCooldownDays: [30.9, undefined, null, NaN, '31', true],
    blockSameDaySells: [false, undefined, null, 'true', 1],
    maxNewBuysPerWeek: [null, undefined, '10', false],
  })) {
    for(const v of values) {
      const reasons = sandboxOnlyReasons(swing, {...sound, [key]: v});
      assert.equal(reasons.length, 1, `${key} ${String(v)}`);
      assert.match(reasons[0], new RegExp(`"${key}".*sandbox-only`));
      assert.deepEqual(sandboxOnlyReasons(day, {...sound, [key]: v}), []);
    }
  }
});

test('shares that cost nothing have no known cost: selling them counts as a loss until they are all gone', () => {
  const line = (side, qty, price, minute) => ({symbol: 'SPY', side, qty, price, transaction_time: `2026-11-16T15:0${minute}:00Z`});
  const at = minute => ({SPY: `2026-11-16T15:0${minute}:00Z`});
  for(const price of ['0', null, 'x', '-1']) {
    assert.deepEqual(lossFillTimes([line('buy', '1', price, 1), line('sell', '1', '600', 2)]), at(2), String(price));
    const mixed = [line('buy', '1', '100', 0), line('buy', '1', price, 1), line('sell', '2', '60', 2)];
    assert.deepEqual(lossFillTimes(mixed), at(2), 'the probe');
    assert.deepEqual(lossFillTimes([...mixed.slice(0, 2), line('sell', '1', '500', 2)]), at(2), 'part of them');
  }
  const gone = [line('buy', '1', '0', 1), line('sell', '1', '600', 2), line('buy', '1', '500', 3), line('sell', '1', '600', 4)];
  assert.deepEqual(lossFillTimes(gone), at(2), 'a later round trip at a known cost is judged by that');
});
