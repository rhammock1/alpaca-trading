/*
 * The app server's day trader endpoints: every figure is the day agent's, from its own files (agents/day/) and Alpaca's prices,
 * never swing's or the owner's. Unknown figures are null with the reason. Nothing is written. No network or Keychain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {startSample} = require('./record-server-fixtures');
const {fsWrites} = require('./server-fs-spy');
const {DAY_OPEN_ORDERS, DAY_POSITIONS, DAY_START, NOW, POSITIONS, alpacaPosition, fakeAlpaca} = require('./server-state-fixture');

const DAY_ROUTES = ['/v1/day/overview', '/v1/day/holdings', '/v1/day/trades', '/v1/day/trades?date=2026-11-25',
  '/v1/day/sessions', '/v1/day/sessions?date=2026-11-27', '/v1/day/symbols/NVDA', '/v1/day/symbols/MSFT',
  '/v1/day/symbols/COST'];
const SWING_ROUTES = ['/v1/overview', '/v1/holdings', '/v1/symbols/SPY', '/v1/symbols/NVDA', '/v1/plan', '/v1/activity?days=30'];
const cents = v => Math.round(v * 100) / 100;
const pct = v => Math.round(v * 1e4) / 100;

/**
 * @description Runs fn against a sample server and closes it.
 * @param {Object} opts startSample options.
 * @param {Function} fn Called with the sample.
 * @returns {Promise<*>} fn's result
 */
async function withSample(opts, fn) {
  const s = await startSample(opts);
  try {
    return await fn(s);
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description The fake Alpaca client (with the day sample) with some answers replaced.
 * @param {Object} over Method -> answer, or a function of the usual answer.
 * @returns {Object} client
 */
function alpacaWith(over) {
  const {client} = fakeAlpaca({day: true});
  const out = {...client};
  for(const [name, change] of Object.entries(over)) {
    out[name] = async (...args) => (typeof change === 'function' ? change(await client[name](...args)) : change);
  }
  return out;
}

/**
 * @description Appends journal lines to one of the day agent's journal days.
 * @param {Object} dirs Sample dirs.
 * @param {Object[]} records Records.
 * @param {string} [day] ET date.
 */
function dayJournal(dirs, records, day = '2026-12-02') {
  const text = records.map((r, i) => `${JSON.stringify({
    ts: `${day}T15:46:${String(10 + i).padStart(2, '0')}.000Z`,
    cycleId: 'dr20261202154600',
    ...r,
  })}\n`).join('');
  fs.appendFileSync(path.join(dirs.day.logDir, `${day}.jsonl`), text);
}

/**
 * @description The day sample's sleeve now, by the sleeve calculator's arithmetic.
 * @returns {{cash: number, equity: number}} dollars
 */
function daySleeve() {
  const realized = 1 + 0.62 + 0.01 - 2.21 + 2.48;
  const cost = DAY_POSITIONS.reduce((sum, p) => sum + (p.qty * p.avg), 0);
  const raw = 1000 + realized - cost - 80;
  const value = DAY_POSITIONS.reduce((sum, p) => sum + (p.qty * p.price), 0);
  return {cash: cents(raw), equity: cents(raw + 80 + value)};
}

// ---------------------------------------------------------------- overview

test('day overview: the day sleeve, its day, since its start against SPY, its halts, runs, sessions and Claude', async () => {
  await withSample({day: true}, async ({get, calls}) => {
    const r = await get('/v1/day/overview');
    assert.equal(r.status, 200, r.text);
    const o = r.body;
    const {cash, equity} = daySleeve();
    assert.equal(o.started, true);
    assert.equal(o.unknownReason, null);
    assert.equal(o.asOf, NOW.toISOString());
    assert.equal(o.stale, false);
    assert.equal(o.sleeve.state, 'ok');
    assert.equal(o.sleeve.startDate, DAY_START);
    assert.equal(o.sleeve.startingCapitalUsd, 1000);
    assert.equal(o.sleeve.equityUsd, equity);
    assert.equal(o.sleeve.cashUsd, cash);
    assert.equal(o.sleeve.openBuyUsd, 80);
    assert.equal(o.sleeve.investedUsd, cents(DAY_POSITIONS.reduce((sum, p) => sum + (p.qty * p.price), 0)));
    assert.equal(o.today.changeUsd, cents(equity - 1001.6));
    assert.equal(o.today.changePct, pct((equity - 1001.6) / 1001.6));
    assert.equal(o.today.realizedUsd, cents(0.621 - 2.208 + 2.484), 'FIFO lots sold today; the adjustment is in no figure');
    assert.equal(o.sinceStart.state, 'ok');
    assert.equal(o.sinceStart.startDate, DAY_START);
    assert.equal(o.sinceStart.traderPct, pct((equity / 1000) - 1));
    const {SPY: bars} = await fakeAlpaca().client.getBars(['SPY'], {timeframe: '1Day', start: `${DAY_START}T00:00:00Z`});
    const base = bars.find(b => b.t.startsWith(DAY_START)).c;
    assert.equal(o.sinceStart.spyPct, pct((606.7 / base) - 1));
    assert.deepEqual(o.series[0], {date: DAY_START, traderPct: 0, spyPct: 0});
    assert.deepEqual(o.series.find(p => p.date === '2026-11-30'), {date: '2026-11-30', traderPct: pct(0.0019), spyPct: o.series.find(p => p.date === '2026-11-30').spyPct});
    assert.equal(o.series[o.series.length - 1].traderPct, o.sinceStart.traderPct);
    assert.deepEqual(o.positions, {count: 4, dust: 1, max: 25, unknownReason: null});
    assert.equal(o.buys.allowed, true);
    assert.deepEqual(o.buys.reasons, []);
    assert.deepEqual(o.buys.dailyLoss, {usedUsd: 0, limitUsd: 75, halted: false, unknownReason: null});
    assert.equal(o.buys.killSwitch, false);
    assert.deepEqual(o.buys.halts, []);
    assert.deepEqual(o.buys.calendar, {known: true, fetchedOn: '2026-12-02'});
    assert.deepEqual(o.buys.disputedSymbols, []);
    assert.deepEqual(o.lastRun, {
      at: '2026-12-02T15:45:06.000Z',
      job: 'run',
      mode: 'paper',
      ok: false,
      halted: null,
      error: 'trading halted for NVDA',
      submitted: 0,
    });
    assert.deepEqual(o.nextSession, {id: '11:00', at: '2026-12-02T16:00:00.000Z', unknownReason: null});
    const spent = {month: '2026-12', todayUsd: 0.56, monthUsd: 0.81, capUsd: 30, unreadable: false};
    assert.deepEqual(o.claude, {...spent, callsToday: 2, maxCallsPerDay: 5, unknownReason: null});
    assert.ok(!calls.some(c => c.method === 'getAccount'), 'the account is not the day trader\'s');
    assert.ok(!('paperAccountEquity' in o));
  });
});

test('day overview: a day loss counts against the daily limit, and halts, switches and the calendar stop buys', async () => {
  const prepare = (dirs) => {
    const file = path.join(dirs.day.stateDir, 'sleeve-close.json');
    fs.writeFileSync(file, JSON.stringify({date: '2026-12-01', equityUsd: 1010.25}));
    fs.writeFileSync(path.join(dirs.day.stateDir, 'halt-2026-12-02.json'), JSON.stringify({at: '2026-12-02T15:00:00Z'}));
    fs.writeFileSync(path.join(dirs.day.stateDir, 'drawdown-halt.json'), JSON.stringify({at: '2026-12-01T15:00:00Z', drawdownPct: 0.26}));
    fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_day'), '');
    fs.writeFileSync(path.join(dirs.day.stateDir, 'day-calendar.json'), JSON.stringify({fetchedOn: '2026-11-20', rows: []}));
  };
  await withSample({day: true, prepare}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.buys.dailyLoss.usedUsd, cents(1010.25 - daySleeve().equity));
    assert.equal(o.buys.dailyLoss.halted, true);
    assert.equal(o.buys.killSwitch, true);
    assert.deepEqual(o.buys.halts.map(h => h.kind), ['kill_switch', 'daily_loss', 'drawdown']);
    assert.equal(o.buys.allowed, false);
    assert.equal(o.buys.reasons.length, 4);
    assert.deepEqual(o.buys.calendar, {known: false, fetchedOn: '2026-11-20'});
    assert.equal(o.nextSession.id, null);
    assert.match(o.nextSession.unknownReason, /calendar/);
  });
});

