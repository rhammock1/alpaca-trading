/*
 * The day agent and a Mac that was asleep, or without Wi-Fi: what the owner is told about exits that could not be made, when
 * the phone works again and after the close. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runDayReport} = require('../src/day-report');
const {readPending} = require('../src/pending-alerts');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {tmp} = require('./exchange');

const MON = '2026-11-30';
const TUE = '2026-12-01';
const DOWN = {sent: false, reason: 'notify failed: network is unreachable'};
const PAST = /past (its|their) deadline/;

/**
 * @description The day agent holding symbols on a Monday at 9:50, with a network and a phone that can be down.
 * @param {Object} t Test context.
 * @param {Object[]} [buys] [symbol, buyOf's options].
 * @returns {Promise<Object>} see dayOn; and got (what reached the phone), net (isDown), report, runs
 */
async function holding(t, buys = [['NVDA'], ['XOM']]) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:35')});
  const d = dayOn(new DayMarket(), {t, dirs: {stateDir: tmp(), logDir: tmp(), reportDir: tmp()}});
  d.net = {isDown: false, isPhoneDown: false};
  d.got = [];
  d.deps.notify = (message, opts) => {
    if(d.net.isDown || d.net.isPhoneDown) {
      return DOWN;
    }
    d.got.push({at: new Date().toISOString(), message, ...opts});
    return {sent: true};
  };
  d.ex.fault = () => {
    if(d.net.isDown) {
      throw new TypeError('fetch failed');
    }
  };
  await d.runAt(MON, '09:36');
  await d.sessionAt(MON, '09:47', buys.map(([s, o]) => buyOf(d.ex, s, o)));
  await d.runAt(MON, '09:50');
  assert.equal(d.sent().length, buys.length);
  d.got.length = 0;
  d.past = () => d.got.filter(n => PAST.test(n.message) && !/being sold now/.test(n.message));
  d.report = async (day, time, o = {}) => {
    d.at(day, time);
    return runDayReport({scheduled: true, dirs: d.dirs, deps: d.deps, ...o}).catch(error => ({error}));
  };
  d.runs = async (day, times) => {
    for(const time of times) {
      // eslint-disable-next-line no-await-in-loop
      await d.runAt(day, time);
    }
  };
  d.marks = name => Object.keys(fs.existsSync(path.join(d.dirs.stateDir, name)) ? d.state(name) : {});
  return d;
}

const FIVES = (from, to) => {
  const out = [];
  const of = s => (Number(s.slice(0, 2)) * 60) + Number(s.slice(3));
  for(let m = of(from); m <= of(to); m += 5) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return out;
};

// ---------------------------------------------------------------- while nothing can be sent

test('a failing exit is marked as said once it was sent; until then it is pending, and is not raised again', async (t) => {
  const d = await holding(t);
  const name = `exit-alerts-${MON}.json`;
  d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString());
  d.net.isPhoneDown = true;
  await d.runs(MON, FIVES('15:30', '15:40'));
  assert.deepEqual(d.marks(name), []);
  assert.equal(readPending(d.dirs.stateDir).filter(p => /exits failing/.test(p.message)).length, 1);
  d.net.isPhoneDown = false;
  await d.runs(MON, ['15:42']);
  assert.equal(d.got.filter(n => /NVDA/.test(n.message) && /exits failing/.test(n.message)).length, 1);
  assert.deepEqual(d.marks(name), ['failed:NVDA']);
  // Another symbol is another alert; the one that was said is not in it.
  d.got.length = 0;
  await d.runs(MON, ['15:44', '15:46', '15:50']);
  assert.deepEqual(d.got.map(n => n.message.replace(/ \(.*/, '')), ['Day trader: exits still failing, 15 minutes before the close: NVDA']);
  assert.deepEqual(d.marks(name).sort(), ['failed:NVDA', 'follow_up']);
});

test('hours without Wi-Fi: what was due is one alert, not one every half hour, and it is there when the phone is', async (t) => {
  const d = await holding(t, [['NVDA']]);
  d.ex.frozen.add('NVDA');
  await d.runs(MON, ['15:30']);
  d.net.isDown = true;
  await d.runs(TUE, FIVES('09:31', '13:31'));
  const waiting = readPending(d.dirs.stateDir).filter(p => /no exits could be sent for NVDA/.test(p.message));
  assert.equal(waiting.length, 1);
  assert.deepEqual(d.events('alert_given_up'), []);
  d.net.isDown = false;
  await d.runs(TUE, FIVES('13:36', '14:06'));
  const told = d.got.filter(n => /no exits could be sent for NVDA/.test(n.message));
  assert.equal(told.length, 1, JSON.stringify(d.got));
  assert.ok(d.got.length <= 3, JSON.stringify(d.got.map(n => n.message)));
});

