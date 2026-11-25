/*
 * Shares the owner bought by hand ("Alpaca holds more"): swing says so once, and again only when their number changes; the day
 * agent keeps to its journal until it changes. Fewer shares are an alert of both, as ever. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runDayReport} = require('../src/day-report');
const {readPending} = require('../src/pending-alerts');
const {DayMarket, dayOn, et} = require('./day-market');
const {swingBeside, swingHolds} = require('./day-swing');
const {events} = require('./account-run-helpers');
const {tmp} = require('./exchange');

const DAYS = ['2026-11-30', '2026-12-01', '2026-12-02'];
const [MON, TUE, WED] = DAYS;
const FILE = 'extra-alerts.json';

/**
 * @description Both agents on one account, the owner trading by hand.
 * @param {Object} t Test context.
 * @param {Object} [o] {hasSwing (its state directory exists)}.
 * @returns {Object} {ex, d, swing, hand, round, told}
 */
function both(t, {hasSwing = true} = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '10:00')});
  const ex = new DayMarket();
  if(hasSwing) {
    swingHolds(ex);
  }
  const dirs = {stateDir: tmp(), logDir: tmp(), reportDir: tmp()};
  const swing = hasSwing ? swingBeside(ex, {dayDir: dirs.stateDir}) : null;
  const d = dayOn(ex, {t, dirs, swingDir: hasSwing ? swing.dirs.stateDir : null});
  let n = 0;
  const hand = (symbol, side, qty) => {
    n += 1;
    ex.trade({tag: `hand-${n}`, symbol, side, qty, price: ex.state.prices[symbol], at: ex.time});
  };
  const round = async (day, time) => {
    d.at(day, time);
    await d.run();
    if(swing) {
      await swing.run();
    }
    ex.step();
  };
  const told = (notes, symbol) => notes.filter(x => new RegExp(`${symbol} is disputed`).test(x.message)).length;
  const toldBy = symbol => [swing ? told(swing.notes, symbol) : null, told(d.notes, symbol)];
  return {ex, d, swing, hand, round, dirs, told: toldBy};
}

const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('extra: swing says it once, not every day; the day agent journals it', async (t) => {
  const s = both(t);
  s.hand('AAPL', 'buy', 3);
  for(const day of DAYS) {
    for(const time of ['10:05', '10:10', '15:00']) {
      // eslint-disable-next-line no-await-in-loop
      await s.round(day, time);
    }
  }
  assert.deepEqual(s.told('AAPL'), [1, 0]);
  const rows = s.d.events('account_disputed').filter(e => e.symbol === 'AAPL');
  assert.deepEqual(rows.map(e => [e.status, e.excess]), DAYS.map(() => ['extra', '3']), 'once a day');
  assert.equal(readJson(s.swing.dirs.stateDir, FILE)['account_extra:AAPL'], '3');
});

test('its number changes: both say so, once each, when a second run still sees it', async (t) => {
  const s = both(t);
  s.hand('AAPL', 'buy', 3);
  await s.round(MON, '10:05');
  await s.round(MON, '10:10');
  s.hand('AAPL', 'buy', 2);
  await s.round(MON, '10:15');
  assert.deepEqual(s.told('AAPL'), [1, 0], 'it may be a fill on its way');
  await s.round(MON, '10:20');
  assert.deepEqual(s.told('AAPL'), [2, 1]);
  await s.round(MON, '10:25');
  await s.round(TUE, '10:25');
  await s.round(TUE, '10:30');
  assert.deepEqual(s.told('AAPL'), [2, 1]);
  assert.match(s.d.notes.find(n => /AAPL is disputed/.test(n.message)).message, /changed/);
});

test('seen once with another number: not a change', async (t) => {
  const s = both(t);
  s.hand('AAPL', 'buy', 3);
  await s.round(MON, '10:05');
  await s.round(MON, '10:10');
  s.ex.extra.AAPL = 1;
  await s.round(MON, '10:15');
  s.ex.extra.AAPL = 0;
  await s.round(MON, '10:20');
  await s.round(MON, '10:25');
  assert.deepEqual(s.told('AAPL'), [1, 0]);
});

