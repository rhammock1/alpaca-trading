const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {buildDailyReport} = require('../src/report');
const {runReport} = require('./swing-fixture');
const {FixtureBroker} = require('../src/fixture-broker');
const {acquireLock} = require('../src/lock');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {makeLimits} = require('./helpers');

const DATE = '2026-11-18';

/**
 * @description A held position row shaped like Alpaca's /v2/positions.
 * @param {string} symbol
 * @param {number} avg
 * @param {number} price
 * @param {number} [qty]
 * @returns {Object}
 */
function pos(symbol, avg, price, qty = 2) {
  const pl = (price - avg) * qty;
  return {
    symbol,
    qty: String(qty),
    avg_entry_price: String(avg),
    current_price: String(price),
    unrealized_pl: String(pl),
    unrealized_plpc: String((price - avg) / avg),
  };
}

/**
 * @description A plan entry with exit levels.
 * @param {string} symbol
 * @param {Object} [over]
 * @returns {Object}
 */
function entry(symbol, over = {}) {
  return {
    id: `rv-${symbol}`,
    symbol,
    action: 'buy',
    targetUsd: 200,
    entry: {limitPriceMax: 100, validUntil: '2026-11-25'},
    exitPlan: {stopPrice: 90, targetPrice: 130, reviewBy: '2026-12-10'},
    thesis: `Thesis for ${symbol}`,
    confidence: 0.7,
    sources: [],
    status: 'active',
    ...over,
  };
}

const book = {AAA: {qty: 2, avgCost: 100}, BBB: {qty: 2, avgCost: 100}, CCC: {qty: 2, avgCost: 100}};
const base = {
  records: [],
  plan: {entries: [entry('AAA'), entry('BBB'), entry('CCC')]},
  positions: [pos('AAA', 100, 110), pos('BBB', 100, 80), pos('CCC', 100, 95)],
  costBasis: {book},
  spend: {totalUsd: 1.5, calls: 3},
  date: DATE,
};

test('losers listed first', () => {
  const {md} = buildDailyReport(base);
  const section = md.slice(md.indexOf('## Positions'), md.indexOf('## Realized today'));
  assert.ok(section.indexOf('BBB') < section.indexOf('CCC'));
  assert.ok(section.indexOf('CCC') < section.indexOf('AAA'));
  assert.match(section, /stop 90/);
  assert.match(section, /target 130/);
  assert.match(section, /review by 2026-12-10/);
});

test('realized losses appear in report and phone summary', () => {
  const records = [
    {event: 'realized_pnl', symbol: 'BBB', qty: 1, pnlUsd: -12.5, pnlPct: -12.5, avgCost: 100, price: 87.5, kind: 'stop'},
    {event: 'realized_loss', symbol: 'BBB', qty: 1, pnlUsd: -12.5, pnlPct: -12.5, avgCost: 100, price: 87.5, kind: 'stop'},
    {event: 'realized_pnl', symbol: 'AAA', qty: 1, pnlUsd: 5, pnlPct: 5, avgCost: 100, price: 105},
  ];
  const {md, phoneSummary} = buildDailyReport({...base, records});
  const realized = md.slice(md.indexOf('## Realized today'), md.indexOf('## Orders'));
  assert.match(realized, /LOSS.*BBB/);
  assert.match(realized, /12\.50/);
  assert.match(realized, /AAA/);
  assert.match(phoneSummary, /BBB/);
  assert.match(phoneSummary, /loss/i);
  assert.match(phoneSummary.split('\n')[0], /-\$7\.50/);
});

test('unknown cost basis flagged', () => {
  const records = [{event: 'cost_basis_unknown', symbol: 'ZZZ', qty: 1, price: 10}];
  const positions = [...base.positions, pos('ZZZ', 10, 10)];
  const {md} = buildDailyReport({...base, records, positions});
  assert.match(md, /ZZZ.*UNKNOWN COST BASIS/);
  assert.match(md, /Unknown cost basis: ZZZ/);
  assert.doesNotMatch(md, /AAA.*UNKNOWN COST BASIS/);
});

