/*
 * Shared account, review round 3: adjustments bought today, what counts as a holiday, remainders too small for Alpaca, and why
 * own buys are cancelled. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {sellableToday} = require('../src/same-day');
const {isHoliday, sessionEnded} = require('../src/sleeve-close');
const {planIntents} = require('../src/executor');
const {evaluate} = require('../src/risk-gate');
const {appendLines} = require('../src/lots');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {sendNotification, resetFlagSupport} = require('../src/notify');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');
const {hold, writePlan} = require('./account-run-helpers');
const {Exchange, swingOn, tmp, daysAgo} = require('./exchange');

const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => e.event === name);
const rejections = s => events(s, 'gate_rejected').filter(e => e.intent.symbol === 'SPY').map(e => e.reasons);
const SAME_DAY = 'shares bought today cannot be sold today (day-trade / PDT avoidance)';

/**
 * @description A swing monitor on an exchange: SPY's stop is 570, its price 560.
 * @param {Exchange} ex Exchange.
 * @param {Object} [over] Dependency overrides.
 * @returns {Object} setup
 */
function monitorOn(ex, over = {}) {
  const s = swingOn(ex, {now: () => new Date('2026-12-01T22:00:00Z'), ...over});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, [hold('SPY', 570, 700)]);
  return s;
}

const spyAt = (price = 560) => new Exchange({prices: {SPY: price, MSFT: 400, NVDA: 180}});

// ---------------------------------------------------------------- R1

test('R1: the same-day rule counts a symbol that only boughtTodayQty has', () => {
  const pos = {symbol: 'MSFT', qty: '0.6', qty_available: '0.6'};
  const at = (symbolsBoughtToday, boughtTodayQty) => sellableToday(pos, {symbolsBoughtToday, boughtTodayQty});
  assert.equal(at([], {MSFT: '0.1'}), 0.5);
  assert.equal(at(undefined, {MSFT: '0.1'}), 0.5);
  assert.equal(at([], {MSFT: '0.6'}), 0);
  assert.equal(at([], {MSFT: 'x'}), 0, 'unknown how much');
  assert.equal(at([], {AAPL: '0.1'}), null);
  assert.equal(at([], null), null);
  assert.equal(at([], undefined), null);
  const held = [{...pos, side: 'long', asset_class: 'us_equity', market_value: '420'}];
  const intent = {symbol: 'MSFT', side: 'sell', qty: 0.6, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  const gate = qty => evaluate(
    {intents: [{...intent, qty}]},
    makeSnapshot({positions: held, boughtTodayQty: {MSFT: '0.1'}}),
    makeLimits(),
    {now: NOW},
  );
  assert.match(gate(0.6).rejected[0].reasons[0], /exceeds the 0\.5 held since before today/);
  assert.equal(gate(0.5).approved.length, 1);
});

test('R1: shares an adjustment added today wait for tomorrow, like bought ones', async () => {
  const ex = spyAt();
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
  const s = monitorOn(ex);
  ex.extra.SPY = 0.2;
  appendLines(s.dirs.stateDir, [{
    v: 1,
    type: 'adjustment',
    id: 'a1',
    agent: 'swing',
    symbol: 'SPY',
    side: 'buy',
    qty: '0.2',
    price: '565',
    time: new Date().toISOString(),
    reason: 'test',
  }]);
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => [o[1], o[3]]), [['sell', 0.5]]);
});

// ---------------------------------------------------------------- R2

test('R2: a holiday needs a calendar without the day and no SPY bar of that day; rows without a date are unreadable', () => {
  const day = '2026-11-27';
  // As Alpaca really returns it.
  const row = {
    date: day,
    open: '09:30',
    close: '13:00',
    session_open: '0400',
    session_close: '2000',
    settlement_date: '2026-11-30',
  };
  const closed = {
    is_open: false,
    timestamp: `${day}T21:30:00Z`,
    next_open: '2026-11-30T14:30:00Z',
    next_close: '2026-11-30T21:00:00Z',
  };
  const bar = d => ({dailyBar: {t: `${d}T05:00:00Z`}});
  const other = {...row, date: '2026-11-25'};
  const cases = [
    // calendar, spy, clock, holiday, session ended
    [[row], bar(day), closed, false, true],
    [[row], {}, closed, false, true],
    [[], bar('2026-11-25'), closed, true, false],
    [[], {}, closed, true, false],
    [[other], bar('2026-11-25'), null, true, false],
    [[], bar(day), closed, false, true], // the bar says otherwise
    [[], bar(day), null, false, false],
    [[{open: '09:30'}], bar('2026-11-25'), closed, true, false], // unreadable: the bar and the clock decide
    [[{open: '09:30'}], bar('2026-11-25'), null, false, false],
    [[{open: '09:30'}], {}, closed, false, false],
    [[{...row, date: 20261127}], {}, closed, false, false],
    [[{...row, date: '2026-13-45'}], {}, closed, false, false],
    [[{...row, date: '11/27/2026'}], {}, closed, false, false],
    [[null], {}, closed, false, false],
    [[other, {open: '09:30'}], {}, closed, false, false],
    [[row, {open: '09:30'}], {}, closed, false, true], // the day itself is there
    [null, bar('2026-11-25'), closed, true, false],
    [null, bar('2026-11-25'), null, false, false],
    [null, {}, closed, false, false],
  ];
  for(const [calendar, spy, clock, holiday, ended] of cases) {
    const market = {calendar, spy, clock};
    assert.equal(isHoliday(market, day), holiday, `holiday ${JSON.stringify(market)}`);
    assert.equal(sessionEnded(market, day), ended, `ended ${JSON.stringify(market)}`);
  }
});

