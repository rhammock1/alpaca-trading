const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {applyFill, reconcileFillsAndLedger, updateHighWaterMark, loadCooldowns, loadSleeve} = require('../src/ledger');
const {resumeBuying} = require('../src/limits-cli');
const {computeSleeve} = require('../src/sleeve');
const {makeLimits} = require('./helpers');

/**
 * @description Makes a temp state dir.
 * @returns {string}
 */
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
/**
 * @description Journal stub capturing events.
 * @returns {Object}
 */
const makeJournal = () => ({
  events: [],
  write(event, data) {
    this.events.push({event, data});
  },
});
/**
 * @description Fake agent view with a fixed ledger.
 * @param {Object[]} fills
 * @param {Object} [orders] map order_id -> client_order_id
 * @returns {Object}
 */
const makeBroker = (fills, orders = {}) => ({
  agentId: 'swing',
  ledgerFills: () => [...fills].sort((a, b) => String(a.transaction_time).localeCompare(String(b.transaction_time))),
  getOrdersSince: async () => [],
  getOrder: async (id) => {
    if(!orders[id]) {
      throw new Error('nope');
    }
    return {client_order_id: orders[id]};
  },
});
/**
 * @description 09:00 ET on 2026-11-16, the fills' day, so a run that starts the sleeve applies them.
 * @returns {Date}
 */
const FILL_DAY = () => new Date('2026-11-16T14:00:00Z');
const fill = o => ({symbol: 'NVDA', side: 'sell', qty: '1', price: '90', transaction_time: '2026-11-16T16:00:00Z', order_id: 'o1', id: 'a1', ...o});

test('weighted average cost', () => {
  let r = applyFill({}, {symbol: 'X', side: 'buy', qty: 1, price: 100});
  r = applyFill(r.book, {symbol: 'X', side: 'buy', qty: 1, price: 110});
  assert.equal(r.book.X.avgCost, 105);
  assert.equal(r.book.X.qty, 2);
});

test('realized loss on sell below cost', () => {
  const r = applyFill({X: {qty: 2, avgCost: 105}}, {symbol: 'X', side: 'sell', qty: 2, price: 95});
  assert.equal(r.realized.pnlUsd, -20);
  assert.ok(Math.abs(r.realized.pnlPct - -9.5238) < 0.01);
  assert.equal(r.book.X, undefined);
});

test('reconcile notifies once per losing fill and writes cooldown', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  const notes = [];
  const journal = makeJournal();
  const args = {
    broker: makeBroker([fill()], {o1: 'swg-abc123-stop-0'}),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: (m, o) => notes.push([m, o]),
    now: FILL_DAY,
  };
  const r1 = await reconcileFillsAndLedger(args);
  const r2 = await reconcileFillsAndLedger(args);
  assert.equal(r1.losses.length, 1);
  assert.equal(r2.newFills, 0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0][0], 'Loss: NVDA −$10.00 (−10.0%) — stop');
  assert.deepEqual(loadCooldowns(dir), {NVDA: '2026-12-17'});
  assert.ok(journal.events.some(e => e.event === 'realized_loss'));
});

test('gains are journaled but not alerted', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 80}}));
  const notes = [];
  const journal = makeJournal();
  await reconcileFillsAndLedger({
    broker: makeBroker([fill()]),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: m => notes.push(m),
    now: FILL_DAY,
  });
  assert.equal(notes.length, 0);
  assert.ok(journal.events.some(e => e.event === 'realized_pnl'));
  assert.deepEqual(loadCooldowns(dir), {});
});

test('later existing cooldown is kept', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  fs.writeFileSync(path.join(dir, 'loss-sales.json'), JSON.stringify({NVDA: '2027-06-01'}));
  await reconcileFillsAndLedger({
    broker: makeBroker([fill()]),
    journal: makeJournal(),
    stateDir: dir,
    limits: makeLimits(),
    notify: () => {},
    now: FILL_DAY,
  });
  assert.equal(loadCooldowns(dir).NVDA, '2027-06-01');
});

