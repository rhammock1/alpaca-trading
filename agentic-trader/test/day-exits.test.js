/*
 * The day agent's exits under pressure: how many requests a refused one may cost, what the owner is told, clocks that differ,
 * runs that fail while something is due, and Alpaca being slow. On a market with a clock the test moves. No network or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {BrokerError} = require('../src/broker');
const {acquireLock} = require('../src/lock');
const {readPending} = require('../src/pending-alerts');
const {DayMarket, PRICES, buyOf, dayOn, et} = require('./day-market');
const {swingBeside, swingHolds} = require('./day-swing');

const MON = '2026-11-23';
const TUE = '2026-11-24';
const LAST_HALF_HOUR = ['15:30', '15:35', '15:40', '15:45', '15:50', '15:55'];
const messages = d => d.notes.map(n => n.message);
const refuse = (status = 403, message = 'not now') => {
  throw new BrokerError(message, status, null);
};

/**
 * @description The day agent on a Monday, having bought symbols in its sessions.
 * @param {Object} t Test context.
 * @param {string[]} symbols Symbols.
 * @param {Object} [o] {prices, buy (buyOf options), swing (beside it), ...dependency overrides}.
 * @returns {Promise<Object>} see dayOn
 */
async function holding(t, symbols, {prices = PRICES, buy = {}, swing = false, ...over} = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:30')});
  const ex = new DayMarket({prices});
  const d = dayOn(ex, {t, ...over});
  if(swing) {
    swingHolds(ex);
    d.swing = swingBeside(ex, {dayDir: d.dirs.stateDir});
    d.deps.otherStateDir = d.swing.dirs.stateDir;
  }
  await d.runAt(MON, '09:40');
  for(const [i, time] of ['09:46', '11:01', '12:16'].entries()) {
    const some = symbols.slice(i * 10, (i + 1) * 10);
    if(some.length) {
      // eslint-disable-next-line no-await-in-loop
      const res = await d.sessionAt(MON, time, some.map(s => buyOf(ex, s, buy)));
      assert.equal(res.planned.accepted, some.length, JSON.stringify(d.events('plan_rejected')));
    }
  }
  await d.runAt(MON, '12:25');
  assert.equal(new Set(d.sent().map(x => x[0])).size, symbols.length, JSON.stringify(d.events('gate_rejected').slice(-2)));
  assert.deepEqual(d.open(), []);
  d.notes.length = 0;
  return d;
}

const MANY = Object.fromEntries(Array.from({length: 26}, (_, i) => [`ZZ${String.fromCharCode(65 + i)}`, 20 + i]));
const SYMBOLS = Object.keys(MANY).slice(0, 25);
const SMALL = {horizon: 'two_day', usd: 25, confidence: 0.6};

/**
 * @description 25 holdings, of which some have a stop resting above the market.
 * @param {Object} t Test context.
 * @param {number} n How many.
 * @returns {Promise<Object>} see dayOn
 */
async function manyResting(t, n) {
  const d = await holding(t, SYMBOLS, {prices: {...MANY, MSFT: 400, NVDA: 180, SPY: 600}, buy: SMALL, swing: true});
  const fall = () => SYMBOLS.slice(0, n).forEach((s) => {
    d.ex.state.prices[s] = Number((d.ex.state.prices[s] * 0.95).toFixed(2));
  });
  await d.runAt(MON, '12:30');
  SYMBOLS.slice(0, n).forEach(s => d.ex.frozen.add(s));
  fall();
  await d.runAt(MON, '12:35');
  assert.equal(d.open().length, n);
  fall();
  d.notes.length = 0;
  d.at(MON, '12:40');
  d.ex.stamps.length = 0;
  return d;
}

// ---------------------------------------------------------------- requests (I-1)