test('the alert about holdings that are sold late is marked once it was sent', async (t) => {
  const d = await holding(t, [['NVDA']]);
  d.net.isPhoneDown = true;
  d.ex.frozen.add('NVDA');
  await d.runs(TUE, ['09:33', '09:38']);
  const keys = () => d.marks(`alerts-${TUE}.json`).filter(k => /^overdue:/.test(k));
  assert.deepEqual(keys(), []);
  assert.equal(readPending(d.dirs.stateDir).filter(p => /being sold now/.test(p.message)).length, 1);
  d.net.isPhoneDown = false;
  await d.runs(TUE, ['09:43', '09:48']);
  assert.equal(d.got.filter(n => /being sold now: NVDA/.test(n.message)).length, 1);
  assert.deepEqual(keys(), [`overdue:NVDA:${TUE}`]);
});

// ---------------------------------------------------------------- after the close

test('Wi-Fi gone from 15:28 over the close: the report says what is held past its deadline, once; the next morning does not', async (t) => {
  const d = await holding(t);
  d.net.isDown = true;
  await d.runs(MON, FIVES('15:28', '15:58'));
  await d.runs(MON, ['16:01']);
  d.net.isDown = false;
  const rep = await d.report(MON, '16:21');
  assert.ok(!rep.error, String(rep.error));
  const all = d.got.map(n => n.message).join('\n');
  assert.match(all, /no exits could be sent for NVDA, XOM/);
  assert.match(all, /past their deadline.*NVDA, XOM/);
  assert.match(rep.lines[0], /2 overdue \(NVDA, XOM\)/);
  assert.deepEqual(d.events('alert_given_up'), []);
  d.got.length = 0;
  await d.report(MON, '16:51');
  await d.runs(TUE, ['09:29']);
  assert.deepEqual(d.past(), []);
  await d.runs(TUE, ['09:31']);
  assert.equal(d.got.filter(n => /being sold now: NVDA, XOM/.test(n.message)).length, 1);
});

test('a run after the close says it first, and the report does not repeat it', async (t) => {
  const d = await holding(t);
  ['NVDA', 'XOM'].forEach(s => d.ex.frozen.add(s)); // the sells do not fill
  await d.runs(MON, FIVES('15:30', '15:55'));
  d.got.length = 0;
  await d.runs(MON, ['16:01']);
  assert.equal(d.past().length, 1, JSON.stringify(d.got));
  assert.deepEqual([d.past()[0].priority, d.past()[0].thread, d.past()[0].title], ['high', 'ops', 'Day trader alert']);
  assert.match(d.past()[0].message, /^Day trader: .*NVDA, XOM.*next open/);
  const rep = await d.report(MON, '16:21');
  assert.equal(d.past().length, 1);
  assert.match(rep.lines[0], /2 overdue \(NVDA, XOM\)/);
});

test('asleep over 15:30-16:00: the report after it says so', async (t) => {
  const d = await holding(t);
  await d.runs(MON, ['14:30']);
  d.got.length = 0;
  await d.report(MON, '17:40');
  assert.equal(d.past().length, 1, JSON.stringify(d.got));
  assert.match(d.past()[0].message, /NVDA, XOM/);
});

test('asleep until the next morning: the first run says so, before the open, once', async (t) => {
  const d = await holding(t, [['NVDA'], ['XOM', {horizon: 'two_day'}]]);
  await d.runs(MON, ['14:30']);
  d.got.length = 0;
  await d.runs(TUE, ['09:28', '09:29']);
  assert.equal(d.past().length, 1, JSON.stringify(d.got));
  assert.match(d.past()[0].message, /its deadline.*NVDA/);
  assert.doesNotMatch(d.past()[0].message, /XOM/, 'its deadline is tomorrow');
});

test('still held after another session: said again, once for that session', async (t) => {
  const d = await holding(t, [['NVDA']]);
  d.ex.frozen.add('NVDA');
  await d.runs(MON, ['15:30', '15:35', '16:01']);
  assert.equal(d.past().length, 1);
  await d.report(MON, '16:21');
  await d.runs(TUE, ['09:31', '15:55', '16:01']);
  await d.report(TUE, '16:21');
  assert.equal(d.past().length, 2);
});