test('phone summary is at most 3 lines', () => {
  const records = [];
  for(let i = 0; i < 8; i += 1) {
    records.push({event: 'realized_pnl', symbol: `S${i}`, qty: 1, pnlUsd: -1, pnlPct: -1, avgCost: 10, price: 9});
    records.push({event: 'gate_rejected', intent: {symbol: `S${i}`}, reasons: ['too big']});
  }
  records.push({event: 'daily_halt', dayPnlUsd: -80});
  const {phoneSummary} = buildDailyReport({...base, records});
  assert.ok(phoneSummary.split('\n').length <= 3);
  assert.ok(phoneSummary.length > 0);
});

test('empty day still renders every section', () => {
  const {md} = buildDailyReport({records: [], plan: null, positions: [], costBasis: null, spend: null, date: DATE});
  for(const h of ['Positions', 'Realized today', 'Orders', 'Plan status', 'Check-ins', 'Halts and alerts', 'Spend']) {
    assert.match(md, new RegExp(`## ${h}`));
  }
});

test('orders, plan status, check-ins, halts and spend', () => {
  const records = [
    {event: 'order_submitted', symbol: 'AAA', side: 'buy', qty: '1', limitPrice: '100'},
    {event: 'order_error', symbol: 'BBB', error: 'rejected by broker'},
    {event: 'fill', symbol: 'AAA', side: 'buy', filledQty: '1', filledAvgPrice: '99.9', status: 'filled'},
    {event: 'gate_rejected', intent: {symbol: 'CCC'}, reasons: ['over weekly cap 10', 'over weekly cap 11']},
    {event: 'plan_event', type: 'entry_not_reached', symbol: 'CCC', detail: {}},
    {event: 'plan_event', type: 'entry_expired', symbol: 'DDD', detail: {}},
    {event: 'llm_decision', kind: 'check_in', meta: {costUsd: 0.25}},
    {event: 'checkin_deferred', reason: 'daily cap', symbols: ['BBB']},
    {event: 'drawdown_halt', hwm: 1000, equity: 840, drawdownPct: 0.16},
    {event: 'trigger_suppressed', type: 'drop', symbols: ['BBB'], reason: 'already checked in today'},
  ];
  const plan = {entries: [entry('AAA'), entry('CCC', {status: 'filled'}), entry('DDD', {status: 'expired'})]};
  const {md} = buildDailyReport({...base, records, plan, spendCapUsd: 50});
  assert.match(md, /Submitted: 1/);
  assert.match(md, /Filled: 1/);
  assert.match(md, /2x over weekly cap #/);
  assert.match(md, /Check-ins run: 1, deferred: 1/);
  assert.match(md, /drawdown_halt/);
  assert.match(md, /\$1\.5000 of \$50/);
  assert.match(md, /Not reached.*CCC/);
  assert.match(md, /Expired.*DDD/);
});


/**
 * @description runReport with temp dirs and injected broker/config/notify. No network, Keychain or phone.
 * @param {Object} [over] Dependency overrides.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function reportSetup(over = {}) {
  const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'report-'));
  const notes = [];
  return {
    dirs: {stateDir: t(), logDir: t(), reportDir: t()},
    deps: {
      broker: new FixtureBroker(),
      limits: {limits: makeLimits(), sha256: 'x'},
      config: {llm: {monthlySpendCapUsd: 50}, notify: {paths: []}},
      notify: (message, opts) => notes.push({message, ...opts}),
      ...over,
    },
    notes,
  };
}

test('runReport reconciles under state/cycle.lock and releases it', async () => {
  const {dirs, deps} = reportSetup();
  let lockedDuring = null;
  const inner = deps.broker.getFillActivitiesSince.bind(deps.broker);
  deps.broker.getFillActivitiesSince = async (since) => {
    lockedDuring = fs.existsSync(path.join(dirs.stateDir, 'cycle.lock'));
    return inner(since);
  };
  const res = await runReport({dirs, deps});
  assert.equal(lockedDuring, true, 'reconcile ran while holding the lock');
  assert.ok(fs.existsSync(path.join(dirs.stateDir, 'cost-basis.json')));
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')), 'lock released');
  assert.ok(res.md.length > 0);
});

test('runReport skips the reconcile when the lock is held, notes it, and still renders', async () => {
  const {dirs, deps} = reportSetup({accountLock: {waitMs: 0}});
  const lock = acquireLock(path.join(dirs.stateDir, 'cycle.lock'));
  let res;
  try {
    res = await runReport({dirs, deps});
  } finally {
    lock.release();
  }
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cost-basis.json')), 'no ledger write');
  assert.ok(readJournal(etDate(), dirs.logDir).some(e => e.event === 'reconcile_skipped_locked'));
  assert.ok(fs.existsSync(path.join(dirs.reportDir, `${etDate()}.md`)));
  assert.ok(res.md.length > 0);
});

test('runReport failure is journaled and notified, then rethrown', async () => {
  const {dirs, deps, notes} = reportSetup({broker: new FixtureBroker({positions: []})});
  deps.broker.getAccount = async () => {
    throw new Error('account endpoint down');
  };
  await assert.rejects(runReport({dirs, deps}), /account endpoint down/);
  assert.ok(readJournal(etDate(), dirs.logDir).some(e => e.event === 'report_error' && /account endpoint down/.test(e.error)));
  assert.deepEqual(notes.map(n => n.message), ['Daily report failed: account endpoint down']);
  assert.ok(!fs.existsSync(path.join(dirs.stateDir, 'cycle.lock')));
});

test('runReport reconcile_error alerts once per day', async () => {
  const {dirs, deps, notes} = reportSetup();
  fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '[1, 2]');
  await runReport({dirs, deps});
  await runReport({dirs, deps});
  assert.equal(readJournal(etDate(), dirs.logDir).filter(e => e.event === 'reconcile_error').length, 2);
  assert.equal(notes.filter(n => /reconcile failed/.test(n.message)).length, 1, JSON.stringify(notes));
});

test('halts and alerts section lists every alert event the producers emit', () => {
  const names = ['hwm_unreadable', 'loss_sales_unreadable', 'reconcile_error', 'deadline_exceeded', 'plan_save_failed',
    'plan_mark_failed', 'plan_merge_failed', 'review_error', 'review_no_output', 'review_malformed_output',
    'position_unprotected', 'spend_file_unreadable', 'report_error', 'reconcile_skipped_locked', 'notify_failed',
    'watchdog_expired', 'hwm_update_failed', 'review_not_saved', 'review_skipped_busy', 'checkin_skipped_busy', 'checkin_discarded'];
  const records = names.map(event => ({event, error: `why ${event}`}));
  records.push({event: 'plan_event', type: 'stop_suppressed_open_order', symbol: 'AAA', detail: {kind: 'stop'}});
  const {md} = buildDailyReport({records, plan: null, positions: [], costBasis: null, spend: null, date: DATE});
  const section = md.slice(md.indexOf('## Halts and alerts'));
  for(const n of names) {
    assert.match(section, new RegExp(`- ${n}`), n);
  }
  assert.match(section, /- stop_suppressed_open_order: AAA/);
});

/**
 * @description Writes a ledger (cost-basis.json) with a started sleeve and the given book.
 * @param {string} stateDir State directory.
 * @param {Object} held {SYMBOL: {qty, avgCost}}.
 * @param {Object} [sleeve] Sleeve overrides.
 */
function writeLedger(stateDir, held, sleeve = {}) {
  fs.writeFileSync(path.join(stateDir, 'cost-basis.json'), JSON.stringify({
    book: held,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: '2026-11-18', startingCapitalUsd: 1000, realizedPnlUsd: -10, realizedUnknown: false, ...sleeve},
  }));
}

