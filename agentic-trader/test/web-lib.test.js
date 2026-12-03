/*
 * The web app's pure helpers (server/web/lib/*): money and percent with their sign, ET times and countdowns, half-day
 * aware labels, stop/target bar positions, chart scaling and the chunks of a request of more than 40 symbols. They are ES modules without imports, so Node loads them from
 * their text as they are served.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const LIB = path.join(__dirname, '..', 'server', 'web', 'lib');

/**
 * @description Imports one lib module, as served (from its text, so Node needs no package type for it).
 * @param {string} name File name.
 * @returns {Promise<Object>} module
 */
const load = name => import(`data:text/javascript;base64,${fs.readFileSync(path.join(LIB, name)).toString('base64')}`);

// 2026-11-30 is a Monday; EST (UTC-5).
const SCRIPT_URL = ['java', 'script:alert(1)'].join('');
const NOON = Date.parse('2026-11-30T17:02:00Z'); // 12:02 ET

test('format: money with a real minus, cents and thousands; a sign only when asked', async () => {
  const f = await load('format.js');
  assert.equal(f.money(2005.57), '$2,005.57');
  assert.equal(f.money(-0.05), '−$0.05');
  assert.equal(f.money(2.52, {sign: true}), '+$2.52');
  assert.equal(f.money(-0.05, {sign: true}), '−$0.05');
  assert.equal(f.money(0, {sign: true}), '$0.00');
  assert.equal(f.money(-0.004, {sign: true}), '$0.00', 'no sign on what rounds to zero');
  assert.equal(f.money(2000, {whole: true}), '$2,000');
  assert.equal(f.money(418342.55), '$418,342.55');
  assert.equal(f.money(null), '—');
  assert.equal(f.money(undefined, {sign: true}), '—');
  assert.equal(f.money(Number.NaN), '—');
});

test('format: percent with a sign by default; shares; trend; held time; counts', async () => {
  const f = await load('format.js');
  assert.equal(f.pct(0.12), '+0.12%');
  assert.equal(f.pct(-2.36), '−2.36%');
  assert.equal(f.pct(0), '0.00%');
  assert.equal(f.pct(66.67, {sign: false}), '66.67%');
  assert.equal(f.pct(null), '—');
  assert.equal(f.qty(0.9458), '0.9458');
  assert.equal(f.qty(0.55), '0.55');
  assert.equal(f.qty(0.9), '0.90');
  assert.equal(f.qty(0.004), '0.004');
  assert.equal(f.qty(12), '12');
  assert.equal(f.qty(null), '—');
  assert.equal(f.trend(2), 'up');
  assert.equal(f.trend(-0.01), 'down');
  assert.equal(f.trend(0), 'flat');
  assert.equal(f.trend(0.001), 'flat', 'rounds to zero cents');
  assert.equal(f.trend(null), 'none');
  assert.equal(f.heldFor(29), '29 m');
  assert.equal(f.heldFor(89), '1 h 29 m');
  assert.equal(f.heldFor(120), '2 h');
  assert.equal(f.heldFor(7183), '4 d 23 h');
  assert.equal(f.heldFor(null), '—');
  assert.equal(f.plural(1, 'alert'), '1 alert');
  assert.equal(f.plural(3, 'buy'), '3 buys');
  assert.equal(f.plural(2, 'loss', 'losses'), '2 losses');
  assert.equal(f.conf(0.6), 'conf 0.6');
  assert.equal(f.conf(0.65), 'conf 0.65');
  assert.equal(f.conf(null), null);
});

test('format: a value or a dash with the reason it is unknown', async () => {
  const f = await load('format.js');
  assert.deepEqual(f.known(1.5, f.money, 'r'), {text: '$1.50', reason: null});
  assert.deepEqual(f.known(null, f.money, 'the ledger is unreadable'), {text: '—', reason: 'the ledger is unreadable'});
  assert.deepEqual(f.known(null, f.money, null), {text: '—', reason: 'unknown'});
});

test('format: agent prefixes, hosts and sources', async () => {
  const f = await load('format.js');
  assert.equal(f.withoutAgent('Day trader: exits failing for NVDA'), 'Exits failing for NVDA');
  assert.equal(f.withoutAgent('Swing trader: the daily report failed'), 'The daily report failed');
  assert.equal(f.withoutAgent('Something else'), 'Something else');
  assert.equal(f.hostOf('https://www.reuters.com/x'), 'reuters.com');
  assert.equal(f.hostOf(SCRIPT_URL), null);
  assert.equal(f.hostOf(null), null);
  assert.equal(f.safeUrl('https://sec.gov/a'), 'https://sec.gov/a');
  assert.equal(f.safeUrl('http://fred.stlouisfed.org/x'), 'http://fred.stlouisfed.org/x');
  assert.equal(f.safeUrl(SCRIPT_URL), null);
  assert.equal(f.safeUrl('data:text/html,x'), null);
  assert.equal(f.safeUrl(undefined), null);
  assert.equal(f.sourceChip('sec'), 'SEC');
  assert.equal(f.sourceChip('news'), 'News');
  assert.equal(f.sourceChip('fred'), 'FRED');
  assert.equal(f.sourceChip('web'), 'Web');
  assert.equal(f.sourceChip('zzz'), 'Source');
});

