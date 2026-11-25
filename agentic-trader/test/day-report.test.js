/*
 * The day agent's daily report: what it says, the sleeve's close, what it sends, and that it is made (and true) whatever state it
 * finds. On a market with a clock the test moves. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runDayReport} = require('../src/day-report');
const {BrokerError} = require('../src/broker');
const {acquireLock} = require('../src/lock');
const {appendFill, readLedger} = require('../src/lots');
const {addPending, readPending} = require('../src/pending-alerts');
const {readLosses} = require('../src/loss-alerts');
const {NO_NOTIFY} = require('../src/notify');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {swingBeside, swingHolds} = require('./day-swing');
const {tmp} = require('./exchange');

const MON = '2026-11-23';
const TUE = '2026-11-24';
const HALF = '2026-11-27';
const messages = d => d.notes.map(n => n.message);

/**
 * @description The day agent, before its first run.
 * @param {Object} t Test context.
 * @param {Object} [o] {day, time, swing (beside it), ...dependency overrides}.
 * @returns {Object} see dayOn; reportAt(day, time, opts), close(), json(day)
 */
function dayAt(t, {day = MON, time = '09:30', swing = false, ...over} = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(day, time)});
  const ex = new DayMarket();
  const d = dayOn(ex, {t, ...over});
  d.dirs.reportDir = path.join(tmp(), 'reports');
  if(swing) {
    swingHolds(ex);
    d.swing = swingBeside(ex, {dayDir: d.dirs.stateDir});
    d.deps.otherStateDir = d.swing.dirs.stateDir;
  }
  d.report = (opts = {}) => runDayReport({dirs: d.dirs, deps: d.deps, ...opts});
  d.reportAt = (on, at, opts = {}) => {
    d.at(on, at);
    return d.report(opts);
  };
  d.close = () => (fs.existsSync(path.join(d.dirs.stateDir, 'sleeve-close.json')) ? d.state('sleeve-close.json') : null);
  d.json = on => JSON.parse(fs.readFileSync(path.join(d.dirs.reportDir, `${on}.json`), 'utf8'));
  d.md = on => fs.readFileSync(path.join(d.dirs.reportDir, `${on}.md`), 'utf8');
  d.phone = () => d.notes.filter(n => n.thread === 'report');
  return d;
}

/**
 * @description A Monday: NVDA and MSFT bought for the day, XOM and JPM for two; MSFT reaches its target, JPM its stop, NVDA
 *   its deadline; XOM is held overnight, at a loss. Sold and reported are: 4 bought, 3 sold.
 * @param {Object} t Test context.
 * @param {Object} [o] See dayAt.
 * @returns {Promise<Object>} see dayAt
 */
async function monday(t, o = {}) {
  const d = dayAt(t, o);
  await d.runAt(MON, '09:40');
  const two = {horizon: 'two_day'};
  const bad = {...buyOf(d.ex, 'COST'), confidence: 0.1};
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'MSFT'), buyOf(d.ex, 'XOM', two), buyOf(d.ex, 'JPM', two), bad]);
  await d.runAt(MON, '09:50');
  await d.sessionAt(MON, '11:01', []);
  d.ex.state.prices.MSFT = 425;
  await d.runAt(MON, '11:30');
  d.ex.state.prices.JPM = 240;
  await d.runAt(MON, '13:00');
  d.ex.state.prices.XOM = 98;
  d.ex.state.prices.NVDA = 183;
  await d.runAt(MON, '15:31');
  await d.runAt(MON, '15:36');
  assert.deepEqual(d.sent().map(x => x.slice(0, 2).join(' ')).sort(), ['JPM buy', 'JPM sell', 'MSFT buy', 'MSFT sell', 'NVDA buy',
    'NVDA sell', 'XOM buy'], JSON.stringify(d.events('plan_rejected').concat(d.events('gate_rejected'))));
  return d;
}

const section = (md, title) => {
  const from = md.indexOf(`## ${title}`);
  assert.ok(from >= 0, `no section ${title}\n${md}`);
  const to = md.indexOf('\n## ', from + 4);
  return md.slice(from, to < 0 ? undefined : to);
};

// ---------------------------------------------------------------- what it says