test('requests: any minute stays under 150 with swing running beside, however many replaced exits are refused', async (t) => {
  for(const n of [1, 10, 25]) {
    for(const status of [403, 429, 503]) {
      // eslint-disable-next-line no-await-in-loop
      const d = await manyResting(t, n);
      d.ex.fault = (name, [a]) => (name === 'submitOrder' && a.side === 'sell' ? refuse(status) : undefined);
      // Swing's runs before and after it, as close as the account lock lets them.
      /* eslint-disable no-await-in-loop */
      await d.swing.run();
      await d.run();
      await d.swing.run();
      /* eslint-enable no-await-in-loop */
      const [worst, all] = [d.ex.worstMinute(), d.ex.stamps.length];
      t.diagnostic(`${n} refused (${status}): ${all} requests, ${worst} in the worst minute`);
      assert.ok(worst <= 150, `${n} refused (${status}): ${worst} in a minute`);
      assert.ok(d.ex.stamps.length <= 200, `${n} refused (${status}): ${all}`);
    }
  }
});

test('requests: 25 exits priced again go out whole; with no asset on disk, as many as a minute allows', async (t) => {
  const warm = await manyResting(t, 25);
  const out = await warm.run();
  assert.deepEqual([out.cancelled, out.submitted, warm.open().length], [25, 25, 25]);
  const cold = await manyResting(t, 25);
  fs.unlinkSync(path.join(cold.dirs.stateDir, 'day-assets.json'));
  await cold.swing.run();
  const some = await cold.run();
  await cold.swing.run();
  t.diagnostic(`cold: ${some.cancelled} cancelled, ${cold.ex.worstMinute()} in the worst minute`);
  assert.ok(cold.ex.worstMinute() <= 150, `${cold.ex.worstMinute()}`);
  assert.ok(some.cancelled >= 15 && some.submitted === some.cancelled, `${some.cancelled}`);
  assert.equal(cold.open().length, 25, 'the others rest where they were');
});

test('an attempt that finds shares missing which the other agent has just sold looks again, and sells', async (t) => {
  const d = await holding(t, ['NVDA'], {swing: true});
  d.ex.frozen.add('NVDA');
  d.ex.state.prices.NVDA = 174;
  await d.runAt(MON, '12:30');
  const theirs = d.ex.place({tag: 'swg-z-trim-0', symbol: 'NVDA', side: 'sell', qty: 1, limit: 160});
  d.ex.state.prices.NVDA = 165;
  d.at(MON, '12:40');
  d.ex.onCancel = () => {
    d.ex.fill(theirs, {price: 165});
  };
  await d.run();
  assert.deepEqual(d.open().map(o => [o.symbol, o.limit_price]), [['NVDA', '163.35']]);
  assert.deepEqual(d.events('exit_not_replaced'), []);
});

test('an attempt to replace an exit reads positions and open orders, nothing else; 2, 4, 8, 8 seconds apart', async (t) => {
  const d = await holding(t, ['NVDA']);
  d.ex.frozen.add('NVDA');
  d.ex.state.prices.NVDA = 174;
  await d.runAt(MON, '12:30');
  d.ex.state.prices.NVDA = 165;
  d.at(MON, '12:40');
  d.ex.stamps.length = 0;
  let n = 0;
  d.ex.fault = (name) => {
    if(name === 'submitOrder') {
      n += 1;
      return n < 6 ? refuse() : undefined;
    }
    return undefined;
  };
  await d.run();
  const names = d.ex.stamps.map(([, name]) => name);
  const from = names.indexOf('cancelOrder');
  // What follows the last submit is the books' (order-level fills).
  const tail = d.ex.stamps.slice(from + 1, names.lastIndexOf('submitOrder') + 1);
  assert.deepEqual([...new Set(tail.map(([, name]) => name))].sort(), ['getOpenOrders', 'getPositions', 'submitOrder']);
  const submits = d.ex.stamps.filter(([, name]) => name === 'submitOrder').map(([ms]) => ms);
  assert.deepEqual(submits.slice(1).map((ms, i) => (ms - submits[i]) / 1000), [2, 4, 8, 8, 8]);
  assert.deepEqual(d.open().map(o => o.limit_price), ['163.35']);
});