test('day overview: not started yet, every figure is null with the reason, and Alpaca is not asked', async () => {
  await withSample({}, async ({get, calls}) => {
    const r = await get('/v1/day/overview');
    assert.equal(r.status, 200);
    const o = r.body;
    assert.equal(o.started, false);
    assert.match(o.unknownReason, /not started/);
    for(const key of ['sleeve', 'today', 'sinceStart', 'positions', 'buys', 'lastRun', 'nextSession', 'claude']) {
      assert.equal(o[key], null, key);
    }
    assert.deepEqual(o.series, []);
    assert.equal(calls.length, 0);
    for(const route of DAY_ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      const x = await get(route);
      assert.equal(x.status, 200, route);
      assert.match(x.body.unknownReason, /not started/, route);
    }
  });
});

test('day overview: an unreadable ledger or fills not booked yet make the sleeve unknown, never 0', async () => {
  const torn = dirs => fs.appendFileSync(path.join(dirs.day.stateDir, 'ledger.jsonl'), '{"v":1,"type":"fill"}\n');
  await withSample({day: true, prepare: torn}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.sleeve.state, 'unknown');
    assert.equal(o.sleeve.equityUsd, null);
    assert.equal(o.sleeve.cashUsd, null);
    assert.match(o.sleeve.unknownReason, /ledger\.jsonl is unreadable/);
    assert.equal(o.today.changeUsd, null);
    assert.equal(o.today.realizedUsd, null);
    assert.ok(o.today.unknownReason);
    assert.equal(o.sinceStart.state, 'unknown');
    assert.equal(o.sinceStart.traderPct, null);
    assert.equal(o.positions.count, null);
    assert.equal(o.buys.allowed, false);
    assert.equal(o.buys.dailyLoss.usedUsd, null);
    const h = (await get('/v1/day/holdings')).body;
    assert.match(h.unknownReason, /ledger\.jsonl/);
    assert.deepEqual(h.positions.map(p => [p.symbol, p.qty, p.valueUsd]), [
      ['KO', null, null], ['NVDA', null, null], ['SPY', null, null], ['XLV', null, null]]);
    const t = (await get('/v1/day/trades')).body;
    assert.deepEqual(t.lots, []);
    assert.equal(t.summary.realizedUsd, null);
    assert.match(t.unknownReason, /ledger\.jsonl/);
  });
  const lagging = (dirs) => {
    const file = path.join(dirs.day.stateDir, 'order-agent.json');
    const sync = JSON.parse(fs.readFileSync(file, 'utf8'));
    sync.laggingOrders = [{
      id: 'od-amzn',
      client_order_id: 'day-dr20261202154500-entry-9',
      symbol: 'AMZN',
      side: 'buy',
      qty: '1',
      filled_qty: '1',
      status: 'filled',
    }];
    fs.writeFileSync(file, JSON.stringify(sync));
  };
  await withSample({day: true, prepare: lagging}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.sleeve.state, 'unknown');
    assert.equal(o.sleeve.equityUsd, null);
    assert.match(o.sleeve.unknownReason, /fills not in the ledger yet: AMZN/);
    assert.equal(o.today.changeUsd, null);
  });
});

// ---------------------------------------------------------------- holdings