test('time: ET clock, dates, weekday labels and the date of an instant', async () => {
  const t = await load('time.js');
  assert.equal(t.clock('2026-11-30T17:02:00Z'), '12:02');
  assert.equal(t.clock('2026-12-02T14:52:00Z'), '9:52');
  assert.equal(t.clock('2026-07-01T13:30:00Z'), '9:30', 'EDT');
  assert.equal(t.clock(null), '—');
  assert.equal(t.etDate(Date.parse('2026-12-01T03:00:00Z')), '2026-11-30', '22:00 ET is still the 30th');
  assert.equal(t.shortDate('2026-11-22'), 'Nov 22');
  assert.equal(t.weekdayDate('2026-11-27'), 'Fri Nov 27');
  assert.equal(t.weekdayDate('2026-12-06T23:00:00Z'), 'Sun Dec 6');
  assert.equal(t.monthName('2026-11'), 'Nov');
  assert.equal(t.updatedLabel('2026-11-30T17:02:40Z'), 'Updated 12:02 ET');
});

test('time: when, relative to today in ET', async () => {
  const t = await load('time.js');
  assert.equal(t.when('2026-11-30T20:30:00Z', NOON), 'today 15:30');
  assert.equal(t.when('2026-12-01T20:30:00Z', NOON), 'tomorrow 15:30');
  assert.equal(t.when('2026-12-02T20:30:00Z', NOON), 'Wed 15:30');
  assert.equal(t.when('2026-11-27T15:20:00Z', NOON), 'Fri 10:20');
  assert.equal(t.when('2026-12-20T15:20:00Z', NOON), 'Dec 20 10:20');
  assert.equal(t.when(null, NOON), '—');
  assert.equal(t.ranAt('2026-11-30T15:46:00Z', NOON), '10:46', 'a run today: its time');
  assert.equal(t.ranAt('2026-11-27T20:56:00Z', NOON), 'Fri Nov 27 15:56', 'another day: its date');
  assert.equal(t.ranAt(null, NOON), '—');
  assert.equal(t.clockOrWhen('2026-11-30T20:30:00Z', NOON), '15:30', 'today: the time alone');
  assert.equal(t.clockOrWhen('2026-12-01T14:30:00Z', NOON), 'tomorrow 9:30');
  assert.equal(t.clockOrWhen(null, NOON), '—');
  assert.equal(t.failureReason({network: true, status: 0, error: 'no answer'}, NOON), 'the server did not answer');
  assert.equal(t.failureReason({network: false, status: 502, error: 'upstream'}, NOON), 'the server answered upstream');
  assert.equal(
    t.failureReason({network: false, status: 429, error: 'rate_limited', retryAfterS: 40}, NOON),
    'too many requests this minute; it can try again at 12:03 ET',
  );
  assert.match(t.failureReason({network: false, status: 503, error: 'busy', retryAfterS: 30}, NOON), /sparing Alpaca/);
  const noRetry = {network: false, status: 429, error: 'rate_limited', retryAfterS: null};
  assert.equal(t.failureReason(noRetry, NOON), 'too many requests this minute; it can try again in a minute');
  assert.equal(t.dayHeading('2026-11-30', NOON), 'Today · Mon Nov 30');
  assert.equal(t.dayHeading('2026-11-29', NOON), 'Yesterday · Sun Nov 29');
  assert.equal(t.dayHeading('2026-11-27', NOON), 'Fri Nov 27');
});

test('time: countdowns and age', async () => {
  const t = await load('time.js');
  assert.equal(t.countdown('2026-11-30T20:30:00Z', NOON), 'in 3 h 28 m');
  assert.equal(t.countdown('2026-11-30T17:15:00Z', NOON), 'in 13 m');
  assert.equal(t.countdown('2026-11-30T17:02:30Z', NOON), 'in under a minute');
  assert.equal(t.countdown('2026-11-30T17:00:00Z', NOON), '2 m ago');
  assert.equal(t.countdown('2026-11-30T15:00:00Z', NOON), '2 h 2 m ago');
  assert.equal(t.countdown('2026-12-02T20:30:00Z', NOON), 'in 2 d 3 h');
  assert.equal(t.countdown(null, NOON), null);
  assert.equal(t.isStale('2026-11-30T17:00:00Z', false, NOON), false, '2 minutes old');
  assert.equal(t.isStale('2026-11-30T16:58:59Z', false, NOON), true, 'over 3 minutes old');
  assert.equal(t.isStale('2026-11-30T17:02:00Z', true, NOON), true, 'stale: true');
  assert.equal(t.isStale(null, false, NOON), true, 'no time');
});