/**
 * @description A fixture broker on a $418k paper account holding 1 MSFT worth $230, with SPY bars (600 on the
 *   sleeve's start date, 612 now). No network.
 * @param {Object} [over] FixtureBroker overrides.
 * @returns {FixtureBroker} broker
 */
function sleeveBroker(over = {}) {
  const broker = new FixtureBroker({
    account: {equity: '418205.31', last_equity: '418195.31', cash: '400000'},
    positions: [{
      symbol: 'MSFT',
      qty: '1',
      qty_available: '1',
      side: 'long',
      asset_class: 'us_equity',
      market_value: '230',
      avg_entry_price: '200',
      current_price: '230',
      unrealized_plpc: '0.15',
    }],
    ...over,
  });
  broker.getSnapshots = async () => {
    const t = new Date().toISOString();
    return {SPY: {latestTrade: {p: 612, t}, dailyBar: {c: 612, t}, prevDailyBar: {c: 610}}};
  };
  broker.getDailyBars = async () => ({SPY: [{t: '2026-11-18T05:00:00Z', c: 600}, {t: '2026-11-19T05:00:00Z', c: 605}]});
  return broker;
}

test('report shows sleeve not account', async () => {
  const {dirs, deps, notes} = reportSetup({broker: sleeveBroker()});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
  const res = await runReport({dirs, deps});
  const section = res.md.slice(res.md.indexOf('## Performance'));
  assert.match(section, /Sleeve: \$1,020\.00 \(\+2\.00% since 2026-11-18\) vs SPY \+2\.00%/);
  assert.match(section, /Paper account: \$418,205\.31 \(not the trader's money\)/);
  assert.match(section, /Sleeve day P&L: \+\$10\.00 \(\+0\.99%\) vs SPY \+0\.\d+% today/); // 10 / (1020 - 10)
  assert.doesNotMatch(section.split('Paper account')[0], /418/);
  const [first] = res.lines;
  assert.equal(first, 'Sleeve $1,020.00: day +$10.00 (+0.99%), since Nov 18 +2.00% vs SPY +2.00%');
  assert.doesNotMatch(first, /418/);
  assert.match(notes[notes.length - 1].message, /\$1,020\.00/);
});

test('sleeve day P&L is omitted when an account figure is not finite', async () => {
  const bad = [
    {equity: '418205.31', last_equity: 'garbage'},
    {equity: '', last_equity: '418195.31'},
    {equity: '418205.31', last_equity: ''},
    {equity: '  ', last_equity: '418195.31'},
  ];
  for(const figures of bad) {
    const broker = sleeveBroker({account: {...figures, cash: '400000'}});
    const {dirs, deps} = reportSetup({broker});
    writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
    // eslint-disable-next-line no-await-in-loop
    const res = await runReport({dirs, deps});
    assert.doesNotMatch(res.md, /day P&L/, JSON.stringify(figures));
    assert.equal(res.lines[0], 'Sleeve $1,020.00: since Nov 18 +2.00% vs SPY +2.00%', JSON.stringify(figures));
  }
});

test('phone line 1 shows the day without a baseline and fits the clip', () => {
  const sleeve = {known: true, reasons: [], cashUsd: 10, equityUsd: 1012.4};
  const dayOnly = buildDailyReport({...base, sleeve, perf: {dayPnl: 3.1, dayRet: 0.0031, spyDayRet: 0.001}});
  assert.equal(dayOnly.phoneSummary.split('\n')[0], 'Sleeve $1,012.40: day +$3.10 (+0.31%)');
  const perf = {
    dayPnl: 3.1,
    dayRet: 0.0031,
    spyDayRet: 0.001,
    baselineDate: '2026-11-23',
    sinceBaselineRet: 0.0124,
    spySinceBaselineRet: 0.008,
  };
  const both = buildDailyReport({...base, sleeve, perf});
  const [first] = both.phoneSummary.split('\n');
  assert.equal(first, 'Sleeve $1,012.40: day +$3.10 (+0.31%), since Nov 23 +1.24% vs SPY +0.80%');
  assert.ok(first.length <= 160);
});

test('baseline uses the last SPY close on or before a weekend start date', async () => {
  const broker = sleeveBroker();
  let asked = null;
  broker.getDailyBars = async (symbols, start) => {
    asked = start;
    const SPY = [
      {t: '2026-11-19T05:00:00Z', c: 598},
      {t: '2026-11-20T05:00:00Z', c: 601}, // Friday: the last close on or before Sunday the 22nd
      {t: '2026-11-23T05:00:00Z', c: 640}, // Monday: after the start date, never used
    ];
    return {SPY};
  };
  const {dirs, deps} = reportSetup({broker});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}}, {startDate: '2026-11-22'});
  await runReport({dirs, deps});
  const baseline = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.json'), 'utf8'));
  assert.deepEqual(baseline, {date: '2026-11-22', equity: 1000, spyPrice: 601});
  assert.ok(asked instanceof Date && etDate(asked) <= '2026-11-20', 'the bar window reaches back past the weekend');
});

