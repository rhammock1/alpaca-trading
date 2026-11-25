/*
 * Shared account, review round 1: the account check that fails part-way, slow reads of the other agent, the day's close,
 * own resting buys, repeated cancels, and what they count for. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {buildDailyReport, runReport} = require('../src/report');
const {snapshotSleeve} = require('../src/cycle');
const {reportDue, closeRecordedToday, scheduledReportAttempts, MAX_SCHEDULED_REPORT_ATTEMPTS} = require('../src/schedule-window');
const {recordCancel, recordRejection, readConflictCancels} = require('../src/conflict-log');
const {resolveConflicts} = require('../src/conflicts');
const {planIntents} = require('../src/executor');
const {evaluate} = require('../src/risk-gate');
const {getAgent} = require('../src/agents');
const {BrokerError} = require('../src/broker');
const {readJournal} = require('../src/journal');
const {readPending} = require('../src/pending-alerts');
const {etDate} = require('../src/time');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');
const h = require('./account-run-helpers');
const {Exchange, migratedState, daySync, swingOn, tmp, daysAgo, etDaysAgo} = require('./exchange');

const {buy, hold, writePlan, readPlan, sleep, TODAY} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const about = (s, re) => s.notes.filter(n => re.test(n.message));
const rejection = (s, symbol) => events(s, 'gate_rejected').filter(e => e.intent.symbol === symbol).map(e => e.reasons.join('; '));
const sides = ex => ex.sent.map(o => o.slice(0, 2));
const down = () => new BrokerError('down', 503, null);

/**
 * @description An exchange where swing holds 0.5 SPY (bought at 600) and day 2.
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
 * @description A swing monitor on it: SPY's stop is 570, and NVDA is to be bought.
 * @param {Exchange} ex Exchange.
 * @param {Object} [o] {entries, drop, ...dependency overrides}.
 * @returns {Object} setup with dayDir
 */