test('missing book entry on sell', async () => {
  const dir = tmpDir();
  const notes = [];
  const journal = makeJournal();
  const r = await reconcileFillsAndLedger({
    broker: makeBroker([fill()]),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: m => notes.push(m),
    now: FILL_DAY,
  });
  assert.equal(r.losses.length, 0);
  assert.ok(journal.events.some(e => e.event === 'cost_basis_unknown' && e.data.symbol === 'NVDA'));
  assert.deepEqual(notes, ['Trader: sold NVDA with unknown cost basis \u2014 check the dashboard for P&L']);
});

test('unknown-basis sell alerts once per fill (tied to the applied set), not on every reconcile', async () => {
  const dir = tmpDir();
  const notes = [];
  const args = {
    broker: makeBroker([fill(), fill({id: 'a2', order_id: 'o2', transaction_time: '2026-11-16T16:05:00Z'})]),
    journal: makeJournal(),
    stateDir: dir,
    limits: makeLimits(),
    notify: m => notes.push(m),
    now: FILL_DAY,
  };
  await reconcileFillsAndLedger(args);
  await reconcileFillsAndLedger(args);
  assert.equal(notes.filter(m => /unknown cost basis/.test(m)).length, 2, JSON.stringify(notes));
});

test('drawdown halt trips at threshold and is sticky', () => {
  const dir = tmpDir();
  const limits = makeLimits();
  const notes = [];
  const journal = makeJournal();
  fs.writeFileSync(path.join(dir, 'equity-hwm.json'), JSON.stringify({hwm: 1000}));
  const a = {stateDir: dir, limits, journal, notify: m => notes.push(m)};
  assert.equal(updateHighWaterMark({equity: '849', ...a}).drawdownHaltActive, true);
  assert.equal(notes.length, 1);
  assert.equal(updateHighWaterMark({equity: '900', ...a}).drawdownHaltActive, true);
  assert.equal(notes.length, 1);
  resumeBuying({stateDir: dir});
  const r = updateHighWaterMark({equity: '900', ...a});
  assert.equal(r.hwm, 900);
  assert.equal(r.drawdownHaltActive, false);
});

test('unreadable hwm alerts once per ET day and halts buys', () => {
  const dir = tmpDir();
  const notes = [];
  const journal = makeJournal();
  fs.writeFileSync(path.join(dir, 'equity-hwm.json'), '{garbage');
  const a = {stateDir: dir, limits: makeLimits(), journal, notify: m => notes.push(m)};
  assert.equal(updateHighWaterMark({equity: '1000', ...a}).drawdownHaltActive, true);
  assert.equal(updateHighWaterMark({equity: '1000', ...a}).drawdownHaltActive, true);
  assert.deepEqual(notes, ['Trader: equity high-water mark unreadable \u2014 buys halted; run resume after checking']);
  assert.equal(journal.events.filter(e => e.event === 'hwm_unreadable').length, 2);
});

test('hwm rises with equity', () => {
  const dir = tmpDir();
  const a = {stateDir: dir, limits: makeLimits(), journal: makeJournal(), notify: () => {}};
  updateHighWaterMark({equity: '1000', ...a});
  assert.equal(updateHighWaterMark({equity: '1100', ...a}).hwm, 1100);
  assert.equal(updateHighWaterMark({equity: '1050', ...a}).hwm, 1100);
});

test('non-finite equity and corrupt hwm fail closed', () => {
  const dir = tmpDir();
  const journal = makeJournal();
  const a = {stateDir: dir, limits: makeLimits(), journal, notify: () => {}};
  fs.writeFileSync(path.join(dir, 'equity-hwm.json'), JSON.stringify({hwm: 1000}));
  const r = updateHighWaterMark({equity: 'abc', ...a});
  assert.equal(r.drawdownHaltActive, false);
  assert.equal(r.drawdownPct, null);
  assert.ok(journal.events.some(e => e.event === 'hwm_unknown_equity'));
  fs.writeFileSync(path.join(dir, 'drawdown-halt.json'), '{}');
  assert.equal(updateHighWaterMark({equity: 'abc', ...a}).drawdownHaltActive, true);
  fs.rmSync(path.join(dir, 'drawdown-halt.json'));
  fs.writeFileSync(path.join(dir, 'equity-hwm.json'), '{garbage');
  assert.equal(updateHighWaterMark({equity: '1000', ...a}).drawdownHaltActive, true);
});

