const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {applyFill, reconcileFillsAndLedger, updateHighWaterMark, loadCooldowns} = require('../src/ledger');
const {resumeBuying} = require('../src/limits-cli');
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
 * @description Fake broker returning fixed fills.
 * @param {Object[]} fills
 * @param {Object} [orders] map order_id -> client_order_id
 * @returns {Object}
 */
const makeBroker = (fills, orders = {}) => ({
  getFillActivitiesSince: async () => fills,
  getOrdersSince: async () => [],
  getOrder: async (id) => {
    if(!orders[id]) {
      throw new Error('nope');
    }
    return {client_order_id: orders[id]};
  },
});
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
  });
  assert.equal(notes.length, 0);
  assert.equal(r.losses.length, 0);
  assert.ok(journal.events.some(e => e.event === 'cost_basis_unknown' && e.data.symbol === 'NVDA'));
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