test('baseline is the sleeve\'s start', async () => {
  const {dirs, deps} = reportSetup({broker: sleeveBroker()});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
  await runReport({dirs, deps});
  const baseline = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.json'), 'utf8'));
  assert.deepEqual(baseline, {date: '2026-11-18', equity: 1000, spyPrice: 600});
});

test('baseline falls back to the latest SPY price, marked approximate, when the start-date close is missing', async () => {
  const broker = sleeveBroker();
  broker.getDailyBars = async () => ({SPY: []});
  const {dirs, deps} = reportSetup({broker});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
  await runReport({dirs, deps});
  const baseline = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.json'), 'utf8'));
  assert.deepEqual(baseline, {date: '2026-11-18', equity: 1000, spyPrice: 612, spyPriceApprox: true});
});

test('old account baseline is replaced and kept', async () => {
  const {dirs, deps} = reportSetup({broker: sleeveBroker()});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
  const old = {date: '2026-11-10', equity: 418000, spyPrice: 590};
  fs.writeFileSync(path.join(dirs.stateDir, 'baseline.json'), JSON.stringify(old));
  await runReport({dirs, deps});
  const baseline = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.json'), 'utf8'));
  assert.equal(baseline.equity, 1000);
  assert.equal(baseline.date, '2026-11-18');
  const kept = JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.account-2026-11-10.json'), 'utf8'));
  assert.deepEqual(kept, old);
  assert.ok(readJournal(etDate(), dirs.logDir).some(e => e.event === 'baseline_replaced_for_sleeve'));
});