function monitorOn(ex, {entries = [hold('SPY', 570, 700), buy('NVDA', 185, 60)], ...over} = {}) {
  const {dayDir = migratedState(ex, 'day')} = over;
  const s = swingOn(ex, {...over, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries);
  return {...s, dayDir};
}

/**
 * @description Makes some calls of a method fail.
 * @param {Object} ex Exchange.
 * @param {string} name Method.
 * @param {Function} fails (call number, from 1) => boolean.
 * @returns {{n: number}} counter
 */
function failing(ex, name, fails) {
  const inner = ex[name].bind(ex);
  const calls = {n: 0};
  ex[name] = async (...a) => {
    calls.n += 1;
    if(fails(calls.n)) {
      throw down();
    }
    return inner(...a);
  };
  return calls;
}

// ---------------------------------------------------------------- C1

test('C1: a short symbol stays frozen, and alerted, when any one read of the positions fails', async () => {
  for(const failAt of [null, 1, 2, 3]) {
    const ex = both();
    ex.extra.SPY = -1;
    const s = monitorOn(ex);
    failing(ex, 'getPositions', n => n === failAt);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(ex.sent, [], `read ${failAt}`);
    assert.deepEqual(rejection(s, 'SPY'), ['account check: symbol short'], `read ${failAt}`);
    assert.equal(about(s, /SHORT/).length, 1, `read ${failAt}`);
  }
});

test('C1: what the first look proved stands when the second cannot read the positions; buys wait, others sell', async () => {
  const ex = both();
  ex.extra.SPY = -1;
  ex.trade({tag: 'swg-c2-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 420, at: daysAgo(3)});
  const s = monitorOn(ex, {entries: [hold('SPY', 570, 700), hold('MSFT', 410, 500), buy('NVDA', 185, 60)]});
  failing(ex, 'getPositions', n => n >= 2);
  await runMonitor(s);
  assert.deepEqual(sides(ex), [['MSFT', 'sell']], 'the positions that were compared are the ones that were traded on');
  assert.match(rejection(s, 'NVDA').join(), /second look/);
  assert.equal(about(s, /second look/).length, 1);
});

test('C1: positions that cannot be read are never traded on', async () => {
  const ex = both();
  const s = monitorOn(ex);
  failing(ex, 'getPositions', () => true);
  const res = await runMonitor(s);
  assert.equal(res.halted, 'snapshot failed');
  assert.deepEqual(ex.sent, []);
});

test('C1: one failed read of sound positions costs nothing', async () => {
  const ex = both();
  const s = monitorOn(ex);
  failing(ex, 'getPositions', n => n === 1);
  await runMonitor(s);
  assert.deepEqual(sides(ex), [['SPY', 'sell'], ['NVDA', 'buy']]);
  assert.deepEqual(about(s, /check/), []);
});

test('C1: with the other agent\'s book unknown, a symbol is frozen only if Alpaca has less than swing alone owns', async () => {
  for(const [extra, sold] of [[-2.3, 0], [-2, 1], [0, 1]]) {
    const ex = both();
    ex.extra.SPY = extra;
    const s = monitorOn(ex);
    fs.writeFileSync(path.join(s.dayDir, 'ledger.jsonl'), '{"garbage": true}\n');
    failing(ex, 'getPositions', n => n === 1);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(ex.sent.length, sold, String(extra));
    assert.equal(about(s, /SHORT/).length, 1 - sold);
  }
});

test('I3: an unreadable row that is gone on the second look is no reason to stop buying', async () => {
  const ex = both();
  const inner = ex.getPositions.bind(ex);
  let n = 0;
  ex.getPositions = async () => {
    n += 1;
    return [...await inner(), ...n === 1 ? [{symbol: null, qty: '1'}] : []];
  };
  const s = monitorOn(ex);
  await runMonitor(s);
  assert.deepEqual(sides(ex), [['SPY', 'sell'], ['NVDA', 'buy']]);
});

// ---------------------------------------------------------------- I2

// The real waits, a thousandth of the size.
const FAST = {otherSyncMs: 20, otherSlowMs: 5, lookupMs: 5, lookupTotalMs: 20};

/**
 * @description A getOrder that answers (or fails) as late as Alpaca's retried timeouts do, scaled as FAST is.
 * @param {Exchange} ex Exchange.
 * @returns {{n: number}} counter
 */
function slowLookups(ex) {
  const calls = {n: 0};
  ex.getOrder = async () => {
    calls.n += 1;
    await sleep(62);
    throw new BrokerError('timeout', 504, null);
  };
  return calls;
}

/**
 * @description Runs a monitor under a watchdog of a thousandth of the real one's time.
 * @param {Object} s Setup.
 * @returns {Promise<boolean>} whether the watchdog fired
 */
async function fires(s) {
  let fired = false;
  s.deps.accountLock = {
    waitMs: 0,
    watchdogMs: 180,
    exit: () => {
      fired = true;
    },
  };
  await runMonitor(s);
  return fired;
}

test('I2: slow order lookups never spend the watchdog\'s time: the stop goes out, every run', async () => {
  for(const kind of ['unknown fills', 'day orders gone from the lists']) {
    for(let run = 0; run < 3; run += 1) {
      const ex = both();
      const s = monitorOn(ex, {deadlines: FAST});
      if(kind === 'unknown fills') {
        const at = new Date(Date.now() - 3600e3).toISOString();
        const row = {activity_type: 'FILL', symbol: 'MSFT', side: 'buy', qty: '1', price: '400', transaction_time: at};
        for(let i = 0; i < 30; i += 1) {
          ex.state.fills.push({...row, id: `z${i}`, order_id: `gone-${i}`});
        }
      } else {
        for(let i = 0; i < 5; i += 1) {
          ex.place({tag: `day-q${i}-entry-0`, symbol: 'MSFT', side: 'buy', qty: 1, limit: 300, at: daysAgo(8)});
        }
        // eslint-disable-next-line no-await-in-loop
        await daySync(ex, s.dayDir);
        ex.state.orders.filter(o => /^day-q/.test(o.client_order_id)).forEach((o) => {
          o.status = 'expired';
        });
      }
      const lookups = slowLookups(ex);
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await fires(s), false, kind);
      assert.ok(ex.sent.some(o => o[0] === 'SPY' && o[2] === 'stop'), kind);
      if(kind !== 'unknown fills') {
        assert.equal(lookups.n, 0, 'day\'s orders are looked up by day');
      }
    }
  }
});

test('I2: a day sync that hangs is given up: buys wait, the stop goes; it is not tried again after a slow first one', async () => {
  const ex = both();
  ex.extra.SPY = 1; // a second look is due
  const s = monitorOn(ex, {deadlines: FAST});
  let hung = 0;
  const inner = ex.getOrdersSince.bind(ex);
  ex.getOrdersSince = async (...a) => {
    if(a[0].getTime() < daysAgo(15).getTime()) { // only day's sync reaches that far back
      hung += 1;
      return new Promise(() => {});
    }
    return inner(...a);
  };
  const day = JSON.parse(fs.readFileSync(path.join(s.dayDir, 'cost-basis.json'), 'utf8'));
  day.sleeve.startDate = etDaysAgo(40); // reaches further back than swing's sync, so nothing can be shared
  fs.writeFileSync(path.join(s.dayDir, 'cost-basis.json'), JSON.stringify(day));
  await runMonitor(s);
  assert.deepEqual(sides(ex), [['SPY', 'sell']]);
  assert.equal(hung, 1);
  assert.match(rejection(s, 'NVDA').join(), /day agent/);
  assert.equal(about(s, /the day agent's books could not be read/).length, 1);
});

test('I2: a day sync that answered late is not made a second time', async () => {
  // Slow is far from fast in both cases, however busy this Mac is.
  for(const [delay, otherSlowMs, times] of [[40, 5, 1], [0, 20000, 2]]) {
    const ex = both();
    ex.extra.SPY = 1; // a second look is due
    const s = monitorOn(ex, {deadlines: {...FAST, otherSyncMs: 20000, otherSlowMs}});
    const inner = ex.getOrdersSince.bind(ex);
    let n = 0;
    ex.getOrdersSince = async (...a) => {
      if(a[0].getTime() < daysAgo(15).getTime() && a[1] === undefined) {
        n += 1;
        await sleep(delay);
      }
      return inner(...a);
    };
    const file = path.join(s.dayDir, 'cost-basis.json');
    const day = JSON.parse(fs.readFileSync(file, 'utf8'));
    day.sleeve.startDate = etDaysAgo(25); // further back than swing's sync, so its reads are its own
    fs.writeFileSync(file, JSON.stringify(day));
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(n, times, `${delay} ms`);
    assert.deepEqual(sides(ex), [['SPY', 'sell'], ['NVDA', 'buy']]);
  }
});

test('C1: a positions read that failed slowly is not tried again: the watchdog\'s time is for the exits', async () => {
  const ex = both();
  const s = monitorOn(ex, {deadlines: FAST});
  let n = 0;
  ex.getPositions = async () => {
    n += 1;
    await sleep(40);
    throw down();
  };
  const res = await runMonitor(s);
  assert.equal(res.halted, 'snapshot failed');
  assert.equal(n, 1);
});

test('a fill that a second sync brings in is booked before anything else, so buys go on', async () => {
  const ex = both(600);
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)]});
  const inner = ex.getPositions.bind(ex);
  let n = 0;
  ex.getPositions = async () => {
    n += 1;
    if(n === 1) {
      ex.trade({tag: 'swg-c5-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400}); // after the first sync
    }
    return inner();
  };
  await runMonitor(s);
  assert.equal(n, 2);
  assert.deepEqual(sides(ex), [['NVDA', 'buy']], rejection(s, 'NVDA').join());
  const {book} = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'cost-basis.json'), 'utf8'));
  assert.ok(book.MSFT);
});