test('time: a missing, unparseable or out-of-range time is a dash or null, never an exception', async () => {
  const t = await load('time.js');
  const bad = [null, undefined, '', 'soon', '2026-13-45T99:00:00Z', '2026-13-45', '2026-02-30', '0000-00-00', 'Invalid Date', Number.NaN, Infinity, -Infinity, 9e15, {}, [], true];
  for(const x of bad) {
    const what = `for ${String(x)}`;
    assert.equal(t.etDate(x), null, `etDate ${what}`);
    assert.equal(t.etParts(t.msOf(x)), null, `etParts ${what}`);
    assert.equal(t.clock(x), '—', `clock ${what}`);
    assert.equal(t.shortDate(x), '—', `shortDate ${what}`);
    assert.equal(t.weekdayDate(x), '—', `weekdayDate ${what}`);
    assert.equal(t.when(x, NOON), '—', `when ${what}`);
    assert.equal(t.ranAt(x, NOON), '—', `ranAt ${what}`);
    assert.equal(t.clockOrWhen(x, NOON), '—', `clockOrWhen ${what}`);
    assert.equal(t.countdown(x, NOON), null, `countdown ${what}`);
    assert.equal(t.isStale(x, false, NOON), true, `isStale ${what}`);
    assert.equal(t.dayHeading(x, NOON), '—', `dayHeading ${what}`);
    assert.equal(t.updatedLabel(x), 'Updated — ET', `updatedLabel ${what}`);
    assert.equal(t.closeLabel({halfDay: true, close: x}), null, `closeLabel ${what}`);
    assert.ok(Number.isNaN(t.etWallToMs(x, '09:30')), `etWallToMs ${what}`);
    assert.deepEqual(t.axisTicks('1D', {open: x, close: x}), [], `axisTicks ${what}`);
    assert.deepEqual(t.axisTicks('1W', {times: [x]}).map(k => k.label), ['—'], `axisTicks 1W ${what}`);
  }
  // A good instant said from a bad "now" still says something, and a good time with a bad now has no countdown.
  assert.equal(t.when('2026-11-30T20:30:00Z', Number.NaN), 'Nov 30 15:30');
  assert.equal(t.countdown('2026-11-30T20:30:00Z', Number.NaN), null);
  assert.equal(t.etWallToMs('2026-11-30', 'soon'), Number.NaN);
  // Quotes without a trade time are left out of the live line, not shown as a time.
  assert.equal(t.liveStatus({quotes: {quotes: [{t: null}, {t: 'garbage'}]}, open: false, polling: false, now: NOON}).text, 'Closed');
  // Still the real answers for good input.
  assert.equal(t.etDate('2026-11-30T17:02:00Z'), '2026-11-30');
  assert.equal(t.when('2026-11-30T20:30:00Z', NOON), 'today 15:30');
});

