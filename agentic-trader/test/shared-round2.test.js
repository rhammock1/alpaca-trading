/*
 * Shared account, review round 2: what a refused sell means for later cancels, closes that go unrecorded, shares bought today,
 * and the small print. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runReport} = require('../src/report');
const {submitApproved} = require('../src/cycle');
const {recordCancel, recordDone, recordRejection, clearRejections, readConflictCancels} = require('../src/conflict-log');
const {cancelOwnBuys} = require('../src/conflicts');
const {openAccountSession} = require('../src/account-session');
const {planIntents} = require('../src/executor');
const {evaluate} = require('../src/risk-gate');
const {getAgent} = require('../src/agents');
const {PaperBroker, BrokerError, NotSentError} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {readJournal} = require('../src/journal');
const {readPending} = require('../src/pending-alerts');
const {etDate} = require('../src/time');
const {NOW, makeLimits, makeDayLimits, makeSnapshot, openMarket} = require('./helpers');
const h = require('./account-run-helpers');
const {Exchange, migratedState, swingOn, tmp, daysAgo, etDaysAgo} = require('./exchange');

const {buy, hold, writePlan, readPlan, TODAY} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const about = (s, re) => s.notes.filter(n => re.test(n.message));
const rejection = (s, symbol) => events(s, 'gate_rejected').filter(e => e.intent.symbol === symbol).map(e => e.reasons.join('; '));
const sells = ex => ex.sent.filter(o => o[1] === 'sell');
const quiet = {write: () => {}};

/**
 * @description An exchange where swing holds 0.5 SPY (bought at 600, days ago) and day 2.
 * @param {number} [price] SPY now.
 * @returns {Exchange} exchange
 */
function both(price = 560) {
  const ex = new Exchange({prices: {SPY: price, MSFT: 400, NVDA: 180}});
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
  ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 2, price: 590, at: daysAgo(1)});
  return ex;
}

/**
 * @description A swing monitor on it: SPY's stop is 570.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {entries, ...dependency overrides}.
 * @returns {Object} setup with dayDir
 */
function monitorOn(ex, {entries = [hold('SPY', 570, 700)], ...over} = {}) {
  const {dayDir = migratedState(ex, 'day')} = over;
  const now = () => new Date('2026-12-01T22:00:00Z'); // 17:00 in New York: attempts are left
  const s = swingOn(ex, {now, ...over, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries);
  return {...s, dayDir};
}

/**
 * @description Ages every journal record beyond the "just ordered" minute.
 * @param {Object} s Setup.
 */
function ageJournal(s) {
  const file = path.join(s.dirs.logDir, `${TODAY}.jsonl`);
  const old = `"ts":"${new Date(Date.now() - 600e3).toISOString()}"`;
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"ts":"[^"]+"/g, old));
}

const dayBuy = (ex, n) => ex.place({tag: `day-d${n}-entry-0`, symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});

// ---------------------------------------------------------------- N1

test('N1: a submit that failed without being refused never limits the cancels, and the next run sells', async () => {
  const errors = [
    new BrokerError('rate', 429, null), new BrokerError('timeout', 408, null), new BrokerError('key', 401, null),
    new BrokerError('gateway', 502, null), new NotSentError('not sent'), new Error('bug'),
  ];
  for(const err of errors) {
    const ex = both();
    const s = monitorOn(ex);
    const inner = ex.submitOrder.bind(ex);
    let left = 4;
    ex.submitOrder = async (a) => {
      left -= 1;
      if(left >= 0) {
        throw err;
      }
      return inner(a);
    };
    for(let i = 0; i < 5; i += 1) {
      dayBuy(ex, i);
      // eslint-disable-next-line no-await-in-loop
      await runMonitor(s);
    }
    assert.equal(ex.cancelled.length, 5, err.message);
    assert.equal(sells(ex).length, 1, err.message);
    assert.deepEqual(about(s, /beside/), [], err.message);
  }
});