test('when the budget of an exit\'s replacement is spent it stops, and says so durably', async (t) => {
  const d = await manyResting(t, 10);
  const before = Date.now();
  d.ex.fault = (name, [a]) => (name === 'submitOrder' && a.side === 'sell' ? refuse() : undefined);
  await d.run();
  const submits = d.ex.stamps.filter(([, name]) => name === 'submitOrder').length;
  assert.ok(submits >= 20 && submits <= 50, `${submits} submits`);
  assert.ok(Date.now() - before < 60e3, 'it does not wait for time it will not use');
  assert.equal(d.events('exit_not_replaced').length, 10);
  assert.ok(d.events('exit_not_replaced').every(e => /request budget/.test(e.reason)));
  assert.equal(d.notes.length, 1);
  SYMBOLS.slice(0, 10).forEach(s => assert.ok(messages(d)[0].includes(s), s));
  d.ex.fault = () => {};
  await d.runAt(MON, '12:45');
  assert.equal(d.open().length, 10, 'the next run sends them');
});

test('an attempt that finds the account short sells none of the symbol; after a partial fill only the rest is sold', async (t) => {
  const short = await holding(t, ['NVDA', 'MSFT']);
  for(const [symbol, price] of [['NVDA', 174], ['MSFT', 387]]) {
    short.ex.frozen.add(symbol);
    short.ex.state.prices[symbol] = price;
  }
  await short.runAt(MON, '12:30');
  Object.assign(short.ex.state.prices, {NVDA: 165, MSFT: 370});
  short.at(MON, '12:40');
  short.ex.onCancel = () => {
    short.ex.extra.NVDA = -0.1; // between the cancel and the new sell
  };
  await short.run();
  assert.deepEqual(short.open().map(o => o.symbol), ['MSFT']);
  assert.deepEqual(short.events('exit_not_replaced').map(e => e.symbol), ['NVDA']);

  const part = await holding(t, ['NVDA']);
  part.ex.frozen.add('NVDA');
  part.ex.state.prices.NVDA = 174;
  await part.runAt(MON, '12:30');
  part.ex.state.prices.NVDA = 165;
  part.at(MON, '12:40');
  const [sell] = part.open();
  part.ex.onCancel = () => {
    part.ex.fill(sell, {price: 172.26, qty: '0.2', hidden: true}); // its activity is published later
    sell.status = 'canceled';
    return {...sell};
  };
  await part.run();
  const left = (Number(sell.qty) - 0.2).toFixed(9);
  assert.deepEqual(part.open().map(o => Number(o.qty).toFixed(9)), [left]);
});

// ---------------------------------------------------------------- what is said of a failed exit (I-2)

test('exits that fail in every run of the last half hour: one message, and one more 15 minutes before the close', async (t) => {
  const d = await holding(t, ['NVDA', 'MSFT', 'XOM']);
  d.ex.fault = (name, [a]) => (name === 'submitOrder' && a.side === 'sell' ? refuse(403, 'asset is not tradable') : undefined);
  const counts = [];
  for(const time of LAST_HALF_HOUR) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
    counts.push(d.notes.length);
  }
  assert.deepEqual(counts, [1, 1, 1, 2, 2, 2], messages(d).join('\n'));
  const texts = [/^Day trader: exits failing: /, /^Day trader: exits still failing, 15 minutes before the close: /];
  for(const [i, what] of texts.entries()) {
    assert.match(messages(d)[i], what);
    ['NVDA', 'MSFT', 'XOM'].forEach(s => assert.ok(messages(d)[i].includes(s)));
    assert.match(messages(d)[i], /asset is not tradable/);
    assert.deepEqual([d.notes[i].title, d.notes[i].priority], ['Day trader alert', 'high']);
  }
  // Another day, another message.
  d.endDay(MON);
  await d.runAt(TUE, '09:30');
  assert.equal(d.notes.filter(n => /exits failing/.test(n.message)).length, 2);
});