test('M5: a shared list is narrowed to what was asked for: sales settled long ago count as settled', async () => {
  const ex = both(600);
  ex.trade({tag: 'day-c2-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400, at: daysAgo(6)});
  ex.trade({tag: 'day-c3-target-0', symbol: 'MSFT', side: 'sell', qty: 1, price: 400, at: daysAgo(4.6)});
  const money = {cash: '420', buying_power: '420', non_marginable_buying_power: '420'};
  Object.assign(ex.state.account, money);
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)]});
  await runMonitor(s);
  assert.equal(events(s, 'account_snapshot')[0].settledCashUsd, 420);
  assert.deepEqual(sides(ex), [['NVDA', 'buy']]);
});

test('bought today is known from the ledger when the fills cannot be read again', async () => {
  const ex = both();
  const o = ex.place({tag: 'swg-c5-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 560, at: daysAgo(1)});
  ex.fill(o);
  const young = id => migratedState(ex, id, {startDaysAgo: 2});
  const s = monitorOn(ex, {stateDir: young('swing'), dayDir: young('day')});
  const inner = ex.getFillActivitiesSince.bind(ex);
  ex.getFillActivitiesSince = async (...a) => {
    if(a[0].getTime() < daysAgo(3.9).getTime()) {
      throw down();
    }
    return inner(...a);
  };
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(x => [x[1], x[3]]), [['sell', 0.5]], 'the 0.1 bought today stays');
});

test('another agent\'s cancelled buy closes nothing in swing\'s plan', async () => {
  const ex = both();
  const add = {...buy('SPY', 500, 350), id: 'add-1', action: 'add', exitPlan: {stopPrice: 570, targetPrice: 700, reviewBy: TODAY}};
  const s = monitorOn(ex, {entries: [add]});
  ex.place({tag: 'day-c9-entry-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
  await runMonitor(s);
  assert.equal(ex.cancelled.length, 1);
  assert.deepEqual(sides(ex), [['SPY', 'sell']]);
  assert.equal(readPlan(s.dirs).entries[0].action, 'add');
});

test('I2: swing\'s sync is repeated in memory only when it was the saving that failed', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const calls = failing(ex, 'getFillActivitiesSince', () => true);
  const res = await runMonitor(s);
  assert.equal(res.halted, 'attribution sync failed');
  assert.equal(calls.n, 1);
});

// ---------------------------------------------------------------- I1

const tomorrow = () => etDate(new Date(Date.now() + 86400e3));
const at = (day, hhmm) => `${day}T${hhmm}:00-05:00`;

/**
 * @description The market and SPY's bar as Alpaca would show them.
 * @param {Exchange} ex Exchange.
 * @param {string} when 'open', 'before', 'after' or 'holiday'.
 */
function market(ex, when) {
  const isToday = when === 'before';
  ex.state.clock = {
    is_open: when === 'open',
    timestamp: new Date().toISOString(),
    next_open: at(isToday ? TODAY : tomorrow(), isToday ? '23:59' : '09:30'),
    next_close: at(tomorrow(), '13:00'),
  };
  const bar = when === 'holiday' || when === 'before' ? etDaysAgo(1) : TODAY;
  const session = {date: TODAY, open: '09:30', close: '16:00'};
  ex.state.calendar = when === 'holiday' ? [] : [session];
  const t = `${bar}T17:00:00Z`;
  ex.getSnapshots = async () => ({SPY: {latestTrade: {p: 600, t}, dailyBar: {c: 600, t}, prevDailyBar: {c: 599}}});
}
const closeOf = s => JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8'));

test('I1: a close is recorded only after a session that took place today has ended', async () => {
  for(const [when, recorded] of [['open', false], ['before', false], ['holiday', false], ['after', true]]) {
    const ex = both(600);
    const s = monitorOn(ex);
    market(ex, when);
    // eslint-disable-next-line no-await-in-loop
    await runReport(s);
    assert.equal(closeOf(s).date === TODAY, recorded, when);
    assert.equal(closeRecordedToday(new Date(), s.dirs.stateDir), recorded, when);
    const [r] = events(s, 'report').slice(-1);
    assert.equal(r.closeRecorded, recorded, when);
  }
  const early = both(600);
  const e = monitorOn(early);
  market(early, 'after');
  early.state.clock.next_open = at(TODAY, '23:59'); // before the open, though SPY has traded (extended hours)
  await runReport(e);
  assert.equal(closeRecordedToday(new Date(), e.dirs.stateDir), false);
  for(const clock of [null, {}, {is_open: false}, {is_open: 'no', next_open: at(tomorrow(), '09:30')}]) {
    const ex = both(600);
    const s = monitorOn(ex);
    market(ex, 'after');
    ex.getClock = async () => clock;
    // eslint-disable-next-line no-await-in-loop
    await runReport(s);
    assert.equal(closeRecordedToday(new Date(), s.dirs.stateDir), false, JSON.stringify(clock));
  }
  const ex = both(600);
  const s = monitorOn(ex);
  market(ex, 'after');
  ex.getClock = async () => {
    throw down();
  };
  assert.ok((await runReport(s)).md.length > 0, 'a clock that cannot be read costs the close, not the report');
  assert.equal(closeRecordedToday(new Date(), s.dirs.stateDir), false);
});

test('I1: the first close of the day stands; a later report does not move it', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  market(ex, 'after');
  await runReport(s);
  const first = closeOf(s).equityUsd;
  ex.state.prices.SPY = 500; // after-hours trading
  await runReport(s);
  assert.equal(closeOf(s).equityUsd, first);
});

test('I1: one phone report a day, and one more if the one sent lacked the close', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  const phone = () => about(s, /./).filter(n => n.thread === 'report').length;
  market(ex, 'open');
  await runReport(s);
  assert.equal(phone(), 1);
  await runReport(s);
  assert.equal(phone(), 1, 'the close is still missing');
  market(ex, 'after');
  await runReport(s);
  assert.equal(phone(), 2);
  await runReport(s);
  assert.equal(phone(), 2);

  const t = monitorOn(both(600));
  market(t.deps.broker, 'after');
  const {notify} = t.deps;
  t.deps.notify = () => ({sent: false, reason: 'phone out of reach'});
  await runReport(t);
  t.deps.notify = notify;
  await runReport(t);
  assert.equal(about(t, /./).filter(n => n.thread === 'report').length, 1, 'one that did not get out is tried again');
});