test('N1: only completed cancels after the refusal count: not earlier ones, not unknown or failed ones', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const inner = ex.submitOrder.bind(ex);
  let mode = 'unknown';
  ex.onCancel = () => (mode === 'unknown' ? 'unknown' : undefined);
  ex.submitOrder = async (a) => {
    if(mode === 'refuse') {
      throw new BrokerError('no', 422, null);
    }
    return inner(a);
  };
  dayBuy(ex, 0);
  await runMonitor(s); // unknown: withheld
  mode = 'refuse';
  await runMonitor(s); // cancelled, refused
  mode = 'unknown';
  dayBuy(ex, 1);
  for(let i = 1; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(sells(ex).length, 0, 'withheld while the cancels stay unknown');
  mode = 'ok';
  await runMonitor(s);
  assert.equal(sells(ex).length, 1);
  assert.deepEqual(about(s, /beside/), []);
});

test('N1: at the cap no more is cancelled, and the sell is sent beside the open buy, with a durable alert', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const pending = [];
  s.deps.notify = (message, opts) => {
    pending.push(...readPending(s.dirs.stateDir).map(p => p.id));
    s.notes.push({message, ...opts});
  };
  const tried = [];
  ex.submitOrder = async (a) => {
    tried.push(a.symbol);
    throw new BrokerError('rejected', 403, null);
  };
  for(let i = 0; i < 6; i += 1) {
    dayBuy(ex, i);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(ex.cancelled.length, 3, 'one before the first refusal, two after it');
  assert.equal(tried.length, 6, 'the exit is tried every run');
  assert.equal(about(s, /SPY stop sent beside an open buy/).length, 1);
  assert.ok(pending.some(id => /conflict_cap:SPY/.test(id)), 'durable');
  assert.deepEqual(events(s, 'sell_withheld_conflict'), []);
});

test('N1: a sell that is accepted clears its symbol\'s record', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const inner = ex.submitOrder.bind(ex);
  let refuse = true;
  ex.submitOrder = async (a) => {
    if(refuse) {
      throw new BrokerError('no', 422, null);
    }
    return inner(a);
  };
  for(let i = 0; i < 4; i += 1) {
    dayBuy(ex, i);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(readConflictCancels(s.dirs.stateDir, quiet).rejections.length > 0, true);
  refuse = false;
  await runMonitor(s);
  assert.equal(sells(ex).length, 1);
  assert.deepEqual(readConflictCancels(s.dirs.stateDir, quiet).rejections, []);
});

test('N1, N5: what a failed submit means: refused, perhaps arrived, or neither', async () => {
  const outcome = async (err) => {
    const seen = [];
    await submitApproved({
      approved: [{symbol: 'SPY', side: 'sell', kind: 'stop'}],
      broker: {
        submitOrder: async () => {
          throw err;
        },
      },
      journal: quiet,
      cycleStartedAt: Date.now(),
      killSwitchPath: [path.join(tmp(), 'KS')],
      closing: openMarket(),
      onSent: () => seen.push('sent'),
      onRejected: () => seen.push('refused'),
    });
    return seen.join();
  };
  for(const status of [400, 403, 404, 409, 422]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await outcome(new BrokerError('x', status, null)), 'refused', String(status));
  }
  for(const status of [408, 500, 502, 504]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await outcome(new BrokerError('x', status, null)), 'sent', String(status));
  }
  for(const err of [new BrokerError('x', 401, null), new BrokerError('x', 429, null), new NotSentError('x'), new Error('x')]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await outcome(err), '', err.message);
  }
  assert.equal(await outcome(Object.assign(new NotSentError('x'), {status: 422})), '');
});

test('the conflict log: done cancels, rejections and clearing', () => {
  const dir = tmp();
  const o = {now: new Date(), journal: quiet};
  recordCancel(dir, {orderId: 'a', clientOrderId: 'c', symbol: 'SPY'}, o);
  recordCancel(dir, {orderId: 'b', clientOrderId: 'c', symbol: 'SPY'}, o);
  recordDone(dir, 'b', o);
  assert.deepEqual(readConflictCancels(dir, quiet).cancels.map(c => !!c.doneAt), [false, true]);
  recordRejection(dir, 'SPY', o);
  recordRejection(dir, 'MSFT', o);
  clearRejections(dir, 'SPY', o);
  assert.deepEqual(readConflictCancels(dir, quiet).rejections.map(r => r.symbol), ['MSFT']);
  const empty = tmp();
  clearRejections(empty, 'SPY', o);
  assert.deepEqual(fs.readdirSync(empty), [], 'nothing to clear, nothing written');
});