test('day holdings: own shares and costs, the facts recorded at the buy, deadlines first, and what is wrong with each', async () => {
  await withSample({day: true}, async ({get}) => {
    const h = (await get('/v1/day/holdings')).body;
    assert.equal(h.unknownReason, null);
    assert.equal(h.sortedBy, 'sellFrom');
    assert.deepEqual(h.positions.map(p => p.symbol), ['XLV', 'KO', 'NVDA', 'SPY']);
    const by = Object.fromEntries(h.positions.map(p => [p.symbol, p]));
    for(const p of DAY_POSITIONS) {
      const row = by[p.symbol];
      assert.deepEqual([row.qty, row.avgCost, row.price], [p.qty, p.avg, p.price], p.symbol);
      assert.equal(row.valueUsd, cents(p.qty * p.price), p.symbol);
      assert.equal(row.costUsd, cents(p.qty * p.avg), p.symbol);
      assert.equal(row.unrealizedUsd, cents(p.qty * (p.price - p.avg)), p.symbol);
      assert.equal(row.unrealizedPct, pct((p.price / p.avg) - 1), p.symbol);
    }
    assert.equal(by.SPY.qty, 0.1, 'swing\'s 0.36 SPY are not the day trader\'s');
    assert.equal(by.NVDA.name, 'NVIDIA Corporation Common Stock');
    assert.deepEqual(
      [by.NVDA.horizon, by.NVDA.factsRecorded, by.NVDA.stop, by.NVDA.target, by.NVDA.boughtAt, by.NVDA.sellFrom],
      ['same_day', true, 195, 201, '2026-12-02T14:52:00Z', '2026-12-02T20:30:00.000Z'],
    );
    assert.equal(by.NVDA.entryId, 'dy20261202-0945-2');
    const flags = {belowStop: true, exitResting: false, exitFailing: true, exitBlocked: false};
    assert.deepEqual(by.NVDA.flags, {...flags, dust: false, due: false, overdue: false, lagging: false});
    assert.equal(by.NVDA.exitFailingReason, 'trading halted for NVDA');
    assert.equal(by.KO.flags.exitResting, true, 'its own open sell');
    assert.equal(by.KO.flags.belowStop, false);
    assert.deepEqual(by.KO.range, {stop: 70.9, target: 73.4, price: 72.3, position: 0.56});
    assert.deepEqual([by.SPY.horizon, by.SPY.sellFrom], ['two_day', '2026-12-04T20:30:00.000Z']);
    // No exit record: sold the day it was bought, with a stop 5% under its cost.
    assert.deepEqual([by.XLV.horizon, by.XLV.factsRecorded, by.XLV.stop, by.XLV.target], ['same_day', false, 142.5, null]);
    assert.equal(by.XLV.sellFrom, '2026-11-30T20:30:00.000Z');
    assert.equal(by.XLV.flags.dust, true);
    assert.equal(by.XLV.flags.due, true);
    assert.equal(by.XLV.flags.overdue, true);
    assert.equal(by.XLV.sellFromAssumed, false);
  });
});

test('day holdings: an exit refused today shows as blocked, and an unreadable order-plan.json falls back with a reason', async () => {
  const prepare = (dirs) => {
    dayJournal(dirs, [{event: 'day_event', type: 'exit_blocked', symbol: 'SPY', detail: {reason: 'no quote', cls: 'stop'}}]);
    fs.writeFileSync(path.join(dirs.day.stateDir, 'order-plan.json'), '{torn');
  };
  await withSample({day: true, prepare}, async ({get}) => {
    const h = (await get('/v1/day/holdings')).body;
    const by = Object.fromEntries(h.positions.map(p => [p.symbol, p]));
    assert.equal(by.SPY.flags.exitBlocked, true);
    assert.equal(by.SPY.exitBlockedReason, 'no quote');
    assert.equal(by.SPY.factsRecorded, false);
    assert.equal(by.SPY.horizon, 'same_day');
    assert.equal(by.SPY.stop, cents(600 * 0.95));
    assert.match(h.factsUnknownReason, /order-plan\.json/);
  });
});

// ---------------------------------------------------------------- trades

test('day trades: the FIFO lots closed that day, adjustments left out, with wins and the realized total', async () => {
  await withSample({day: true}, async ({get}) => {
    const t = (await get('/v1/day/trades')).body;
    assert.equal(t.date, '2026-12-02');
    assert.equal(t.unknownReason, null);
    assert.deepEqual(t.lots.map(l => [l.symbol, l.qty, l.buyPrice, l.sellPrice, l.pnlUsd, l.exitReason]), [
      ['LLY', 0.09, 870, 876.9, 0.62, 'plan_exit'],
      ['XOM', 0.8, 117, 114.24, -2.21, 'stop'],
      ['MSFT', 0.18, 430, 443.8, 2.48, 'target'],
    ]);
    const [, xom] = t.lots;
    assert.deepEqual([xom.boughtAt, xom.soldAt, xom.heldMinutes, xom.pnlPct], ['2026-12-02T15:02:00Z', '2026-12-02T15:31:00Z', 29,
      pct((114.24 / 117) - 1)]);
    const counts = {lots: 3, finished: 3, wins: 2, losses: 1, even: 0};
    assert.deepEqual(t.summary, {...counts, winRatePct: 66.67, realizedUsd: 0.9});
    const earlier = (await get('/v1/day/trades?date=2026-11-25')).body;
    assert.deepEqual(earlier.lots.map(l => [l.symbol, l.pnlUsd, l.exitReason]), [['AAPL', 1, 'deadline']]);
    const none = (await get('/v1/day/trades?date=2026-11-26')).body;
    assert.deepEqual([none.lots, none.summary.realizedUsd, none.summary.winRatePct], [[], 0, null]);
    for(const bad of ['2026-13-01', '2026-1-01', 'yesterday', '2026-02-30']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await get(`/v1/day/trades?date=${bad}`)).status, 400, bad);
    }
  });
});

