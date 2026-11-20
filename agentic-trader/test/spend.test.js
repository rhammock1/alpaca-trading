const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {SpendTracker} = require('../src/spend');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spend-'));

/**
 * @description Journal stub capturing events.
 * @returns {Object} journal
 */
const makeJournal = () => ({
  events: [],
  write(event, data) {
    this.events.push({event, ...data});
  },
});

test('a missing usage file means nothing spent yet', () => {
  const s = new SpendTracker({monthlyCapUsd: 50, dir: tmp()});
  assert.equal(s.canSpend(1).allowed, true);
});

test('a corrupt usage file counts as cap reached (fail closed) and is journaled', () => {
  const dir = tmp();
  const journal = makeJournal();
  const s = new SpendTracker({monthlyCapUsd: 50, dir, journal});
  fs.writeFileSync(s.file(), '{not json');
  const r = s.canSpend(0.01);
  assert.equal(r.allowed, false);
  assert.match(r.reason, /unreadable/);
  assert.ok(journal.events.some(e => e.event === 'spend_file_unreadable'));
});

test('a usage file with a non-numeric total also fails closed', () => {
  const dir = tmp();
  const s = new SpendTracker({monthlyCapUsd: 50, dir, journal: makeJournal()});
  fs.writeFileSync(s.file(), JSON.stringify({month: 'x', totalUsd: 'lots', calls: 1}));
  assert.equal(s.canSpend(0.01).allowed, false);
});

test('record() does not overwrite a corrupt usage file (it stays blocked)', () => {
  const dir = tmp();
  const s = new SpendTracker({monthlyCapUsd: 50, dir, journal: makeJournal()});
  fs.writeFileSync(s.file(), '{not json');
  s.record({input_tokens: 10, output_tokens: 10}, ['claude-opus-5-5']);
  assert.equal(fs.readFileSync(s.file(), 'utf8'), '{not json');
  assert.equal(s.canSpend(0.01).allowed, false);
});

test('without a journal, a corrupt usage file is logged to stderr', () => {
  const dir = tmp();
  const s = new SpendTracker({monthlyCapUsd: 50, dir});
  fs.writeFileSync(s.file(), '{not json');
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    assert.equal(s.canSpend(0.01).allowed, false);
  } finally {
    console.error = orig;
  }
  assert.ok(logged.some(l => /unreadable/.test(l)));
});