// ---------------------------------------------------------------- N2

const later = days => etDate(new Date(Date.now() + (days * 86400e3)));

/**
 * @description The market after a session (or on a holiday), as Alpaca's clock, calendar and SPY bar show it.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {isSession, calendar ('down' or rows), bar (date or null), clock ('down')}.
 */
function market(ex, {isSession = true, calendar, bar = TODAY, clock} = {}) {
  const today = {date: TODAY, open: '09:30', close: '13:00'};
  const rows = [{date: etDaysAgo(1), open: '09:30', close: '16:00'}, ...isSession ? [today] : []];
  ex.getCalendar = async (start, end) => {
    if(calendar === 'down') {
      throw new BrokerError('down', 503, null);
    }
    return (calendar || rows).filter(r => r.date >= start && r.date <= end);
  };
  ex.getClock = async () => {
    if(clock === 'down') {
      throw new BrokerError('down', 503, null);
    }
    const next = `${later(2)}T14:30:00Z`;
    return {is_open: false, timestamp: new Date().toISOString(), next_open: next, next_close: next};
  };
  const t = `${bar}T17:00:00Z`;
  const spy = {latestTrade: {p: 600, t}, prevDailyBar: {c: 599}};
  ex.getSnapshots = async () => ({SPY: {...spy, ...bar ? {dailyBar: {c: 600, t}} : {}}});
}
const closeDate = s => JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8')).date;

test('N2: holidays come from the calendar; a missing or stale bar or a clock that fails is no holiday', async () => {
  const cases = [
    // market, skipped, close recorded
    [{}, false, true],
    [{bar: null}, false, true],
    [{bar: etDaysAgo(1)}, false, true],
    [{clock: 'down'}, false, false],
    [{isSession: false}, false, true], // a bar of today says otherwise
    [{isSession: false, bar: etDaysAgo(1)}, true, false],
    [{isSession: false, bar: null}, true, false],
    [{calendar: 'down'}, false, true],
    [{calendar: 'down', bar: etDaysAgo(1)}, true, false], // the fallback
    [{calendar: 'down', bar: null}, false, false],
    [{calendar: 'down', clock: 'down', bar: etDaysAgo(1)}, false, false],
  ];
  for(const [o, skipped, recorded] of cases) {
    const ex = both(600);
    const s = monitorOn(ex);
    market(ex, o);
    // eslint-disable-next-line no-await-in-loop
    const res = await runReport({...s, scheduled: true, attempt: 1});
    assert.equal(res.skipped === 'no_session', skipped, JSON.stringify(o));
    assert.equal(closeDate(s) === TODAY, recorded, JSON.stringify(o));
    assert.deepEqual(about(s, /no close/), [], 'there are attempts left');
  }
});