/**
 * @description Runs one reconcile with a 100-cost NVDA book against the given fills.
 * @param {Object[]} fills
 * @param {Object} extra - overrides (orders, notify, stateDir, journal)
 * @returns {Promise<Object>} {dir, notes, journal, result}
 */
async function run(fills, extra = {}) {
  const dir = extra.dir || tmpDir();
  if(!extra.dir) {
    fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  }
  const notes = [];
  const journal = makeJournal();
  const result = await reconcileFillsAndLedger({
    broker: makeBroker(fills, extra.orders),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: extra.notify || (m => notes.push(m)),
    now: FILL_DAY,
  });
  return {dir, notes, journal, result};
}

test('order kind parses from the end, including hyphenated cycle ids', async () => {
  for(const id of ['swg-20261119120000ab12-stop-0', 'swg-20261119120000-ab12-stop-0']) {
    // eslint-disable-next-line no-await-in-loop
    const {result} = await run([fill()], {orders: {o1: id}});
    assert.equal(result.losses[0].kind, 'stop');
  }
  const {result} = await run([fill()], {orders: {o1: 'manual-1'}});
  assert.equal(result.losses[0].kind, 'unknown');
});

test('order kind parses for day orders too, and not for other prefixes', async () => {
  const want = {
    'day-20261119120000ab12-target-0': 'target',
    'dayx-c1-stop-0': 'unknown',
    'xday-c1-stop-0': 'unknown',
    'day-stop-0': 'unknown',
  };
  for(const [id, kind] of Object.entries(want)) {
    // eslint-disable-next-line no-await-in-loop
    const {result} = await run([fill()], {orders: {o1: id}});
    assert.equal(result.losses[0].kind, kind, id);
  }
});

test('a throw mid-run (crash) does not double-apply on replay', async () => {
  const first = await run([fill()], {
    notify: () => {
      throw new Error('crash');
    },
  }).catch(e => e);
  assert.ok(first instanceof Error);
  // Nothing was persisted by the crashed run: the book is still the original, so replay applies the sell once.
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  await run([fill()], {
    dir,
    notify: () => {
      throw new Error('crash');
    },
  }).catch(() => {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'))), {NVDA: {qty: 1, avgCost: 100}});
  const r1 = await run([fill()], {dir});
  const r2 = await run([fill()], {dir});
  assert.equal(r1.result.losses.length, 1);
  assert.equal(r2.result.newFills, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json')));
  assert.deepEqual(saved.book, {});
  assert.equal(saved.applied['act:a1'], true);
});

test('invalid fills are skipped, journaled, and alerted once', async () => {
  for(const bad of [{qty: 'NaN'}, {price: ''}, {qty: '0'}, {price: '0'}]) {
    // eslint-disable-next-line no-await-in-loop
    const {dir, notes, journal, result} = await run([fill(bad)]);
    assert.equal(result.newFills, 0);
    assert.ok(journal.events.some(e => e.event === 'fill_invalid'));
    assert.equal(notes[0], 'Trader: unreadable fill for NVDA, check the dashboard');
    // eslint-disable-next-line no-await-in-loop
    const again = await run([fill(bad)], {dir});
    assert.equal(again.notes.length, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'))).book, {NVDA: {qty: 1, avgCost: 100}});
  }
});

test('corrupt loss-sales.json: loadCooldowns null, file not overwritten, alerted', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  fs.writeFileSync(path.join(dir, 'loss-sales.json'), '{garbage');
  assert.equal(loadCooldowns(dir), null);
  const {notes, journal} = await run([fill()], {dir});
  assert.equal(fs.readFileSync(path.join(dir, 'loss-sales.json'), 'utf8'), '{garbage');
  assert.ok(journal.events.some(e => e.event === 'loss_sales_unreadable'));
  assert.equal(notes.length, 2); // the loss alert and the unreadable-file alert
});

test('break-even sell with float noise is not a loss', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 3, avgCost: 100.1 + 0.2}}));
  const {notes, result} = await run([fill({qty: '3', price: '100.3'})], {dir});
  assert.equal(result.losses.length, 0);
  assert.equal(notes.length, 0);
});

