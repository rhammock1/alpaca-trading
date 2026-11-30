/*
 * The app server's status endpoint (both agents at a glance, what the owner must look at now, what comes up) and the activity
 * feed of both agents. Everything from each agent's own files; nothing written. No network or Keychain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {startSample} = require('./record-server-fixtures');
const {fsWrites} = require('./server-fs-spy');
const {NOW} = require('./server-state-fixture');
const {makeLimits} = require('./helpers');
const {registerSecret} = require('../src/journal');
const {SCHEDULES, isStale, nextRunOf, staleness, windowOf} = require('../server/run-times');
const {openPending, recentDays} = require('../server/alerts');

const FIXTURES = path.join(__dirname, '..', 'server', 'fixtures');
const fixture = name => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
const cents = v => Math.round(v * 100) / 100;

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
 * @description Appends records to an agent's journal day; each has its own ts.
 * @param {string} logDir Journal directory.
 * @param {Object[]} records Records with ts.
 * @param {string} [day] ET date.
 */
function journal(logDir, records, day = '2026-12-02') {
  const text = records.map(r => `${JSON.stringify({cycleId: 'cx', ...r})}\n`).join('');
  fs.appendFileSync(path.join(logDir, `${day}.jsonl`), text);
}

/**
 * @description The status body of a sample prepared by `prepare`.
 * @param {Function} prepare Called with the dirs.
 * @param {Object} [opts] More startSample options.
 * @returns {Promise<Object>} body
 */
async function statusOf(prepare, opts = {}) {
  return withSample({day: true, prepare, ...opts}, async ({get}) => {
    const r = await get('/v1/status');
    assert.equal(r.status, 200, r.text);
    return r.body;
  });
}

/**
 * @description The alerts of a kind in a status body.
 * @param {Object} body Status body.
 * @param {string} kind Kind.
 * @returns {Object[]} alerts
 */
const alertsOf = (body, kind) => body.alerts.filter(a => a.kind === kind);

// ---------------------------------------------------------------- status

test('status: both agents running, their runs, both sleeves together, the failing exit, what comes up', async () => {
  const body = await statusOf(() => {});
  const swing = fixture('overview');
  const day = fixture('day-overview');
  assert.equal(body.asOf, NOW.toISOString());
  assert.deepEqual(body.agents.swing, {
    started: true,
    state: 'running',
    stateReason: null,
    killSwitch: false,
    haltReasons: [],
    lastRunAt: '2026-12-02T15:46:40.000Z',
    nextRunAt: '2026-12-02T16:16:40.000Z',
    nextRunIsEstimate: true,
    nextRunBasis: 'last_run',
    nextRunUnknownReason: null,
    everyMinutes: 30,
    alerts: 0,
  });
  assert.equal(body.agents.day.state, 'running');
  assert.equal(body.agents.day.lastRunAt, '2026-12-02T15:45:06.000Z');
  assert.equal(body.agents.day.nextRunAt, '2026-12-02T15:50:00.000Z', 'as the day holdings say');
  assert.equal(body.agents.day.nextRunAt, fixture('day-holdings').nextRunAt);
  assert.equal(body.agents.day.alerts, 1);
  assert.deepEqual(body.combined, {
    agents: ['swing', 'day'],
    startingCapitalUsd: makeLimits().sleeveStartingCapitalUsd + day.sleeve.startingCapitalUsd,
    equityUsd: cents(swing.sleeve.equityUsd + day.sleeve.equityUsd),
    todayUsd: cents(swing.today.changeUsd + day.today.changeUsd),
    todayPct: Math.round(((swing.today.changeUsd + day.today.changeUsd)
      / (swing.sleeve.equityUsd + day.sleeve.equityUsd - swing.today.changeUsd - day.today.changeUsd)) * 1e4) / 100,
    unknownReason: null,
  });
  assert.deepEqual(body.alerts, [{
    agent: 'day',
    severity: 'urgent',
    kind: 'exits_failing',
    title: 'Day trader: exits failing for NVDA',
    detail: 'Trading halted for NVDA. Failed in 1 run since 10:45 ET. The next run tries again in 5 minutes.',
    since: '2026-12-02T15:45:04.000Z',
    symbol: 'NVDA',
    count: 1,
  }]);
  assert.equal(body.alertsTotal, 1);
  assert.deepEqual(body.comingUp, [
    {agent: 'day', kind: 'day_session', title: 'Day planning session', detail: 'the 11:00 session', at: day.nextSession.at},
    {
      agent: 'day',
      kind: 'same_day_sells',
      title: '2 same-day holdings sell',
      detail: 'KO, NVDA',
      at: '2026-12-02T20:30:00.000Z',
      count: 2,
      symbols: ['KO', 'NVDA'],
    },
    {agent: 'swing', kind: 'swing_review', title: 'Swing weekly review', detail: 'plan for the week of Dec 7', at: '2026-12-06T23:00:00.000Z', state: 'due'},
  ]);
  assert.equal(body.comingUpUnknownReason, null);
});

test('status: kill switches, halts, not started and stale runs', async () => {
  const killed = await statusOf((dirs) => {
    fs.writeFileSync(dirs.killSwitchPath, '');
    fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_day'), '');
  });
  assert.equal(killed.agents.swing.state, 'kill_switch');
  assert.equal(killed.agents.day.state, 'kill_switch');
  assert.match(killed.agents.day.stateReason, /KILL_SWITCH_day file present/);
  assert.equal(killed.agents.day.killSwitch, true);

  const halted = await statusOf((dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'halt-2026-12-02.json'), JSON.stringify({at: '2026-12-02T15:00:00Z', reason: 'day loss -80'}));
  });
  assert.equal(halted.agents.day.state, 'halted');
  assert.deepEqual(halted.agents.day.haltReasons, ['day loss -80']);
  assert.equal(halted.agents.swing.state, 'running', 'the day trader\'s halt is its own');

  const notStarted = await withSample({}, async ({get}) => (await get('/v1/status')).body);
  assert.equal(notStarted.agents.day.state, 'not_started');
  assert.equal(notStarted.agents.day.started, false);
  assert.deepEqual(notStarted.combined.agents, ['swing']);
  assert.equal(notStarted.combined.equityUsd, fixture('overview').sleeve.equityUsd);
  assert.ok(notStarted.comingUp.every(i => i.agent === 'swing'));

  // 20 minutes on: the day runner (every 5 minutes) is overdue, swing's monitor (every 30) is not.
  const later = await statusOf(() => {}, {now: () => new Date(NOW.getTime() + (20 * 60e3))});
  assert.equal(later.agents.day.state, 'stale');
  assert.match(later.agents.day.stateReason, /no run since 10:45 ET; one is due every 5 minutes/);
  assert.equal(later.agents.swing.state, 'running');
  const evening = await statusOf(() => {}, {now: () => new Date('2026-12-02T23:00:00Z')});
  assert.equal(evening.agents.day.state, 'stale', 'its window ended without a run in its last 10 minutes');
  assert.equal(evening.agents.day.nextRunAt, '2026-12-03T14:30:00.000Z', 'the next morning, in the phase of its last run');
});