// ---------------------------------------------------------------- sessions

test('day sessions: the five of today by the calendar, what came of each, its counts and cost; rehearsals apart', async () => {
  await withSample({day: true}, async ({get}) => {
    const s = (await get('/v1/day/sessions')).body;
    assert.equal(s.date, '2026-12-02');
    assert.equal(s.unknownReason, null);
    assert.deepEqual([s.tradingDay, s.halfDay, s.close], [true, false, '2026-12-02T21:00:00.000Z']);
    assert.deepEqual(s.sessions.map(x => [x.id, x.state]), [
      ['09:45', 'done'], ['11:00', 'next'], ['12:15', 'planned'], ['13:30', 'planned'], ['14:45', 'planned']]);
    const [first] = s.sessions;
    assert.deepEqual([first.at, first.accepted, first.rejected, first.costUsd], ['2026-12-02T14:45:00.000Z', 5, 1, 0.31]);
    assert.deepEqual(first.actions.map(a => `${a.action} ${a.symbol}`), ['buy MSFT', 'buy NVDA', 'buy KO', 'buy SPY', 'buy XOM']);
    assert.deepEqual([s.sessions[1].costUsd, s.sessions[1].reason], [0, null]);
    assert.deepEqual(s.rehearsals, {calls: 1, costUsd: 0.25});
    assert.deepEqual([s.calls, s.maxCalls, s.previousTradingDay], [2, 5, '2026-12-01']);
    const half = (await get('/v1/day/sessions?date=2026-11-27')).body;
    assert.deepEqual([half.tradingDay, half.halfDay], [true, true]);
    assert.deepEqual(half.sessions.map(x => [x.id, x.state, x.reason, x.costUsd]), [
      ['10:30', 'done', null, 0.29], ['11:45', 'skipped', 'no_time', 0]]);
    assert.equal(half.rehearsals, null);
    const holiday = (await get('/v1/day/sessions?date=2026-11-26')).body;
    assert.deepEqual([holiday.tradingDay, holiday.sessions], [false, []]);
    const unknown = (await get('/v1/day/sessions?date=2027-03-01')).body;
    assert.equal(unknown.tradingDay, null);
    assert.match(unknown.unknownReason, /calendar/);
    assert.equal((await get('/v1/day/sessions?date=x')).status, 400);
    assert.equal(s.noSessionsReason, null);
    const early = (await get('/v1/day/sessions?date=2026-11-24')).body;
    assert.deepEqual([early.tradingDay, early.sessions, early.calls], [true, [], null], 'a trading day, but before the sleeve');
    assert.equal(early.noSessionsReason, 'the day sleeve started on Nov 25; it had no sessions before');
    assert.equal((await get('/v1/day/sessions?date=2026-11-25')).body.noSessionsReason, null, 'its first day');
  });
});

test('day sessions: failed, skipped and missed ones, and one begun without an answer', async () => {
  const later = new Date('2026-12-02T19:00:00.000Z'); // 14:00 ET
  const prepare = (dirs) => {
    const file = path.join(dirs.day.stateDir, 'day-sessions.json');
    fs.writeFileSync(file, JSON.stringify({
      date: '2026-12-02',
      sessions: {
        '09:45': {startedAt: '2026-12-02T14:45:05.000Z', outcome: 'saved'},
        '11:00': {startedAt: '2026-12-02T16:00:05.000Z', outcome: 'failed'},
        '13:30': {startedAt: '2026-12-02T18:30:05.000Z'},
      },
    }));
    dayJournal(dirs, [
      {event: 'day_session_failed', session: '11:00', reason: 'the plan changed during the call'},
      {event: 'day_session_skipped', session: '12:15', reason: 'missed'},
    ]);
  };
  await withSample({day: true, prepare, now: () => later}, async ({get}) => {
    const s = (await get('/v1/day/sessions')).body;
    assert.deepEqual(s.sessions.map(x => [x.id, x.state, x.reason]), [
      ['09:45', 'done', null],
      ['11:00', 'failed', 'the plan changed during the call'],
      ['12:15', 'missed', 'missed'],
      ['13:30', 'running', null],
      ['14:45', 'next', null],
    ]);
    assert.equal(s.sessions[3].costUsd, null, 'a call may have been made');
  });
});

test('day sessions: a kill switch that appeared during the call (marked exactly "skipped") is skipped, with its cost', async () => {
  const later = new Date('2026-12-02T17:00:00.000Z'); // 12:00 ET
  const prepare = (dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'day-sessions.json'), JSON.stringify({
      date: '2026-12-02',
      sessions: {
        '09:45': {startedAt: '2026-12-02T14:45:05.000Z', outcome: 'saved'},
        '11:00': {startedAt: '2026-12-02T16:00:05.000Z', outcome: 'skipped'},
      },
    }));
    dayJournal(dirs, [
      {event: 'llm_decision', cycleId: 'dp20261202160005', session: '11:00', meta: {costUsd: 0.27}},
      {event: 'halt', cycleId: 'dp20261202160005', reason: 'kill switch appeared during the model call'},
    ]);
  };
  await withSample({day: true, prepare, now: () => later}, async ({get}) => {
    const s = (await get('/v1/day/sessions')).body;
    const row = s.sessions.find(x => x.id === '11:00');
    assert.deepEqual([row.state, row.reason, row.costUsd], ['skipped', 'kill_switch', 0.27]);
    assert.equal(s.sessions.find(x => x.id === '12:15').state, 'next');
  });
});

test('day sessions: an unreadable rehearsals file says why today\'s outcomes are from the journal', async () => {
  const prepare = (dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'day-rehearsals.json'), '{torn');
  };
  await withSample({day: true, prepare}, async ({get}) => {
    const s = (await get('/v1/day/sessions')).body;
    assert.equal(s.rehearsals, null);
    assert.equal(s.calls, 1, 'from the journal, as the day report counts them');
    assert.match(s.unknownReason || '', /day-rehearsals\.json is unreadable/);
  });
});