test('one that starts failing later is said then; one that was sold is not in the follow-up; both survive a dead phone', async (t) => {
  let isDown = false;
  const sent = [];
  const notify = (message) => {
    if(!isDown) {
      sent.push(message);
    }
    return isDown ? {sent: false, reason: 'down'} : {sent: true};
  };
  const d = await holding(t, ['NVDA', 'MSFT', 'XOM'], {notify});
  let failing = ['NVDA', 'XOM'];
  d.ex.fault = (name, [a]) => (name === 'submitOrder' && failing.includes(a.symbol) ? refuse() : undefined);
  isDown = true;
  await d.runAt(MON, '15:30');
  assert.deepEqual([sent, readPending(d.dirs.stateDir).length], [[], 1]);
  isDown = false;
  await d.runAt(MON, '15:35');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /NVDA/);
  failing = ['XOM'];
  await d.runAt(MON, '15:40');
  failing = ['XOM', 'MSFT'];
  await d.runAt(MON, '15:45');
  assert.equal(sent.length, 2);
  assert.ok(/still failing.*XOM/.test(sent[1]) && !/NVDA|MSFT/.test(sent[1]), sent[1]);
});

test('every way for an exit to fail is in the one message: refused by the gate, withheld, blocked, not replaced, lost', async (t) => {
  const d = await holding(t, ['NVDA', 'MSFT', 'XOM', 'JPM']);
  d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString()); // no recent price
  d.ex.extra.MSFT = -0.01; // short
  d.ex.place({tag: 'swg-z-add-0', symbol: 'XOM', side: 'buy', qty: 1, limit: 90});
  d.ex.onCancel = () => 'unknown';
  d.ex.fault = (name, [a]) => (name === 'submitOrder' && a.symbol === 'JPM' ? 'lost' : undefined);
  await d.runAt(MON, '15:30');
  const failed = d.notes.filter(n => /exits failing/.test(n.message));
  assert.equal(failed.length, 1);
  ['NVDA', 'MSFT', 'XOM', 'JPM'].forEach(s => assert.ok(failed[0].message.includes(s), `${s}: ${failed[0].message}`));
  assert.match(failed[0].message, /JPM \([^)]*answer was lost/);
  assert.deepEqual(d.notes.filter(n => !/exits failing|is SHORT/.test(n.message)), []);
});

test('25 overdue holdings are one message', async (t) => {
  const d = await holding(t, SYMBOLS, {prices: {...MANY}, buy: {...SMALL, horizon: 'same_day'}});
  d.endDay(MON);
  SYMBOLS.forEach(s => d.ex.frozen.add(s));
  await d.runAt(TUE, '09:35');
  assert.equal(d.notes.length, 1, messages(d).join('\n'));
  SYMBOLS.forEach(s => assert.ok(messages(d)[0].includes(s)));
  await d.runAt(TUE, '09:40');
  assert.equal(d.notes.length, 1);
});

// ---------------------------------------------------------------- clocks (I-3)

test('a Mac clock that is off does not stop the exits, whichever way, and is said once a day beyond 5 s', async (t) => {
  for(const skewMs of [3000, -3000, 10e3, -10e3, 60e3, -60e3, 20 * 60e3, -20 * 60e3]) {
    /* eslint-disable no-await-in-loop */
    const d = await holding(t, ['NVDA', 'MSFT', 'XOM']);
    d.ex.skewMs = skewMs;
    d.ex.tradeAgeMs = 0; // a liquid stock: the last trade is now, by Alpaca's clock
    d.ex.state.prices.XOM = 96; // its stop, at once
    const at = (day, time) => {
      t.mock.timers.setTime(et(day, time) - skewMs); // the Mac's reading at that time of Alpaca's
      d.ex.step();
    };
    at(MON, '14:00');
    await d.run();
    d.ex.step();
    assert.deepEqual(d.sent().slice(3), [['XOM', 'sell', 'stop']], `${skewMs}`);
    at(MON, '15:29');
    await d.run();
    assert.equal(d.sent().length, 4, `${skewMs}: not early`);
    at(MON, '15:31');
    await d.run();
    d.ex.step();
    const rest = d.sent().slice(4).map(x => x[0]).sort();
    assert.deepEqual(rest, ['MSFT', 'NVDA'], `${skewMs}: ${JSON.stringify(d.events('gate_rejected').slice(-1))}`);
    const limits = d.ex.submitted.slice(-2).map(o => o.limitPrice);
    assert.deepEqual(limits.sort(), [178.2, 396].sort(), '1% under');
    const said = messages(d).filter(m => /clock/.test(m));
    assert.equal(said.length, Math.abs(skewMs) > 5000 ? 1 : 0, `${skewMs}: ${said}`);
    if(said.length) {
      assert.equal(d.notes.find(n => /clock/.test(n.message)).priority, 'high');
    }
    /* eslint-enable no-await-in-loop */
  }
});