test('N2: the last attempt of a weekday without a close alerts; on a holiday, or with a close, it does not', async () => {
  for(const [o, alerts] of [[{}, 0], [{isSession: false, bar: etDaysAgo(1)}, 0], [{clock: 'down'}, 1]]) {
    const ex = both(600);
    const s = monitorOn(ex);
    market(ex, o);
    for(const attempt of [3, 4]) {
      // eslint-disable-next-line no-await-in-loop
      await runReport({...s, scheduled: true, attempt});
      if(attempt === 3) {
        assert.equal(about(s, /no close/).length, 0);
      }
    }
    assert.equal(about(s, /no close/).length, alerts, JSON.stringify(o));
  }
  const ex = both(600);
  const s = monitorOn(ex);
  market(ex, {});
  const file = path.join(s.dirs.stateDir, 'cost-basis.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...saved, sleeve: {...saved.sleeve, realizedUnknown: true}}));
  await runReport({...s, scheduled: true, attempt: 4});
  assert.match(about(s, /no close/)[0].message, /sleeve/);

  const late = monitorOn(both(600), {now: () => new Date('2026-12-02T04:40:00Z')}); // 23:40
  market(late.deps.broker, {clock: 'down'});
  await runReport({...late, scheduled: true, attempt: 1});
  assert.equal(about(late, /no close/).length, 1, 'no tick comes after this one');

  const failing = both(600);
  const f = monitorOn(failing);
  market(failing, {});
  failing.getAccount = async () => {
    throw new BrokerError('down', 503, null);
  };
  await assert.rejects(runReport({...f, scheduled: true, attempt: 4}));
  assert.equal(about(f, /no close/).length, 1, 'a report that failed is an attempt too');
  const manual = monitorOn(failing, {now: () => new Date('2026-12-02T04:40:00Z')});
  await assert.rejects(runReport(manual));
  assert.equal(about(manual, /no close/).length, 0, 'only the schedule\'s attempts end');
});

test('N2: the monitor alerts, once a day, that an unknown day P&L stops buys', async () => {
  const ex = both(600);
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)]});
  fs.writeFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), JSON.stringify({date: etDaysAgo(7), equityUsd: 5000}));
  await runMonitor(s);
  await runMonitor(s);
  const [alert, ...more] = about(s, /no recent close/i);
  assert.match(alert.message, /No buys: no recent close \(the last close is from/);
  assert.deepEqual(more, []);
  const fine = both(600);
  const t = monitorOn(fine, {entries: []});
  await runMonitor(t);
  assert.deepEqual(about(t, /no recent close/i), []);
  const u = monitorOn(fine, {entries: []});
  const file = path.join(u.dirs.stateDir, 'cost-basis.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...saved, sleeve: {...saved.sleeve, realizedUnknown: true}}));
  await runMonitor(u);
  assert.deepEqual(about(u, /no recent close/i), [], 'an unknown sleeve is not about the close');
});

test('N2: getCalendar asks Alpaca for a range of days, retries like any read, and refuses anything but a list', async () => {
  const urls = [];
  let replies = [];
  const broker = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async (url, init) => {
    urls.push([init.method, url]);
    const r = replies.shift();
    return {ok: r.status === 200, status: r.status, text: async () => r.text};
  }, async () => {});
  const row = {date: '2026-11-27', open: '09:30', close: '13:00'};
  replies = [{status: 503, text: ''}, {status: 200, text: JSON.stringify([row])}];
  assert.deepEqual(await broker.getCalendar('2026-11-26', '2026-11-27'), [row]);
  assert.equal(urls.length, 2);
  assert.deepEqual(urls[0], ['GET', 'https://paper-api.alpaca.markets/v2/calendar?start=2026-11-26&end=2026-11-27']);
  replies = [{status: 200, text: '{"message":"x"}'}];
  await assert.rejects(broker.getCalendar('2026-11-26', '2026-11-27'), /calendar/);
  for(const bad of [['2026-11-26'], ['2026-11-26', 'x&y=1'], [null, '2026-11-27']]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(async () => broker.getCalendar(...bad), /date/);
  }
  const fixture = await new FixtureBroker().getCalendar('2026-11-27', '2026-11-30');
  assert.deepEqual(fixture.map(r => r.date), ['2026-11-27', '2026-11-30'], 'weekdays');
});

// ---------------------------------------------------------------- S1

test('S1, Q1: shares bought today stay, older ones are sold, and the own add is cancelled', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const o = ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565});
  ex.fill(o, {qty: 0.1});
  await runMonitor(s);
  assert.deepEqual(sells(ex).map(x => [x[2], x[3]]), [['stop', 0.5]]);
  assert.deepEqual(ex.cancelled.map(c => c.clientOrderId), ['swg-c9-add-0']);
  assert.deepEqual(rejection(s, 'SPY'), []);
  ex.open.forEach(x => ex.fill(x));
  ageJournal(s);
  await runMonitor(s);
  assert.equal(sells(ex).length, 1, 'the rest is sold tomorrow');
  assert.deepEqual(rejection(s, 'SPY'), ['shares bought today cannot be sold today (day-trade / PDT avoidance)']);
});