test('I1: a report that keeps failing alerts once a day', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  ex.getAccount = async () => {
    throw down();
  };
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runReport(s), /down/);
  }
  assert.equal(events(s, 'report_error').length, 3);
  assert.equal(about(s, /Daily report failed/).length, 1);
});

test('I1: the schedule retries until the close is recorded, at most 4 times; weekends never', () => {
  const est = (hhmm, day = '2026-11-24') => new Date(`${day}T${hhmm}:00-05:00`);
  assert.equal(MAX_SCHEDULED_REPORT_ATTEMPTS, 4);
  assert.deepEqual(reportDue(est('16:20'), false, 0), {due: true});
  assert.deepEqual(reportDue(est('18:00'), false, 3), {due: true});
  assert.deepEqual(reportDue(est('18:30'), false, 4), {due: false, reason: 'attempts_exhausted'});
  assert.deepEqual(reportDue(est('18:30'), true, 1), {due: false, reason: 'already_done'});
  assert.equal(reportDue(est('18:30', '2026-11-28'), false, 0).reason, 'outside_window');
  const dir = tmp();
  assert.equal(closeRecordedToday(est('17:00'), dir), false);
  for(const text of ['{garbage', 'null', '{"date":"2026-11-23","equityUsd":1}']) {
    fs.writeFileSync(path.join(dir, 'sleeve-close.json'), text);
    assert.equal(closeRecordedToday(est('17:00'), dir), false, text);
  }
  fs.writeFileSync(path.join(dir, 'sleeve-close.json'), '{"date":"2026-11-24","equityUsd":1}');
  assert.equal(closeRecordedToday(est('17:00'), dir), true);
  fs.writeFileSync(path.join(dir, '2026-11-24.jsonl'), ['report_scheduled_attempt', 'report', 'report_scheduled_attempt']
    .map(event => `${JSON.stringify({event})}\n`).join(''));
  assert.equal(scheduledReportAttempts(est('17:00'), dir), 2);
});