test('status: outside a window the last one that ended is judged; no run on record is never running', async () => {
  const lateRuns = dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T20:55:06.000Z', cycleId: 'late', event: 'day_run_start', job: 'run', mode: 'paper'},
    {ts: '2026-12-02T20:55:30.000Z', cycleId: 'late', event: 'day_run_end', job: 'run', mode: 'paper', errors: []},
  ]);
  const swingLate = dirs => journal(dirs.logDir, [
    {ts: '2026-12-02T20:16:40.000Z', cycleId: 'm', event: 'monitor_start', mode: 'paper'},
    {ts: '2026-12-02T20:16:50.000Z', cycleId: 'm', event: 'monitor_end', mode: 'paper'},
  ]);
  const evening = () => new Date('2026-12-02T23:00:00Z');
  const alive = await statusOf((dirs) => {
    lateRuns(dirs);
    swingLate(dirs);
  }, {now: evening});
  assert.deepEqual([alive.agents.day.state, alive.agents.swing.state], ['running', 'running']);
  assert.equal(alertsOf(alive, 'agent_stale').length, 0);

  const dead = await statusOf(swingLate, {now: evening});
  assert.equal(dead.agents.day.state, 'stale');
  assert.match(dead.agents.day.stateReason, /^no run since 10:45 ET; one is due every 5 minutes/);
  assert.deepEqual(alertsOf(dead, 'agent_stale').map(a => [a.agent, a.severity, a.since]), [['day', 'urgent', '2026-12-02T15:45:06.000Z']]);

  // The next morning before the open: yesterday's window is judged, and the time says its date.
  const morning = await statusOf(swingLate, {now: () => new Date('2026-12-03T13:00:00Z')});
  assert.equal(morning.agents.day.state, 'stale');
  assert.match(morning.agents.day.stateReason, /^no run since Dec 2 10:45 ET; one is due/);
  assert.equal(morning.agents.swing.state, 'running');
  // Two days on (Friday morning): none on Thursday at all.
  const friday = await statusOf((dirs) => {
    lateRuns(dirs);
    swingLate(dirs);
  }, {now: () => new Date('2026-12-04T13:00:00Z')});
  assert.match(friday.agents.day.stateReason, /^no run since Dec 2 15:55 ET, none on Dec 3; one is due every 5 /);
  assert.match(alertsOf(friday, 'agent_stale').find(a => a.agent === 'day').detail, /^No run since Dec 2 15:55 ET, none on Dec 3; /);
  assert.equal(friday.agents.swing.state, 'stale');

  // Started, but no run on record in the last week: never running, also early in an open window.
  const noRuns = (dirs) => {
    fs.rmSync(dirs.day.logDir, {recursive: true});
    fs.mkdirSync(dirs.day.logDir);
  };
  const early = await statusOf(noRuns, {now: () => new Date('2026-12-02T14:35:00Z')});
  assert.equal(early.agents.day.state, 'stale');
  assert.match(early.agents.day.stateReason, /^no run in the last week; /);
  assert.equal(alertsOf(early, 'agent_stale').find(a => a.agent === 'day').since, null);
});

test('status: books that cannot be read halt the agent with the reason and an urgent alert', async () => {
  const torn = await statusOf((dirs) => {
    const file = path.join(dirs.day.stateDir, 'ledger.jsonl');
    fs.writeFileSync(file, `{"torn":\n${fs.readFileSync(file, 'utf8')}`);
  });
  assert.equal(torn.agents.day.state, 'halted');
  assert.match(torn.agents.day.stateReason, /its books can't be read: ledger\.jsonl is unreadable/);
  assert.deepEqual(torn.agents.day.haltReasons, []);
  assert.equal(torn.agents.swing.state, 'running', 'the day trader\'s books are its own');
  const alert = alertsOf(torn, 'books_unreadable');
  assert.deepEqual(alert.map(a => [a.agent, a.severity, a.title]), [['day', 'urgent', 'Day trader: its books can\'t be read']]);
  assert.match(alert[0].detail, /^Ledger\.jsonl is unreadable/);

  const basis = await statusOf(dirs => fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '{"x":'));
  assert.equal(basis.agents.swing.state, 'halted');
  assert.match(basis.agents.swing.stateReason, /cost-basis\.json is unreadable/);
  assert.equal(alertsOf(basis, 'books_unreadable')[0].agent, 'swing');
});

test('status: Alpaca unreachable leaves the sums unknown but still says what is wrong', async () => {
  const fail = async () => {
    const err = new Error('down');
    err.upstreamStatus = 503;
    throw err;
  };
  const body = await withSample({day: true, alpaca: {getPositions: fail, getOpenOrders: fail}}, async ({get}) => (await get('/v1/status')).body);
  assert.equal(body.combined.equityUsd, null);
  assert.match(body.combined.unknownReason, /Alpaca could not be reached/);
  assert.equal(alertsOf(body, 'exits_failing').length, 1);
  assert.match(body.comingUpUnknownReason, /Alpaca/);
});

// ---------------------------------------------------------------- alert selection: open and over

test('alerts: exits failing are over once an own sell was sent or the holding is gone; dry runs do not count', async () => {
  const sent = await statusOf(dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T15:46:10.000Z', event: 'order_submitted', clientOrderId: 'day-cx-stop-1', symbol: 'NVDA', side: 'sell', orderId: 'x'},
  ]));
  assert.deepEqual(alertsOf(sent, 'exits_failing'), [], 'its sell went out');
  const others = await statusOf(dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T15:46:10.000Z', event: 'order_submitted', clientOrderId: 'swg-cx-stop-1', symbol: 'NVDA', side: 'sell', orderId: 'x'},
  ]));
  assert.equal(alertsOf(others, 'exits_failing').length, 1, 'swing\'s sell is not the day trader\'s');
  const again = await statusOf(dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r2', event: 'day_run_start', job: 'runner', mode: 'paper'},
    {ts: '2026-12-02T15:46:04.000Z', cycleId: 'r2', event: 'exits_failed', exits: {NVDA: 'still halted', AMZN: 'not held'}},
    {ts: '2026-12-02T15:46:05.000Z', cycleId: 'dry', event: 'day_run_start', job: 'runner', mode: 'dry-run'},
    {ts: '2026-12-02T15:46:06.000Z', cycleId: 'dry', event: 'exits_failed', exits: {KO: 'dry'}},
  ]));
  assert.deepEqual(alertsOf(again, 'exits_failing').map(a => [a.symbol, a.since, a.detail]), [
    ['NVDA', '2026-12-02T15:45:04.000Z', 'Still halted. Failed in 2 runs since 10:45 ET. The next run tries again in 5 minutes.'],
  ], 'AMZN is not held; a dry run says nothing');
});

test('alerts: exits not sent are over once a run could trade, or a sell went out', async () => {
  const atRisk = {ts: '2026-12-02T15:46:10.000Z', event: 'exits_at_risk', symbols: ['KO', 'LLY'], reason: 'the account lock was not free'};
  const open = await statusOf(dirs => journal(dirs.day.logDir, [atRisk]));
  assert.deepEqual(alertsOf(open, 'exits_not_sent').map(a => [a.title, a.symbol, a.severity]), [
    ['Day trader: no exits could be sent for KO', 'KO', 'urgent'],
  ], 'LLY is not held');
  const halted = await statusOf(dirs => journal(dirs.day.logDir, [atRisk,
    {ts: '2026-12-02T15:46:20.000Z', event: 'day_run_end', job: 'runner', mode: 'paper', halted: 'locked'}]));
  assert.equal(alertsOf(halted, 'exits_not_sent').length, 1, 'a run that could not trade either');
  const traded = await statusOf(dirs => journal(dirs.day.logDir, [atRisk,
    {ts: '2026-12-02T15:46:20.000Z', event: 'day_run_end', job: 'runner', mode: 'paper', errors: []}]));
  assert.equal(alertsOf(traded, 'exits_not_sent').length, 0);
  const sold = await statusOf(dirs => journal(dirs.day.logDir, [atRisk,
    {ts: '2026-12-02T15:46:20.000Z', event: 'fill', clientOrderId: 'day-cx-exit-1', symbol: 'KO', side: 'sell', orderId: 'k'}]));
  assert.equal(alertsOf(sold, 'exits_not_sent').length, 0);
});

test('alerts: held past the deadline, from the last days, until sold', async () => {
  // KO's exit was sent today (the sample's 10:40 run); LLY is not held.
  const past = {ts: '2026-12-01T21:01:00.000Z', event: 'held_past_deadline', symbols: ['SPY', 'KO', 'LLY'], isSynced: true};
  const open = await statusOf(dirs => journal(dirs.day.logDir, [past], '2026-12-01'));
  assert.deepEqual(alertsOf(open, 'held_past_deadline').map(a => [a.symbol, a.since]), [['SPY', past.ts]]);
  const sold = await statusOf((dirs) => {
    journal(dirs.day.logDir, [past], '2026-12-01');
    journal(dirs.day.logDir, [{ts: '2026-12-02T14:31:00.000Z', event: 'order_submitted', clientOrderId: 'day-cx-deadline-1', symbol: 'SPY', side: 'sell'}]);
  });
  assert.equal(alertsOf(sold, 'held_past_deadline').length, 0);
});