test('S1, Q1b: an add that fills during the cancel, then a refused sell: the next run sells what is allowed', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const o = ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565});
  ex.onCancel = () => {
    ex.fill(o, {qty: 0.1});
    o.status = 'canceled';
    return {...o};
  };
  const inner = ex.submitOrder.bind(ex);
  ex.submitOrder = async () => {
    throw new BrokerError('x', 422, null);
  };
  await runMonitor(s);
  ex.submitOrder = inner;
  ex.onCancel = null;
  await runMonitor(s);
  assert.deepEqual(sells(ex).map(x => x[3]), [0.5]);
});

test('S1: sold shares whose fills lag are not sold again, nor are today\'s in their place', async () => {
  const ex = both();
  const s = monitorOn(ex);
  ex.trade({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, price: 565});
  ex.trade({tag: 'swg-c9-trim-0', symbol: 'SPY', side: 'sell', qty: 0.5, price: 566, hidden: true});
  await runMonitor(s);
  assert.deepEqual(sells(ex), []);
});

test('S1: with nothing older the sell is refused as before, but the own open buy is cancelled and its entry closed', async () => {
  const ex = new Exchange({prices: {SPY: 560, MSFT: 400, NVDA: 180}});
  const reviewBy = h.addDays(TODAY, 10);
  const add = {...buy('SPY', 600, 350), id: 'add-1', exitPlan: {stopPrice: 570, targetPrice: 700, reviewBy}};
  for(const dryRun of [true, false]) {
    const s = monitorOn(ex, {entries: [add]});
    const o = ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565});
    ex.fill(o, {qty: 0.1});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor({dryRun, ...s});
    assert.deepEqual(sells(ex), []);
    assert.match(rejection(s, 'SPY')[0], /^shares bought today cannot be sold today/);
    assert.equal(ex.cancelled.length, dryRun ? 0 : 1, String(dryRun));
    assert.equal(readPlan(s.dirs).entries[0].action, dryRun ? 'buy' : 'hold');
    if(dryRun) {
      ex.state.orders = [];
      ex.state.fills = [];
      assert.deepEqual(events(s, 'conflict_cancel_dry_run').map(e => e.symbol), ['SPY']);
    }
  }
});

test('S1: the own buy is cancelled only for an exit refused as same-day: not for another refusal, nor another symbol', async () => {
  const cases = {
    'market closed': (ex) => {
      ex.state.clock.is_open = false;
    },
    'kill switch': (ex, s) => {
      s.deps.notify = () => {};
      const inner = ex.getSnapshots.bind(ex);
      ex.getSnapshots = async (...a) => {
        fs.writeFileSync(s.deps.killSwitchPath, '');
        return inner(...a);
      };
    },
    'no trigger': (ex) => {
      ex.state.prices.SPY = 600;
    },
  };
  for(const [name, change] of Object.entries(cases)) {
    const ex = new Exchange({prices: {SPY: 560, MSFT: 400, NVDA: 180}});
    const s = monitorOn(ex);
    const o = ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565});
    ex.fill(o, {qty: 0.1});
    change(ex, s);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(ex.cancelled, [], name);
  }
  const ex = new Exchange({prices: {SPY: 560, MSFT: 400, NVDA: 180}});
  const s = monitorOn(ex);
  ex.fill(ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565}));
  ex.place({tag: 'swg-c9-entry-1', symbol: 'MSFT', side: 'buy', qty: 0.1, limit: 300});
  ex.place({tag: 'day-c9-entry-1', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 300});
  ex.place({tag: 'manual', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 300});
  await runMonitor(s);
  assert.deepEqual(ex.cancelled, [], 'only its own, only in that symbol');
});