test('cooldown from a loss during corrupt loss-sales is kept pending and merged after repair', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({NVDA: {qty: 1, avgCost: 100}}));
  fs.writeFileSync(path.join(dir, 'loss-sales.json'), '{garbage');
  await run([fill()], {dir});
  const pending = JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'))).pendingCooldowns;
  assert.deepEqual(pending, {NVDA: '2026-12-17'});
  fs.writeFileSync(path.join(dir, 'loss-sales.json'), '{}');
  await run([], {dir});
  assert.deepEqual(loadCooldowns(dir), {NVDA: '2026-12-17'});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'))).pendingCooldowns, {});
});

test('corrupt or half-new cost-basis.json throws instead of becoming an empty book', async () => {
  for(const text of ['null', '[]', '5', '{"book": {}}', '{"applied": {}}', '{garbage']) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'cost-basis.json'), text);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(run([fill()], {dir}), text);
  }
});

/**
 * @description Reads the saved cost-basis.json.
 * @param {string} dir
 * @returns {Object}
 */
const saved = dir => JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'), 'utf8'));
/**
 * @description Runs one paper reconcile against an existing state dir.
 * @param {string} dir
 * @param {Object[]} fills
 * @param {Function} [now] - defaults to 09:00 ET on 2026-11-16, the fills' day, so a new sleeve counts them
 * @param {Object} [journal]
 * @returns {Promise<Object>}
 */
const paperRun = (dir, fills, now = FILL_DAY, journal = makeJournal()) => reconcileFillsAndLedger({
  broker: makeBroker(fills),
  journal,
  stateDir: dir,
  limits: makeLimits(),
  notify: () => {},
  now,
});
const buyFill = o => fill({side: 'buy', price: '100', id: 'b1', order_id: 'ob1', transaction_time: '2026-11-16T15:00:00Z', ...o});

test('fresh state starts the sleeve on first paper run only', async () => {
  const dir = tmpDir();
  // Dry runs never call reconcile (monitor/review skip it), so before any paper run nothing exists.
  assert.equal(loadSleeve(dir), null);
  assert.equal(fs.existsSync(path.join(dir, 'cost-basis.json')), false);
  // 03:00Z on Nov 21 is still Nov 20 in New York.
  await paperRun(dir, [], () => new Date('2026-11-21T03:00:00Z'));
  const expected = {startDate: '2026-11-20', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false};
  assert.deepEqual(saved(dir).sleeve, expected);
  // A later run keeps the original start date.
  await paperRun(dir, [], () => new Date('2026-11-25T15:00:00Z'));
  assert.equal(saved(dir).sleeve.startDate, '2026-11-20');
  assert.deepEqual(loadSleeve(dir), {sleeve: saved(dir).sleeve, book: {}});
});

test('realized P&L accumulates', async () => {
  const dir = tmpDir();
  await paperRun(dir, [buyFill(), fill()]);
  const s = saved(dir);
  assert.equal(s.sleeve.realizedPnlUsd, -10);
  assert.equal(s.sleeve.realizedUnknown, false);
  assert.deepEqual(s.book, {});
  await paperRun(dir, [buyFill({id: 'b2', price: '50'}), fill({id: 's2', price: '50.333'})]);
  assert.equal(saved(dir).sleeve.realizedPnlUsd, -9.67);
});