test('a matching sleeve baseline is left alone', async () => {
  const {dirs, deps} = reportSetup({broker: sleeveBroker()});
  writeLedger(dirs.stateDir, {MSFT: {qty: 1, avgCost: 200}});
  const mine = {date: '2026-11-18', equity: 1000, spyPrice: 599};
  fs.writeFileSync(path.join(dirs.stateDir, 'baseline.json'), JSON.stringify(mine));
  await runReport({dirs, deps});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.stateDir, 'baseline.json'), 'utf8')), mine);
});

test('unknown sleeve reported', async () => {
  const {dirs, deps} = reportSetup({broker: sleeveBroker()});
  writeLedger(dirs.stateDir, {}); // MSFT is held but has no cost-basis entry
  const res = await runReport({dirs, deps});
  const perfSection = res.md.slice(res.md.indexOf('## Performance'));
  assert.match(perfSection, /Sleeve: unknown \(.*MSFT has no cost-basis entry/);
  assert.match(perfSection, /Paper account: \$418,205\.31/);
  const alerts = res.md.slice(res.md.indexOf('## Halts and alerts'), res.md.indexOf('## Spend'));
  assert.match(alerts, /[Ss]leeve unknown.*MSFT has no cost-basis entry/);
  assert.match(res.lines[0], /unknown/);
  assert.doesNotMatch(res.lines[0], /418/);
});