test('S1: every full exit that is due cancels the own buy; a trim or a buy intent never does', async () => {
  const due = {
    stop: [hold('SPY', 570, 700)],
    target: [hold('SPY', 100, 550)],
    exit: [{...hold('SPY', 1, 900), action: 'exit'}],
    trim: [{...hold('SPY', 1, 900), action: 'trim', targetUsd: 0}],
  };
  for(const [kind, entries] of Object.entries(due)) {
    const ex = new Exchange({prices: {SPY: 560, MSFT: 400, NVDA: 180}});
    const s = monitorOn(ex, {entries});
    ex.fill(ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565}), {qty: 0.1});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.match(rejection(s, 'SPY')[0], /^shares bought today/, kind);
    assert.equal(ex.cancelled.length, kind === 'trim' ? 0 : 1, kind);
  }
  const ex = new Exchange({prices: {SPY: 560}});
  ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565});
  const p = {allOpenOrders: await ex.getOpenOrders(), broker: ex, agent: getAgent('swing'), journal: quiet};
  const intents = [{symbol: 'SPY', side: 'buy', kind: 'stop'}, {symbol: 'SPY', side: 'sell', kind: 'trim'}];
  assert.deepEqual(await cancelOwnBuys({...p, intents}), {cancelled: [], failed: []});
});