test('I1: a scheduled report on a weekday without a session does nothing', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  market(ex, 'holiday');
  const res = await runReport({...s, scheduled: true});
  assert.equal(res.skipped, 'no_session');
  assert.deepEqual(fs.readdirSync(s.dirs.reportDir), []);
  assert.deepEqual(s.notes, []);
  assert.equal(events(s, 'report_skipped_schedule')[0].reason, 'no_session');
  const manual = await runReport(s);
  assert.ok(manual.md.length > 0, 'asked for by hand, it is made');
});

// ---------------------------------------------------------------- I3: the report

test('I3: the report\'s sleeve is unknown while own fills lag, and while a symbol of it is short', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  ex.trade({tag: 'swg-c2-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, hidden: true});
  market(ex, 'after');
  const {md} = await runReport(s);
  assert.match(md, /Sleeve: unknown \(fills not in the ledger yet: MSFT\)/);
  assert.equal(closeRecordedToday(new Date(), s.dirs.stateDir), false);

  const short = both(600);
  short.extra.SPY = -1;
  const t = monitorOn(short);
  market(short, 'after');
  assert.match((await runReport(t)).md, /Sleeve: unknown \(account check: SPY short\)/);
});

test('I-1: the report says of which symbols fills are not booked yet, and states nothing that depends on them', async () => {
  const ex = both(600);
  const s = monitorOn(ex);
  const whole = await runReport(s);
  assert.doesNotMatch(whole.md + whole.lines.join(), /not booked/);
  ex.trade({tag: 'swg-c2-stop-0', symbol: 'SPY', side: 'sell', qty: 0.5, price: 590, hidden: true});
  ex.trade({tag: 'swg-c3-entry-0', symbol: 'MSFT', side: 'buy', qty: 0.1, price: 400, hidden: true});
  const {md, lines} = await runReport(s);
  assert.match(md, /^- SPY: .* \| \*\*its latest fills are not booked yet\*\*$/m);
  assert.match(md, /^- MSFT: its latest fills are not booked yet$/m);
  const realized = md.slice(md.indexOf('## Realized today'), md.indexOf('## Orders'));
  assert.match(realized, /- The latest fills of MSFT, SPY are not booked yet: what they realized is missing/);
  assert.doesNotMatch(realized, /- none/);
  assert.match(lines[0], /the latest fills of MSFT, SPY are not booked yet/);
  assert.doesNotMatch(lines[0], /realized/);
  assert.match(lines[1], /^Losses unknown: the latest fills of MSFT, SPY are not booked yet$/);
  const [file] = fs.readdirSync(s.dirs.reportDir).filter(x => x.endsWith('.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dirs.reportDir, file), 'utf8')).laggingFills, ['MSFT', 'SPY']);
  ex.hidden.clear();
  const booked = await runReport(s);
  assert.doesNotMatch(booked.md + booked.lines.join(), /not booked/);
  // Of unknown symbols: every position, and the rest, says so.
  const figures = {qty: '1', current_price: '1', unrealized_pl: '1', unrealized_plpc: '1', avg_entry_price: '1'};
  const positions = [{symbol: 'SPY', ...figures}];
  const loss = {event: 'realized_pnl', symbol: 'XOM', qty: 1, pnlUsd: -5, pnlPct: -5, avgCost: 100, price: 95};
  const rest = {plan: null, costBasis: null, spend: null, date: TODAY};
  const all = buildDailyReport({...rest, records: [loss], positions, lagging: null});
  assert.match(all.md, /- SPY: .*its latest fills are not booked yet/);
  assert.match(all.md, /- The latest fills of unknown symbols are not booked yet/);
  assert.match(all.phoneSummary, /Losses: XOM .*; the latest fills of unknown symbols are not booked yet/);
});

test('I3: unknown lagging fills make the snapshot\'s sleeve unknown', () => {
  const dir = migratedState(both(600), 'swing');
  const positions = [{symbol: 'SPY', qty: '0.5', market_value: '300'}];
  assert.equal(snapshotSleeve(dir, positions, [], {}, []).known, true);
  assert.deepEqual(snapshotSleeve(dir, positions, [], {}, null).reasons, ['fills not in the ledger yet: unknown symbols']);
  assert.deepEqual(snapshotSleeve(dir, positions, [], {}, ['MSFT']).reasons, ['fills not in the ledger yet: MSFT']);
});

test('I3: an order of the other agent whose side is unreadable counts as a sell', async () => {
  const ex = both(600);
  const journal = {write: () => {}};
  const order = {...ex.place({tag: 'day-c5-x-0', symbol: 'NVDA', side: 'sell', qty: 1}), side: undefined};
  const intent = {symbol: 'NVDA', side: 'buy', kind: 'entry'};
  const p = {intents: [intent], allOpenOrders: [order], broker: ex, agent: getAgent('swing'), journal};
  assert.deepEqual((await resolveConflicts(p)).skipped, [intent]);
});

// ---------------------------------------------------------------- own resting buys

test('own resting buy: a stop cancels it first and goes, for the quantity held before; its plan entry is closed', async () => {
  const ex = both();
  const add = {...buy('SPY', 500, 350), id: 'add-1', action: 'add', exitPlan: {stopPrice: 570, targetPrice: 700, reviewBy: TODAY}};
  const s = monitorOn(ex, {entries: [add]});
  ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
  await runMonitor(s);
  assert.deepEqual(ex.cancelled.map(c => [c.clientOrderId, c.reason]), [['swg-c9-add-0', 'wash_conflict']]);
  assert.deepEqual(ex.sent.map(o => o.slice(0, 4)), [['SPY', 'sell', 'stop', 0.5]]);
  const [e] = readPlan(s.dirs).entries;
  assert.deepEqual([e.action, e.status, e.entry, e.targetUsd], ['hold', 'active', null, null], 'nothing left to buy, still protected');
  assert.equal(e.exitPlan.stopPrice, 570);
  assert.deepEqual(about(s, /not sent/), []);
  assert.ok(events(s, 'plan_entry_marked').some(r => r.id === 'add-1' && r.change === 'converted_to_hold'));
});

test('own resting buy that filled in part while it was cancelled: the rest is sold by the next run', async () => {
  const ex = both();
  const s = monitorOn(ex, {entries: [hold('SPY', 570, 700)]});
  // Dated yesterday: shares bought today would stay until tomorrow.
  ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 565, at: daysAgo(1)});
  ex.onCancel = (cancel, o) => {
    ex.fill(o, {qty: 0.04, at: daysAgo(1)});
    o.status = 'canceled';
    return {...o};
  };
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[3]), [0.5]);
  ex.open.forEach(o => ex.fill(o));
  const file = path.join(s.dirs.logDir, `${TODAY}.jsonl`);
  const old = `"ts":"${new Date(Date.now() - 600e3).toISOString()}"`;
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"ts":"[^"]+"/g, old));
  await runMonitor(s);
  assert.deepEqual(ex.sent.map(o => o[3]), [0.5, 0.04]);
});