// ---------------------------------------------------------------- symbol detail

test('day symbol detail: the holding, why Claude bought it, and the day trader\'s own orders', async () => {
  await withSample({day: true}, async ({get}) => {
    const d = (await get('/v1/day/symbols/NVDA')).body;
    assert.equal(d.unknownReason, null);
    assert.equal(d.name, 'NVIDIA Corporation Common Stock');
    assert.equal(d.position.qty, 0.55);
    assert.equal(d.position.flags.exitFailing, true);
    assert.equal(d.plan.entryId, 'dy20261202-0945-2');
    assert.equal(d.plan.horizon, 'same_day');
    assert.equal(d.plan.session, '09:45');
    assert.match(d.plan.thesis, /Gap-down bounce/);
    assert.equal(d.plan.confidence, 0.65);
    assert.deepEqual(d.sources.map(x => x.type), ['news', 'web']);
    assert.equal(d.sources[0].title, 'Microsoft signs multi-year cloud deal');
    assert.deepEqual(d.orders.map(o => [o.side, o.kind, o.status, o.qty, o.filledAvgPrice]), [
      ['buy', 'entry', 'filled', 0.55, 196.4],
      ['sell', 'stop', 'refused', null, null],
      ['sell', 'stop', 'refused', null, null],
    ]);
    assert.equal(d.orders[1].error, 'trading halted for NVDA');
    const ko = (await get('/v1/day/symbols/KO')).body;
    assert.deepEqual(ko.orders.map(o => [o.side, o.status, o.limitPrice]), [['sell', 'open', 73.4]]);
    const msft = (await get('/v1/day/symbols/MSFT')).body;
    assert.equal(msft.position, null, 'sold out today');
    assert.equal(msft.plan.entryId, 'dy20261202-0945-1');
    const cost = (await get('/v1/day/symbols/COST')).body;
    assert.deepEqual([cost.position, cost.plan, cost.orders, cost.sources], [null, null, [], []], 'swing\'s symbol');
    assert.equal((await get('/v1/day/symbols/bad!')).status, 400);
  });
});

// ---------------------------------------------------------------- isolation

test('isolation: both agents hold SPY and NVDA; each one\'s figures are its own', async () => {
  await withSample({day: true}, async ({get}) => {
    const day = (await get('/v1/day/holdings')).body;
    const swing = (await get('/v1/holdings')).body;
    const qty = (list, s) => list.positions.find(p => p.symbol === s).qty;
    assert.equal(qty(day, 'SPY'), 0.1);
    assert.equal(qty(swing, 'SPY'), 0.36);
    assert.equal(qty(day, 'NVDA'), 0.55);
    assert.equal(qty(swing, 'NVDA'), 1.09);
    assert.ok(!swing.positions.some(p => p.symbol === 'KO' || p.symbol === 'XLV'));
    assert.ok(!day.positions.some(p => p.symbol === 'COST' || p.symbol === 'MSFT'));
    const so = (await get('/v1/overview')).body;
    assert.equal(so.sleeve.openBuyUsd, 0, 'the day trader\'s open buy is not swing\'s');
  });
});

/**
 * @description Every answer of some routes, without the clock-free parts that may differ by contract.
 * @param {Object} s Sample.
 * @param {string[]} routes Routes.
 * @returns {Promise<Object>} body by route
 */
async function bodiesOf(s, routes) {
  const out = {};
  for(const route of routes) {
    // eslint-disable-next-line no-await-in-loop
    const r = await s.get(route);
    assert.equal(r.status, 200, `${route} ${r.text}`);
    out[route] = {...r.body, paperAccountEquity: null};
    if(r.body.items) {
      out[route].items = r.body.items.map(i => ({...i, id: null}));
    }
  }
  return out;
}

test('isolation: swing\'s answers are the same with and without the day trader', async () => {
  const without = await withSample({}, s => bodiesOf(s, SWING_ROUTES));
  const withDay = await withSample({day: true}, s => bodiesOf(s, SWING_ROUTES));
  assert.deepEqual(withDay, without);
});

/**
 * @description A seeded random number generator.
 * @param {number} seed Seed.
 * @returns {Function} () => number in [0, 1)
 */
function rng(seed) {
  let s = seed >>> 0; // eslint-disable-line no-bitwise
  return () => {
    /* eslint-disable no-bitwise */
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    /* eslint-enable no-bitwise */
  };
}

/**
 * @description What swing and the owner do around the day sample: more shares in Alpaca's rows, their own orders and symbols,
 *   and swing's journal and plan.
 * @param {number} seed Seed.
 * @returns {Object} {alpaca, prepare}
 */