test('not sent: pending, not marked, and sent by whatever runs next', async (t) => {
  const d = await holding(t, [['NVDA']]);
  d.net.isPhoneDown = true;
  await d.report(MON, '16:21');
  await d.report(MON, '16:51');
  assert.equal(readPending(d.dirs.stateDir).filter(p => PAST.test(p.message)).length, 1);
  assert.equal(d.marks(`alerts-${MON}.json`).some(k => /NVDA/.test(k)), false);
  d.net.isPhoneDown = false;
  await d.runs(TUE, ['09:28']);
  assert.equal(d.got.filter(n => PAST.test(n.message)).length, 1, JSON.stringify(d.got));
});

test('nothing to say: sold in time, not due yet, sold with the fill published late, dust, during the session, a dry run', async (t) => {
  let d = await holding(t, [['NVDA'], ['XOM', {horizon: 'two_day'}]]);
  await d.runs(MON, [...FIVES('15:30', '15:40'), '16:01']);
  let rep = await d.report(MON, '16:21');
  assert.deepEqual(d.past(), []);
  assert.doesNotMatch(rep.lines[0], /overdue/);

  d = await holding(t, [['NVDA']]);
  d.at(MON, '15:30');
  await d.run();
  d.ex.step();
  d.ex.state.fills.filter(f => f.side === 'sell').forEach(f => d.ex.hidden.add(f.id));
  await d.runs(MON, ['16:01']);
  rep = await d.report(MON, '16:21');
  assert.deepEqual(d.past(), [], 'its order has filled');

  d = await holding(t, [['NVDA']]);
  const held = d.ex.state.fills.find(f => f.symbol === 'NVDA');
  const sold = (Number(held.qty) - 0.001).toFixed(9);
  d.ex.trade({tag: 'day-x-exit-0', symbol: 'NVDA', side: 'sell', qty: Number(sold), price: 180, at: d.ex.time});
  await d.runs(MON, ['12:00', '16:01']);
  rep = await d.report(MON, '16:21');
  assert.deepEqual(d.past(), [], JSON.stringify(d.got));
  assert.doesNotMatch(rep.lines[0], /overdue/);

  d = await holding(t, [['NVDA']]);
  d.ex.frozen.add('NVDA');
  await d.runs(MON, ['15:35']);
  await d.report(MON, '15:50', {scheduled: false});
  d.at(MON, '16:01');
  await d.run({dryRun: true});
  assert.deepEqual(d.past(), []);
  assert.equal(readPending(d.dirs.stateDir).some(p => PAST.test(p.message)), false);
});

test('Alpaca out of reach after the close: by the books, and said to be', async (t) => {
  const d = await holding(t, [['NVDA']]);
  await d.runs(MON, ['15:20']);
  d.got.length = 0;
  d.ex.fault = () => {
    throw new TypeError('fetch failed');
  };
  await d.report(MON, '16:21');
  assert.equal(d.past().length, 1, JSON.stringify(d.got));
  assert.match(d.past()[0].message, /NVDA.*as of the last sync/);
  d.ex.fault = () => {};
  const rep = await d.report(MON, '16:51');
  assert.equal(d.past().length, 1);
  assert.match(rep.lines[0], /1 overdue \(NVDA\)/);
});

test('a kill switch: named on the phone line with what is overdue, and by the alert after the close', async (t) => {
  const d = await holding(t);
  fs.writeFileSync(d.deps.killSwitchPath[1], '');
  await d.runs(MON, ['15:30', '15:55']);
  d.got.length = 0;
  await d.runs(MON, ['16:01']);
  assert.match(d.past()[0].message, /NVDA, XOM.*KILL_SWITCH_day is on/);
  const rep = await d.report(MON, '16:21');
  assert.equal(d.past().length, 1);
  assert.match(rep.lines[0], /^KILL_SWITCH_day is on, 2 overdue \(NVDA, XOM\), sleeve \$/);
  fs.rmSync(d.deps.killSwitchPath[1]);
  const after = await d.report(MON, '16:51');
  assert.match(after.lines[0], /^2 overdue \(NVDA, XOM\), sleeve \$/);
});

test('the books cannot be read: journaled, and nothing else breaks', async (t) => {
  const d = await holding(t, [['NVDA']]);
  d.ex.fault = () => {
    throw new TypeError('fetch failed');
  };
  fs.writeFileSync(path.join(d.dirs.stateDir, 'ledger.jsonl'), '{garbage\n{"more"\n');
  d.at(MON, '16:01');
  const out = await d.run();
  assert.ok(out.halted);
  assert.ok(d.events('at_risk_unknown').length);
});