test('own resting buy whose cancel fails: the stop waits, with its alert, and the plan keeps its entry', async () => {
  const ex = both();
  const add = {...buy('SPY', 500, 350), id: 'add-1', action: 'add', exitPlan: {stopPrice: 570, targetPrice: 700, reviewBy: TODAY}};
  const s = monitorOn(ex, {entries: [add]});
  ex.place({tag: 'swg-c9-add-0', symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
  ex.onCancel = () => 'unknown';
  await runMonitor(s);
  assert.deepEqual(ex.sent, []);
  assert.equal(about(s, /SPY stop not sent/).length, 1);
  assert.equal(readPlan(s.dirs).entries[0].action, 'add');
});

test('an own open sell still suppresses a second sell, in the executor and in the gate; an own open buy no longer does', () => {
  const order = side => ({id: 'o', client_order_id: 'swg-x', symbol: 'MSFT', side, qty: '1', filled_qty: '0', limit_price: '300'});
  const plan = {entries: [hold('MSFT', 430, 900)]};
  const intent = {symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'stop', plan_entry_id: 'p', rationale: 'r'};
  for(const [side, sells] of [['sell', 0], ['buy', 1], [undefined, 0]]) {
    const snapshot = makeSnapshot({openOrders: [order(side)]});
    if(side !== undefined) {
      assert.equal(planIntents(plan, snapshot, makeLimits()).intents.filter(i => i.side === 'sell').length, sells, side);
    }
    const {approved} = evaluate({intents: [intent]}, snapshot, makeLimits(), {now: NOW});
    assert.equal(approved.length, sells, String(side));
  }
  const add = {...intent, side: 'buy', qty: 0.1, kind: 'add', confidence: 0.9};
  const small = [{symbol: 'MSFT', qty: '0.1', qty_available: '0.1', side: 'long', asset_class: 'us_equity', market_value: '42'}];
  const blocked = evaluate({intents: [add]}, makeSnapshot({positions: small, openOrders: [order('buy')]}), makeLimits(), {now: NOW});
  assert.match(blocked.rejected[0].reasons.join(), /an open order already exists/);
});

// ---------------------------------------------------------------- minors

test('M1: nothing is read between the positions and the snapshot\'s other reads that a slow reconcile could age', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const log = [];
  for(const name of ['getPositions', 'getOrdersSince', 'getClock', 'submitOrder']) {
    const inner = ex[name].bind(ex);
    ex[name] = async (...a) => {
      log.push(name);
      return inner(...a);
    };
  }
  await runMonitor(s);
  const seen = log.slice(log.indexOf('getPositions'), log.indexOf('submitOrder'));
  assert.equal(seen.filter(n => n === 'getOrdersSince').length, 1, `${log}: only the snapshot's own`);
});

test('M2: settled-cash fills are read in windows, and a failed read is 0 settled cash, never a failed snapshot', async () => {
  const many = both();
  const s = monitorOn(many);
  const inner = many.getFillActivitiesSince.bind(many);
  many.getFillActivitiesSince = async (after, until) => {
    const span = (until ? until.getTime() : Date.now()) - after.getTime();
    if(span > 2 * 86400e3) {
      throw Object.assign(new Error('too many'), {code: 'TOO_MANY_ROWS'});
    }
    return inner(after, until);
  };
  await runMonitor(s);
  assert.deepEqual(sides(many), [['SPY', 'sell'], ['NVDA', 'buy']]);

  const ex = both();
  const young = id => migratedState(ex, id, {startDaysAgo: 2}); // no sync reads as far back as settled cash does
  const t = monitorOn(ex, {stateDir: young('swing'), dayDir: young('day')});
  const read = ex.getFillActivitiesSince.bind(ex);
  ex.getFillActivitiesSince = async (...a) => {
    if(a[0].getTime() < daysAgo(3.9).getTime()) {
      throw down();
    }
    return read(...a);
  };
  const res = await runMonitor(t);
  assert.equal(res.halted, undefined);
  assert.deepEqual(sides(ex), [['SPY', 'sell']]);
  assert.match(rejection(t, 'NVDA').join(), /exceeds settled cash available 0\.00/);
  assert.equal(events(t, 'settled_cash_unknown').length, 1);
});

/**
 * @description Ages every journal record beyond the "just ordered" minute.
 * @param {Object} s Setup.
 */
function ageJournal(s) {
  const file = path.join(s.dirs.logDir, `${TODAY}.jsonl`);
  const old = `"ts":"${new Date(Date.now() - 600e3).toISOString()}"`;
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"ts":"[^"]+"/g, old));
}