function othersWorld(seed) {
  const random = rng(seed);
  const pick = list => list[Math.floor(random() * list.length)];
  const shared = ['SPY', 'NVDA', 'KO', 'XLV', 'MSFT', 'COST'];
  const foreign = ['SWGA', 'OWNB'];
  const all = [...POSITIONS, ...DAY_POSITIONS];
  const positions = rows => [...rows.map((row) => {
    const p = all.find(x => x.symbol === row.symbol);
    const more = {qty: Number(row.qty) + 1 + cents(random() * 5), avg: p.avg * (0.8 + (random() * 0.4))};
    return random() < 0.4 ? row : alpacaPosition({...p, ...more});
  }), ...foreign.filter(() => random() < 0.8)
    .map(symbol => alpacaPosition({symbol, qty: 3, avg: 50, price: 55, lastday: 54}))]
    .sort(() => random() - 0.5);
  const orders = Array.from({length: 1 + Math.floor(random() * 6)}, (_, i) => ({
    id: `foreign-order-${i}`,
    client_order_id: pick(['swg-mon1-entry-1', 'swg-mon2-stop-1', 'manual-77', null]),
    symbol: pick([...shared, ...foreign]),
    side: pick(['buy', 'sell']),
    qty: '3',
    filled_qty: pick(['0', '0.2']),
    limit_price: '77.77',
    status: 'new',
  }));
  const records = Array.from({length: 4 + Math.floor(random() * 8)}, (_, i) => pick([
    {event: 'fill', orderId: `swing-${i}`, clientOrderId: 'swg-mon1-entry-9', symbol: pick(shared), side: 'buy', filledQty: '3', filledAvgPrice: '77.77'},
    {event: 'order_submitted', orderId: `swing-${i}`, clientOrderId: 'swg-mon1-entry-9', symbol: pick(shared), side: 'sell', qty: '3', limitPrice: '77.77'},
    {event: 'order_error', clientOrderId: 'swg-mon1-stop-9', symbol: pick(shared), side: 'sell', kind: 'stop', error: 'swing refused'},
    {event: 'monitor_end', mode: 'paper', submitted: 3, errors: ['swing error']},
    {event: 'attribution', disputed: {[pick(shared)]: 'short'}},
  ]));
  return {
    alpaca: {getPositions: positions, getOpenOrders: list => [...list, ...orders]},
    prepare: (dirs) => {
      const text = records.map(r => `${JSON.stringify({ts: '2026-12-02T15:46:40.000Z', cycleId: 'mon9', ...r})}\n`).join('');
      fs.appendFileSync(path.join(dirs.logDir, '2026-12-02.jsonl'), text);
      fs.writeFileSync(path.join(dirs.stateDir, 'halt-2026-12-02.json'), '{}');
      fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_swing'), '');
      fs.writeFileSync(path.join(dirs.stateDir, 'anthropic-usage-2026-12.json'), JSON.stringify({month: '2026-12', totalUsd: 29}));
    },
  };
}

/**
 * @description The day answers that a world may not change: all of them, the Alpaca-cached time aside.
 * @param {Object} s Sample.
 * @returns {Promise<Object>} bodies
 */
const dayAnswers = s => bodiesOf(s, DAY_ROUTES);

test('property: nothing swing or the owner does changes any day figure', async () => {
  const alone = await withSample({day: true}, dayAnswers);
  const text = JSON.stringify(alone);
  assert.match(text, /NVDA/);
  for(let seed = 1; seed <= 15; seed += 1) {
    const world = othersWorld(seed);
    // eslint-disable-next-line no-await-in-loop
    const shared = await withSample({day: true, alpaca: alpacaWith(world.alpaca), prepare: world.prepare}, dayAnswers);
    assert.deepEqual(shared, alone, `seed ${seed}`);
    assert.ok(!/SWGA|OWNB|swg-|manual-77|77\.77|swing refused|swing error/.test(JSON.stringify(shared)), `seed ${seed}`);
  }
});

// ---------------------------------------------------------------- read-only

test('read-only: no day endpoint writes, creates or locks anything, whatever state it finds (fs spy)', async () => {
  const states = [
    () => {},
    dirs => fs.appendFileSync(path.join(dirs.day.stateDir, 'ledger.jsonl'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'order-plan.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'day-sessions.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'anthropic-usage-2026-12.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'cost-basis.json'), '{torn'),
    dirs => fs.rmSync(dirs.day.stateDir, {recursive: true}),
  ];
  for(const [i, prepare] of states.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({day: true, prepare}, async ({get}) => {
      const writes = await fsWrites(async () => {
        for(const route of DAY_ROUTES) {
          // eslint-disable-next-line no-await-in-loop
          const r = await get(route);
          assert.equal(r.status, 200, `${i} ${route} ${r.text}`);
        }
      });
      assert.deepEqual(writes, [], `state ${i}`);
    });
  }
});

test('the fs spy sees a write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-spy-'));
  const writes = await fsWrites(async () => {
    fs.writeFileSync(path.join(dir, 'x'), 'y');
    fs.closeSync(fs.openSync(path.join(dir, 'z'), 'a'));
  });
  fs.rmSync(dir, {recursive: true, force: true});
  assert.equal(writes.length, 2);
});

test('the day endpoints load none of the day agent\'s trading, planning or reporting code, nor history/ or pg', () => {
  const dir = path.join(__dirname, '..');
  const script = `require(${JSON.stringify(path.join(dir, 'server', 'index.js'))});
    console.log(JSON.stringify(Object.keys(require.cache)));`;
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000});
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout).map(f => path.relative(dir, f));
  assert.ok(loaded.includes(path.join('server', 'day-state.js')));
  assert.ok(loaded.includes(path.join('server', 'routes', 'day.js')));
  const banned = ['broker', 'agent-view', 'ledger-cli', 'day-session', 'day-executor', 'day-report', 'day-pass', 'day-run',
    'day-runner', 'day-planning', 'day-state', 'day-cancels', 'day-overdue', 'day-failures', 'risk-gate', 'executor',
    'review', 'cycle', 'report'].map(name => path.join('src', `${name}.js`));
  for(const name of banned) {
    assert.ok(!loaded.includes(name), name);
  }
  assert.ok(!loaded.some(f => f.startsWith(`history${path.sep}`) || /node_modules[\\/]pg/.test(f)), 'history/ or pg');
});

test('no response key or text carries a secret: day config notify paths and raw journal lines stay out', async () => {
  await withSample({day: true}, async ({get}) => {
    for(const route of DAY_ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      const {text} = await get(route);
      assert.ok(!/notify-day|"ts":|"cycleId"/.test(text), route);
    }
  });
});

test('day open orders are only the day trader\'s own', () => {
  assert.ok(DAY_OPEN_ORDERS.every(o => o.client_order_id.startsWith('day-')));
});

// ---------------------------------------------------------------- fix round 1

/**
 * @description Rewrites one of the day agent's state files.
 * @param {Object} dirs Sample dirs.
 * @param {string} name File name.
 * @param {*} value Contents (a string is written as it is).
 */