test('alerts: a short dispute of a held symbol until an account check no longer finds it', async () => {
  const short = {ts: '2026-12-02T15:46:50.000Z', event: 'account_disputed', symbol: 'MSFT', status: 'short', swing: '0.4012', day: '0', alpaca: '0.2'};
  const open = await statusOf(dirs => journal(dirs.logDir, [short]));
  assert.deepEqual(alertsOf(open, 'dispute_short').map(a => [a.agent, a.symbol, a.severity]), [['swing', 'MSFT', 'urgent']]);
  assert.ok(!/0\.2|0\.4012/.test(JSON.stringify(open.alerts)), 'no share counts');
  const still = await statusOf(dirs => journal(dirs.logDir, [short,
    {ts: '2026-12-02T15:46:55.000Z', event: 'attribution', disputed: {MSFT: 'short'}}]));
  assert.equal(alertsOf(still, 'dispute_short').length, 1);
  const over = await statusOf(dirs => journal(dirs.logDir, [short, {ts: '2026-12-02T15:46:55.000Z', event: 'attribution', disputed: {}}]));
  assert.equal(alertsOf(over, 'dispute_short').length, 0);
  const notOurs = await statusOf(dirs => journal(dirs.logDir, [{...short, swing: '0', day: '1'}]));
  assert.equal(alertsOf(notOurs, 'dispute_short').length, 0, 'swing holds none of it');
});

test('alerts: a failed sync until a later sync; a stuck lock until a run checked the account', async () => {
  const failed = {ts: '2026-12-02T15:46:10.000Z', event: 'attribution_sync_failed', error: 'timeout', sells: 'none possible'};
  const run = [
    {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r3', event: 'day_run_start', job: 'run', mode: 'paper'},
    failed,
    {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r3', event: 'day_run_end', job: 'run', mode: 'paper', errors: []},
  ];
  const open = await statusOf(dirs => journal(dirs.day.logDir, run));
  assert.deepEqual(alertsOf(open, 'sync_failed').map(a => [a.agent, a.severity, a.detail]), [
    ['day', 'urgent', 'Timeout. No buys or sells until a sync works.'],
  ]);
  const synced = await statusOf(dirs => journal(dirs.day.logDir, [{...failed, ts: '2026-12-02T15:44:00.000Z', sells: 'from proven positions'}]));
  assert.equal(alertsOf(synced, 'sync_failed').length, 0, 'order-agent.json says a sync worked at 15:45:02');

  const stuck = {ts: '2026-12-02T15:46:50.000Z', event: 'exits_blocked_by_lock', lockPath: '/secret/place/cycle.lock', holder: {pid: 1}, ageMs: 400000};
  const locked = await statusOf(dirs => journal(dirs.logDir, [stuck]));
  assert.deepEqual(alertsOf(locked, 'lock_stuck').map(a => [a.agent, a.detail]), [
    ['swing', 'Another process has held it for 6 minutes as of the run at 10:46 ET; no exits are sent until it is free.'],
  ]);
  assert.ok(!JSON.stringify(locked).includes('/secret/place'));
  const freed = await statusOf(dirs => journal(dirs.logDir, [stuck, {ts: '2026-12-02T15:46:55.000Z', event: 'attribution', disputed: {}}]));
  assert.equal(alertsOf(freed, 'lock_stuck').length, 0);
});

test('alerts: a failed report until a report; an unknown day P&L until a close is on record', async () => {
  const error = {ts: '2026-12-02T15:46:10.000Z', event: 'report_error', error: 'disk full'};
  const open = await statusOf(dirs => journal(dirs.day.logDir, [error]));
  assert.deepEqual(alertsOf(open, 'report_failed').map(a => [a.agent, a.severity]), [['day', 'warning']]);
  const made = await statusOf(dirs => journal(dirs.day.logDir, [error,
    {ts: '2026-12-02T15:46:20.000Z', event: 'report', day: '2026-12-02', closeRecorded: true}]));
  assert.equal(alertsOf(made, 'report_failed').length, 0);

  const unknown = {ts: '2026-12-02T15:46:10.000Z', event: 'day_pnl_unknown', reason: 'no close on record'};
  const known = await statusOf(dirs => journal(dirs.logDir, [unknown]));
  assert.equal(alertsOf(known, 'day_pnl_unknown').length, 0, 'swing has the close of Dec 1 on record');
  const missing = await statusOf((dirs) => {
    journal(dirs.day.logDir, [unknown]);
    fs.rmSync(path.join(dirs.day.stateDir, 'sleeve-close.json'));
  });
  assert.deepEqual(alertsOf(missing, 'day_pnl_unknown').map(a => [a.agent, a.detail]), [
    ['day', 'No close from before today (the daily report writes it). No buys until a close is on record.'],
  ]);
});

/**
 * @description A pending-alerts.jsonl text.
 * @param {Object[]} lines Lines.
 * @returns {string} text
 */
const pendingText = lines => lines.map(l => `\n${JSON.stringify(l)}\n`).join('');

test('alerts: durable alerts not sent yet, until sent or given up; urgent first, then newest first, at most 10', async () => {
  const failures = Array.from({length: 12}, (_, i) => ({failed: 'many', at: new Date(Date.parse('2026-12-01T10:00:00Z') + (i * 31 * 60e3)).toISOString()}));
  const body = await statusOf((dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), pendingText([
      {add: {id: 'open', at: '2026-12-02T15:40:00.000Z', message: 'Trader: exits failing: NVDA (halted).', opts: {priority: 'high'}}},
      {add: {id: 'sent', at: '2026-12-02T15:41:00.000Z', message: 'Trader: sent', opts: {}}},
      {done: 'sent'},
      {add: {id: 'many', at: '2026-12-01T09:00:00.000Z', message: 'Trader: given up', opts: {}}},
      ...failures,
      {add: {id: 'old', at: '2026-11-28T09:00:00.000Z', message: 'Trader: too old', opts: {}}},
      {failed: 'open', at: '2026-12-02T15:41:00.000Z'},
      {failed: 'open', at: '2026-12-02T15:42:00.000Z'},
    ]));
    fs.writeFileSync(path.join(dirs.stateDir, 'pending-alerts.jsonl'), pendingText([
      {add: {id: 's', at: '2026-12-02T15:30:00.000Z', message: 'Trader: report', opts: {thread: 'report'}}},
    ]));
  });
  assert.deepEqual(alertsOf(body, 'alert_not_delivered'), [
    {
      agent: 'day',
      severity: 'urgent',
      kind: 'alert_not_delivered',
      title: 'Day trader: an alert has not reached your phone',
      detail: 'Exits failing: NVDA (halted). (1 failed send)',
      since: '2026-12-02T15:40:00.000Z',
      count: 1,
    },
    {
      agent: 'swing',
      severity: 'warning',
      kind: 'alert_not_delivered',
      title: 'Swing trader: an alert has not reached your phone',
      detail: 'Report',
      since: '2026-12-02T15:30:00.000Z',
      count: 1,
    },
  ], 'one failure in 30 minutes counts; sent, failed 12 times and 3 days old are over');

  const many = await statusOf((dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), pendingText(Array.from({length: 12}, (_, i) => (
      {add: {id: `a${i}`, at: `2026-12-02T15:${String(10 + i).padStart(2, '0')}:00.000Z`, message: `Trader: ${i}`, opts: {}}}))));
  });
  assert.equal(many.alerts.length, 10);
  assert.equal(many.alertsTotal, 13);
  assert.equal(many.agents.day.alerts, 13);
  const times = many.alerts.map(a => a.since);
  assert.deepEqual(times, [...times].sort().reverse(), 'newest first');
  assert.equal(many.alerts[0].kind, 'exits_failing');

  // An older urgent alert is never cut by the cap of 10 behind newer warnings.
  const mixed = await statusOf((dirs) => {
    fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), pendingText([
      {add: {id: 'urgent-old', at: '2026-12-02T14:00:00.000Z', message: 'Trader: old but urgent', opts: {priority: 'high'}}},
      ...Array.from({length: 12}, (_, i) => (
        {add: {id: `w${i}`, at: `2026-12-02T15:${String(10 + i).padStart(2, '0')}:00.000Z`, message: `Trader: ${i}`, opts: {}}})),
    ]));
  });
  assert.equal(mixed.alertsTotal, 14);
  assert.deepEqual(mixed.alerts.slice(0, 2).map(a => [a.severity, a.since]), [
    ['urgent', '2026-12-02T15:45:04.000Z'],
    ['urgent', '2026-12-02T14:00:00.000Z'],
  ]);
  assert.deepEqual(mixed.alerts.slice(2).map(a => a.severity), Array(8).fill('warning'));
  const warnTimes = mixed.alerts.slice(2).map(a => a.since);
  assert.deepEqual(warnTimes, [...warnTimes].sort().reverse(), 'then newest first');
});