test('M3: a cancelled unfilled buy is uncounted only if one of the agents recorded a conflict cancel of it', async () => {
  for(const who of ['owner', 'swing', 'day']) {
    const ex = both(600);
    const s = monitorOn(ex, {
      entries: [hold('SPY', 500, 700), buy('NVDA', 185, 60)],
      limits: {limits: makeLimits({maxOrdersPerDay: 2, maxNewBuysPerWeek: 9}), sha256: 'x'},
    });
    for(let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runMonitor(s);
      ex.open.filter(o => /^swg-/.test(o.client_order_id)).forEach((o) => {
        const dir = {swing: s.dirs.stateDir, day: s.dayDir}[who];
        if(dir) {
          const record = {orderId: o.id, clientOrderId: o.client_order_id, symbol: o.symbol};
          recordCancel(dir, record, {now: new Date(), journal: {write: () => {}}});
        }
        o.status = 'canceled';
      });
      ageJournal(s);
    }
    assert.equal(ex.sent.length, who === 'owner' ? 2 : 5, who);
  }
});

test('M3: a conflict cancel is on record before it is sent', async () => {
  const ex = both();
  const s = monitorOn(ex);
  const o = ex.place({tag: 'day-c7-entry-0', symbol: 'SPY', side: 'buy', qty: 1, limit: 555});
  let seen = null;
  ex.onCancel = () => {
    seen = readConflictCancels(s.dirs.stateDir, {write: () => {}}).cancels.map(c => [c.orderId, c.symbol]);
  };
  await runMonitor(s);
  assert.deepEqual(seen, [[o.id, 'SPY']]);
});

