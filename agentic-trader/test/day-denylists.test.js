/*
 * The day agent never buys what either agent's limits exclude, also when the two files have drifted apart. Temp files, mocked clock,
 * no network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {getAgent} = require('../src/agents');
const {loadDayLimits} = require('../src/day-pass');
const {assertLimitsOf} = require('../src/limits');
const {runDayReport} = require('../src/day-report');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {tmp} = require('./exchange');
const {makeDayLimits, makeLimits} = require('./helpers');

const MON = '2026-11-30';
const TUE = '2026-12-01';

/**
 * @description Swing's limits in a file.
 * @param {Object} over Limits.
 * @param {number} [mode] File mode.
 * @returns {string} path
 */
function swingFile(over, mode = 0o444) {
  const file = path.join(tmp(), 'risk-limits.json');
  fs.writeFileSync(file, JSON.stringify({...makeLimits(), ...over}));
  fs.chmodSync(file, mode);
  return file;
}

/**
 * @description The day agent on a Monday, with swing's limits in a file.
 * @param {Object} t Test context.
 * @param {Object} o {swing (path), day (limits)}.
 * @returns {Object} see dayOn
 */
function monday(t, {swing, day = {}}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:35')});
  const limits = {limits: makeDayLimits(day), sha256: 'x'};
  const dirs = {stateDir: tmp(), logDir: tmp(), reportDir: tmp()};
  return dayOn(new DayMarket(), {t, dirs, limits, swingLimitsPath: swing});
}

const lists = () => {
  const {symbolDenylist, nameDenylist} = makeDayLimits();
  return {symbolDenylist: [...symbolDenylist], nameDenylist: [...nameDenylist]};
};
const about = (d, re) => d.notes.filter(n => re.test(n.message));
const ofRun = (d) => {
  const run = {agent: getAgent('day'), deps: d.deps, stateDir: d.dirs.stateDir, logDir: d.dirs.logDir, buyHalts: []};
  return {...run, journal: {write: () => {}}, isDry: true, notify: () => {}};
};

test('what only swing excludes is not bought; what only the day agent does is not either; held ones are sold', async (t) => {
  const {symbolDenylist, nameDenylist} = lists();
  const swing = swingFile({symbolDenylist: [...symbolDenylist, 'NVDA'], nameDenylist: [...nameDenylist, 'Exxon']});
  const d = monday(t, {swing, day: {symbolDenylist: [...symbolDenylist, 'MSFT'], nameDenylist}});
  d.ex.trade({tag: 'day-a-entry-0', symbol: 'NVDA', side: 'buy', qty: 0.5, price: 180, at: d.ex.time});
  await d.runAt(MON, '09:36');
  await d.sessionAt(MON, '09:47', ['MSFT', 'XOM', 'JPM'].map(s => buyOf(d.ex, s)));
  const bought = d.sent().filter(o => o[1] === 'buy').map(o => o[0]);
  assert.ok(!bought.includes('MSFT') && !bought.includes('NVDA'), JSON.stringify(bought));
  assert.ok(bought.includes('JPM'), JSON.stringify(d.events('plan_rejected')));
  await d.runAt(MON, '15:31');
  assert.ok(d.sent().some(o => o[0] === 'NVDA' && o[1] === 'sell'), 'the exits know no denylist');
  // The limits a run goes by: both lists, for the day agent, frozen.
  const {limits} = loadDayLimits(ofRun(d));
  assert.doesNotThrow(() => assertLimitsOf(getAgent('day'), limits));
  assert.throws(() => assertLimitsOf(getAgent('swing'), limits));
  assert.ok(['NVDA', 'MSFT'].every(s => limits.symbolDenylist.includes(s)) && limits.nameDenylist.includes('Exxon'));
  assert.ok(Object.isFrozen(limits) && Object.isFrozen(limits.symbolDenylist));
  const own = makeDayLimits({symbolDenylist: [...symbolDenylist, 'MSFT'], nameDenylist});
  assert.deepEqual({...limits, symbolDenylist: own.symbolDenylist, nameDenylist: own.nameDenylist}, {...own}, 'and nothing else');
});

test('a difference is journaled and said once a day', async (t) => {
  const {symbolDenylist, nameDenylist} = lists();
  const swing = swingFile({symbolDenylist: [...symbolDenylist, 'NVDA'], nameDenylist: nameDenylist.slice(1)});
  const d = monday(t, {swing});
  for(const [day, time] of [[MON, '09:36'], [MON, '09:41'], [MON, '09:46'], [TUE, '09:36'], [TUE, '09:41']]) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(day, time);
  }
  assert.equal(d.events('denylists_differ').length, 2);
  const said = about(d, /denylists differ/);
  assert.equal(said.length, 2);
  assert.match(said[0].message, new RegExp(`only in swing's: NVDA; only in the day trader's: ${nameDenylist[0]}`));
  assert.equal(d.events('day_run_end').some(e => (e.buyHaltReasons || []).some(r => /denylist/.test(r))), false, 'buys go on');
});

test('the same entries in another order or another case are no difference', async (t) => {
  const {symbolDenylist, nameDenylist} = lists();
  const upper = nameDenylist.map(n => n.toUpperCase());
  const swing = swingFile({symbolDenylist: [...symbolDenylist].reverse(), nameDenylist: upper});
  const d = monday(t, {swing});
  await d.runAt(MON, '09:36');
  assert.deepEqual(d.events('denylists_differ'), []);
});

test('swing\'s file missing, writable or not valid: no buys, sells go on, said once a day', async (t) => {
  const missing = path.join(tmp(), 'none.json');
  const damaged = path.join(tmp(), 'risk-limits.json');
  fs.writeFileSync(damaged, '{');
  fs.chmodSync(damaged, 0o444);
  for(const swing of [missing, damaged, swingFile({}, 0o644), swingFile({maxOpenPositions: 900})]) {
    const d = monday(t, {swing});
    d.ex.trade({tag: 'day-a-entry-0', symbol: 'NVDA', side: 'buy', qty: 0.5, price: 180, at: d.ex.time});
    /* eslint-disable no-await-in-loop */
    const first = await d.runAt(MON, '09:36');
    assert.equal(first.halted, undefined);
    assert.ok(first.buyHaltReasons.some(r => /swing's denylists/.test(r)), JSON.stringify(first));
    await d.sessionAt(MON, '09:47', [buyOf(d.ex, 'JPM')]);
    await d.runAt(MON, '15:31');
    assert.deepEqual(d.sent().map(o => o.slice(0, 2)), [['NVDA', 'sell']]);
    assert.equal(about(d, /swing's risk-limits.json could not be read/).length, 1);
    assert.equal(d.events('denylists_unread').length, 1);
    d.at(MON, '16:21');
    const {md} = await runDayReport({dirs: d.dirs, deps: d.deps});
    assert.match(md, /## Halts\n- No buys: swing's denylists could not be read/);
    /* eslint-enable no-await-in-loop */
  }
});

test('both lists full: more entries than one list may have are no reason to stop the exits', (t) => {
  const names = prefix => Array.from({length: 60}, (_, i) => `${prefix} word ${String.fromCharCode(97 + (i % 26))}${i}`);
  const d = monday(t, {swing: swingFile({nameDenylist: names('swing')}), day: {nameDenylist: names('day')}});
  assert.equal(loadDayLimits(ofRun(d)).limits.nameDenylist.length, 120);
});