test('the server\'s rule for pending alerts is pending-alerts.js\'s', () => {
  const {readPending, readOver} = require('../src/pending-alerts'); // eslint-disable-line global-require
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-pending-'));
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  try {
    for(let n = 0; n < 150; n += 1) {
      const nowMs = Date.now();
      const lines = [];
      for(let i = 0; i < 6; i += 1) {
        const id = `id${Math.floor(rand() * 4)}`;
        const at = new Date(nowMs - (rand() * 4 * 86400e3)).toISOString();
        const pick = rand();
        if(pick < 0.35) {
          lines.push({add: {id, at, message: `m ${id}`, opts: {}}});
        } else if(pick < 0.45) {
          lines.push({done: id});
        } else {
          const failures = Math.floor(rand() * 14);
          for(let f = 0; f < failures; f += 1) {
            lines.push({failed: id, at: new Date(nowMs - (rand() * 2 * 86400e3)).toISOString()});
          }
        }
      }
      fs.writeFileSync(path.join(dir, 'pending-alerts.jsonl'), pendingText(lines));
      const theirs = readPending(dir).map(p => p.id).sort();
      const ours = openPending(lines, nowMs).map(p => p.id).sort();
      assert.deepEqual(ours, theirs, `case ${n}`);
      const over = new Set(readOver(dir).map(p => p.id));
      assert.ok(ours.every(id => !over.has(id)));
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- next runs

const CALENDAR = (() => {
  const rows = [];
  for(let t = Date.parse('2026-11-16T12:00:00Z'); t <= Date.parse('2026-12-11T12:00:00Z'); t += 86400e3) {
    const date = new Date(t).toISOString().slice(0, 10);
    const wd = new Date(t).getUTCDay();
    if(wd !== 0 && wd !== 6 && date !== '2026-11-26') {
      rows.push({date, open: '09:30', close: date === '2026-11-27' ? '13:00' : '16:00'});
    }
  }
  return rows;
})();

test('next runs: launchd\'s phase inside each window; a half day ends at its close; holidays have none', () => {
  const next = (agent, phase, now, rows = CALENDAR) => nextRunOf({
    agent,
    phaseMs: Date.parse(phase),
    now: new Date(now),
    rows,
  });
  // The day after Thanksgiving closes at 13:00: the runner goes on until 13:02.
  assert.equal(next('day', '2026-11-27T17:55:00Z', '2026-11-27T17:58:00Z').at, '2026-11-27T18:00:00.000Z');
  assert.equal(next('day', '2026-11-27T17:55:00Z', '2026-11-27T18:03:00Z').at, '2026-11-30T14:30:00.000Z', 'Monday 09:30');
  // Swing's 12:45 tick is its last; 13:15 is after the close.
  assert.equal(next('swing', '2026-11-27T17:15:00Z', '2026-11-27T17:50:00Z').at, '2026-11-30T14:45:00.000Z');
  // Thanksgiving: nothing.
  assert.equal(next('day', '2026-11-25T20:55:00Z', '2026-11-25T21:30:00Z').at, '2026-11-27T14:30:00.000Z');
  assert.equal(next('swing', '2026-11-25T20:15:00Z', '2026-11-25T21:30:00Z').at, '2026-11-27T14:45:00.000Z');
  // In a window: the next tick.
  assert.deepEqual(next('swing', '2026-12-02T15:15:00Z', '2026-12-02T15:47:00Z'), {at: '2026-12-02T16:15:00.000Z', basis: 'last_run', unknownReason: null});
  // 15:40's minute counts whole for swing; 15:45 is past it.
  assert.equal(next('swing', '2026-12-02T20:10:00Z', '2026-12-02T20:20:00Z').at, '2026-12-02T20:40:00.000Z');
  assert.equal(next('swing', '2026-12-02T20:15:00Z', '2026-12-02T20:20:00Z').at, '2026-12-03T14:45:00.000Z');
  assert.equal(next('swing', '2026-12-02T20:40:30Z', '2026-12-02T20:20:00Z').at, '2026-12-02T20:40:30.000Z');
  // Without a run on record: the window's opening, or unknown inside it.
  assert.deepEqual(
    nextRunOf({agent: 'day', phaseMs: NaN, now: new Date('2026-12-05T15:00:00Z'), rows: CALENDAR}),
    {at: '2026-12-07T14:28:00.000Z', basis: 'window_opens', unknownReason: null},
  );
  assert.match(
    nextRunOf({agent: 'day', phaseMs: NaN, now: new Date('2026-12-02T15:47:00Z'), rows: CALENDAR}).unknownReason,
    /no run on record/,
  );
  // No calendar: weekdays with the full hours.
  assert.equal(next('swing', '2026-12-04T20:15:00Z', '2026-12-05T15:00:00Z', null).at, '2026-12-07T14:45:00.000Z');
});

test('stale: two intervals without a run while the window is open', () => {
  const stale = (agent, last, now) => isStale({
    agent,
    lastSeenMs: Date.parse(last),
    now: new Date(now),
    rows: CALENDAR,
  });
  assert.equal(stale('day', '2026-12-02T15:45:00Z', '2026-12-02T15:54:00Z'), false);
  assert.equal(stale('day', '2026-12-02T15:45:00Z', '2026-12-02T15:56:00Z'), true);
  assert.equal(stale('swing', '2026-12-02T15:45:00Z', '2026-12-02T16:44:00Z'), false);
  assert.equal(stale('swing', '2026-12-02T15:45:00Z', '2026-12-02T16:46:00Z'), true);
  assert.equal(stale('day', '2026-12-01T20:00:00Z', '2026-12-02T14:35:00Z'), false, 'the window opened 7 minutes ago');
  assert.equal(stale('day', '2026-12-01T20:00:00Z', '2026-12-02T14:40:00Z'), true);
  assert.equal(stale('day', '2026-11-25T20:58:00Z', '2026-11-26T16:00:00Z'), false, 'Thanksgiving: the day before is judged');
  assert.equal(stale('day', '2026-11-25T20:00:00Z', '2026-11-26T16:00:00Z'), true, 'none in its last 10 minutes');
  assert.equal(stale('day', '2026-11-27T17:56:00Z', '2026-11-27T19:00:00Z'), false, 'after the half day');
  assert.equal(stale('day', '2026-11-27T17:00:00Z', '2026-11-27T19:00:00Z'), true, 'none before the 13:00 close');
  assert.equal(stale('swing', '2026-12-04T20:16:00Z', '2026-12-05T15:00:00Z'), false, 'Saturday: Friday is judged');
  assert.equal(stale('swing', '2026-12-04T19:30:00Z', '2026-12-05T15:00:00Z'), true);
  assert.equal(stale('day', '2026-12-02T20:58:00Z', '2026-12-03T14:20:00Z'), false, 'before the open: yesterday');
  assert.equal(stale('day', '2026-12-01T20:58:00Z', '2026-12-03T14:20:00Z'), true, 'none yesterday');
  assert.deepEqual(
    staleness({agent: 'day', lastSeenMs: NaN, now: new Date('2026-12-03T14:20:00Z'), rows: CALENDAR}),
    {stale: true, day: '2026-12-02', isOpen: false},
  );
});

test('the windows and intervals are the gates\' and the plists\'', () => {
  const {dayRunDue, inTradingWindow} = require('../src/schedule-window'); // eslint-disable-line global-require
  const plist = name => Number(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/
    .exec(fs.readFileSync(path.join(__dirname, '..', 'launchd', name), 'utf8'))[1]);
  assert.equal(SCHEDULES.swing.everyMs, plist('com.alpaca-trading.agentic-trader.monitor.plist') * 1000);
  assert.equal(SCHEDULES.day.everyMs, plist('com.alpaca-trading.day-trader.runner.plist') * 1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-gate-'));
  let seed = 11;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  try {
    const inWindow = (agent, t, rows) => {
      const w = windowOf(SCHEDULES[agent], new Date(t).toLocaleDateString('en-CA', {timeZone: 'America/New_York'}), rows);
      return w !== null && t >= w.openMs && t <= w.endMs;
    };
    for(let n = 0; n < 400; n += 1) {
      const t = Date.parse('2026-11-20T00:00:00Z') + Math.floor(rand() * 18 * 86400e3);
      assert.equal(inWindow('swing', t, null), inTradingWindow(new Date(t)), `swing ${new Date(t).toISOString()}`);
      const today = new Date(t).toLocaleDateString('en-CA', {timeZone: 'America/New_York'});
      fs.writeFileSync(path.join(dir, 'day-calendar.json'), JSON.stringify({fetchedOn: today, rows: CALENDAR}));
      assert.equal(inWindow('day', t, CALENDAR), dayRunDue(new Date(t), dir).due, `day ${new Date(t).toISOString()}`);
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- activity of both agents

test('activity: without agent it is swing\'s feed as before; agent=swing tags it', async () => {
  await withSample({day: true}, async ({get}) => {
    const plain = await get('/v1/activity?days=7');
    assert.equal(plain.text, JSON.stringify(fixture('activity')), 'byte for byte the recorded fixture');
    assert.ok(!('agent' in plain.body) && plain.body.items.every(i => !('agent' in i)));
    const swing = (await get('/v1/activity?days=7&agent=swing')).body;
    assert.equal(swing.agent, 'swing');
    assert.deepEqual(swing.items.map(i => i.title), plain.body.items.map(i => i.title));
    assert.ok(swing.items.every(i => i.agent === 'swing' && i.id.startsWith('swing-')));
    assert.equal((await get('/v1/activity?kind=alerts')).status, 400, 'without agent, as before');
    assert.equal((await get('/v1/activity?agent=both')).status, 400);
  });
});

test('activity: the day trader\'s events in plain words; all of both, newest first; alerts only', async () => {
  await withSample({day: true}, async ({get}) => {
    const day = (await get('/v1/activity?days=7&agent=day')).body;
    assert.equal(day.agent, 'day');
    assert.ok(day.items.every(i => i.agent === 'day' && i.id.startsWith('day-')));
    const byTitle = Object.fromEntries(day.items.map(i => [i.title, i]));
    assert.deepEqual(Object.keys(byTitle), [
      'Can\'t sell NVDA yet',
      'Order failed · sell NVDA',
      'Order placed · buy AMD',
      'Order placed · sell KO',
      'Bought NVDA · entry',
      'Planning session 09:45 · $0.31',
      'Planning session 11:45 skipped',
      'Planning session 10:30 · $0.29',
    ]);
    assert.deepEqual(byTitle['Can\'t sell NVDA yet'], {
      ...byTitle['Can\'t sell NVDA yet'],
      kind: 'alert',
      body: 'Trading halted for NVDA. The next run tries again in 5 minutes',
    });
    assert.equal(byTitle['Planning session 09:45 · $0.31'].body, '5 accepted, 1 rejected: AMZN (confidence 0.5 below minimum 0.6)');
    assert.equal(byTitle['Planning session 09:45 · $0.31'].kind, 'checkin');
    assert.equal(byTitle['Planning session 11:45 skipped'].body, 'Too little time left before the next session');
    assert.equal(byTitle['Bought NVDA · entry'].body, '0.55 sh at $196.40 (limit $196.50) · $108.02');

    const all = (await get('/v1/activity?days=7&agent=all')).body;
    assert.equal(all.items.length, day.items.length + fixture('activity').items.length);
    const times = all.items.map(i => i.time);
    assert.deepEqual(times, [...times].sort().reverse());
    assert.ok(all.items.some(i => i.agent === 'swing') && all.items.some(i => i.agent === 'day'));

    const alerts = (await get('/v1/activity?days=7&agent=all&kind=alerts')).body;
    assert.equal(alerts.kind, 'alert');
    assert.ok(alerts.items.length >= 2 && alerts.items.every(i => i.kind === 'alert'));
    assert.deepEqual(
      alerts.items.filter(i => i.agent === 'day').map(i => [i.title, i.count]),
      [['Can\'t sell NVDA yet', undefined], ['Order failed · sell NVDA', 2]],
      'both runs\' refused stops, as one line',
    );
  });
});

test('activity: a day trader not started has no items; repeated failing exits show once a day', async () => {
  await withSample({}, async ({get}) => {
    const r = await get('/v1/activity?agent=day');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items, []);
  });
  await withSample({day: true, prepare: dirs => journal(dirs.day.logDir, [{ts: '2026-12-02T15:46:04.000Z', cycleId: 'r2', event: 'exits_failed', exits: {NVDA: 'still halted'}}])}, async ({get}) => {
    const items = (await get('/v1/activity?agent=day')).body.items.filter(i => i.title === 'Can\'t sell NVDA yet');
    assert.equal(items.length, 1);
    assert.equal(items[0].body, 'Still halted. The next run tries again in 5 minutes');
  });
});

test('activity with agent: repeats of a day collapse with a count; the newest 200 items, then older ones by `before`', async () => {
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  // 260 orders of distinct symbols, and one order repeated by 30 passes, between 09:30 and 15:00 ET.
  const records = [];
  for(let i = 0; i < 260; i += 1) {
    const symbol = `Q${LETTERS[Math.floor(i / 26)]}${LETTERS[i % 26]}`;
    const ts = new Date(Date.parse('2026-12-01T14:30:00Z') + (i * 60e3)).toISOString();
    records.push({ts, cycleId: `c${i}`, event: 'order_submitted', side: 'buy', symbol, qty: '1', limitPrice: '10.00', clientOrderId: `day-c${i}-1`});
  }
  for(let i = 0; i < 30; i += 1) {
    const ts = new Date(Date.parse('2026-12-01T19:00:00Z') + (i * 300e3)).toISOString();
    records.push({ts, cycleId: `p${i}`, event: 'order_submitted', side: 'sell', symbol: 'KO', qty: '0.9', limitPrice: String(73 + (i / 100)), clientOrderId: `day-p${i}-1`});
  }
  await withSample({day: true, prepare: dirs => journal(dirs.day.logDir, records, '2026-12-01')}, async ({get}) => {
    const plain = await get('/v1/activity?days=7');
    assert.equal(plain.text, JSON.stringify(fixture('activity')), 'without agent: unchanged, byte for byte');
    const first = (await get('/v1/activity?days=7&agent=day')).body;
    assert.equal(first.items.length, 200);
    assert.equal(first.truncated, true);
    const ko = first.items.find(i => i.title === 'Order placed · sell KO' && i.time.startsWith('2026-12-01'));
    assert.equal(ko.count, 30, 'the passes\' repeats as one line');
    assert.equal(ko.firstTime, '2026-12-01T19:00:00.000Z');
    assert.equal(ko.time, '2026-12-01T21:25:00.000Z', 'the newest one');
    assert.equal(ko.body, '0.9 sh, limit $73.29', 'the newest one\'s words');
    const {199: last} = first.items;
    assert.equal(first.nextBefore, `${last.time}~${last.id}`);
    const second = (await get(`/v1/activity?days=7&agent=day&before=${encodeURIComponent(first.nextBefore)}`)).body;
    assert.equal(second.truncated, false);
    assert.equal(second.nextBefore, null);
    const ids = [...first.items, ...second.items].map(i => i.id);
    assert.equal(new Set(ids).size, ids.length, 'no item twice');
    const whole = [...first.items, ...second.items].map(i => i.time);
    assert.deepEqual(whole, [...whole].sort().reverse(), 'newest first across the pages');
    assert.ok(second.items.some(i => i.title === 'Order placed · buy QAA'), 'the oldest is on the second page');
    assert.ok(second.items.length > 60);
    const alerts = (await get(`/v1/activity?agent=all&kind=alerts&before=${encodeURIComponent(first.nextBefore)}`)).body;
    assert.ok(alerts.items.every(i => i.kind === 'alert'));
    for(const bad of ['x', '2026-12-01T00:00:00.000Z', `${last.time}~nope`, `${'9'.repeat(300)}`]) {
      assert.equal((await get(`/v1/activity?agent=day&before=${encodeURIComponent(bad)}`)).status, 400, bad); // eslint-disable-line no-await-in-loop
    }
  });
});

// ---------------------------------------------------------------- read-only, guards, secrets

const ROUTES = ['/v1/status', '/v1/activity?agent=all&days=30', '/v1/activity?agent=day&kind=alerts', '/v1/activity?agent=swing'];

test('read-only: status and activity write, create or lock nothing, whatever state they find (fs spy)', async () => {
  const states = [
    () => {},
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'pending-alerts.jsonl'), pendingText([{add: {id: 'x', at: '2026-12-02T15:00:00Z', message: 'Trader: x'}}])),
    dirs => fs.appendFileSync(path.join(dirs.day.stateDir, 'ledger.jsonl'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'day-calendar.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'cost-basis.json'), '{torn'),
    dirs => fs.rmSync(path.join(dirs.day.stateDir, 'sleeve-close.json')),
    dirs => fs.rmSync(dirs.day.stateDir, {recursive: true}),
    dirs => fs.rmSync(dirs.day.logDir, {recursive: true}),
    dirs => fs.writeFileSync(dirs.killSwitchPath, ''),
  ];
  for(const [i, prepare] of states.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({day: true, prepare}, async ({get}) => {
      const writes = await fsWrites(async () => {
        for(const route of ROUTES) {
          // eslint-disable-next-line no-await-in-loop
          const r = await get(route);
          assert.equal(r.status, 200, `${i} ${route} ${r.text}`);
        }
      });
      assert.deepEqual(writes, [], `state ${i}`);
    });
  }
});

test('status and activity load none of the trading, alerting or locking code, nor history/ or pg', () => {
  const dir = path.join(__dirname, '..');
  const script = `require(${JSON.stringify(path.join(dir, 'server', 'index.js'))});
    console.log(JSON.stringify(Object.keys(require.cache)));`;
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000});
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout).map(f => path.relative(dir, f));
  for(const name of ['alerts', 'run-times', path.join('routes', 'status')]) {
    assert.ok(loaded.includes(path.join('server', `${name}.js`)), name);
  }
  const banned = ['broker', 'agent-view', 'ledger-cli', 'alert-queue', 'group-alerts', 'loss-alerts', 'lock', 'run-lock',
    'account-session', 'account-phase', 'day-failures', 'day-overdue', 'day-events', 'day-session', 'day-executor', 'day-report',
    'day-run', 'day-runner', 'risk-gate', 'executor', 'cycle', 'report', 'monitor', 'review'].map(n => path.join('src', `${n}.js`));
  for(const name of banned) {
    assert.ok(!loaded.includes(name), name);
  }
  assert.ok(!loaded.some(f => f.startsWith(`history${path.sep}`) || /node_modules[\\/]pg/.test(f)), 'history/ or pg');
});

test('no response carries a secret, a notify path, a lock path or a raw journal line', async () => {
  registerSecret('PLANTEDSECRET-status-77');
  await withSample({
    day: true,
    planted: 'PLANTEDSECRET-status-77',
    prepare: (dirs) => {
      journal(dirs.day.logDir, [{ts: '2026-12-02T15:46:10.000Z', event: 'report_error', error: 'token PLANTEDSECRET-status-77'}]);
      journal(dirs.logDir, [{ts: '2026-12-02T15:46:50.000Z', event: 'exits_blocked_by_lock', lockPath: '/x/cycle.lock', ageMs: 1}]);
    },
  }, async ({get}) => {
    for(const route of ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      const {text} = await get(route);
      assert.ok(!/"ts":|"cycleId"|PLANTEDSECRET|cycle\.lock|notify/.test(text), route);
    }
  });
});

// ---------------------------------------------------------------- fix round 1

test('the day runner as it really journals (runDay, createDayRun): running, its last run and its next', async (t) => {
  const {DayMarket, dayOn, et} = require('./day-market'); // eslint-disable-line global-require
  const {StateCache} = require('../server/state-cache'); // eslint-disable-line global-require
  const {runFacts} = require('../server/routes/status'); // eslint-disable-line global-require
  const {nextRun} = require('../server/day-state'); // eslint-disable-line global-require
  const {readJournal} = require('../src/journal'); // eslint-disable-line global-require
  const MON = '2026-11-23';
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:40')});
  const d = dayOn(new DayMarket(), {t});
  await d.runAt(MON, '09:40');
  await d.runAt(MON, '09:45');
  const records = readJournal(MON, d.dirs.logDir);
  const starts = records.filter(r => r.event === 'day_run_start');
  const ends = records.filter(r => r.event === 'day_run_end');
  assert.ok(starts.length >= 2 && ends.length >= 2, 'the runner journals its start and end');
  assert.ok(starts.every(r => r.job === 'run'), `the runner's job is ${starts.map(r => r.job)}`);
  const facts = runFacts(new StateCache(), d.dirs.logDir, MON, 'day');
  const last = ends.filter(r => r.job === 'run').pop();
  assert.equal(facts.lastRunAt, last.ts);
  assert.equal(facts.phaseMs, Date.parse(records.find(r => r.event === 'day_run_start' && r.cycleId === last.cycleId).ts));
  const at = new Date(et(MON, '09:47'));
  assert.equal(isStale({agent: 'day', lastSeenMs: facts.lastSeenMs, now: at, rows: CALENDAR}), false);
  const next = nextRunOf({agent: 'day', phaseMs: facts.phaseMs, now: at, rows: CALENDAR});
  assert.equal(next.at, new Date(facts.phaseMs + 300e3).toISOString());
  assert.equal(nextRun(records, CALENDAR, at).at, next.at, 'the day holdings say the same');
  t.mock.timers.reset();
});

test('a planning session, a daily report or a rehearsal is not the runner', async () => {
  const body = await statusOf(dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T15:46:00.000Z', cycleId: 'p', event: 'day_run_start', job: 'planning session', mode: 'paper'},
    {ts: '2026-12-02T15:46:30.000Z', cycleId: 'p', event: 'day_run_end', job: 'planning session', mode: 'paper', errors: []},
    {ts: '2026-12-02T15:46:40.000Z', cycleId: 't', event: 'day_run_end', job: 'daily report', mode: 'paper', errors: []},
  ]));
  assert.equal(body.agents.day.lastRunAt, '2026-12-02T15:45:06.000Z');
  assert.equal(body.agents.day.nextRunAt, '2026-12-02T15:50:00.000Z');
});

test('alerts: a sync that fails again after a success shows while the newest finished run started after it', async () => {
  const failed = {ts: '2026-12-02T14:00:00.000Z', event: 'attribution_sync_failed', error: 'timeout', sells: 'none possible'};
  const before = await statusOf(dirs => journal(dirs.day.logDir, [failed]));
  assert.equal(alertsOf(before, 'sync_failed').length, 0, 'the last run (10:45) started before the sync of 10:45:02');
  const again = await statusOf(dirs => journal(dirs.day.logDir, [failed,
    {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r3', event: 'day_run_start', job: 'run', mode: 'paper'},
    {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r3', event: 'day_run_end', job: 'run', mode: 'paper', errors: []}]));
  assert.deepEqual(alertsOf(again, 'sync_failed').map(a => [a.agent, a.severity, a.detail]), [
    ['day', 'urgent', 'Timeout. No buys or sells until a sync works.'],
  ], 'today\'s event gives the words');
  const locked = await statusOf(dirs => journal(dirs.day.logDir, [
    {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r3', event: 'day_run_start', job: 'run', mode: 'paper'},
    {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r3', event: 'day_run_end', job: 'run', mode: 'paper', halted: 'locked'}]));
  assert.equal(alertsOf(locked, 'sync_failed').length, 0, 'a run that never got to sync says nothing of the sync');
});

test('alerts: one per agent and kind (and symbol), since the first, with a count; real alerts are not pushed out', async () => {
  const body = await statusOf((dirs) => {
    journal(dirs.logDir, Array.from({length: 12}, (_, i) => (
      {ts: `2026-12-02T15:${String(30 + i).padStart(2, '0')}:00.000Z`, cycleId: `l${i}`, event: 'exits_blocked_by_lock', ageMs: (6 + i) * 60e3})));
    journal(dirs.day.logDir, [
      {ts: '2026-12-02T15:46:01.000Z', cycleId: 'r1', event: 'exits_at_risk', symbols: ['what is held (the books could not be read)'], reason: 'a'},
      {ts: '2026-12-02T15:46:02.000Z', cycleId: 'r2', event: 'exits_at_risk', symbols: ['what is held (the books could not be read)'], reason: 'b'},
    ]);
  });
  const lock = alertsOf(body, 'lock_stuck');
  assert.deepEqual(lock.map(a => [a.since, a.count, a.detail]), [
    ['2026-12-02T15:30:00.000Z', 12, 'Another process has held it for 17 minutes as of the run at 10:41 ET; no exits are sent until it is free.'],
  ]);
  assert.deepEqual(alertsOf(body, 'exits_not_sent').map(a => [a.since, a.count, a.detail]), [
    ['2026-12-02T15:46:01.000Z', 2, 'B. The next run tries again.'],
  ]);
  assert.equal(alertsOf(body, 'exits_failing').length, 1);
});

test('alerts: only the runner\'s end clears "no exits could be sent"; dry runs neither raise nor clear', async () => {
  const atRisk = {ts: '2026-12-02T15:46:10.000Z', cycleId: 'r', event: 'exits_at_risk', symbols: ['KO'], reason: 'locked'};
  const planning = await statusOf(dirs => journal(dirs.day.logDir, [atRisk,
    {ts: '2026-12-02T15:46:20.000Z', cycleId: 'p', event: 'day_run_end', job: 'planning session', mode: 'paper', errors: []}]));
  assert.equal(alertsOf(planning, 'exits_not_sent').length, 1);
  const dry = await statusOf((dirs) => {
    journal(dirs.logDir, [{ts: '2026-12-02T15:46:50.000Z', event: 'exits_blocked_by_lock', ageMs: 1e6}]);
    journal(dirs.logDir, [
      {ts: '2026-12-02T15:46:51.000Z', cycleId: 'dry', event: 'monitor_start', mode: 'dry-run'},
      {ts: '2026-12-02T15:46:52.000Z', cycleId: 'dry', event: 'attribution', disputed: {}},
      {ts: '2026-12-02T15:46:53.000Z', cycleId: 'dry', event: 'report_error', error: 'dry'},
    ]);
  });
  assert.equal(alertsOf(dry, 'lock_stuck').length, 1, 'a dry run\'s account check clears nothing');
  assert.equal(alertsOf(dry, 'report_failed').length, 0, 'a dry run raises nothing');
});

test('alerts: given up alerts stay as never delivered for that day and the next session', async () => {
  const gaveUp = day => ({ts: `${day}T20:00:00.000Z`, event: 'alert_given_up', id: 'x', failures: 12, message: 'Trader: NVDA lost', reason: '12 failed sends'});
  const today = await statusOf(dirs => journal(dirs.day.logDir, [gaveUp('2026-12-01')], '2026-12-01'));
  assert.deepEqual(alertsOf(today, 'alert_never_delivered').map(a => [a.agent, a.severity, a.detail]), [
    ['day', 'urgent', 'NVDA lost (12 failed sends)'],
  ]);
  const older = await statusOf(dirs => journal(dirs.day.logDir, [gaveUp('2026-11-30')], '2026-11-30'));
  assert.equal(alertsOf(older, 'alert_never_delivered').length, 0);
  const failures = Array.from({length: 12}, (_, i) => ({failed: 'many', at: new Date(Date.parse('2026-12-01T10:00:00Z') + (i * 31 * 60e3)).toISOString()}));
  const unsettled = await statusOf(dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'pending-alerts.jsonl'), pendingText([
    {add: {id: 'many', at: '2026-12-01T09:00:00.000Z', message: 'Trader: given up', opts: {}}}, ...failures,
    {add: {id: 'young', at: '2026-12-02T15:46:00.000Z', message: 'Trader: just now', opts: {}}},
  ])));
  assert.deepEqual(alertsOf(unsettled, 'alert_never_delivered').map(a => a.detail), ['Given up (12 failed sends)']);
  assert.equal(alertsOf(unsettled, 'alert_not_delivered').length, 0, 'one a minute old, not failed yet, is still on its way');
});

test('alerts: a kill switch while holding shares, and runs that stopped coming, are urgent', async () => {
  const killed = await statusOf(dirs => fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_day'), ''));
  assert.deepEqual(alertsOf(killed, 'kill_switch_holding').map(a => [a.agent, a.severity, a.title]), [
    ['day', 'urgent', 'Day trader: kill switch on while holding KO, NVDA, SPY'],
  ], 'XLV is dust');
  assert.match(alertsOf(killed, 'exits_failing')[0].detail, /Nothing is sold while a kill switch is on/);
  const later = await statusOf(() => {}, {now: () => new Date(NOW.getTime() + (20 * 60e3))});
  assert.deepEqual(alertsOf(later, 'agent_stale').map(a => [a.agent, a.severity, a.since]), [['day', 'urgent', '2026-12-02T15:45:06.000Z']]);
});

test('alerts: the previous trading day counts with today; day P&L unknown from state; a report clears with its close', async () => {
  const monday = () => new Date('2026-11-30T15:00:00Z');
  const stuck = day => ({ts: `${day}T17:00:00.000Z`, event: 'exits_blocked_by_lock', ageMs: 1e6});
  const friday = await statusOf(dirs => journal(dirs.day.logDir, [stuck('2026-11-27')], '2026-11-27'), {now: monday});
  assert.deepEqual(alertsOf(friday, 'lock_stuck').map(a => a.since), ['2026-11-27T17:00:00.000Z'], 'Friday is Monday\'s previous trading day');
  const wednesday = await statusOf(dirs => journal(dirs.day.logDir, [stuck('2026-11-25')], '2026-11-25'), {now: monday});
  assert.equal(alertsOf(wednesday, 'lock_stuck').length, 0, 'two trading days back');

  const noClose = await statusOf(dirs => fs.rmSync(path.join(dirs.day.stateDir, 'sleeve-close.json')));
  const pnl = alertsOf(noClose, 'day_pnl_unknown');
  assert.deepEqual(pnl.map(a => [a.agent, a.since]), [['day', null]], 'from state, without an event');
  assert.equal(noClose.alerts[noClose.alerts.length - 1].kind, 'day_pnl_unknown', 'since null sorts last');

  const error = {ts: '2026-12-01T21:30:00.000Z', event: 'report_error', error: 'disk full'};
  const notClosed = await statusOf(dirs => journal(dirs.day.logDir, [error,
    {ts: '2026-12-01T21:40:00.000Z', event: 'report', day: '2026-12-01', closeRecorded: false}], '2026-12-01'));
  assert.equal(alertsOf(notClosed, 'report_failed').length, 0, 'the sample has the close of Dec 1 on record');
  const lost = await statusOf((dirs) => {
    journal(dirs.day.logDir, [error, {ts: '2026-12-01T21:40:00.000Z', event: 'report', day: '2026-12-01', closeRecorded: false}], '2026-12-01');
    fs.writeFileSync(path.join(dirs.day.stateDir, 'sleeve-close.json'), JSON.stringify({date: '2026-11-30', equityUsd: 1001.9}));
  });
  assert.equal(alertsOf(lost, 'report_failed').length, 1, 'a report without its close does not clear it');
  const recorded = await statusOf((dirs) => {
    journal(dirs.day.logDir, [error, {ts: '2026-12-01T21:40:00.000Z', event: 'report', day: '2026-12-01', closeRecorded: true}], '2026-12-01');
    fs.writeFileSync(path.join(dirs.day.stateDir, 'sleeve-close.json'), JSON.stringify({date: '2026-11-30', equityUsd: 1001.9}));
  });
  assert.equal(alertsOf(recorded, 'report_failed').length, 0);
});

test('coming up: a Sunday review past its time shows as missed or failed; next runs say when holidays were not known', async () => {
  const sunday = () => new Date('2026-12-07T00:30:00Z'); // Sunday 19:30 ET
  const missed = await statusOf(() => {}, {now: sunday});
  const review = missed.comingUp.find(i => i.kind === 'swing_review');
  assert.deepEqual([review.state, review.at], ['missed', '2026-12-06T23:00:00.000Z']);
  const failed = await statusOf(dirs => journal(dirs.logDir, [{ts: '2026-12-06T23:05:00.000Z', event: 'review_end', error: 'no output'}], '2026-12-06'), {now: sunday});
  assert.equal(failed.comingUp.find(i => i.kind === 'swing_review').state, 'failed');
  const before = await statusOf(() => {});
  assert.equal(before.comingUp.find(i => i.kind === 'swing_review').state, 'due');
  const unknown = nextRunOf({agent: 'day', phaseMs: Date.parse('2026-12-04T20:55:00Z'), now: new Date('2026-12-05T15:00:00Z'), rows: null});
  assert.equal(unknown.basis, 'last_run_holidays_unknown');
});

test('activity: the day trader\'s own symbols are those of its books and plan (agents/day/state); kill switch words', async () => {
  await withSample({
    day: true,
    prepare: dirs => journal(dirs.day.logDir, [
      {ts: '2026-12-02T15:46:01.000Z', event: 'cost_basis_unknown', symbol: 'DIS', qty: 1, price: 2},
      {ts: '2026-12-02T15:46:02.000Z', event: 'cost_basis_unknown', symbol: 'ZZZ', qty: 1, price: 2},
      {ts: '2026-12-02T15:46:03.000Z', cycleId: 'k', event: 'exits_failed', exits: {KO: 'kill switch file present'}},
      {ts: '2026-12-02T15:46:04.000Z', event: 'held_past_deadline', symbols: ['SPY'], isSynced: true},
    ]),
  }, async ({get}) => {
    const {items} = (await get('/v1/activity?agent=day&days=1')).body;
    const titles = items.map(i => i.title);
    assert.ok(titles.includes('Cost basis unknown · DIS'), 'DIS is in the day trader\'s books');
    assert.ok(!titles.some(t => /ZZZ/.test(t)), 'ZZZ is nobody\'s of the day trader');
    assert.equal(items.find(i => i.title === 'Can\'t sell KO yet').body, 'Kill switch file present. Nothing is sold while a kill switch is on');
    assert.equal(items.find(i => i.title === 'Held past the deadline · SPY').body, 'Sold from the next open, unless a kill switch is on');
  });
});

// ---------------------------------------------------------------- fix round 2

test('alerts: without lastSyncAt (dropped after a fill conflict or a rebuild) a sync failed only if a run says so', async () => {
  const dropSync = dirs => fs.writeFileSync(
    path.join(dirs.day.stateDir, 'order-agent.json'),
    JSON.stringify({heldBack: [], laggingOrders: [], dropped: [], oldCursor: {fills: null, orders: null}}),
  );
  const quiet = await statusOf(dropSync);
  assert.equal(alertsOf(quiet, 'sync_failed').length, 0, 'a good run without lastSyncAt is no failure');
  const halted = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [
      {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r3', event: 'day_run_start', job: 'run', mode: 'paper'},
      {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r3', event: 'day_run_end', job: 'run', mode: 'paper', halted: 'attribution sync failed'},
    ]);
  });
  assert.equal(alertsOf(halted, 'sync_failed').length, 1, 'a run halted for the sync');
  const said = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [{ts: '2026-12-02T15:46:10.000Z', event: 'attribution_sync_failed', error: 'x', sells: 'none possible'}]);
  });
  assert.equal(alertsOf(said, 'sync_failed').length, 1, 'an attribution_sync_failed in the window');
});

test('alerts: every journal day from the previous trading day on is read; a stuck lock says as of which run', async () => {
  // Monday after Thanksgiving week: Friday the 27th is the previous trading day; Saturday's journal is read too.
  const monday = () => new Date('2026-11-30T15:00:00Z');
  const body = await statusOf((dirs) => {
    journal(dirs.logDir, [{ts: '2026-11-28T15:00:00.000Z', event: 'exits_blocked_by_lock', ageMs: 7 * 60e3}], '2026-11-28');
  }, {now: monday});
  assert.deepEqual(alertsOf(body, 'lock_stuck').map(a => a.detail), [
    'Another process has held it for 7 minutes as of the run at 10:00 ET; no exits are sent until it is free.',
  ]);
});

test('alerts: a kill switch with unpriced holdings counts them unless they are dust at cost', async () => {
  const fail = async () => {
    const err = new Error('down');
    err.upstreamStatus = 503;
    throw err;
  };
  const body = await withSample({
    day: true,
    alpaca: {getPositions: fail, getOpenOrders: fail},
    prepare: dirs => fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_day'), ''),
  }, async ({get}) => (await get('/v1/status')).body);
  assert.deepEqual(
    alertsOf(body, 'kill_switch_holding').map(a => a.title), 
    ['Day trader: kill switch on while holding KO, NVDA, SPY'],
    'XLV (0.004 sh at $150 cost) is dust at cost',
  );
});

// ---------------------------------------------------------------- task 3 commit 1

test('alerts: today\'s journal is always read, even when no previous trading day is known', () => {
  assert.deepEqual([...recentDays('2026-12-02', undefined)], ['2026-12-02']);
  assert.deepEqual([...recentDays('2026-12-02', null)], ['2026-12-02']);
  assert.deepEqual([...recentDays('2026-11-30', '2026-11-27')], ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30']);
});

test('alerts: without lastSyncAt, a failed sync is over once a later runner run finished without a halt', async () => {
  const dropSync = dirs => fs.writeFileSync(
    path.join(dirs.day.stateDir, 'order-agent.json'),
    JSON.stringify({heldBack: [], laggingOrders: [], dropped: [], oldCursor: {fills: null, orders: null}}),
  );
  // 15:45:03 falls inside the sample's runner run of 15:45:00-15:45:06, which ended without a halt.
  const failed = {ts: '2026-12-02T15:45:03.000Z', event: 'attribution_sync_failed', error: 'timeout', sells: 'some'};
  const during = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [failed]);
  });
  assert.equal(alertsOf(during, 'sync_failed').length, 1, 'the run that failed to sync is no later run');
  const later = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [failed,
      {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r4', event: 'day_run_start', job: 'run', mode: 'paper'},
      {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r4', event: 'day_run_end', job: 'run', mode: 'paper'},
    ]);
  });
  assert.equal(alertsOf(later, 'sync_failed').length, 0, 'the run of 15:46 synced');
  const plan = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [failed,
      {ts: '2026-12-02T15:46:00.000Z', cycleId: 'p4', event: 'day_run_start', job: 'planning session', mode: 'paper'},
      {ts: '2026-12-02T15:46:30.000Z', cycleId: 'p4', event: 'day_run_end', job: 'planning session', mode: 'paper'},
    ]);
  });
  assert.equal(alertsOf(plan, 'sync_failed').length, 1, 'a planning session is not the runner');
  const haltedLater = await statusOf((dirs) => {
    dropSync(dirs);
    journal(dirs.day.logDir, [failed,
      {ts: '2026-12-02T15:46:00.000Z', cycleId: 'r4', event: 'day_run_start', job: 'run', mode: 'paper'},
      {ts: '2026-12-02T15:46:30.000Z', cycleId: 'r4', event: 'day_run_end', job: 'run', mode: 'paper', halted: 'attribution sync failed'},
    ]);
  });
  assert.equal(alertsOf(haltedLater, 'sync_failed').length, 1, 'a later run halted for the sync keeps it open');
});