function dayFile(dirs, name, value) {
  fs.writeFileSync(path.join(dirs.day.stateDir, name), typeof value === 'string' ? value : JSON.stringify(value));
}

test('buys follow the gate: an unknown day P&L, a loss at the limit before its halt file, the drawdown state, the close', async () => {
  const cases = [
    [dirs => fs.rmSync(path.join(dirs.day.stateDir, 'sleeve-close.json')), /day P&L unknown/],
    [dirs => dayFile(dirs, 'sleeve-close.json', {date: '2026-12-01', equityUsd: daySleeve().equity + 75}), /daily loss limit reached/],
    [dirs => dayFile(dirs, 'equity-hwm.json', '{torn'), /drawdown/],
    [dirs => dayFile(dirs, 'equity-hwm.json', {hwm: 1400}), /drawdown/],
    [(dirs) => {
      const file = path.join(dirs.day.logDir, '2026-12-02.jsonl');
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(l => !l.includes('"attribution"')).join('\n');
      fs.writeFileSync(file, kept);
    }, /account check unknown/],
  ];
  for(const [prepare, reason] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({day: true, prepare}, async ({get}) => {
      const {buys} = (await get('/v1/day/overview')).body;
      assert.equal(buys.allowed, false, String(reason));
      assert.ok(buys.reasons.some(r => reason.test(r)), `${reason} ${JSON.stringify(buys.reasons)}`);
    });
  }
  await withSample({day: true, prepare: dirs => dayFile(dirs, 'equity-hwm.json', {hwm: 1010})}, async ({get}) => {
    assert.equal((await get('/v1/day/overview')).body.buys.allowed, true, 'within the drawdown limit');
  });
  const late = () => new Date('2026-12-02T20:30:00.000Z'); // 15:30 ET, 30 minutes before the close
  await withSample({day: true, now: late}, async ({get}) => {
    const {buys} = (await get('/v1/day/overview')).body;
    assert.equal(buys.allowed, false);
    assert.ok(buys.reasons.some(r => /minutes of the close/.test(r)), JSON.stringify(buys.reasons));
  });
});

/**
 * @description The day sample with a sell of KO that filled and is not in the ledger yet.
 * @param {Object} dirs Sample dirs.
 */
function laggingSell(dirs) {
  const file = path.join(dirs.day.stateDir, 'order-agent.json');
  const sync = JSON.parse(fs.readFileSync(file, 'utf8'));
  sync.laggingOrders = [{
    id: 'od-ko',
    client_order_id: 'day-dr20261202154500-exit-9',
    symbol: 'KO',
    side: 'sell',
    qty: '0.9',
    filled_qty: '0.9',
    status: 'filled',
  }];
  fs.writeFileSync(file, JSON.stringify(sync));
}

test('fills the ledger does not have yet: what they change is null or says which symbols, and the holding is flagged', async () => {
  await withSample({day: true, prepare: laggingSell}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.today.realizedUsd, null);
    assert.match(o.today.unknownReason, /KO/);
    const t = (await get('/v1/day/trades')).body;
    assert.match(t.unknownReason, /fills of KO are missing/);
    assert.equal(t.summary.realizedUsd, null);
    assert.equal(t.summary.winRatePct, null);
    assert.equal(t.lots.length, 3, 'what is booked is still listed');
    const earlier = (await get('/v1/day/trades?date=2026-11-25')).body;
    assert.equal(earlier.unknownReason, null, 'a day before the last sync is complete');
    const h = (await get('/v1/day/holdings')).body;
    assert.match(h.unknownReason, /fills of KO are missing/);
    const by = Object.fromEntries(h.positions.map(p => [p.symbol, p]));
    assert.equal(by.KO.flags.lagging, true);
    assert.equal(by.NVDA.flags.lagging, false);
    const ko = (await get('/v1/day/symbols/KO')).body;
    assert.match(ko.unknownReason, /KO/);
  });
});

test('an exit refused earlier is not blocked once an own sell was sent or rests; when it was refused is kept', async () => {
  const blocked = symbol => ({event: 'day_event', type: 'exit_blocked', symbol, detail: {reason: 'no quote', cls: 'stop'}});
  const prepare = (dirs) => {
    dayJournal(dirs, [blocked('SPY'), blocked('KO'), blocked('NVDA')]);
    dayJournal(dirs, [{
      event: 'order_submitted',
      orderId: 'od-nvda-s',
      clientOrderId: 'day-dr20261202154600-stop-3',
      symbol: 'NVDA',
      side: 'sell',
      qty: '0.55',
      limitPrice: '190',
      status: 'accepted',
      ts: '2026-12-02T15:46:30.000Z',
    }]);
  };
  await withSample({day: true, prepare}, async ({get}) => {
    const by = Object.fromEntries((await get('/v1/day/holdings')).body.positions.map(p => [p.symbol, p]));
    assert.equal(by.SPY.flags.exitBlocked, true);
    assert.equal(by.SPY.exitBlockedAt, '2026-12-02T15:46:10.000Z');
    assert.equal(by.KO.flags.exitBlocked, false, 'its exit rests');
    assert.equal(by.KO.exitBlockedAt, '2026-12-02T15:46:11.000Z');
    assert.equal(by.NVDA.flags.exitBlocked, false, 'a sell was sent after it');
    assert.equal(by.NVDA.exitBlockedReason, null);
    assert.equal(by.XLV.exitBlockedAt, null);
  });
});