test('prices, stops, buys and the last minutes go by Alpaca\'s time too', async (t) => {
  const d = await holding(t, ['NVDA', 'MSFT']);
  d.ex.skewMs = 10 * 60e3;
  const at = (time) => {
    t.mock.timers.setTime(et(MON, time) - d.ex.skewMs);
    d.ex.step();
  };
  ['NVDA', 'MSFT'].forEach(s => d.ex.frozen.add(s));
  at('15:51'); // the Mac says 15:41
  await d.run();
  assert.deepEqual(d.ex.submitted.slice(-2).map(o => o.limitPrice).sort(), [176.4, 392], '2% under in Alpaca\'s last 10 minutes');
  at('15:59');
  d.ex.state.prices.NVDA = 170;
  await d.run();
  assert.ok(d.ex.cancelled.length === 0, 'nothing is cancelled for a new price so late');
  // A stale price is stale by Alpaca's time.
  const e = await holding(t, ['NVDA']);
  e.ex.skewMs = -10 * 60e3;
  e.ex.halted.set('NVDA', new Date(et(MON, '14:00') - (16 * 60e3)).toISOString());
  t.mock.timers.setTime(et(MON, '14:00') + (10 * 60e3));
  e.ex.state.prices.NVDA = 170;
  await e.run();
  assert.equal(e.sent().length, 1, '16 minutes old');
  e.ex.halted.set('NVDA', new Date(et(MON, '14:00') - (14 * 60e3)).toISOString());
  await e.run();
  assert.deepEqual(e.sent()[1], ['NVDA', 'sell', 'stop'], '14 minutes old, 24 by the Mac');
});

test('M-2: nothing is sent once the Mac\'s clock says the session is over, and that is said; until then exits go by Alpaca\'s', async (t) => {
  for(const [time, isSent] of [['15:35', true], ['15:38', true], ['15:45', false]]) { // 15:55, 15:58 and 16:05 by the Mac
    // eslint-disable-next-line no-await-in-loop
    const d = await holding(t, ['NVDA', 'MSFT']);
    d.ex.skewMs = -20 * 60e3;
    t.mock.timers.setTime(et(MON, time) - d.ex.skewMs);
    d.ex.step();
    // eslint-disable-next-line no-await-in-loop
    await d.run();
    assert.equal(d.sent().length, isSent ? 4 : 2, time);
    const failed = d.notes.filter(n => /exits failing: .*NVDA.*the market has closed/.test(n.message)).length;
    assert.equal(failed, isSent ? 0 : 1, messages(d).join());
  }
});

test('a slow answer about the time is not a clock that is off; a time that cannot be read changes nothing', async (t) => {
  const d = await holding(t, ['NVDA']);
  d.ex.latency = name => (name === 'getClock' ? 9000 : 0); // it says when it arrived
  await d.runAt(MON, '15:31');
  assert.equal(d.sent().length, 2);
  assert.deepEqual(messages(d), []);
  const f = await holding(t, ['NVDA']);
  const ask = f.ex.getClock;
  f.ex.getClock = async () => {
    const answer = await ask();
    t.mock.timers.setTime(Date.now() + 9000); // it says when it was asked
    return answer;
  };
  await f.runAt(MON, '15:31');
  assert.deepEqual([f.sent().length, messages(f)], [2, []]);
  const e = await holding(t, ['NVDA']);
  const clock = e.ex.getClock;
  e.ex.getClock = async () => ({...await clock(), timestamp: 'soon'});
  await e.runAt(MON, '15:31');
  assert.deepEqual([e.sent().length, messages(e)], [2, []]);
});