test('batch: quotes and sparklines of more than 40 symbols go in sorted chunks of at most 40, merged back', async () => {
  const b = await load('batch.js');
  const syms = n => Array.from({length: n}, (_, i) => `S${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
  // 6 swing + 25 day + SPY is 32 symbols, one request; past the server's 40, chunks.
  assert.deepEqual(b.chunkPaths(`/v1/quotes?symbols=${syms(32).join(',')}`), [`/v1/quotes?symbols=${syms(32).join(',')}`]);
  const all = syms(42);
  const q = `/v1/quotes?symbols=${[...all].reverse().join(',')}`;
  const paths = b.chunkPaths(q);
  assert.equal(paths.length, 2);
  assert.deepEqual(paths, [`/v1/quotes?symbols=${all.slice(0, 40).join(',')}`, `/v1/quotes?symbols=${all.slice(40).join(',')}`], 'sorted, so the same set always makes the same chunks (the server caches each)');
  const s = b.chunkPaths(`/v1/sparklines?symbols=${all.join(',')}&range=1D`);
  assert.deepEqual(s, [`/v1/sparklines?symbols=${all.slice(0, 40).join(',')}&range=1D`, `/v1/sparklines?symbols=${all.slice(40).join(',')}&range=1D`]);
  assert.equal(b.chunkPaths(`/v1/sparklines?range=1M&symbols=${all.join(',')}`)[1], `/v1/sparklines?range=1M&symbols=${all.slice(40).join(',')}`);
  // 30 or fewer, other paths, duplicates: untouched.
  assert.deepEqual(b.chunkPaths(`/v1/quotes?symbols=${all.slice(0, 40).join(',')}`), [`/v1/quotes?symbols=${all.slice(0, 40).join(',')}`]);
  assert.deepEqual(b.chunkPaths(`/v1/quotes?symbols=${[...all.slice(0, 40), ...all.slice(0, 5)].join(',')}`).length, 1);
  assert.deepEqual(b.chunkPaths('/v1/status'), ['/v1/status']);
  assert.deepEqual(b.chunkPaths(null), [null]);
  assert.equal(b.MAX_SYMBOLS, 40);

  const ok = body => ({ok: true, status: 200, body, network: false, error: null, retryAfterS: null});
  const m = b.mergeChunks(q, [ok({stale: false, quotes: [{symbol: 'SAA'}]}), ok({stale: false, quotes: [{symbol: 'SBE'}]})]);
  assert.deepEqual(m, ok({stale: false, quotes: [{symbol: 'SAA'}, {symbol: 'SBE'}]}));
  const st = b.mergeChunks(q, [
    ok({stale: true, staleAsOf: '2026-11-30T17:00:00Z', quotes: []}), ok({stale: true, staleAsOf: '2026-11-30T16:58:00Z', quotes: []}),
  ]);
  assert.deepEqual(st.body, {stale: true, staleAsOf: '2026-11-30T16:58:00Z', quotes: []}, 'stale if any chunk is, as of the oldest');
  const sp = b.mergeChunks('/v1/sparklines?symbols=A&range=1D', [ok({stale: false, series: [{symbol: 'A'}]}), ok({stale: true, staleAsOf: 'x', series: [{symbol: 'B'}]})]);
  assert.deepEqual(sp.body, {stale: true, staleAsOf: 'x', series: [{symbol: 'A'}, {symbol: 'B'}]});
  // One chunk failing fails the whole (its reason is shown); one result is itself.
  const bad = {ok: false, status: 503, body: {error: 'busy'}, network: false, error: 'busy', retryAfterS: null};
  assert.equal(b.mergeChunks(q, [ok({stale: false, quotes: []}), bad]), bad);
  const one = ok({stale: false, quotes: []});
  assert.equal(b.mergeChunks(q, [one]), one);
});

test('time: ET wall clock to an instant, across DST', async () => {
  const t = await load('time.js');
  assert.equal(new Date(t.etWallToMs('2026-11-30', '09:30')).toISOString(), '2026-11-30T14:30:00.000Z');
  assert.equal(new Date(t.etWallToMs('2026-07-01', '16:00')).toISOString(), '2026-07-01T20:00:00.000Z');
  assert.equal(new Date(t.etWallToMs('2026-03-09', '09:30')).toISOString(), '2026-03-09T13:30:00.000Z', 'day after DST');
});

test('time: half-day aware labels and session reasons', async () => {
  const t = await load('time.js');
  const halfDay = {date: '2026-11-27', halfDay: true, close: '2026-11-27T18:00:00.000Z'};
  assert.equal(t.tradingDayLabel(halfDay), 'Fri Nov 27 · half day');
  assert.equal(t.tradingDayLabel({date: '2026-12-01', halfDay: false, close: '2026-12-01T21:00:00.000Z'}), 'Tue Dec 1');
  assert.equal(t.closeLabel({halfDay: true, close: '2026-11-27T18:00:00.000Z'}), 'closes early at 13:00');
  assert.equal(t.closeLabel({halfDay: false, close: '2026-12-01T21:00:00.000Z'}), 'closes at 16:00');
  assert.equal(t.closeLabel({halfDay: null, close: null}), null);
  const half = {halfDay: true, close: '2026-11-27T18:00:00.000Z'};
  assert.equal(t.sessionReason('no_time', half), 'No time before the 13:00 close');
  assert.equal(t.sessionReason('no_time', {halfDay: false, close: null}), 'Too little time left before the next session');
  assert.equal(t.sessionReason('monthly_cap', half), 'The monthly Claude cap is reached');
  assert.equal(t.sessionReason('kill_switch', half), 'A kill switch is on');
  assert.equal(t.sessionReason('some_new_reason', half), 'some new reason');
  assert.equal(t.sessionReason(null, half), null);
  const day = {date: '2026-11-27', close: '2026-11-27T18:00:00.000Z'};
  const w = t.sessionWindow(day);
  assert.equal(new Date(w.open).toISOString(), '2026-11-27T14:30:00.000Z');
  assert.equal(new Date(w.close).toISOString(), '2026-11-27T18:00:00.000Z');
  assert.equal(new Date(t.sessionWindow({date: '2026-12-02', close: null}).close).toISOString(), '2026-12-02T21:00:00.000Z');
});

test('bars: where the price and the cost sit between the stop and the target, and what to say', async () => {
  const b = await load('bars.js');
  const xlp = b.rangeBar({stop: 89.4, target: 97.5, price: 91.2, avgCost: 91.56});
  assert.equal(xlp.pricePos.toFixed(3), '0.222');
  assert.equal(xlp.costPos.toFixed(3), '0.267');
  assert.equal(xlp.note, '2.0% above stop');
  assert.equal(xlp.belowStop, false);
  const spy = b.rangeBar({stop: 703, target: 755, price: 733.28, avgCost: 720.48});
  assert.equal(spy.note, '3.0% to target');
  const nvda = b.rangeBar({stop: 195, target: 201, price: 194.8, avgCost: 196.4});
  assert.equal(nvda.pricePos, 0, 'clamped');
  assert.equal(nvda.belowStop, true);
  assert.equal(nvda.note, '0.1% below stop');
  assert.equal(b.rangeBar({stop: 10, target: 20, price: 10, avgCost: 30}).note, 'at stop');
  assert.equal(b.rangeBar({stop: 10, target: 20, price: 10, avgCost: 30}).costPos, 1);
  assert.equal(b.rangeBar({stop: 10, target: 20, price: 21, avgCost: null}).note, 'past target');
  assert.equal(b.rangeBar({stop: 10, target: 20, price: 21, avgCost: null}).costPos, null);
  assert.equal(b.rangeBar({stop: 10, target: 20, price: 20, avgCost: 12}).note, 'at target');
  assert.equal(b.rangeBar({stop: 142.5, target: null, price: 150, avgCost: 150}), null);
  assert.equal(b.rangeBar({stop: 20, target: 10, price: 15}), null, 'target under the stop');
  assert.equal(b.rangeBar({stop: 10, target: 20, price: null}), null);
  assert.equal(b.percentOf(0.2222), '22.22%');
  assert.equal(b.percentOf(2), '100%');
  assert.equal(b.percentOf(-1), '0%');
});

test('chart: linear scales, a padded domain that holds the levels, points and grouped markers', async () => {
  const c = await load('chart.js');
  const s = c.linear([0, 10], [100, 200]);
  assert.equal(s(5), 150);
  assert.equal(c.linear([3, 3], [0, 10])(3), 5, 'a flat domain maps to the middle');
  assert.deepEqual(c.paddedDomain([10, 12, null, 11], 0), [10, 12]);
  assert.deepEqual(c.paddedDomain([10, 20], 0.1), [9, 21]);
  assert.deepEqual(c.paddedDomain([5, 5], 0), [4.95, 5.05]);
  assert.equal(c.paddedDomain([null], 0), null);
  const chart = c.layout({
    width: 358,
    height: 176,
    pad: {l: 8, r: 10, t: 10, b: 20},
    xDomain: [0, 100],
    values: [195, 201, 196.4, 194.8, 197],
    padFrac: 0,
  });
  assert.equal(chart.x(0), 8);
  assert.equal(chart.x(100), 348);
  assert.equal(chart.y(201), 10);
  assert.equal(chart.y(194.8), 156);
  const pts = c.polyline([{t: 0, c: 201}, {t: 100, c: 194.8}, {t: 50, c: null}], chart);
  assert.equal(pts, '8.0,10.0 348.0,156.0');
  const groups = c.groupMarkers([{t: 40}, {t: 41}, {t: 42}, {t: 90}], chart.x, 12);
  assert.deepEqual(groups.map(g => [g.count, Number(g.x.toFixed(1))]), [[3, 144], [1, 314]]);
  assert.deepEqual(c.within([0, 50, 100, 150], [0, 100]), [0, 50, 100]);
});

test('alerts: most severe first, then newest; links only to known agents and symbols', async () => {
  const a = await load('alerts.js');
  const list = [
    {agent: 'day', severity: 'warning', since: '2026-12-02T15:46:00Z'},
    {agent: 'day', severity: 'urgent', since: '2026-12-02T15:00:00Z', symbol: 'NVDA'},
    {agent: 'swing', severity: 'urgent', since: '2026-12-02T15:30:00Z'},
    {agent: 'swing', severity: 'warning', since: null},
  ];
  assert.deepEqual(a.bySeverity(list).map(x => [x.severity, x.since]), [
    ['urgent', '2026-12-02T15:30:00Z'], ['urgent', '2026-12-02T15:00:00Z'],
    ['warning', '2026-12-02T15:46:00Z'], ['warning', null],
  ]);
  assert.equal(a.alertHref(list[1]), '#/holding/day/NVDA');
  assert.equal(a.alertHref(list[2]), '#/swing');
  assert.equal(a.alertHref({agent: `${SCRIPT_URL}//`, symbol: 'NVDA'}), '#/overview');
  assert.equal(a.alertHref({agent: 'day', symbol: '<img>'}), '#/day');
});

test('alerts: the banner keeps the last alerts, marked, when /v1/status fails; never drops them silently', async () => {
  const a = await load('alerts.js');
  const status = {
    asOf: '2026-12-02T15:47:00Z',
    alertsTotal: 4,
    agents: {swing: {alerts: 1}, day: {alerts: 3}},
    alerts: [
      {agent: 'day', severity: 'urgent', since: '2026-12-02T15:45:00Z', symbol: 'NVDA'},
      {agent: 'day', severity: 'warning', since: '2026-12-02T15:46:00Z'},
      {agent: 'swing', severity: 'warning', since: '2026-12-02T15:46:30Z'},
    ],
  };
  const ok = {ok: true, body: status};
  const failed = {ok: false, status: 500};
  const day = {filter: x => x.agent === 'day', total: s => s.agents.day.alerts};
  const dayAlerts = status.alerts.slice(0, 2);
  const none = {alerts: [], more: 0, failed: true, asOf: null};
  const fresh = {alerts: dayAlerts, more: 2, failed: false, asOf: null};
  assert.deepEqual(a.bannerState({result: ok, last: null, ...day}), fresh);
  assert.deepEqual(a.bannerState({result: ok, last: null, filter: () => true, total: s => s.alertsTotal}).more, 3);
  const kept = {alerts: dayAlerts, more: 2, failed: true, asOf: '2026-12-02T15:47:00Z'};
  assert.deepEqual(a.bannerState({result: failed, last: status, ...day}), kept, 'the last alerts stay, marked');
  assert.deepEqual(a.bannerState({result: failed, last: null, ...day}), none);
  assert.deepEqual(a.bannerState({result: undefined, last: null, ...day}), none);
  const holding = {filter: x => x.symbol === 'NVDA', total: null};
  assert.equal(a.bannerState({result: ok, last: null, ...holding}).more, 0, 'without a total, the filtered count');
});

test('time: the refresh loads when due, and otherwise waits for the rest of the minute (an early timer)', async () => {
  const t = await load('time.js');
  const start = NOON;
  const step = (visible, after) => t.refreshStep({visible, now: start + after, lastLoadAt: start, interval: 60e3});
  assert.deepEqual(step(true, 60e3), {load: true});
  assert.deepEqual(step(true, 61e3), {load: true});
  assert.deepEqual(step(true, 59996), {waitMs: 4}, 'a timer that fires 4 ms early waits again, the refresh goes on');
  assert.deepEqual(step(true, 10e3), {waitMs: 50e3});
  assert.deepEqual(step(false, 61e3), {}, 'a hidden page waits for becoming visible');
  assert.deepEqual(step(false, 1e3), {});
});

test('chart: a sparkline scales its closes with the baseline into the box, and says its change and direction', async () => {
  const c = await load('chart.js');
  const pts = [{t: 0, c: 100}, {t: 50, c: 102}, {t: 100, c: 101}];
  const g = c.sparkline(pts, {width: 84, height: 28, pad: 2, baseline: 99});
  assert.equal(g.changePct, 2.02, '101 against the previous close 99');
  assert.equal(g.direction, 'up');
  assert.equal(g.points.split(' ').length, 3);
  assert.deepEqual(g.points.split(' ').map(p => Number(p.split(',')[0])), [2, 42, 82], 'x across the box');
  const ys = g.points.split(' ').map(p => Number(p.split(',')[1]));
  assert.ok(ys.every(y => y >= 2 && y <= 26), 'y inside the padding');
  assert.ok(g.baselineY > Math.max(...ys), 'the previous close is under every close here, so drawn below them');
  assert.deepEqual(g.end, {x: 82, y: ys[2]});
  // Without a baseline: the change from the first close; a 1D sparkline over the whole session window.
  const m = c.sparkline([{t: 10, c: 50}, {t: 20, c: 45}], {width: 84, height: 28, xDomain: [0, 100]});
  assert.equal(m.changePct, -10);
  assert.equal(m.direction, 'down');
  assert.equal(m.baselineY, null);
  assert.equal(Number(m.points.split(' ')[1].split(',')[0]), 18, 'the session so far fills a fifth of the box');
  // Flat, one point, nothing, and nulls skipped; never NaN.
  const flat = c.sparkline([{t: 1, c: 10}, {t: 2, c: 10}], {width: 84, height: 28});
  assert.equal(flat.direction, 'flat');
  assert.equal(flat.changePct, 0);
  const one = c.sparkline([{t: 1, c: 10}, {t: 2, c: null}], {width: 84, height: 28, baseline: null});
  assert.ok(!/NaN/.test(one.points) && one.points.split(' ').length === 1);
  assert.equal(c.sparkline([], {width: 84, height: 28}), null);
  assert.equal(c.sparkline([{t: 1, c: 0}, {t: 2, c: 5}], {width: 84, height: 28}).changePct, null, 'no change from a zero');
});

test('format: one quote set for both agents, sorted and without duplicates', async () => {
  const f = await load('format.js');
  assert.deepEqual(f.symbolSet(['XLE', 'MSFT', 'NVDA'], ['NVDA', 'KO'], []), ['KO', 'MSFT', 'NVDA', 'XLE']);
  assert.deepEqual(f.symbolSet([], [null, '']), []);
});

test('time: whether the session is open, by the day trader\'s calendar when it covers today', async () => {
  const t = await load('time.js');
  const at = iso => Date.parse(iso);
  const today = {date: '2026-12-02', tradingDay: true, close: '2026-12-02T21:00:00.000Z'};
  assert.equal(t.marketOpen(at('2026-12-02T15:47:00Z'), today), true, 'Wed 10:47 ET');
  assert.equal(t.marketOpen(at('2026-12-02T14:29:00Z'), today), false, '9:29');
  assert.equal(t.marketOpen(at('2026-12-02T14:30:00Z'), today), true, '9:30');
  assert.equal(t.marketOpen(at('2026-12-02T21:00:00Z'), today), false, '16:00 is closed');
  const half = {date: '2026-11-27', tradingDay: true, close: '2026-11-27T18:00:00.000Z'};
  assert.equal(t.marketOpen(at('2026-11-27T18:30:00Z'), half), false, 'a half day closes at 13:00');
  assert.equal(t.marketOpen(at('2026-11-26T16:00:00Z'), {date: '2026-11-26', tradingDay: false, close: null}), false, 'a holiday');
  assert.equal(t.marketOpen(at('2026-11-26T16:00:00Z'), null), true, 'without the calendar a weekday counts');
  assert.equal(t.marketOpen(at('2026-11-26T16:00:00Z'), today), true, 'another day\'s calendar is not used');
  assert.equal(t.marketOpen(at('2026-12-05T16:00:00Z'), null), false, 'Saturday');
  assert.equal(t.marketOpen(at('2026-12-02T22:30:00Z'), null), false, '17:30');
});

test('time: chart axis labels by range: times for 1D and 1W, dates for 1M and 3M, months for 1Y', async () => {
  const t = await load('time.js');
  const open = Date.parse('2026-12-02T14:30:00Z');
  assert.deepEqual(t.axisTicks('1D', {open, close: Date.parse('2026-12-02T21:00:00Z')}).map(x => x.label), ['9:30', '12:00', '14:00', '16:00']);
  assert.deepEqual(t.axisTicks('1D', {open: Date.parse('2026-11-27T14:30:00Z'), close: Date.parse('2026-11-27T18:00:00Z')})
    .map(x => x.label), ['9:30', '12:00', '13:00'], 'a half day: 14:00 is past the close');
  const week = ['2026-11-25T14:30:00Z', '2026-11-27T15:00:00Z', '2026-12-02T15:30:00Z'].map(Date.parse);
  assert.deepEqual(t.axisTicks('1W', {times: week}).map(x => x.label), ['Wed 9:30', 'Fri 10:00', 'Wed 10:30']);
  const days = ['2026-11-02T05:00:00Z', '2026-11-17T05:00:00Z', '2026-12-02T05:00:00Z'].map(Date.parse);
  assert.deepEqual(t.axisTicks('1M', {times: days}).map(x => x.label), ['Nov 2', 'Nov 17', 'Dec 2']);
  assert.deepEqual(t.axisTicks('3M', {times: days}).map(x => x.t), days);
  const year = ['2025-12-01T05:00:00Z', '2026-06-01T04:00:00Z', '2026-12-02T05:00:00Z'].map(Date.parse);
  assert.deepEqual(t.axisTicks('1Y', {times: year}).map(x => x.label), ['Dec 2025', 'Jun 2026', 'Dec 2026']);
  assert.deepEqual(t.axisTicks('1M', {times: [days[0]]}).map(x => x.label), ['Nov 2'], 'one bar, one label');
  assert.deepEqual(t.axisTicks('1Y', {times: []}), []);
});

test('time: the live-price line says Live, Open, Closed with the last price, Stale or unavailable', async () => {
  const t = await load('time.js');
  const quotes = {stale: false, quotes: [{t: '2026-12-02T20:59:58Z'}, {t: null}, {t: '2026-12-02T20:15:00Z'}]};
  const at = Date.parse('2026-12-02T21:00:00Z');
  assert.deepEqual(t.liveStatus({quotes, open: true, polling: true, now: at}), {kind: 'live', text: 'Live'});
  assert.deepEqual(t.liveStatus({quotes, open: false, polling: false, now: at}), {kind: 'closed', text: 'Closed · last price 15:59'});
  assert.deepEqual(t.liveStatus({quotes, open: true, polling: false, now: at}), {kind: 'paused', text: 'Open · last price 15:59'});
  assert.deepEqual(t.liveStatus({quotes: {stale: false, quotes: [{t: null}]}, open: false, polling: false}), {kind: 'closed', text: 'Closed'});
  const stale = {stale: true, staleAsOf: '2026-12-02T16:58:00Z', quotes: []};
  assert.deepEqual(t.liveStatus({quotes: stale, open: true, polling: true}), {kind: 'stale', text: 'Stale · prices as of 11:58'});
  assert.deepEqual(t.liveStatus({quotes: null, open: true, polling: true}), {kind: 'none', text: 'Prices unavailable'});
});

test('chart: a baseline at or under 0 is no baseline (fix round 1)', async () => {
  const c = await load('chart.js');
  for(const baseline of [0, -5]) {
    const g = c.sparkline([{t: 0, c: 10}, {t: 1, c: 11}], {width: 84, height: 28, baseline});
    assert.equal(g.baselineY, null, String(baseline));
    assert.equal(g.changePct, 10, 'the change from the first close');
  }
});

test('chart: a bar\'s index for a time, so 1W draws sessions side by side without nights and weekends', async () => {
  const c = await load('chart.js');
  const times = [100, 130, 160, 1000, 1030];
  assert.equal(c.barIndexOf(times, 100), 0);
  assert.equal(c.barIndexOf(times, 145), 1, 'inside a bar: that bar');
  assert.equal(c.barIndexOf(times, 500), 2, 'overnight: the last bar before');
  assert.equal(c.barIndexOf(times, 5000), 4, 'after the last bar: the last bar');
  assert.equal(c.barIndexOf(times, 50), -1, 'before the first bar: none');
  assert.equal(c.barIndexOf([], 50), -1);
});

test('time: Live only while quotes arrive: a failed or late poll says Stale with the last good time (fix round 1)', async () => {
  const t = await load('time.js');
  const quotes = {stale: false, quotes: [{t: '2026-12-02T15:46:58Z'}]};
  const fresh = Date.parse('2026-12-02T15:47:30Z');
  assert.deepEqual(t.liveStatus({quotes, open: true, polling: true, liveStale: null, now: fresh}), {kind: 'live', text: 'Live'});
  assert.deepEqual(
    t.liveStatus({quotes, open: true, polling: true, liveStale: {asOf: '2026-12-02T15:47:10Z'}}),
    {kind: 'stale', text: 'Stale · prices as of 10:47'},
  );
  // The server's own fallback says when its copy is from.
  // Open, but no trade in 15 minutes for any holding: not Live.
  const late = Date.parse('2026-12-02T16:30:00Z');
  assert.deepEqual(t.liveStatus({quotes, open: true, polling: true, liveStale: null, now: late}), {kind: 'stale', text: 'Stale · last trade 10:46'});
  assert.equal(t.liveStatus({quotes, open: false, polling: false, now: late}).kind, 'closed');
  const served = {stale: true, staleAsOf: '2026-12-02T15:44:00Z', quotes: []};
  assert.deepEqual(
    t.liveStatus({quotes: served, open: true, polling: true, liveStale: {asOf: '2026-12-02T15:47:10Z'}}),
    {kind: 'stale', text: 'Stale · prices as of 10:44'},
  );
});

test('time: without today\'s calendar, a weekday whose every quote is over 15 minutes old is not open (fix round 1)', async () => {
  const t = await load('time.js');
  const now = Date.parse('2026-11-26T16:00:00Z'); // Thanksgiving, 11:00 ET
  const old = {quotes: [{t: '2026-11-25T21:00:00Z'}, {t: null}, {t: '2026-11-25T20:59:00Z'}]};
  const fresh = {quotes: [{t: '2026-11-26T15:58:00Z'}, {t: '2026-11-25T21:00:00Z'}]};
  assert.equal(t.liveOpen(now, null, old), false, 'a holiday the app does not know');
  assert.equal(t.liveOpen(now, null, fresh), true, 'one trade in the last 15 minutes');
  assert.equal(t.liveOpen(now, null, null), true, 'no quotes: by the clock');
  assert.equal(t.liveOpen(now, null, {quotes: [{t: null}]}), true, 'no trade times: by the clock');
  const known = {date: '2026-11-26', tradingDay: true, close: '2026-11-26T21:00:00Z'};
  assert.equal(t.liveOpen(now, known, old), true, 'the calendar says trading: open, and the old quotes are stale');
  assert.equal(t.liveOpen(Date.parse('2026-11-28T16:00:00Z'), null, fresh), false, 'Saturday');
});

test('time: a quiet weekday without the calendar says Quiet, and a half day is never Live after its close (fix round 2)', async () => {
  const t = await load('time.js');
  const quotes = {stale: false, quotes: [{t: '2026-11-26T15:40:00Z'}]};
  const now = Date.parse('2026-11-26T16:00:00Z'); // 11:00 ET, no trade for 20 minutes, no calendar
  assert.deepEqual(t.liveStatus({quotes, open: false, quiet: true, polling: false, now}), {kind: 'quiet', text: 'Quiet · last trade 10:40'});
  assert.equal(t.liveOpen(now, null, quotes), false, 'not polled');
  // A known half day: closed after 13:00 whatever the quotes.
  const half = {date: '2026-11-27', tradingDay: true, close: '2026-11-27T18:00:00.000Z'};
  const after = Date.parse('2026-11-27T18:30:00Z');
  const fresh = {stale: false, quotes: [{t: '2026-11-27T18:25:00Z'}]};
  assert.equal(t.liveOpen(after, half, fresh), false);
  assert.equal(t.liveStatus({quotes: fresh, open: false, polling: false, now: after}).kind, 'closed');
  // Without the calendar, after 13:00 on that half day with every quote older than 15 minutes: Quiet, not Live.
  const old = {stale: false, quotes: [{t: '2026-11-27T17:59:00Z'}]};
  assert.equal(t.liveOpen(after, null, old), false);
  assert.equal(t.liveStatus({quotes: old, open: false, quiet: true, polling: false, now: after}).text, 'Quiet · last trade 12:59');
  // Open by the calendar but no trade for 15 minutes: Stale, never Live.
  assert.equal(t.liveStatus({quotes: old, open: true, polling: true, now: Date.parse('2026-11-27T18:20:00Z')}).kind, 'stale');
});

test('time: the note while new fills are being booked: by when, with the day when not today; overdue once that has passed', async () => {
  const t = await load('time.js');
  const at = Date.parse('2026-12-02T15:47:30Z'); // Wednesday 10:47 ET
  const b = {symbols: ['MU', 'KO'], since: '2026-12-02T15:46:00Z', expectedBy: '2026-12-02T15:51:00Z'};
  assert.deepEqual(t.bookingText(b, at), {text: 'Recording new trades: MU, KO (normal; the next run books them by ~10:51)', overdue: false});
  assert.deepEqual(t.bookingText(b, Date.parse('2026-12-02T15:52:00Z')), {text: 'Recording new trades: MU, KO (overdue since ~10:51)', overdue: true});
  const overnight = {...b, expectedBy: '2026-12-03T14:41:00Z'};
  assert.deepEqual(
    t.bookingText(overnight, Date.parse('2026-12-02T21:00:00Z')),
    {text: 'Recording new trades: MU, KO (normal; the next run books them by ~tomorrow 9:41)', overdue: false},
  );
  assert.deepEqual(
    t.bookingText({...b, expectedBy: null}, at),
    {text: 'Recording new trades: MU, KO (normal; the next run books them)', overdue: false},
  );
  assert.equal(t.bookingText(null, at), null);
  assert.equal(t.bookingText({symbols: []}, at), null);
});