test('gone and back: a new one', async (t) => {
  const s = both(t);
  s.hand('AAPL', 'buy', 3);
  await s.round(MON, '10:05');
  await s.round(MON, '10:10');
  s.hand('AAPL', 'sell', 3);
  await s.round(MON, '10:15');
  assert.equal(JSON.stringify(readJson(s.swing.dirs.stateDir, FILE)), '{}');
  s.hand('AAPL', 'buy', 3);
  await s.round(TUE, '10:05');
  await s.round(TUE, '10:10');
  assert.deepEqual(s.told('AAPL'), [2, 0]);
});

test('what an agent trades itself changes nothing about the owner\'s shares', async (t) => {
  const s = both(t);
  s.hand('NVDA', 'buy', 3);
  await s.round(MON, '10:05');
  s.ex.trade({tag: 'swg-b-add-0', symbol: 'NVDA', side: 'buy', qty: 1, price: 180, at: s.ex.time});
  await s.round(MON, '10:10');
  await s.round(MON, '10:15');
  assert.deepEqual(s.told('NVDA'), [1, 0]);
});

test('nobody else to say it: without swing\'s state directory the day agent does', async (t) => {
  const s = both(t, {hasSwing: false});
  s.hand('AAPL', 'buy', 3);
  await s.round(MON, '10:05');
  await s.round(MON, '10:10');
  await s.round(TUE, '10:10');
  assert.deepEqual(s.told('AAPL'), [null, 1]);
});

test('not sent: pending and not on record; sent once', async (t) => {
  const s = both(t);
  const inner = s.swing;
  s.hand('AAPL', 'buy', 3);
  let isDown = true;
  const {deps} = inner;
  const real = deps.notify;
  deps.notify = (m, o) => (isDown ? {sent: false, reason: 'down'} : real(m, o));
  await s.round(MON, '10:05');
  await s.round(MON, '10:35');
  assert.equal(fs.existsSync(path.join(inner.dirs.stateDir, FILE)), false);
  assert.equal(readPending(inner.dirs.stateDir).filter(p => /AAPL/.test(p.message)).length, 1);
  isDown = false;
  await s.round(MON, '11:05');
  await s.round(MON, '11:35');
  await s.round(TUE, '11:35');
  assert.deepEqual(s.told('AAPL'), [1, 0]);
});

test('short: an alert of both, every day it lasts', async (t) => {
  const s = both(t);
  s.ex.extra.NVDA = -1;
  for(const day of [MON, TUE]) {
    for(const time of ['10:05', '10:10']) {
      // eslint-disable-next-line no-await-in-loop
      await s.round(day, time);
    }
  }
  const short = notes => notes.filter(n => /NVDA is SHORT/.test(n.message)).length;
  assert.deepEqual([short(s.swing.notes), short(s.d.notes)], [2, 2]);
});

test('the other agent\'s books cannot be read: what was said is not forgotten; a dry run and --no-notify keep nothing', async (t) => {
  const s = both(t);
  s.hand('AAPL', 'buy', 3);
  await s.round(MON, '10:05');
  await s.round(MON, '10:10');
  const file = path.join(s.dirs.stateDir, 'ledger.jsonl');
  const had = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.writeFileSync(file, '{garbage\n{"more"\n');
  await s.swing.run();
  if(had) {
    fs.writeFileSync(file, had);
  } else {
    fs.rmSync(file);
  }
  await s.round(WED, '10:05');
  await s.round(WED, '10:10');
  assert.equal(s.told('AAPL')[0], 1);

  const dry = both(t, {hasSwing: false});
  dry.hand('AAPL', 'buy', 3);
  dry.d.at(MON, '10:05');
  await dry.d.run({dryRun: true});
  assert.equal(fs.existsSync(path.join(dry.dirs.stateDir, FILE)), false);
  dry.d.at(MON, '16:30');
  await runDayReport({notify: false, dirs: dry.dirs, deps: dry.d.deps});
  assert.equal(fs.existsSync(path.join(dry.dirs.stateDir, FILE)), false);
  assert.equal(events(dry.dirs, 'account_disputed').length, 1);
});