test('replay does not double-count realized P&L', async () => {
  const dir = tmpDir();
  const fills = [buyFill(), fill()];
  await paperRun(dir, fills);
  await paperRun(dir, fills);
  assert.equal(saved(dir).sleeve.realizedPnlUsd, -10);
  // A crash before the single state write persists nothing, so the replay counts the sell exactly once.
  const dir2 = tmpDir();
  await paperRun(dir2, [buyFill()]);
  await reconcileFillsAndLedger({
    broker: makeBroker([buyFill(), fill()]),
    journal: makeJournal(),
    stateDir: dir2,
    limits: makeLimits(),
    notify: () => {
      throw new Error('crash');
    },
  }).catch(() => {});
  assert.equal(saved(dir2).sleeve.realizedPnlUsd, 0);
  await paperRun(dir2, [buyFill(), fill()]);
  await paperRun(dir2, [buyFill(), fill()]);
  assert.equal(saved(dir2).sleeve.realizedPnlUsd, -10);
});

test('unknown cost basis marks sleeve unknown', async () => {
  const dir = tmpDir();
  await paperRun(dir, [fill()]);
  assert.equal(saved(dir).sleeve.realizedUnknown, true);
  assert.equal(saved(dir).sleeve.realizedPnlUsd, 0);
  // Sticky: later clean fills do not clear it.
  await paperRun(dir, [buyFill({id: 'b9'})]);
  assert.equal(saved(dir).sleeve.realizedUnknown, true);
});

test('legacy file without sleeve migrates', async () => {
  for(const legacy of [{NVDA: {qty: 1, avgCost: 100}}, {book: {NVDA: {qty: 1, avgCost: 100}}, applied: {}}]) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify(legacy));
    assert.deepEqual(loadSleeve(dir), {sleeve: null, book: {NVDA: {qty: 1, avgCost: 100}}});
    // eslint-disable-next-line no-await-in-loop
    await paperRun(dir, [fill()], () => new Date('2026-11-20T15:00:00Z'));
    const s = saved(dir);
    // The sell (2026-11-16) predates the sleeve's start (2026-11-20): marked applied, but ignored entirely.
    assert.deepEqual(s.sleeve, {startDate: '2026-11-20', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false});
    assert.deepEqual(s.book, {NVDA: {qty: 1, avgCost: 100}});
    assert.equal(s.applied['act:a1'], true);
  }
});

test('malformed sleeve in cost-basis.json throws', async () => {
  const good = {startDate: '2026-11-20', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false};
  const bad = [
    {sleeve: []},
    {sleeve: 'x'},
    {sleeve: {...good, startDate: '11/20/2026'}},
    {sleeve: {...good, startingCapitalUsd: '1000'}},
    {sleeve: {...good, realizedPnlUsd: null}},
    {sleeve: {...good, realizedUnknown: 'no'}},
    {sleeve: good},
  ];
  for(const extra of bad) {
    const dir = tmpDir();
    const body = extra.sleeve === good ? {sleeve: good} : {book: {}, applied: {}, ...extra};
    fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify(body));
    assert.throws(() => loadSleeve(dir), /corrupt/, JSON.stringify(body));
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(paperRun(dir, []), /corrupt/);
  }
});