// ---------------------------------------------------------------- R3

test('R3: an older remainder worth less than $1 counts as nothing older, at the order\'s own limit price', () => {
  const pos = qty => ({symbol: 'MSFT', qty, qty_available: qty});
  const snap = {symbolsBoughtToday: ['MSFT'], boughtTodayQty: {MSFT: '0.1'}};
  assert.equal(sellableToday(pos('0.102'), snap, 499), 0);
  assert.equal(sellableToday(pos('0.102'), snap, 500), 0.002);
  assert.equal(sellableToday(pos('0.102'), snap), 0.002, 'no price: quantity only');
  assert.equal(sellableToday(pos('0.102'), snap, NaN), 0.002);
  const intent = {symbol: 'MSFT', side: 'sell', qty: 0.002, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  const held = [{...pos('0.102'), side: 'long', asset_class: 'us_equity', market_value: '43'}];
  const snapshot = makeSnapshot({positions: held, ...snap});
  const gate = qty => evaluate({intents: [{...intent, qty}]}, snapshot, makeLimits(), {now: NOW});
  assert.deepEqual(gate(0.002).rejected.map(r => r.reasons), [[SAME_DAY]]);
  assert.deepEqual(gate(0.102).rejected.map(r => r.reasons), [[SAME_DAY]]);
  const quotes = {MSFT: {price: 420, timestamp: NOW.toISOString()}};
  for(const entry of [hold('MSFT', 430, 900), hold('MSFT', 100, 400), {...hold('MSFT', 1, 900), action: 'exit'}]) {
    const {events: list} = planIntents({entries: [entry]}, {...snapshot, quotes}, makeLimits());
    const small = list.filter(e => e.type === 'older_remainder_too_small');
    assert.deepEqual(small.map(e => e.symbol), ['MSFT'], entry.action);
    assert.equal(small[0].detail.qty, 0.002);
  }
  // A whole position worth less than $1 was not bought today: the rule does not apply.
  const dust = [{...pos('0.002'), side: 'long', asset_class: 'us_equity', market_value: '0.8'}];
  const plan = {entries: [hold('MSFT', 430, 900)]};
  const none = planIntents(plan, makeSnapshot({positions: dust, quotes}), makeLimits());
  assert.deepEqual(none.events.map(e => e.type), ['stop_hit']);
  assert.equal(none.intents[0].qty, 0.002);
  // Nothing older at all is the ordinary refusal.
  const today = [{...held[0], qty: '0.1', qty_available: '0.1'}];
  const all = planIntents(plan, makeSnapshot({positions: today, ...snap, quotes}), makeLimits());
  assert.deepEqual(all.events.map(e => e.type), ['stop_hit']);
});

test('R3: the remainder is not sent, is journaled once a day, and the own buy is still cancelled', async () => {
  const ex = spyAt();
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.001, price: 600, at: daysAgo(4)});
  const s = monitorOn(ex);
  ex.fill(ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565}), {qty: 0.1});
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.deepEqual(ex.sent, []);
  const small = events(s, 'plan_event').filter(e => e.type === 'older_remainder_too_small');
  assert.deepEqual(small.map(e => [e.symbol, e.detail.qty]), [['SPY', 0.001]]);
  assert.deepEqual(ex.cancelled.map(c => c.clientOrderId), ['swg-c9-add-0']);
  assert.deepEqual(rejections(s)[0], [SAME_DAY]);
});

// ---------------------------------------------------------------- R4

test('R4: an exit refused as same-day and for another reason as well does not cancel the own buy', async () => {
  const ex = spyAt();
  const s = monitorOn(ex);
  ex.fill(ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565}), {qty: 0.1});
  ex.extra.SPY = -0.05; // short: shares are gone
  await runMonitor(s);
  const [reasons] = rejections(s);
  assert.ok(reasons.includes(SAME_DAY), JSON.stringify(reasons));
  assert.ok(reasons.length > 1, JSON.stringify(reasons));
  assert.deepEqual(ex.cancelled, []);
  ex.extra.SPY = 0;
  await runMonitor(s);
  assert.equal(ex.cancelled.length, 1, 'refused for that reason alone');
});

// ---------------------------------------------------------------- notify

test('a --help probe that times out or fails is not remembered: the flags stay on, and it is probed again', () => {
  for(const [name, first] of [['hangs', 'exec sleep 20'], ['fails', 'exit 3']]) {
    resetFlagSupport();
    const dir = tmp();
    const bin = path.join(dir, 'notify');
    const log = path.join(dir, 'args.txt');
    const flag = path.join(dir, 'probed');
    const help = `[ -e '${flag}' ] || { : > '${flag}'; ${first}; }; echo old; exit 0`;
    fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = --help ] && { ${help}; }\nprintf '%s\\n' "$*" >> '${log}'\n`, {mode: 0o755});
    const opts = {paths: [bin], priority: 'high', thread: 'halt'};
    const send = ms => sendNotification('m', {...opts, timeoutMs: ms, probeTimeoutMs: ms});
    const until = Date.now() + 60000;
    // Short enough to time out on the probe, and repeated until the send itself gets through.
    let res = send(1500);
    while(!res.sent && Date.now() < until) {
      fs.rmSync(flag, {force: true});
      res = send(5000);
    }
    assert.equal(res.sent, true, name);
    assert.equal(res.flagsUnsupported, undefined, name);
    const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(lines().every(l => l.includes('--priority high --thread halt')), `${name}: ${lines()}`);
    const later = send(60000);
    assert.equal(later.flagsUnsupported, true, `${name}: probed again`);
    assert.ok(lines().at(-1).endsWith('-- m') && !lines().at(-1).includes('--priority'), name);
  }
  resetFlagSupport();
});

