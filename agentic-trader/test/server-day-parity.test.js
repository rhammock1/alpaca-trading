/*
 * The app server restates a few rules of the day agent's own modules, which it may not load (they reach the broker, the gate
 * or Claude). This test loads those originals in a child process, never in the server's, and compares each restated rule
 * with the server's on random inputs: the facts of a holding without a record and as later plans and the last run tightened
 * them (day-executor.js), when it is sold from, how many calls a day's marks count and the config's caps (day-session.js),
 * dust and what became of each planning session with its buy counts (day-report.js), and the drawdown state (cycle.js).
 * One difference is known and checked as such: a session marked exactly "skipped" with nothing journaled (the kill switch
 * appeared during the call) is "not held" in the day report and skipped for the kill switch in the app.
 * Functions the originals do not export are taken from their source text as it is.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {spawnSync} = require('child_process');

const AGENT_DIR = path.join(__dirname, '..');

/**
 * @description The child's script: it compares every rule and prints the mismatches as JSON.
 * @returns {string} script
 */
function script() {
  return `
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = ${JSON.stringify(AGENT_DIR)};
const src = name => fs.readFileSync(path.join(dir, 'src', name), 'utf8');
const take = (text, name) => {
  const m = new RegExp('\\\\n(?:async )?function ' + name + '\\\\([\\\\s\\\\S]*?\\\\n}\\\\n').exec(text);
  if(!m) { throw new Error('no function ' + name); }
  return m[0];
};
const session = require(path.join(dir, 'src', 'day-session.js'));
const executor = require(path.join(dir, 'src', 'day-executor.js'));
const {readDrawdownState} = require(path.join(dir, 'src', 'cycle.js'));
const {tightenFacts, isPrice} = require(path.join(dir, 'src', 'holdings.js'));
const calendarLib = require(path.join(dir, 'src', 'market-calendar.js'));
const {uniq, topReasons} = require(path.join(dir, 'src', 'report.js'));
const server = require(path.join(dir, 'server', 'day-state.js'));
const {StateCache} = require(path.join(dir, 'server', 'state-cache.js'));
const report = src('day-report.js');
const MIN_PRICE_OF_COST = Number(/const MIN_PRICE_OF_COST = ([0-9.]+);/.exec(report)[1]);
const isDustSrc = /const isDust = [\\s\\S]*?;\\n/.exec(report)[0];
const isDust = new Function('MIN_PRICE_OF_COST', 'MIN_HOLDING_USD', isDustSrc + 'return isDust;')(MIN_PRICE_OF_COST, executor.MIN_HOLDING_USD);
const sessionFacts = new Function('readMarks', 'callsOf', 'coversDay', 'sessionsFor', 'uniq', 'topReasons',
  take(report, 'sessionFacts') + 'return sessionFacts;')(session.readMarks, session.callsOf, calendarLib.coversDay,
  session.sessionsFor, uniq, topReasons);
const exec = src('day-executor.js');
const factsNow = new Function('defaultFacts', 'isHorizon', 'tightenFacts', 'saidOf',
  take(exec, 'factsNow') + 'return factsNow;')(executor.defaultFacts, calendarLib.isHorizon, tightenFacts,
  new Function('tightenFacts', take(exec, 'saidOf') + 'return saidOf;')(tightenFacts));

let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = list => list[Math.floor(random() * list.length)];
const price = () => pick([null, -1, 0, Math.round(random() * 50000) / 100, Math.round(random() * 300) + 0.5, 'x']);
const time = () => new Date(Date.parse('2026-11-20T13:00:00Z') + Math.floor(random() * 20 * 86400e3)).toISOString();
const rows = () => {
  const out = [];
  for(let t = Date.parse('2026-11-16T12:00:00Z'); t <= Date.parse('2026-12-11T12:00:00Z'); t += 86400e3) {
    const date = new Date(t).toISOString().slice(0, 10);
    const wd = new Date(t).getUTCDay();
    if(wd !== 0 && wd !== 6 && date !== '2026-11-26') {
      out.push({date, open: '09:30', close: date === '2026-11-27' ? '13:00' : '16:00'});
    }
  }
  return pick([out, out, out.slice(0, 10), null, [], [{date: 'x'}]]);
};
const LATE_MS = Number(new Function('MINUTE_MS', 'return ' + /\\nconst LATE_MS = ([^;]+);/.exec(src('day-session.js'))[1])(60000));
const bad = [];
const checks = {};
const same = (rule, input, a, b) => {
  checks[rule] = (checks[rule] || 0) + 1;
  if(JSON.stringify(a) !== JSON.stringify(b)) {
    bad.push({rule, input, original: a, server: b});
  }
};

for(let i = 0; i < 400; i += 1) {
  const h = {stop: price(), target: price(), isUnread: random() < 0.5, firstFillTime: pick([time(), 'nope', null])};
  const avg = pick([price(), String(Math.round(random() * 30000) / 100)]);
  const today = time().slice(0, 10);
  same('defaultFacts', {h, avg, today}, executor.defaultFacts(h, {avg_entry_price: avg}, today), server.defaultFacts(h, avg, today));

  const holding = {symbol: 'SYM', firstFillTime: time(), horizon: pick(['same_day', 'two_day', null, 'week']),
    shortenedAt: pick([null, undefined, time(), 'x'])};
  const cal = rows();
  const maxHoldTradingDays = pick([0, 1, 2]);
  same('sellBy', {holding, maxHoldTradingDays}, session.sellByOf(holding, cal, {maxHoldTradingDays}),
    server.sellFromOf(holding, cal, maxHoldTradingDays).at);

  const outcomes = ['saved', 'failed', 'skipped', 'skipped_cost', 'skipped_empty', 'skipped_late', 'dry_run', undefined];
  const sessions = Object.fromEntries(['09:45', '11:00', '12:15'].filter(() => random() < 0.6)
    .map(id => [id, {startedAt: time(), outcome: pick(outcomes)}]));
  const rehearsals = {calls: Math.floor(random() * 3), costUsd: 0.1};
  same('callsOf', {sessions, rehearsals}, session.callsOf({sessions, rehearsals}), server.callsOf({sessions, rehearsals}));

  const raw = pick([null, {}, {llm: {}}, {llm: {monthlySpendCapUsd: pick([10, 45, -1, 'x', null, 30.5, 0]),
    maxCallsPerDay: pick([3, 9, -1, 2.5, 'x', null, 0])}}]);
  const llm = session.dayConfig(raw).llm;
  same('dayConfig', raw, {capUsd: llm.monthlySpendCapUsd, maxCalls: llm.maxCallsPerDay}, server.configCaps(raw));

  // Around both thresholds: a value near $1.05, a price near 60% of the cost.
  const cost = pick([null, 100, 150, 300]);
  const px = pick([null, 0.5, 250, (cost || 100) * pick([0.58, 0.59, 0.599, 0.601, 0.61, 0.62, 1, 1.3])]);
  const qty = pick([null, 0.5, 2, ...[0.99, 1.03, 1.04, 1.049, 1.051, 1.06, 1.1].map(v => v / (px || 1))]);
  same('isDust', {qty, px, cost}, isDust(qty, {price: px, avg: cost}), server.isDust(qty, {price: px, avg: cost}));

  const kept = random() < 0.5 ? undefined : {symbol: 'SYM', firstFillTime: holding.firstFillTime,
    horizon: pick([undefined, 'same_day', 'two_day']), stop: pick([undefined, price()]), target: pick([undefined, price()]),
    shortenedAt: pick([undefined, time()])};
  const entries = Array.from({length: Math.floor(random() * 4)}, (_, n) => ({
    id: 'e' + n, symbol: pick(['SYM', 'OTH']), status: pick(['active', 'filled', 'expired']),
    action: pick(['hold', 'trim', 'buy']), createdAt: time(), horizon: pick([null, 'same_day', 'two_day']),
    exitPlan: random() < 0.2 ? null : {stopPrice: price(), targetPrice: price()},
  }));
  const fh = {...holding, stop: price(), target: price(), isUnread: random() < 0.3, clientOrderIds: []};
  const c = {today, entries, keptTight: new Map(kept ? [['SYM', kept]] : []), tightened: new Map(), event: () => {}};
  same('factsNow', {fh, avg, kept, entries}, factsNow(c, fh, {avg_entry_price: avg}),
    server.factsNow({h: fh, avg, today, entries, kept}));
}

same('constants', {}, {MIN_HOLDING_USD: executor.MIN_HOLDING_USD, MIN_PRICE_OF_COST, LATE_MS},
  {MIN_HOLDING_USD: server.MIN_HOLDING_USD, MIN_PRICE_OF_COST: server.MIN_PRICE_OF_COST, LATE_MS: server.LATE_MS});

// Which sessions are missed (day-session.js dueSession), at times around their starts plus 20 minutes.
const fullCalendar = (() => { let c = null; while(!c || c.length < 15) { c = rows(); } return c; })();
for(let i = 0; i < 300; i += 1) {
  const day = pick(fullCalendar.slice(1, -1)).date;
  const starts = session.sessionsFor(fullCalendar.find(r => r.date === day));
  const anchor = pick(starts).at.getTime() + pick([LATE_MS, 0]);
  const now = new Date(anchor + Math.round((random() - 0.5) * 30 * 60e3) + pick([0, 1, -1, 1000, -1000]));
  const outcomes = ['saved', 'failed', 'skipped', 'skipped_late', 'skipped_cost', undefined];
  const ran = Object.fromEntries(starts.filter(() => random() < 0.3).map(s => [s.id, {startedAt: 't', outcome: pick(outcomes)}]));
  const original = session.dueSession({now, calendar: fullCalendar, marks: {date: day, sessions: ran}}).missed;
  const records = Object.keys(ran).filter(id => ran[id].outcome === 'failed')
    .map(id => ({event: 'day_session_failed', session: id, reason: 'x'}));
  const mine = server.sessionRows({date: day, rows: fullCalendar, records, sessions: ran, now, isToday: true})
    .filter(x => x.state === 'missed').map(x => x.id);
  same('missed', {day, now, ran}, original, mine);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-parity-'));
const limits = {drawdownHaltPct: 0.25};
for(let i = 0; i < 120; i += 1) {
  const stateDir = fs.mkdtempSync(path.join(tmp, 's-'));
  if(random() < 0.2) { fs.writeFileSync(path.join(stateDir, 'drawdown-halt.json'), '{}'); }
  const hwm = pick([undefined, '{torn', 'null', '{}', JSON.stringify({hwm: pick([1000, 1400, -5, 'x'])})]);
  if(hwm !== undefined) { fs.writeFileSync(path.join(stateDir, 'equity-hwm.json'), hwm); }
  const equity = pick([null, undefined, 1002.1, 1049, '1100', '', 800, true]);
  same('drawdown', {hwm, equity}, readDrawdownState(stateDir, equity, limits),
    server.drawdownHalted(new StateCache(), stateDir, equity, limits));

  const day = '2026-12-02';
  const ids = ['09:45', '11:00', '12:15', '13:30', '14:45', '10:30'];
  const reasons = ['no_time', 'missed', 'monthly_cap', 'the plan changed', 'busy'];
  const records = Array.from({length: Math.floor(random() * 14)}, (_, n) => {
    const cycleId = pick(['c1', 'c2', 'c3']);
    return pick([
      {event: 'llm_decision', cycleId, session: pick(ids), meta: {costUsd: 0.3}},
      {event: 'day_session_failed', cycleId, session: pick(ids), reason: pick(reasons)},
      {event: 'day_session_skipped', cycleId, session: pick(ids), reason: pick(reasons)},
      {event: 'plan_accepted', cycleId, entry: {id: 'x' + n, symbol: 'A', action: pick(['buy', 'hold', 'exit'])}},
      {event: 'plan_rejected', cycleId, action: pick([null, {symbol: 'B', action: pick(['buy', 'hold'])}]), reasons: ['r']},
    ]);
  });
  const marks = pick(['none', 'torn', 'other day', 'today']);
  const sessionsToday = Object.fromEntries(ids.filter(() => random() < 0.4)
    .map(id => [id, pick([{startedAt: 't'}, {startedAt: 't', outcome: pick(['saved', 'failed', 'skipped', 'skipped_late', 'dry_run'])}])]));
  if(marks === 'torn') { fs.writeFileSync(path.join(stateDir, 'day-sessions.json'), '{torn'); }
  const rehearsed = pick(['none', 'torn', 'other day', 'today']);
  if(rehearsed !== 'none') {
    fs.writeFileSync(path.join(stateDir, 'day-rehearsals.json'), rehearsed === 'torn' ? '{torn'
      : JSON.stringify({date: rehearsed === 'today' ? day : '2026-12-01', calls: 2, costUsd: 0.4}));
  }
  if(marks === 'other day' || marks === 'today') {
    fs.writeFileSync(path.join(stateDir, 'day-sessions.json'), JSON.stringify({date: marks === 'today' ? day : '2026-12-01', sessions: sessionsToday}));
  }
  const calendar = rows() || [];
  const config = session.dayConfig({});
  const original = sessionFacts({records, stateDir, day, calendar, config});
  const read = server.readMarks(new StateCache(), stateDir, day);
  const asked = records.filter(r => r.event === 'llm_decision' && typeof r.session === 'string');
  const known = read.rehearsals && read.sessions;
  const mine = original.rows.map(({id}) => ({id, outcome: server.sessionOutcome({id, marks: known, records, asked})}));
  // The one known difference: a mark of exactly "skipped" with nothing journaled (the kill switch appeared during the
  // call, day-session.js saveAnswer) is "not held" in the day report and skipped for the kill switch in the app.
  const killed = r => r.outcome === 'not held' && known && known[r.id] && known[r.id].outcome === 'skipped';
  original.rows.filter(killed).forEach(r => same('kill switch during the call', r, 'skipped: kill_switch',
    mine.find(x => x.id === r.id).outcome));
  const expected = original.rows.map(r => ({id: r.id, outcome: killed(r) ? 'skipped: kill_switch' : r.outcome}));
  same('session outcomes', {records, marks, sessionsToday}, expected, mine);
  const counted = calendarLib.coversDay(day, calendar) && calendar.some(r => r.date === day)
    ? server.sessionRows({date: day, rows: calendar, records, sessions: known, now: new Date('2026-12-03T00:00:00Z'), isToday: false})
    : null;
  if(counted) {
    for(const row of original.rows) {
      const got = counted.find(x => x.id === row.id);
      if(got) {
        same('session buys', {records, id: row.id}, [row.accepted, row.rejected], [got.acceptedBuys, got.rejectedBuys]);
      }
    }
  }
  same('session calls', {records, marks, rehearsed}, original.calls, server.callsOfDay(read, records));
}
fs.rmSync(tmp, {recursive: true, force: true});
console.log(JSON.stringify({bad: bad.slice(0, 5), checks}));
`;
}

test('parity: every rule the server restates gives what the day agent\'s own code gives', () => {
  const r = spawnSync(process.execPath, ['-e', script()], {encoding: 'utf8', timeout: 60000});
  assert.equal(r.status, 0, r.stderr);
  const {bad, checks} = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(bad, [], JSON.stringify(bad, null, 1));
  const rules = ['defaultFacts', 'sellBy', 'callsOf', 'dayConfig', 'isDust', 'factsNow', 'drawdown', 'session outcomes',
    'session buys', 'session calls', 'missed'];
  assert.ok(checks['kill switch during the call'] >= 3, `kill switch: ${checks['kill switch during the call']} checks`);
  for(const rule of rules) {
    assert.ok(checks[rule] >= 30, `${rule}: ${checks[rule]} checks`);
  }
  assert.equal(checks.constants, 1);
});