test('failing exits: since when and how many runs in a row; the day runner\'s next run', async () => {
  await withSample({day: true}, async ({get}) => {
    const h = (await get('/v1/day/holdings')).body;
    const nvda = h.positions.find(p => p.symbol === 'NVDA');
    assert.deepEqual([nvda.exitFailingSince, nvda.exitFailingCount], ['2026-12-02T15:45:04.000Z', 1]);
    assert.deepEqual([h.nextRunAt, h.nextRunUnknownReason], ['2026-12-02T15:50:00.000Z', null]);
    const d = (await get('/v1/day/symbols/NVDA')).body;
    assert.equal(d.nextRunAt, '2026-12-02T15:50:00.000Z');
    assert.equal(d.position.exitFailingCount, 1);
  });
  const run = (id, ts, failed) => [
    {event: 'day_run_start', cycleId: id, job: 'run', mode: 'paper', ts: `2026-12-02T${ts}:00.000Z`},
    ...failed ? [{event: 'exits_failed', cycleId: id, exits: {NVDA: 'halted'}, ts: `2026-12-02T${ts}:04.000Z`}] : [],
    {event: 'day_run_end', cycleId: id, job: 'run', mode: 'paper', errors: [], ts: `2026-12-02T${ts}:06.000Z`},
  ];
  const later = () => new Date('2026-12-02T16:01:00.000Z');
  const append = records => dirs => fs.appendFileSync(
    path.join(dirs.day.logDir, '2026-12-02.jsonl'),
    records.map(r => `${JSON.stringify(r)}\n`).join(''),
  );
  await withSample(
    {day: true, now: later, prepare: append([...run('r2', '15:50', true), ...run('r3', '15:55', true)])},
    async ({get}) => {
      const h = (await get('/v1/day/holdings')).body;
      const nvda = h.positions.find(p => p.symbol === 'NVDA');
      assert.deepEqual([nvda.exitFailingSince, nvda.exitFailingCount], ['2026-12-02T15:45:04.000Z', 3]);
      assert.equal(h.nextRunAt, '2026-12-02T16:05:00.000Z');
    },
  );
  await withSample(
    {day: true, now: later, prepare: append([...run('r2', '15:50', false), ...run('r3', '15:55', true)])},
    async ({get}) => {
      const nvda = (await get('/v1/day/holdings')).body.positions.find(p => p.symbol === 'NVDA');
      assert.deepEqual([nvda.exitFailingSince, nvda.exitFailingCount], ['2026-12-02T15:55:04.000Z', 1]);
    },
  );
  const evening = () => new Date('2026-12-02T21:10:00.000Z'); // 16:10 ET: the window is over
  await withSample({day: true, now: evening}, async ({get}) => {
    assert.equal((await get('/v1/day/holdings')).body.nextRunAt, '2026-12-03T14:30:00.000Z');
  });
});

test('a symbol traded today has its closed lots of today', async () => {
  await withSample({day: true}, async ({get}) => {
    const msft = (await get('/v1/day/symbols/MSFT')).body;
    assert.deepEqual(msft.lotsToday.map(l => [l.symbol, l.pnlUsd, l.exitReason]), [['MSFT', 2.48, 'target']]);
    assert.deepEqual((await get('/v1/day/symbols/NVDA')).body.lotsToday, []);
  });
});

test('sessions: buys counted as the day report counts them, past calls from the journal, a future day all planned', async () => {
  await withSample({day: true}, async ({get}) => {
    const s = (await get('/v1/day/sessions')).body;
    assert.deepEqual([s.sessions[0].acceptedBuys, s.sessions[0].rejectedBuys], [5, 1]);
    assert.equal((await get('/v1/day/sessions?date=2026-11-27')).body.calls, 1);
    const tomorrow = (await get('/v1/day/sessions?date=2026-12-03')).body;
    assert.deepEqual(new Set(tomorrow.sessions.map(x => x.state)), new Set(['planned']));
  });
  const prepare = dirs => dayJournal(dirs, [{event: 'day_session_failed', session: '09:45', reason: 'the plan changed'}]);
  await withSample({day: true, prepare}, async ({get}) => {
    const [first] = (await get('/v1/day/sessions')).body.sessions;
    assert.deepEqual([first.state, first.reason], ['failed', 'the plan changed'], 'a failure wins over the mark');
  });
});

test('claude says why a figure is null', async () => {
  const prepare = dirs => dayFile(dirs, 'anthropic-usage-2026-12.json', '{torn');
  await withSample({day: true, prepare}, async ({get}) => {
    const {claude} = (await get('/v1/day/overview')).body;
    assert.equal(claude.monthUsd, null);
    assert.match(claude.unknownReason, /anthropic-usage/);
  });
  await withSample({day: true}, async ({get}) => {
    assert.equal((await get('/v1/day/overview')).body.claude.unknownReason, null);
  });
});

test('facts follow later holds of the plan and what the last run kept, as the executor tightens them', async () => {
  const prepare = (dirs) => {
    const plan = JSON.parse(fs.readFileSync(path.join(dirs.day.stateDir, 'plan.json'), 'utf8'));
    plan.entries.push({
      ...plan.entries[3],
      id: 'dy20261202-1100-1',
      action: 'hold',
      status: 'active',
      horizon: 'same_day',
      createdAt: '2026-12-02T16:01:00.000Z',
      exitPlan: {stopPrice: 595, targetPrice: 612, reviewBy: '2026-12-04'},
    });
    fs.writeFileSync(path.join(dirs.day.stateDir, 'plan.json'), JSON.stringify(plan));
    dayFile(dirs, 'day-run.json', {
      v: 1,
      pendingExits: [],
      tightened: [
        {symbol: 'KO', firstFillTime: '2026-12-02T14:53:00Z', clientOrderIds: ['day-dr20261202145100-entry-3'], stop: 71.2}],
    });
  };
  const later = () => new Date('2026-12-02T16:10:00.000Z');
  await withSample({day: true, prepare, now: later}, async ({get}) => {
    const by = Object.fromEntries((await get('/v1/day/holdings')).body.positions.map(p => [p.symbol, p]));
    assert.deepEqual([by.SPY.horizon, by.SPY.stop, by.SPY.target], ['same_day', 595, 612]);
    assert.equal(by.SPY.sellFrom, '2026-12-02T20:30:00.000Z');
    assert.equal(by.KO.stop, 71.2);
  });
});