test('fills before the start date are ignored on the run that starts the sleeve', async () => {
  const dir = tmpDir();
  const journal = makeJournal();
  const notes = [];
  const fills = [
    buyFill({transaction_time: '2026-11-18T15:00:00Z'}),
    // Pre-start sell of slightly less than was bought (a fee sliver): applying it would leave a 0.001 residue.
    fill({qty: '0.999', transaction_time: '2026-11-19T15:00:00Z'}),
    // Pre-start sell with no cost basis at all: would otherwise mark the sleeve unknown.
    fill({id: 'u1', symbol: 'AMD', order_id: 'ou1', transaction_time: '2026-11-19T15:30:00Z'}),
    // Start-day round trip: counted normally (-5).
    buyFill({id: 'b2', transaction_time: '2026-11-20T14:40:00Z'}),
    fill({id: 's2', price: '95', transaction_time: '2026-11-20T15:00:00Z'}),
  ];
  await reconcileFillsAndLedger({
    broker: makeBroker(fills),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: m => notes.push(m),
    now: () => new Date('2026-11-20T16:00:00Z'),
  });
  const s = saved(dir);
  assert.equal(s.sleeve.startDate, '2026-11-20');
  assert.equal(s.sleeve.realizedUnknown, false);
  assert.equal(s.sleeve.realizedPnlUsd, -5);
  assert.deepEqual(s.book, {});
  for(const id of ['b1', 'a1', 'u1', 'b2', 's2']) {
    assert.equal(s.applied[`act:${id}`], true, id);
  }
  const sleeve = computeSleeve({sleeve: s.sleeve, book: s.book, positions: [], openOrders: []});
  assert.equal(sleeve.known, true, JSON.stringify(sleeve.reasons));
  assert.equal(sleeve.cashUsd, 995);
  const ignored = journal.events.filter(e => e.event === 'fill_pre_sleeve_ignored').map(e => e.data);
  assert.deepEqual(ignored, [
    {symbol: 'NVDA', side: 'buy', qty: '1', time: '2026-11-18T15:00:00Z'},
    {symbol: 'NVDA', side: 'sell', qty: '0.999', time: '2026-11-19T15:00:00Z'},
    {symbol: 'AMD', side: 'sell', qty: '1', time: '2026-11-19T15:30:00Z'},
  ]);
  assert.ok(!journal.events.some(e => e.event === 'cost_basis_unknown'));
  assert.equal(journal.events.filter(e => e.event === 'realized_pnl').length, 1);
  // Only the start-day loss creates a cooldown; the pre-start fills create none and do not alert.
  assert.deepEqual(loadCooldowns(dir), {NVDA: '2026-12-21'});
  assert.equal(notes.length, 1, JSON.stringify(notes));
  // Once the sleeve exists, every newly applied fill counts, whatever its date.
  await paperRun(dir, [buyFill({id: 'b3', transaction_time: '2026-11-19T15:00:00Z'}),
    fill({id: 's3', price: '98', transaction_time: '2026-11-19T15:01:00Z'})], () => new Date('2026-11-21T16:00:00Z'));
  assert.equal(saved(dir).sleeve.realizedPnlUsd, -7);
});

test('a sell larger than the book qty marks the sleeve unknown and journals the excess', async () => {
  const dir = tmpDir();
  const journal = makeJournal();
  await paperRun(dir, [buyFill(), fill({qty: '1.5'})], undefined, journal);
  const s = saved(dir);
  assert.equal(s.sleeve.realizedUnknown, true);
  assert.equal(s.sleeve.realizedPnlUsd, -10);
  assert.deepEqual(s.book, {});
  const ev = journal.events.find(e => e.event === 'sell_exceeds_book');
  assert.equal(ev.data.symbol, 'NVDA');
  assert.equal(ev.data.excessQty, 0.5);
  // A sell within float noise of the book qty is not an excess.
  const dir2 = tmpDir();
  await paperRun(dir2, [buyFill(), fill({qty: '1.0000000001'})]);
  assert.equal(saved(dir2).sleeve.realizedUnknown, false);
});

// ---------------------------------------------------------------- the whole ledger, whatever its age

test('reconcile refuses anything but an agent view: a raw broker knows only the whole account', async () => {
  const raw = {getFillActivitiesSince: async () => [], getOrdersSince: async () => []};
  const p = {broker: raw, journal: makeJournal(), stateDir: tmpDir(), limits: makeLimits(), notify: () => {}};
  await assert.rejects(reconcileFillsAndLedger(p), /agent view/);
});

test('a fill far older than 5 days is applied, once', async () => {
  const dir = tmpDir();
  const much = () => new Date('2026-12-20T15:00:00Z');
  await paperRun(dir, [], () => new Date('2026-11-16T14:00:00Z'));
  const fills = [buyFill(), fill({price: '90'})];
  assert.equal((await paperRun(dir, fills, much)).newFills, 2);
  assert.equal((await paperRun(dir, fills, much)).newFills, 0);
  assert.equal(saved(dir).sleeve.realizedPnlUsd, -10);
  assert.deepEqual(loadCooldowns(dir), {NVDA: '2026-12-17'}, 'counted from the sale, not from today');
});

/**
 * @description A buy and a sale applied, then a second buy that belongs between them.
 * @param {Object} [o] {late: price of the late buy, notes: receives alerts}.
 * @returns {Promise<Object>} {dir, journal, fills, res}
 */