// ---------------------------------------------------------------- a run that fails while something is due (T10-a)

test('a run that fails in the last half hour names what is held, durably, once per 30 minutes', async (t) => {
  const ways = [
    ['getFillActivitiesSince', /fills|sync/], ['getAccountConfigurations', /configuration/], ['getPositions', /snapshot/],
    ['getClock', /snapshot/], ['getOpenOrders', /sync/], ['getSnapshots', /snapshot/],
  ];
  for(const [name, why] of ways) {
    /* eslint-disable no-await-in-loop */
    const d = await holding(t, ['NVDA', 'MSFT']);
    d.ex.fault = called => (called === name ? refuse(503, 'down') : undefined);
    await d.runAt(MON, '14:00');
    const said = () => d.notes.filter(n => /no exits could be sent/.test(n.message));
    assert.equal(said().length, 0, `${name}: nothing is due`);
    for(const time of LAST_HALF_HOUR) {
      await d.runAt(MON, time);
    }
    assert.equal(said().length, 1, `${name}: ${messages(d)}`);
    assert.match(said()[0].message, /MSFT, NVDA/);
    assert.match(said()[0].message, why);
    assert.deepEqual([said()[0].priority, said()[0].title], ['high', 'Day trader alert']);
    d.at(MON, '16:01');
    await d.run();
    assert.equal(said().length, 1, 'nothing can be sold after the close');
    d.endDay(MON);
    await d.runAt(TUE, '09:30');
    await d.runAt(TUE, '09:45');
    assert.equal(said().length, 2, 'overdue');
    await d.runAt(TUE, '10:01');
    assert.equal(said().length, 3, '30 minutes later');
    /* eslint-enable no-await-in-loop */
  }
});

test('in the last half hour what is not due counts too: it is the last chance for a stop', async (t) => {
  const d = await holding(t, ['NVDA'], {buy: {horizon: 'two_day'}});
  d.ex.fault = called => (called === 'getClock' ? refuse(503) : undefined);
  await d.runAt(MON, '15:25');
  assert.deepEqual(d.notes.filter(n => /no exits could be sent/.test(n.message)), []);
  await d.runAt(MON, '15:31');
  assert.equal(d.notes.filter(n => /no exits could be sent for NVDA/.test(n.message)).length, 1);
});

