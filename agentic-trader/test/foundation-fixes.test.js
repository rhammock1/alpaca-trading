/*
 * Fixes made before the first deployment of two agents on one account. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runReport} = require('../src/report');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const h = require('./account-run-helpers');
const {Exchange, migratedState, swingOn, daysAgo, etDaysAgo} = require('./exchange');

const {hold, writePlan, TODAY} = h;
const events = (s, name) => readJournal(etDate(), s.dirs.logDir).filter(e => !name || e.event === name);
const about = (s, re) => s.notes.filter(n => re.test(n.message));

/**
 * @description An exchange where swing holds 0.5 SPY (bought at 600) and, if asked, day 2.
 * @param {Object} [o] {price, day}.
 * @returns {Exchange} exchange
 */
function holdSpy({price = 560, day = 2} = {}) {
  const ex = new Exchange({prices: {SPY: price, MSFT: 400, NVDA: 180}});
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.5, price: 600, at: daysAgo(4)});
  if(day) {
    ex.trade({tag: 'day-c1-entry-0', symbol: 'SPY', side: 'buy', qty: day, price: 590, at: daysAgo(1)});
  }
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
  const s = swingOn(ex, {...over, dayDir});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(s.dirs, entries);
  return {...s, dayDir};
}

// ---------------------------------------------------------------- I1: a report whose sync fails

test('I1: a report whose sync fails leaves the day\'s report alone, sends no summary and fails', async () => {
  const ex = holdSpy({price: 610});
  const s = monitorOn(ex);
  const files = ['json', 'md'].map(x => path.join(s.dirs.reportDir, `${TODAY}.${x}`));
  fs.writeFileSync(files[0], JSON.stringify({day: TODAY, sleeveEquityUsd: 999.79}));
  fs.writeFileSync(files[1], '# earlier report\n');
  const before = files.map(f => fs.readFileSync(f, 'utf8'));
  const ledger = path.join(s.dirs.stateDir, 'ledger.jsonl');
  const saved = fs.readFileSync(ledger);
  fs.rmSync(ledger); // the new code, before the migration
  for(const attempt of [1, 2]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runReport({...s, scheduled: true, attempt}), /could not be attributed.*migrat/s);
  }
  assert.deepEqual(files.map(f => fs.readFileSync(f, 'utf8')), before);
  assert.deepEqual(s.notes.filter(n => n.thread === 'report'), [], 'no summary');
  assert.equal(about(s, /^Daily report failed: fills could not be attributed/).length, 1, JSON.stringify(s.notes));
  assert.equal(events(s, 'report_error').length, 2);
  assert.equal(events(s, 'report').length, 0);

  fs.writeFileSync(ledger, saved);
  await runReport({...s, scheduled: true, attempt: 3});
  assert.ok(JSON.parse(fs.readFileSync(files[0], 'utf8')).sleeveEquityUsd > 0, 'a later attempt writes it');
  assert.equal(s.notes.filter(n => n.thread === 'report').length, 1);
});

test('I1: with no report of the day yet, a sync that fails writes none either', async () => {
  const ex = holdSpy({price: 610});
  const s = monitorOn(ex);
  ex.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await assert.rejects(runReport(s), /could not be attributed \(orders down\)/);
  assert.deepEqual(fs.readdirSync(s.dirs.reportDir), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), 'utf8')).date, etDaysAgo(1));
});