test('a whole day: every section, from the ledger\'s lots', async (t) => {
  const d = await monday(t, {swing: true});
  const {md, lines} = await d.reportAt(MON, '16:30');
  assert.match(md, /^# Day trader report 2026-11-23 \(PAPER\)/);
  const positions = section(md, 'Positions');
  assert.match(positions, /XOM: [\d.]+ sh, bought Nov 23 09:\d\d ET at \$100\.\d\d, price \$98\.00/);
  assert.match(positions, /unrealized -\$\d\.\d\d \(-\d\.\d%\), two_day/);
  assert.match(positions, /two_day, sell from Nov 25 15:30 ET, stop 97, target 105/);
  assert.doesNotMatch(positions, /NVDA|MSFT|JPM/);
  const trades = section(md, 'Trades today');
  assert.match(trades, /Bought: 4/);
  assert.match(trades, /Sold out: 3 \(2 won, 1 lost\), win rate 67%/);
  assert.match(trades, /Average hold: 4 h \d+ min|Average hold: 3 h \d+ min/);
  assert.match(trades, /Best: MSFT \+\$\d/);
  assert.match(trades, /Worst: JPM -\$\d/);
  assert.match(trades, /NVDA: .*deadline/);
  const reasons = section(md, 'P&L by exit reason');
  for(const [reason, sign] of [['deadline', '\\+'], ['target', '\\+'], ['stop', '-']]) {
    assert.match(reasons, new RegExp(`- ${reason}: ${sign}\\$\\d+\\.\\d\\d \\(1 trade\\)`), reason);
  }
  const closed = d.ex.state.fills.filter(f => f.side === 'sell').map((f) => {
    const buy = d.ex.state.fills.find(b => b.side === 'buy' && b.symbol === f.symbol && /^b/.test(b.order_id));
    return Number(f.qty) * (Number(f.price) - Number(buy.price));
  });
  const realized = closed.reduce((a, b) => a + b, 0);
  assert.match(trades, new RegExp(`Realized \\(FIFO\\): \\+\\$${realized.toFixed(2).replace('.', '\\.')}`));
  const sessions = section(md, 'Planning sessions');
  assert.match(sessions, /Claude calls: 2 of 5/);
  assert.match(sessions, /Buys: 4 accepted, 1 rejected/);
  assert.match(sessions, /09:45: saved, buys 4 accepted, 1 rejected/);
  assert.match(sessions, /11:00: saved/);
  assert.match(sessions, /14:45: not held/);
  const claude = section(md, 'Claude cost against P&L');
  assert.match(claude, /Today: Claude \$0\.40, realized \+\$\d+\.\d\d, after Claude [+-]\$\d+\.\d\d/);
  assert.match(claude, /November: Claude \$\d+\.\d\d of \$30/);
  assert.match(section(md, 'Account check'), /Everything adds up/);
  const sleeves = section(md, 'Both sleeves');
  assert.match(sleeves, /Day: \$\d[\d,]*\.\d\d/);
  assert.match(sleeves, /Swing: \$\d[\d,]*\.\d\d at the close of 2026-11-\d\d/);
  assert.match(section(md, 'Halts'), /- none/);
  assert.equal(lines.length, 1);
});

test('the phone gets one line, as the day trader\'s', async (t) => {
  const d = await monday(t);
  d.notes.length = 0;
  await d.reportAt(MON, '16:30');
  assert.equal(d.phone().length, 1);
  const [{message, title}] = d.phone();
  assert.equal(title, 'Day trader');
  assert.match(message, /^Day trader: sleeve \$1,00\d\.\d\d, day \+\$\d\.\d\d, 4 bought, 3 sold \(2 won\), 1 open, /);
  assert.match(message, /Claude \$0\.40 today \(\$0\.\d\d of \$30 this month\)$/);
  assert.doesNotMatch(message, /\n/);
  assert.equal(d.events('report').length, 1);
});

test('the JSON says the same', async (t) => {
  const d = await monday(t);
  await d.reportAt(MON, '16:30');
  const j = d.json(MON);
  assert.deepEqual([j.day, j.agent, j.complete, j.openPositions, j.bought], [MON, 'day', true, 1, 4]);
  assert.deepEqual([j.trades.soldOut, j.trades.wins, j.trades.losses, j.trades.even], [3, 2, 1, 0]);
  assert.deepEqual(Object.keys(j.pnlByExitReason).sort(), ['deadline', 'stop', 'target']);
  assert.equal(j.sleeveEquityUsd, d.close().equityUsd);
  assert.equal(j.claude.todayUsd, 0.4);
  assert.deepEqual([j.sessions.calls, j.sessions.buysAccepted, j.sessions.buysRejected], [2, 4, 1]);
  assert.equal(j.accountCheck, 'ok');
  assert.equal(j.sessionEnded, true);
  const all = JSON.stringify(j);
  assert.doesNotMatch(all, /NaN|undefined/);
});

test('losers come first; a price that is not known comes last and is not invented', async (t) => {
  const d = dayAt(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', ['NVDA', 'MSFT', 'XOM', 'JPM'].map(s => buyOf(d.ex, s, {horizon: 'two_day'})));
  await d.runAt(MON, '09:50');
  Object.assign(d.ex.state.prices, {NVDA: 182, MSFT: 396, XOM: 98});
  const inner = d.ex.getPositions;
  d.ex.getPositions = async (...a) => (await inner(...a)).map(p => (p.symbol === 'JPM' ? {...p, current_price: null} : p));
  const {md} = await d.reportAt(MON, '16:30');
  const order = ['XOM', 'MSFT', 'NVDA', 'JPM'].map(s => section(md, 'Positions').indexOf(`- ${s}:`));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order[0] > 0);
  assert.match(md, /JPM: .*price unknown, unrealized unknown/);
});

test('a holding past its deadline says so; on a half day the deadline is the half day\'s', async (t) => {
  const d = dayAt(t, {day: HALF});
  await d.runAt(HALF, '09:40');
  await d.sessionAt(HALF, '10:31', [buyOf(d.ex, 'NVDA')]);
  await d.runAt(HALF, '10:35');
  d.ex.halted.set('NVDA', new Date(et(HALF, '11:00')).toISOString());
  await d.runAt(HALF, '12:35');
  assert.match((await d.reportAt(HALF, '12:40')).md, /NVDA: .*sell from Nov 27 12:30 ET \(due\)/);
  const {md} = await d.reportAt(HALF, '13:30');
  assert.match(section(md, 'Positions'), /NVDA: .*same_day, sell from Nov 27 12:30 ET \(OVERDUE\)/);
});

// ---------------------------------------------------------------- the close

test('the close is swing\'s rules: after the session, once, half days too, and never from a run in the middle of the day', async (t) => {
  const d = await monday(t);
  await d.reportAt(MON, '12:00');
  assert.equal(d.close(), null);
  assert.equal(d.events('report')[0].closeRecorded, false);
  d.at(MON, '15:59');
  await d.report();
  assert.equal(d.close(), null);
  await d.reportAt(MON, '16:01');
  const {date, equityUsd} = d.close();
  assert.equal(date, MON);
  d.ex.state.prices.XOM = 60;
  await d.reportAt(MON, '18:00');
  assert.equal(d.close().equityUsd, equityUsd, 'it does not move');
  assert.equal(d.phone().length, 2, 'one more than the first, which lacked the close');

  const h = dayAt(t, {day: HALF});
  await h.runAt(HALF, '09:40');
  await h.reportAt(HALF, '12:55');
  assert.equal(h.close(), null);
  await h.reportAt(HALF, '13:01');
  assert.equal(h.close().date, HALF);
});

test('with its close, the next day\'s P&L is known and buys go on; without it they halt', async (t) => {
  for(const reports of [true, false]) {
    const d = dayAt(t);
    /* eslint-disable no-await-in-loop */
    await d.runAt(MON, '09:40');
    if(reports) {
      await d.reportAt(MON, '16:30');
    }
    await d.runAt(TUE, '09:40');
    const [last] = d.events('day_run_end').slice(-1);
    assert.equal(last.buyHaltReasons.some(r => /P&L unknown/.test(r)), !reports, JSON.stringify(last));
    /* eslint-enable no-await-in-loop */
  }
});

test('a sleeve that is unknown records no close; the next attempt does; the last one alerts', async (t) => {
  const d = await monday(t);
  d.ex.extra.XOM = -0.1; // fewer shares than the books say
  for(const [time, attempt] of [['16:20', 1], ['16:50', 2], ['17:20', 3]]) {
    // eslint-disable-next-line no-await-in-loop
    const {md} = await d.reportAt(MON, time, {scheduled: true, attempt});
    assert.match(section(md, 'Account check'), /XOM: short/);
    assert.match(section(md, 'Both sleeves'), /Day: unknown \(.*XOM short/);
  }
  assert.equal(d.close(), null);
  assert.equal(messages(d).filter(m => /no close/.test(m)).length, 0);
  await d.reportAt(MON, '17:50', {scheduled: true, attempt: 4});
  const said = d.notes.filter(n => /no close was recorded/.test(n.message));
  assert.deepEqual(said.map(n => [n.title, n.priority]), [['Day trader alert', 'high']]);
  assert.match(said[0].message, /^Day trader: no close was recorded today \(.*XOM short/);
  delete d.ex.extra.XOM;
  await d.reportAt(MON, '18:20');
  assert.equal(d.close().date, MON);
});

test('a scheduled report does nothing on a holiday, but sends what is pending', async (t) => {
  const d = dayAt(t, {day: '2026-11-26', time: '16:30'});
  addPending(d.dirs.stateDir, {id: 'x', message: 'left', opts: {}});
  const res = await d.report({scheduled: true, attempt: 4});
  assert.equal(res.skipped, 'no_session');
  assert.deepEqual([messages(d), d.close()], [['Day trader: left'], null]);
  assert.equal(fs.existsSync(d.dirs.reportDir) ? fs.readdirSync(d.dirs.reportDir).length : 0, 0);
  assert.equal(d.events('report_skipped_schedule')[0].reason, 'no_session');
  assert.ok((await d.report()).md.length > 0, 'asked for by hand, it is made');
});

// ---------------------------------------------------------------- whatever state it finds

test('no state directory, no logs, the first day, no trades: a true report, and directories of mode 755', async (t) => {
  const root = tmp();
  const dirs = Object.fromEntries(['stateDir', 'logDir', 'reportDir'].map(k => [k, path.join(root, 'day', k)]));
  const was = process.umask(0o077);
  try {
    const d = dayAt(t);
    const {md} = await runDayReport({dirs, deps: d.deps});
    assert.match(section(md, 'Positions'), /- none/);
    assert.match(section(md, 'Trades today'), /Bought: 0/);
    assert.match(section(md, 'Trades today'), /Sold out: 0\n/);
    assert.doesNotMatch(md, /NaN|undefined|null|Infinity|win rate/);
    assert.match(section(md, 'Planning sessions'), /Claude calls: 0 of 5/);
    assert.match(section(md, 'Claude cost'), /Today: Claude \$0\.00, realized \$0\.00/);
    assert.match(section(md, 'Both sleeves'), /Day: \$1,000\.00.*\n- Swing: no state/);
    const {message} = d.notes.pop();
    assert.match(message, /^Day trader: sleeve \$1,000\.00, day \$0\.00, 0 bought, 0 sold, 0 open, Claude \$0\.00/);
    for(const dir of Object.values(dirs)) {
      assert.equal((fs.statSync(dir).mode & 0o777).toString(8), '755', dir); // eslint-disable-line no-bitwise
    }
  } finally {
    process.umask(was);
  }
});

test('a ledger that cannot be read: the report says so, gives no figures, records no close and does not crash', async (t) => {
  const breaks = [
    (file) => {
      fs.appendFileSync(file, '{"v":1,"type":"fill","agent":"x"}\n{"v":1}\n');
    },
    (file) => {
      fs.rmSync(file);
      fs.mkdirSync(file);
    },
  ];
  for(const wreck of breaks) {
    /* eslint-disable no-await-in-loop */
    const d = await monday(t);
    wreck(path.join(d.dirs.stateDir, 'ledger.jsonl'));
    d.notes.length = 0;
    const {md} = await d.reportAt(MON, '16:30', {scheduled: true, attempt: 4});
    assert.match(section(md, 'Positions'), /unknown: .*ledger\.jsonl|unknown: .*directory/i);
    assert.match(section(md, 'Trades today'), /unknown/);
    assert.doesNotMatch(md, /win rate|Everything adds up|NaN|undefined/);
    assert.match(section(md, 'Both sleeves'), /Day: unknown/);
    assert.match(section(md, 'Account check'), /not made/);
    assert.equal(d.json(MON).accountCheck, 'incomplete');
    assert.match(section(md, 'Claude cost'), /realized unknown/);
    assert.match(section(md, 'Planning sessions'), /Claude calls: 2 of 5/, 'what is known is there');
    assert.equal(d.close(), null);
    const [{message}] = d.phone();
    assert.match(message, /^Day trader: sleeve unknown \(.*\), day unknown, trades unknown, positions unknown, /);
    assert.match(message, /Claude \$0\.40 today/);
    assert.deepEqual([d.json(MON).complete, d.json(MON).sleeveEquityUsd, d.json(MON).trades], [false, null, null]);
    assert.ok(messages(d).some(m => /no close was recorded/.test(m)));
    /* eslint-enable no-await-in-loop */
  }
});

/**
 * @description A Monday whose sells at 15:31 have filled at Alpaca, their fills not published yet.
 * @param {Object} t Test context.
 * @returns {Promise<Object>} see dayAt
 */
async function lagging(t) {
  const d = dayAt(t);
  await d.runAt(MON, '09:40');
  const stays = buyOf(d.ex, 'XOM', {horizon: 'two_day'});
  await d.sessionAt(MON, '09:46', [...['NVDA', 'MSFT', 'JPM'].map(s => buyOf(d.ex, s)), stays]);
  await d.runAt(MON, '09:50');
  d.ex.frozen = new Set(['NVDA', 'MSFT', 'JPM']);
  await d.runAt(MON, '15:31');
  assert.equal(d.open().length, 3);
  d.open().forEach(o => d.ex.fill(o, {price: Number(o.limit_price), hidden: true}));
  d.notes.length = 0;
  return d;
}

test('fills that are not in the ledger yet: no figure is stated as a fact, and no sold holding as held and overdue', async (t) => {
  const d = await lagging(t);
  const {md} = await d.reportAt(MON, '16:30');
  const positions = section(md, 'Positions');
  for(const s of ['NVDA', 'MSFT', 'JPM']) {
    assert.match(positions, new RegExp(`- ${s}: [\\d.]+ sh in the books, its latest fills are not in the ledger yet`));
  }
  assert.doesNotMatch(md, /OVERDUE|Everything adds up|win rate|NaN|undefined/);
  assert.match(positions, /XOM: .*two_day, sell from Nov 25/, 'the others are as ever');
  const caveat = /As of the last sync; fills of JPM, MSFT, NVDA are missing/;
  assert.match(section(md, 'Trades today'), caveat);
  assert.match(section(md, 'P&L by exit reason'), caveat);
  const cost = section(md, 'Claude cost');
  assert.match(cost, /Today: Claude \$0\.20, realized unknown\n/);
  assert.match(cost, /November: .*realized unknown\n/);
  assert.match(cost, /All trades so far: unknown/);
  assert.match(section(md, 'Account check'), /fills of JPM, MSFT, NVDA are missing/);
  const [{message}] = d.phone();
  assert.match(message, /^Day trader: sleeve unknown \(.*\), day unknown, trades unknown, positions unknown, Claude/);
  const j = d.json(MON);
  const {complete, accountCheck, trades, realizedUsd, pnlByExitReason, openPositions, bought} = j;
  assert.deepEqual([complete, accountCheck], [false, 'incomplete']);
  assert.deepEqual([trades, realizedUsd, pnlByExitReason, openPositions, bought], [null, null, null, null, null]);
  assert.match(j.incomplete, /fills of JPM, MSFT, NVDA are missing/);
  assert.equal(d.close(), null);
  // Once they are published it is whole, and the close is recorded.
  d.ex.hidden.clear();
  const whole = await d.reportAt(MON, '16:50');
  assert.match(section(whole.md, 'Trades today'), /Sold out: 3/);
  const after = d.json(MON);
  assert.deepEqual([after.complete, after.incomplete, after.accountCheck, d.close().date], [true, null, 'ok', MON]);
});

test('a bought symbol whose fills are not in the ledger is named, though the books do not hold it', async (t) => {
  const d = dayAt(t);
  await d.runAt(MON, '09:40');
  d.ex.frozen = new Set(['NVDA']);
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.open().forEach(o => d.ex.fill(o, {hidden: true}));
  const {md} = await d.reportAt(MON, '12:00');
  assert.match(section(md, 'Positions'), /- NVDA: its latest fills are not in the ledger yet/);
  assert.equal(d.json(MON).complete, false);
});

test('fills of unknown symbols are missing: everything is flagged', async (t) => {
  const d = await lagging(t);
  d.ex.state.orders.filter(o => o.symbol === 'NVDA' && o.side === 'sell').forEach(o => Object.assign(o, {symbol: null}));
  fs.rmSync(path.join(d.dirs.stateDir, 'order-agent.json'));
  const {md} = await d.reportAt(MON, '16:30');
  assert.doesNotMatch(md, /OVERDUE|Everything adds up|win rate/);
  assert.match(section(md, 'Trades today'), /As of the last sync; fills of an unknown symbol are missing/);
  assert.match(section(md, 'Positions'), /XOM: [\d.]+ sh in the books, its latest fills are not in the ledger yet/);
  assert.equal(d.json(MON).complete, false);
});

test('the sync failed: what the old ledger says is said to be that', async (t) => {
  const d = await monday(t);
  d.ex.fault = (name) => {
    if(name === 'getFillActivitiesSince') {
      throw new BrokerError('down', 503, null);
    }
  };
  const {md} = await d.reportAt(MON, '16:30');
  const caveat = /As of the last sync; newer fills are missing \(fills could not be attributed/;
  assert.match(section(md, 'Trades today'), caveat);
  assert.match(section(md, 'P&L by exit reason'), caveat);
  assert.doesNotMatch(md, /win rate|Everything adds up/);
  assert.match(section(md, 'Claude cost'), /Today: Claude \$0\.40, realized unknown\n/);
  assert.match(d.phone()[0].message, /trades unknown, positions unknown/);
  const j = d.json(MON);
  assert.deepEqual([j.complete, j.trades, j.realizedUsd, j.accountCheck, j.bought], [false, null, null, 'incomplete', null]);
  assert.equal(d.close(), null);
});

test('M-3: the close is on record only once the report is; a report that cannot be written records none', async (t) => {
  const d = await monday(t);
  const blocker = path.join(d.dirs.reportDir, `${MON}.json`);
  fs.mkdirSync(blocker, {recursive: true});
  await assert.rejects(d.reportAt(MON, '16:20', {scheduled: true, attempt: 1}));
  assert.equal(d.close(), null, 'the schedule tries again');
  fs.rmdirSync(blocker);
  d.notes.length = 0;
  // What fails after the close does not make it one that was not recorded.
  d.deps.notify = (message, o) => {
    if(o.thread === 'report') {
      throw new Error('no phone');
    }
    d.notes.push({message, ...o});
  };
  await assert.rejects(d.reportAt(MON, '17:50', {scheduled: true, attempt: 4}));
  assert.equal(d.close().date, MON);
  assert.deepEqual(messages(d).filter(m => /no close was recorded/.test(m)), []);
  assert.equal(fs.existsSync(path.join(d.dirs.reportDir, `${MON}.md`)), true);
});

test('M-6: a cost that is only partly known is "at least" that, everywhere', async (t) => {
  for(const [name, text] of [['day-sessions.json', '{'], ['day-rehearsals.json', '{']]) {
    /* eslint-disable no-await-in-loop */
    const d = await monday(t);
    fs.writeFileSync(path.join(d.dirs.stateDir, name), text);
    const {md} = await d.reportAt(MON, '16:30');
    assert.match(section(md, 'Claude cost'), /Today: Claude at least \$0\.40, realized \+\$\d\.\d\d, after Claude at most /, name);
    assert.match(d.phone()[0].message, /Claude at least \$0\.40 today/);
    assert.deepEqual([d.json(MON).claude.todayUsd, d.json(MON).claude.todayIsLeast], [0.4, true]);
    /* eslint-enable no-await-in-loop */
  }
  const open = await monday(t);
  const marks = open.state('day-sessions.json');
  marks.sessions['12:15'] = {startedAt: new Date(et(MON, '12:15')).toISOString()};
  fs.writeFileSync(path.join(open.dirs.stateDir, 'day-sessions.json'), JSON.stringify(marks));
  assert.match((await open.reportAt(MON, '16:30')).md, /Today: Claude at least \$0\.40/, 'a call without an answer cost something');
});

test('M-7: dust is labelled, has no deadline and is not counted as open', async (t) => {
  const d = await monday(t);
  const held = readLedger(d.dirs.stateDir).find(l => l.symbol === 'XOM').qty;
  const line = {v: 1, type: 'adjustment', id: 'adj-1', agent: 'day', symbol: 'XOM', side: 'sell', price: '98'};
  const time = new Date(et(MON, '15:40')).toISOString();
  const qty = (Number(held) - 0.005).toFixed(4);
  appendFill(d.dirs.stateDir, {...line, qty, time, reason: 'sold by hand'});
  d.ex.extra.XOM = -Number(qty);
  const {md} = await d.reportAt(MON, '16:30');
  assert.match(section(md, 'Positions'), /- XOM: [\d.]+ sh, worth \$0\.\d\d: dust, less than Alpaca's smallest order\. It stays/);
  assert.doesNotMatch(section(md, 'Positions'), /sell from/);
  assert.match(d.phone()[0].message, /, 0 open, /);
  assert.deepEqual([d.json(MON).openPositions, d.json(MON).dust], [0, 1]);
});

test('M-7: a holding whose price has collapsed is not called dust: that may be a split', async (t) => {
  const d = await monday(t);
  d.ex.state.prices.XOM = 1;
  const {md} = await d.reportAt(MON, '16:30');
  assert.match(section(md, 'Positions'), /XOM: .*price \$1\.00.*sell from Nov 25/);
  assert.equal(d.json(MON).openPositions, 1);
});

test('M-8: what a report that is muted finds is journaled, and not left for the phone', async (t) => {
  const d = await monday(t);
  d.ex.extra.XOM = -0.1;
  await d.reportAt(MON, '16:30', {notify: false});
  assert.deepEqual(readPending(d.dirs.stateDir), []);
  assert.ok(d.events('alert_dry_run').length > 0);
});

test('M-8: --no-notify on a report that fails leaves nothing pending', async (t) => {
  const fails = [
    (d) => {
      d.ex.fault = (name) => {
        if(name === 'getSnapshots') {
          throw new BrokerError('down', 503, null);
        }
      };
    },
    (d) => {
      d.deps.limits = {limits: {}, sha256: 'x'};
    },
    (d) => {
      d.deps.broker = undefined;
      d.deps.alpacaCredentials = null;
    },
  ];
  for(const fail of fails) {
    // eslint-disable-next-line no-await-in-loop
    const d = await monday(t);
    fail(d);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(d.reportAt(MON, '17:50', {notify: false, scheduled: true, attempt: 4}));
    assert.deepEqual(readPending(d.dirs.stateDir), []);
    assert.equal(d.events('report_error').length, 1);
  }
  const loud = await monday(t);
  loud.notes.length = 0;
  fails[2](loud);
  await assert.rejects(loud.reportAt(MON, '16:30'), /credentials not found/);
  assert.equal(messages(loud).length, 1, messages(loud).join());
});

test('an order-plan that is damaged or cannot be read: the holdings are there, their exits as the executor takes them', async (t) => {
  const d = await monday(t);
  const file = path.join(d.dirs.stateDir, 'order-plan.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{');
  const damaged = await d.reportAt(MON, '16:30');
  const damagedXom = /XOM: .*no exit record: same_day, sell from Nov 23 15:30 ET \(OVERDUE\), stop 95[.\d]*, no target/;
  assert.match(section(damaged.md, 'Positions'), damagedXom);
  assert.equal(fs.readFileSync(file, 'utf8'), '{', 'it is not written over');
  fs.rmSync(file);
  fs.mkdirSync(file);
  const unread = await d.reportAt(MON, '16:40');
  assert.match(section(unread.md, 'Positions'), /XOM: .*exit records unreadable: same_day/);
  assert.match(section(unread.md, 'Alerts'), /order_plan_unreadable/);
  fs.rmdirSync(file);
  fs.writeFileSync(file, good);
  assert.match((await d.reportAt(MON, '16:50')).md, /XOM: .*two_day, sell from Nov 25/);
  assert.equal(d.close().date, MON);
});

test('a disputed symbol is named; the rest of the report is as ever', async (t) => {
  const d = await monday(t);
  d.ex.extra.NVDA = 2; // the owner's, by no order
  const {md} = await d.reportAt(MON, '16:30');
  assert.match(section(md, 'Account check'), /NVDA: extra/);
  assert.match(section(md, 'Trades today'), /Sold out: 3/);
  assert.equal(d.json(MON).accountCheck, 'disputed');
  assert.equal(d.close().date, MON, 'an extra share makes no sleeve unknown');
});

test('an adjustment is no trade, and is named apart', async (t) => {
  const d = await monday(t);
  const line = {v: 1, type: 'adjustment', id: 'adj-1', agent: 'day', symbol: 'XOM', side: 'sell', qty: '0.1', price: '90'};
  appendFill(d.dirs.stateDir, {...line, time: new Date(et(MON, '15:40')).toISOString(), reason: 'sold by hand'});
  const bought = {...line, id: 'adj-2', symbol: 'AAPL', side: 'buy', qty: '0.1', price: '200'};
  appendFill(d.dirs.stateDir, {...bought, time: new Date(et(MON, '15:41')).toISOString(), reason: 'bought by hand'});
  Object.assign(d.ex.extra, {XOM: -0.1, AAPL: 0.1});
  const {md} = await d.reportAt(MON, '16:30');
  const trades = section(md, 'Trades today');
  assert.match(trades, /Sold out: 3 \(2 won, 1 lost\)/);
  assert.match(trades, /Bought: 4 /);
  assert.match(trades, /Adjustments of the books, in no figure above: XOM 0\.1 \(-\$1\.0\d\)/);
  assert.doesNotMatch(section(md, 'P&L by exit reason'), /not recorded/);
  assert.equal(readLedger(d.dirs.stateDir).filter(l => l.type === 'adjustment').length, 2);
  // The next month's report: nothing of it is of that day, or of that month.
  const later = await d.reportAt('2026-12-01', '16:30');
  assert.doesNotMatch(later.md, /Adjustments of the books/);
  assert.match(section(later.md, 'Trades today'), /Bought: 0\n- Sold out: 0\n- Realized \(FIFO\): \$0\.00/);
  assert.match(section(later.md, 'Claude cost'), /December: Claude \$0\.00 of \$30, realized \$0\.00/);
  assert.match(section(later.md, 'Claude cost'), /All trades so far: 3, win rate 67%/);
});

test('spend, marks, config, plan or journal that cannot be read: said, not guessed', async (t) => {
  const d = await monday(t);
  const put = (name, text) => fs.writeFileSync(path.join(d.dirs.stateDir, name), text);
  put('anthropic-usage-2026-11.json', '{');
  put('day-sessions.json', '{');
  put('plan.json', '{');
  fs.appendFileSync(path.join(d.dirs.logDir, `${MON}.jsonl`), '{torn');
  const {md} = await d.reportAt(MON, '16:30');
  assert.match(section(md, 'Claude cost'), /November: Claude unknown \(usage file unreadable\)/);
  assert.match(section(md, 'Planning sessions'), /session marks unreadable/);
  assert.match(section(md, 'Planning sessions'), /Buys: 4 accepted, 1 rejected/);
  assert.match(d.phone()[0].message, /Claude at least \$0\.40 today \(month unknown\)$/);
});

test('what became of each planning session is said as it was', async (t) => {
  const d = await monday(t);
  const marks = d.state('day-sessions.json');
  marks.sessions['12:15'] = {startedAt: new Date(et(MON, '12:15')).toISOString()};
  marks.sessions['13:30'] = {startedAt: new Date(et(MON, '13:30')).toISOString(), outcome: 'failed'};
  marks.sessions['14:45'] = {startedAt: new Date(et(MON, '14:45')).toISOString(), outcome: 'skipped_empty'};
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-sessions.json'), JSON.stringify(marks));
  const rows = [{event: 'day_session_failed', session: '13:30', reason: 'no model output'},
    {event: 'day_session_skipped', session: '14:45', reason: 'nothing_to_decide'}];
  const write = r => fs.appendFileSync(path.join(d.dirs.logDir, `${MON}.jsonl`), `${JSON.stringify(r)}\n`);
  rows.forEach(write);
  const {md} = await d.reportAt(MON, '16:30');
  const sessions = section(md, 'Planning sessions');
  assert.match(sessions, /Claude calls: 4 of 5/);
  assert.match(sessions, /12:15: begun, no answer \(its process ended\)/);
  assert.match(sessions, /13:30: failed: no model output/);
  assert.match(sessions, /14:45: skipped: nothing_to_decide/);
  assert.match(section(md, 'Claude cost'), /1 call without an answer: in the month's figure only/);
  delete marks.sessions['14:45'];
  marks.sessions['12:15'].outcome = 5;
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-sessions.json'), JSON.stringify(marks));
  write({event: 'day_session_skipped', session: '14:45', reason: 'pacing'});
  assert.match((await d.reportAt(MON, '16:40')).md, /14:45: skipped: pacing/);
});

test('alerts of a report have all the time they need, however slow the phone', async (t) => {
  const d = await monday(t);
  const tried = [];
  d.deps.notify = (message, opts) => {
    tried.push([message, opts.timeoutMs]);
    t.mock.timers.setTime(Date.now() + 25e3);
    return {sent: true};
  };
  for(const id of ['a', 'b']) {
    addPending(d.dirs.stateDir, {id, message: id, opts: {}});
  }
  await d.reportAt(MON, '16:30');
  assert.equal(tried.length, 2, 'what was pending, in one message, and the report');
  assert.deepEqual(tried[1].slice(1), [60e3]);
});

test('a cost basis that cannot be read, or disagrees, leaves the trades and makes the sleeve unknown', async (t) => {
  const d = await monday(t);
  fs.writeFileSync(path.join(d.dirs.stateDir, 'cost-basis.json'), '{');
  const {md} = await d.reportAt(MON, '16:30');
  assert.match(section(md, 'Both sleeves'), /Day: unknown/);
  assert.match(section(md, 'Trades today'), /Sold out: 3/);
  assert.match(section(md, 'Positions'), /XOM/);
  assert.equal(d.close(), null);
});

test('swing\'s sleeve is read from its files alone, and nothing of it is written', async (t) => {
  const d = await monday(t, {swing: true});
  const dir = d.swing.dirs.stateDir;
  const all = () => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  fs.writeFileSync(path.join(dir, 'sleeve-close.json'), JSON.stringify({date: '2026-11-20', equityUsd: 5123.45}));
  const before = all();
  const {md} = await d.reportAt(MON, '16:30');
  assert.deepEqual(all(), before);
  assert.match(section(md, 'Both sleeves'), /Swing: \$5,123\.45 at the close of 2026-11-20 \(started 2026-11-13 with \$5,000\.00\)/);
  for(const [name, text] of [['sleeve-close.json', '{'], ['cost-basis.json', '{']]) {
    fs.writeFileSync(path.join(dir, name), text);
    // eslint-disable-next-line no-await-in-loop
    const broken = await d.reportAt(MON, '16:40');
    assert.match(section(broken.md, 'Both sleeves'), /Swing: unknown/);
    fs.writeFileSync(path.join(dir, name), before[name]);
  }
  fs.rmSync(path.join(dir, 'sleeve-close.json'));
  assert.match((await d.reportAt(MON, '16:50')).md, /Swing: no close on record yet/);
});

// ---------------------------------------------------------------- halts, alerts, sending

test('halts are named, and with a kill switch on the report is made all the same', async (t) => {
  const d = await monday(t);
  fs.writeFileSync(d.deps.killSwitchPath[1], '');
  for(const name of ['drawdown-halt.json', `halt-${MON}.json`]) {
    fs.writeFileSync(path.join(d.dirs.stateDir, name), '{}');
  }
  const {md} = await d.reportAt(MON, '16:30');
  const halts = section(md, 'Halts');
  assert.match(halts, /KILL_SWITCH_day is on: nothing is bought or sold/);
  assert.match(halts, /Drawdown halt: no buys until `resume --agent day`/);
  assert.match(halts, /Daily loss halt: no buys today/);
  assert.equal(d.close().date, MON);
  assert.equal(d.phone().length, 1);
});

test('what went wrong is listed once, with how often; unsent alerts are counted', async (t) => {
  const d = await monday(t);
  fs.writeFileSync(path.join(d.dirs.stateDir, 'plan.json'), '{');
  d.deps.notify = () => ({sent: false, reason: 'down'});
  for(const time of ['15:41', '15:46', '15:51']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  addPending(d.dirs.stateDir, {id: 'late', message: 'late', opts: {}});
  const {md} = await d.reportAt(MON, '16:30');
  const alerts = section(md, 'Alerts');
  assert.equal(alerts.match(/plan_unreadable/g).length, 1);
  assert.match(alerts, /plan_unreadable: .*\(x3, last 15:51 ET\)/);
  assert.match(alerts, /Not sent yet: 2 alerts\n/);
  const tries = fs.readFileSync(path.join(d.dirs.stateDir, 'pending-alerts.jsonl'), 'utf8').match(/"failed":"late"/g);
  assert.equal(tries.length, 1, 'one report is one attempt');
});

test('pending alerts and losses go out, the losses without waiting once the session is over', async (t) => {
  const d = await monday(t);
  const down = () => ({sent: false, reason: 'down'});
  d.ex.state.prices.XOM = 90;
  d.at(MON, '15:50');
  await d.run({deps: {...d.deps, notify: down}});
  d.ex.step();
  d.at(MON, '15:55');
  await d.run({deps: {...d.deps, notify: down}});
  assert.equal(readLosses(d.dirs.stateDir).pending.length, 1);
  // One was sent a minute ago.
  fs.appendFileSync(path.join(d.dirs.stateDir, 'loss-alerts.jsonl'), `\n${JSON.stringify({tried: new Date(et(MON, '15:59')).toISOString()})}\n`);
  d.notes.length = 0;
  await d.reportAt(MON, '15:59');
  assert.equal(readLosses(d.dirs.stateDir).pending.length, 1, 'in the session they are grouped as ever');
  await d.reportAt(MON, '16:20');
  assert.deepEqual([readLosses(d.dirs.stateDir).pending, readPending(d.dirs.stateDir)], [[], []]);
  assert.match(messages(d).find(m => /^Day trader: Loss/.test(m)), /XOM/);
});

test('losses that only the report books are grouped, too; --no-notify sends nothing and keeps all', async (t) => {
  const d = await monday(t);
  d.ex.state.prices.XOM = 90;
  d.at(MON, '15:58');
  await d.run();
  d.ex.step();
  d.notes.length = 0;
  const {notified} = await d.reportAt(MON, '16:20', {notify: false, deps: {...d.deps, notify: () => NO_NOTIFY}});
  assert.equal(notified, null);
  assert.equal(readLosses(d.dirs.stateDir).pending.length, 1);
  await d.reportAt(MON, '16:50');
  assert.equal(messages(d).filter(m => /Loss.*XOM/.test(m)).length, 1);
  assert.equal(d.phone().length, 1);
});

test('what cannot be read from Alpaca fails the report: journaled, said once a day, tried again', async (t) => {
  for(const name of ['getSnapshots', 'getPositions']) {
    /* eslint-disable no-await-in-loop */
    const d = await monday(t);
    d.notes.length = 0;
    d.ex.fault = (called) => {
      if(called === name) {
        throw new BrokerError('down', 503, null);
      }
    };
    await assert.rejects(d.reportAt(MON, '16:20'), /down/);
    await assert.rejects(d.reportAt(MON, '16:50'), /down/);
    assert.equal(d.events('report_error').length, 2);
    assert.deepEqual(messages(d).filter(m => /report failed/.test(m)).length, 1, name);
    assert.match(messages(d).find(m => /report failed/.test(m)), /^Day trader: daily report failed: down/);
    d.ex.fault = () => {};
    await d.reportAt(MON, '17:20');
    assert.equal(d.close().date, MON);
    /* eslint-enable no-await-in-loop */
  }
});

test('while another run has the account lock, the report is made from what it can read, and books nothing', async (t) => {
  const d = await monday(t);
  const file = path.join(d.dirs.stateDir, 'ledger.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  d.at(MON, '15:58');
  const lock = acquireLock(path.join(d.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  const {md} = await d.reportAt(MON, '16:30');
  lock.release();
  assert.match(section(md, 'Trades today'), /Sold out: 3/);
  assert.equal(d.events('reconcile_skipped_locked').length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('nothing is ordered or cancelled by a report, and no text of others gets into its lines', async (t) => {
  const d = await monday(t);
  const [orders, cancels] = [d.ex.submitted.length, d.ex.cancelled.length];
  d.ex.state.prices.XOM = 60;
  const bad = {event: 'abort', reason: 'x\n## Injected\n- line', ts: new Date(et(MON, '12:00')).toISOString(), cycleId: 'x'};
  fs.appendFileSync(path.join(d.dirs.logDir, `${MON}.jsonl`), `${JSON.stringify(bad)}\n`);
  const {md} = await d.reportAt(MON, '16:30');
  assert.deepEqual([d.ex.submitted.length, d.ex.cancelled.length], [orders, cancels]);
  assert.doesNotMatch(md, /\n## Injected/);
  assert.match(md, /abort: x ## Injected - line/);
});

test('limits that cannot be loaded, or no keys, fail the report with an alert', async (t) => {
  const d = await monday(t);
  d.notes.length = 0;
  const other = {...d.deps, limits: {limits: {}, sha256: 'x'}};
  await assert.rejects(d.reportAt(MON, '16:30', {deps: other}));
  assert.match(messages(d).join(), /Day trader: daily report failed/);
});