test('S1: an own buy that cannot be cancelled while its exit is due is alerted', async () => {
  const ex = new Exchange({prices: {SPY: 560, MSFT: 400, NVDA: 180}});
  const s = monitorOn(ex);
  ex.fill(ex.place({tag: 'swg-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.2, limit: 565}), {qty: 0.1});
  ex.onCancel = () => 'unknown';
  await runMonitor(s);
  await runMonitor(s);
  assert.equal(about(s, /SPY.*own open buy.*not cancelled/).length, 1);
});

test('S1: the gate and the executor, in exact units', () => {
  const held = (qty, available = qty) => [{symbol: 'MSFT', qty, qty_available: available, side: 'long', asset_class: 'us_equity', market_value: '420'}];
  const intent = {symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  const gate = (qty, over, limits = makeLimits(), agent = getAgent('swing')) => {
    const intents = [{...intent, qty}];
    return evaluate({intents}, makeSnapshot({agentId: agent.id, ...over}), limits, {now: NOW, agent});
  };
  const day = {symbolsBoughtToday: ['MSFT']};
  const cases = [
    // held, available, bought today, sell, approved
    ['0.6', '0.6', '0.1', 0.5, true],
    ['0.6', '0.6', '0.1', 0.500000001, false],
    ['0.3', '0.3', '0.1', 0.2, true], // 0.3 - 0.1 is not 0.2 in floating point
    ['0.6', '0.1', '0.1', 0.1, false],
    ['0.1', '0.1', '0.1', 0.1, false],
    ['0.6', '0.1', '0.5', 0.1, false], // less available than was bought today
    ['0.6', '0.6', '0', 0.6, true], // bought, but not in the position yet
    ['0.6', '0.6', undefined, 0.6, true],
    ['0.6', '0.6', null, 0.5, false],
    ['0.6', '0.6', 'x', 0.5, false],
    ['0.6', '0.6', 0.1, 0.5, false],
  ];
  for(const [qty, available, bought, sell, ok] of cases) {
    const over = {positions: held(qty, available), ...day, boughtTodayQty: bought === undefined ? {} : {MSFT: bought}};
    const res = gate(sell, over);
    assert.equal(res.approved.length === 1, ok, JSON.stringify([qty, available, bought, sell, res.rejected]));
    if(!ok) {
      const [reason, ...more] = res.rejected[0].reasons;
      const isPartly = bought === '0.1' && available === '0.6';
      assert.deepEqual(more, []);
      assert.match(reason, isPartly ? /^sell qty .* exceeds the 0\.5 held since before today: shares bought/
        : /^shares bought today cannot be sold today/);
    }
  }
  assert.equal(gate(0.5, {positions: held('0.6'), ...day}).approved.length, 0, 'quantities unknown: the whole symbol waits');
  const off = makeDayLimits(); // only a sandbox-only agent may have the rule off
  assert.equal(gate(0.6, {positions: held('0.6'), ...day, boughtTodayQty: {MSFT: '0.6'}}, off, getAgent('day')).approved.length, 1);

  const plan = kind => ({
    stop: {entries: [hold('MSFT', 430, 900)]},
    target: {entries: [hold('MSFT', 100, 400)]},
    exit: {entries: [{...hold('MSFT', 1, 900), action: 'exit'}]},
    trim: {entries: [{...hold('MSFT', 1, 900), action: 'trim', targetUsd: 0}]},
  }[kind]);
  const planned = (kind, bought, limits = makeLimits(), agent = getAgent('swing')) => {
    const over = {agentId: agent.id, positions: held('0.6'), ...day, boughtTodayQty: {MSFT: bought}};
    return planIntents(plan(kind), makeSnapshot(over), limits, {agent}).intents.map(i => [i.kind, i.qty]);
  };
  for(const kind of ['stop', 'target', 'exit', 'trim']) {
    assert.deepEqual(planned(kind, '0.1'), [[kind, 0.5]], kind);
  }
  assert.deepEqual(planned('stop', '0.6'), [['stop', 0.6]], 'for the gate to refuse, and say so');
  assert.deepEqual(planned('stop', '0.1', off, getAgent('day')), [['stop', 0.6]]);
});

// ---------------------------------------------------------------- N3, N6

test('N3: a list read that was overtaken by a new look is not shared with it', async () => {
  const ex = both(600);
  ex.extra.SPY = 1; // a second look, which must read anew
  const s = monitorOn(ex, {deadlines: {otherSyncMs: 30, otherSlowMs: 1000}});
  const inner = ex.getFillActivitiesSince.bind(ex);
  const dayFile = path.join(s.dayDir, 'cost-basis.json');
  const day = JSON.parse(fs.readFileSync(dayFile, 'utf8'));
  day.sleeve.startDate = etDaysAgo(25);
  fs.writeFileSync(dayFile, JSON.stringify(day));
  let n = 0;
  ex.getFillActivitiesSince = async (...a) => {
    const isDay = a[0].getTime() < daysAgo(15).getTime();
    n += isDay ? 1 : 0;
    const rows = await inner(...a);
    if(isDay && n === 1) {
      await h.sleep(60); // given up, then answers with rows from before the next fill
      return rows;
    }
    return rows;
  };
  const positions = ex.getPositions.bind(ex);
  ex.getPositions = async () => {
    await h.sleep(50);
    return positions();
  };
  const session = await openAccountSession({
    broker: ex,
    agent: getAgent('swing'),
    stateDir: s.dirs.stateDir,
    otherStateDir: s.dayDir,
    logDir: s.dirs.logDir,
    journal: quiet,
    alertCtx: {stateDir: s.dirs.stateDir, journal: quiet, isDry: true, notify: () => {}},
    persist: false,
    deadlines: {otherSyncMs: 30, otherSlowMs: 1000, lookupMs: 5, lookupTotalMs: 20},
  });
  const before = (await session.raw.getFillActivitiesSince(daysAgo(20))).length;
  session.raw.refreshAll();
  await h.sleep(60);
  ex.trade({tag: 'day-c8-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400});
  assert.equal((await session.raw.getFillActivitiesSince(daysAgo(20))).length, before + 1);
});

test('N6: a booking that fails after the second sync halts buys and is alerted as what it is', async () => {
  const ex = both(600);
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)]});
  const inner = ex.getPositions.bind(ex);
  let n = 0;
  ex.getPositions = async () => {
    n += 1;
    if(n === 1) {
      ex.trade({tag: 'swg-c5-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400});
      fs.writeFileSync(path.join(s.dirs.stateDir, 'fills-seen.json'), '{garbage');
    }
    return inner();
  };
  await runMonitor(s);
  assert.equal(n, 2);
  assert.deepEqual(ex.sent, []);
  assert.match(rejection(s, 'NVDA').join(), /fill reconcile failed/);
  assert.equal(about(s, /fill reconcile failed/).length, 1);
  assert.deepEqual(about(s, /disagree/), []);
});