test('so does one without the lock, the limits or the keys, or that cannot begin; not one the kill switch stopped', async (t) => {
  const said = d => d.notes.filter(n => /no exits could be sent/.test(n.message)).map(n => n.message);
  const locked = await holding(t, ['NVDA']);
  const lock = acquireLock(path.join(locked.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  await locked.runAt(MON, '15:31');
  lock.release();
  assert.match(said(locked)[0], /NVDA.*lock/);
  for(const deps of [{limits: {limits: {}, sha256: 'x'}}, {killSwitchPath: ['']}]) {
    // eslint-disable-next-line no-await-in-loop
    const d = await holding(t, ['NVDA']);
    d.at(MON, '15:31');
    // eslint-disable-next-line no-await-in-loop
    await d.run({deps: {...d.deps, ...deps}});
    assert.equal(said(d).length, 1, JSON.stringify(messages(d)));
  }
  const killed = await holding(t, ['NVDA']);
  fs.writeFileSync(killed.deps.killSwitchPath[0], '');
  await killed.runAt(MON, '15:31');
  assert.deepEqual(said(killed), []);
  // Nothing is held: nothing to say. The calendar is not on disk: the latest there is, is assumed.
  const none = await holding(t, ['NVDA']);
  none.ex.state.prices.NVDA = 170;
  await none.runAt(MON, '13:00');
  await none.runAt(MON, '13:05');
  none.ex.fault = called => (called === 'getClock' ? refuse(503) : undefined);
  await none.runAt(MON, '15:40');
  assert.deepEqual(said(none), []);
  const noCalendar = await holding(t, ['NVDA']);
  fs.writeFileSync(path.join(noCalendar.dirs.stateDir, 'day-calendar.json'), '{');
  noCalendar.ex.fault = called => (called === 'getClock' || called === 'getCalendar' ? refuse(503) : undefined);
  await noCalendar.runAt(MON, '15:40');
  assert.equal(said(noCalendar).length, 1);
});

// ---------------------------------------------------------------- slow (M-1)

test('25 exits with every request taking 5 s: the run ends before the watchdog, with its losses told, and the next goes on', async (t) => {
  const d = await holding(t, SYMBOLS, {prices: {...MANY}, buy: SMALL});
  d.ex.state.prices.ZZZ = 5;
  await d.runAt(MON, '12:50');
  // A loss to be booked and told by the slow run.
  d.ex.state.prices.ZZA = 18;
  await d.runAt(MON, '12:55');
  SYMBOLS.forEach((s) => {
    d.ex.state.prices[s] = Number((d.ex.state.prices[s] * 0.94).toFixed(2));
    d.ex.frozen.add(s);
  });
  d.at(MON, '13:00');
  d.ex.latency = () => 5000;
  const before = Date.now();
  const out = await d.run();
  const took = Date.now() - before;
  t.diagnostic(`took ${took / 1000} s, submitted ${out.submitted}`);
  assert.ok(took < 170e3, `${took}`);
  assert.equal(out.halted, undefined);
  assert.equal(d.ex.stamps[d.ex.stamps.length - 1][1], 'submitOrder', 'nothing is read for the journal any more');
  assert.ok(out.submitted >= 10 && out.submitted < 24, `${out.submitted}`);
  assert.ok(d.notes.some(n => n.thread === 'loss'), 'the loss flush');
  assert.equal(d.events('sells_left_for_next_run').length, 1);
  const left = d.events('sells_left_for_next_run')[0].symbols;
  assert.equal(left.length + out.submitted, 24);
  d.ex.latency = () => 0;
  const next = await d.runAt(MON, '13:05');
  assert.equal(next.submitted, left.length);
  assert.equal(d.sent().filter(x => x[1] === 'sell').length, 25, 'none twice');
});

test('25 exits to be priced again with every request taking 5 s: no cancel is left without its sell for long', async (t) => {
  const d = await manyResting(t, 25);
  d.ex.latency = name => (name === 'cancelOrder' ? 10000 : 5000);
  const before = Date.now();
  const out = await d.run();
  const took = Date.now() - before;
  t.diagnostic(`took ${took / 1000} s, cancelled ${out.cancelled}, submitted ${out.submitted}`);
  assert.ok(took < 170e3, `${took}`);
  assert.equal(out.halted, undefined);
  d.ex.latency = () => 0;
  await d.runAt(MON, '12:45');
  assert.equal(d.open().length, 25);
  assert.equal(new Set(d.open().map(o => o.symbol)).size, 25);
});

test('no cancel for a sell is started late in the run: the sell is withheld, and said', async (t) => {
  const d = await holding(t, ['NVDA', 'MSFT']);
  d.ex.place({tag: 'swg-z-add-0', symbol: 'MSFT', side: 'buy', qty: 1, limit: 300});
  // Reading the account takes 90 s, NVDA's sell 15 s: then it is too late to cancel swing's buy of MSFT.
  d.ex.latency = name => ({getFillActivitiesSince: 45e3, getSnapshots: 45e3, submitOrder: 15e3}[name] || 0);
  await d.runAt(MON, '15:31');
  assert.deepEqual([d.sent().slice(2), d.ex.cancelled], [[['NVDA', 'sell', 'exit']], []]);
  assert.match(d.events('sell_withheld_conflict')[0].reason, /no time left/);
});