test('M4: after its sell was rejected, a symbol gets at most 2 conflict cancels that day, then a durable alert', async () => {
  const ex = both();
  const s = monitorOn(ex, {entries: [hold('SPY', 570, 700)]});
  const pending = [];
  s.deps.notify = (message, opts) => {
    pending.push(...readPending(s.dirs.stateDir).map(p => p.id));
    s.notes.push({message, ...opts});
  };
  ex.submitOrder = async () => {
    throw new BrokerError('rejected', 422, null);
  };
  for(let i = 0; i < 5; i += 1) {
    ex.place({tag: `day-d${i}-entry-0`, symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
  }
  assert.equal(ex.cancelled.length, 3, 'one, whose sell is refused, and 2 more');
  assert.equal(about(s, /SPY stop sent beside an open buy/).length, 1);
  assert.ok(pending.some(id => /conflict_cap:SPY/.test(id)), 'durable');

  const fine = both();
  const t = monitorOn(fine, {entries: [hold('SPY', 570, 700)]});
  fine.submitOrder = async (a) => {
    fine.submitted.push(a);
    throw Object.assign(new Error('timed out'), {name: 'TimeoutError'}); // may have arrived: no rejection
  };
  for(let i = 0; i < 4; i += 1) {
    fine.place({tag: `day-d${i}-entry-0`, symbol: 'SPY', side: 'buy', qty: 0.1, limit: 500});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(t);
  }
  assert.ok(fine.cancelled.length >= 4, `${fine.cancelled.length}: no sell was rejected`);
});

test('the conflict log: old records go, a corrupt file reads as empty, rejections are per symbol and day', () => {
  const dir = tmp();
  const journal = {list: [], write: (event, data) => journal.list.push({event, ...data})};
  const ago = days => new Date(Date.now() - (days * 86400e3));
  recordCancel(dir, {orderId: 'old', clientOrderId: 'c', symbol: 'SPY'}, {now: ago(20), journal});
  recordCancel(dir, {orderId: 'new', clientOrderId: 'c', symbol: 'SPY'}, {now: new Date(), journal});
  recordRejection(dir, 'SPY', {now: new Date(), journal});
  const log = readConflictCancels(dir, journal);
  assert.deepEqual(log.cancels.map(c => [c.orderId, c.date]), [['new', TODAY]]);
  assert.deepEqual(log.rejections.map(r => [r.symbol, r.date]), [['SPY', TODAY]]);
  fs.writeFileSync(path.join(dir, 'conflict-cancels.json'), '{garbage');
  assert.deepEqual(readConflictCancels(dir, journal), {cancels: [], rejections: []});
  assert.equal(journal.list.filter(e => e.event === 'conflict_log_unreadable').length, 1);
  assert.deepEqual(readConflictCancels(tmp(), journal), {cancels: [], rejections: []});
  for(const bad of ['null', '{}', '{"cancels":"x","rejections":[]}', '{"cancels":[null],"rejections":[]}']) {
    fs.writeFileSync(path.join(dir, 'conflict-cancels.json'), bad);
    assert.deepEqual(readConflictCancels(dir, journal), {cancels: [], rejections: []}, bad);
  }
});

test('M5: the fills and order lists one sync read serve the other agent\'s and the settled-cash estimate', async () => {
  const ex = both(600);
  const s = monitorOn(ex, {entries: [hold('SPY', 500, 700)]});
  await runMonitor(s);
  await daySync(ex, s.dayDir);
  const calls = {getFillActivitiesSince: 0, getOrdersSince: 0};
  for(const name of Object.keys(calls)) {
    const inner = ex[name].bind(ex);
    ex[name] = async (...a) => {
      calls[name] += 1;
      return inner(...a);
    };
  }
  await runMonitor(s);
  assert.equal(calls.getFillActivitiesSince, 1);
  assert.equal(calls.getOrdersSince, 3, 'both syncs, the fill journal, and the snapshot\'s week, which is always read anew');
});

test('M7: alert texts say what is so', async () => {
  const ex = both();
  const s = monitorOn(ex);
  ex.place({tag: 'swg-c9-target-0', symbol: 'SPY', side: 'sell', qty: 0.5, limit: 700});
  await runMonitor(s);
  const [held] = about(s, /SPY stop not sent/);
  assert.match(held.message, /an open sell of it is resting/);
  assert.doesNotMatch(held.message, /cannot cancel orders/);
});