async function lateBuy({late = '110', notes = []} = {}) {
  const dir = tmpDir();
  const at = t => `2026-11-16T${t}:00Z`;
  const first = buyFill({id: 'b1', qty: '1', transaction_time: at('15:00')});
  const sale = fill({id: 's1', price: '104', transaction_time: at('16:00')});
  const other = buyFill({id: 'x1', symbol: 'SPY', price: '600', transaction_time: at('15:10')});
  await paperRun(dir, [first, sale, other]);
  assert.equal(saved(dir).sleeve.realizedPnlUsd, 4);
  const fills = [first, sale, other, buyFill({id: 'b2', qty: '1', price: late, transaction_time: at('15:30')})];
  const journal = makeJournal();
  const res = await reconcileFillsAndLedger({
    broker: makeBroker(fills),
    journal,
    stateDir: dir,
    limits: makeLimits(),
    notify: (m, o, meta) => notes.push([m, meta && meta.id]),
    now: FILL_DAY,
  });
  return {dir, journal, fills, res, at};
}

test('a late fill that belongs before applied ones: the book becomes what the ledger says, in (time, id) order', async () => {
  const {dir, journal, fills, res} = await lateBuy();
  const s = saved(dir);
  assert.equal(res.newFills, 1);
  assert.deepEqual(s.book, {NVDA: {qty: 1, avgCost: 105}, SPY: {qty: 1, avgCost: 600}});
  assert.equal(s.sleeve.realizedPnlUsd, -1);
  const restated = journal.events.filter(e => e.event === 'realized_restated').map(e => e.data);
  assert.deepEqual(restated, [{symbol: 'NVDA', orderId: 'o1', qty: '1', wasUsd: 4, pnlUsd: -1}]);
  await paperRun(dir, fills);
  assert.deepEqual(saved(dir), s, 'once');
});

test('a sale that a late fill turns into a loss is alerted and starts its cooldown; one that does not is not', async () => {
  const notes = [];
  const {dir} = await lateBuy({notes});
  assert.deepEqual(notes.map(n => n[1]), ['loss:s1:restated']);
  assert.match(notes[0][0], /^Loss: NVDA −\$1\.00/);
  assert.deepEqual(loadCooldowns(dir), {NVDA: '2026-12-17'});
  const none = [];
  const gain = await lateBuy({late: '90', notes: none});
  assert.deepEqual(none, []);
  assert.equal(saved(gain.dir).sleeve.realizedPnlUsd, 9);
  await lateBuy({late: '102', notes: none});
  assert.deepEqual(none, [], 'a smaller gain is no loss');
});

test('a book that did not agree with the ledger before is not silently replaced by a late fill', async () => {
  const {dir, fills, at} = await lateBuy();
  const file = path.join(dir, 'cost-basis.json');
  const s = saved(dir);
  fs.writeFileSync(file, JSON.stringify({...s, book: {...s.book, NVDA: {qty: 7, avgCost: 1}}}));
  await paperRun(dir, [...fills, buyFill({id: 'b3', price: '100', transaction_time: at('15:40')})]);
  assert.equal(saved(dir).book.NVDA.qty, 8);
});

test('ledger adjustments are applied like fills, once; shares written off are a loss', async () => {
  const dir = tmpDir();
  const adjustment = {type: 'adjustment', id: 'adj1', symbol: 'NVDA', side: 'sell', qty: '1', price: '0', kind: 'adjustment', transaction_time: '2026-11-16T17:00:00Z'};
  const lines = [buyFill({qty: '2'}), adjustment];
  const r = await paperRun(dir, lines);
  await paperRun(dir, lines);
  assert.deepEqual(saved(dir).book, {NVDA: {qty: 1, avgCost: 100}});
  assert.equal(saved(dir).sleeve.realizedPnlUsd, -100);
  assert.equal(saved(dir).applied['adj:adj1'], true);
  assert.deepEqual(r.losses.map(l => l.kind), ['adjustment']);
});
