/*
 * Durable alerts while nothing can be sent (a Wi-Fi drop): what counts as a failure, when an alert is given up, what is said when
 * the phone works again. Both agents' queue. Mocked clock, temp directories, no network or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {createAlertQueue} = require('../src/alert-queue');
const {addPending, readPending, MAX_FAILURES, PENDING_FILE} = require('../src/pending-alerts');
const {notifyOnce} = require('../src/notify');
const {HALT_EVENTS} = require('../src/report');
const {describeRecord} = require('../server/activity-text');
const {tmp} = require('./account-run-helpers');

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-11-30T15:30:00Z');
const FILE = 'alerts-2026-11-30.json';
const DOWN = {sent: false, reason: 'notify failed: network is unreachable'};
const LATE = {sent: false, timedOut: true, reason: 'notify failed: ETIMEDOUT'};

/**
 * @description An agent's alerts on a mocked clock; every run is a new queue, as a new process has.
 * @param {Object} t Test context.
 * @param {Object} [o] {answer (what a send returns)}.
 * @returns {Object} {dir, sent, events, at, queue, run, marks}
 */
function setup(t, {answer = DOWN} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const dir = tmp();
  const events = [];
  const s = {dir, sent: [], events, answer};
  const journal = {write: (event, data) => events.push({event, ...data})};
  const send = (message, opts) => {
    s.sent.push({message, ...opts});
    return s.answer;
  };
  s.queue = () => createAlertQueue(send, journal, {stateDir: dir});
  s.at = ms => t.mock.timers.setTime(START + ms);
  s.of = name => events.filter(e => e.event === name);
  s.marks = () => {
    const file = path.join(dir, FILE);
    return fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
  };
  s.run = ({raise = [], isLast} = {}) => {
    const q = s.queue();
    q.drain({isLast});
    q.hold();
    const ctx = {stateDir: dir, journal, isDry: false, notify: q.notify};
    const extra = {priority: 'high', thread: 'ops'};
    raise.forEach(key => notifyOnce(ctx, FILE, key, `Trader: ${key}`, 'T', extra, true));
    q.release();
  };
  return s;
}

const pendingText = dir => fs.readFileSync(path.join(dir, PENDING_FILE), 'utf8');

test('a run every 5 minutes: a failure counts once in 30 minutes, every run tries, and 12 counted failures end it', (t) => {
  const s = setup(t);
  assert.equal(MAX_FAILURES, 12);
  s.run({raise: ['k']});
  let minutes = 0;
  let counted = '';
  while(readPending(s.dir).length && minutes < 24 * 60) {
    counted = pendingText(s.dir);
    minutes += 5;
    s.at(minutes * MINUTE);
    s.run();
  }
  assert.equal(minutes, 11 * 30, 'the 12th one that counts');
  assert.equal(s.sent.length, 1 + (minutes / 5));
  assert.equal(counted.split('\n').filter(l => /"failed"/.test(l)).length, 11, 'the file grows by what counts only');
  assert.deepEqual(s.of('alert_given_up').map(e => [e.id, e.failures, e.message]), [[`${FILE}:k`, 12, 'Trader: k']]);
  assert.match(s.of('alert_given_up')[0].reason, /12 failed sends.*Trader: k/);
  assert.deepEqual(s.marks(), [], 'nobody has seen it: it is not marked');
});

test('a lasting condition raises an alert that was given up again: the next 6 hours, and said once when a send gets through', (t) => {
  const s = setup(t);
  for(let m = 0; m <= 12 * 60; m += 5) {
    s.at(m * MINUTE);
    s.run({raise: ['k']});
  }
  assert.equal(readPending(s.dir).length, 1);
  assert.equal(s.of('alert_given_up').length, 2, 'bounded');
  s.answer = {sent: true};
  s.sent.length = 0;
  for(let m = (12 * 60) + 5; m <= 14 * 60; m += 5) {
    s.at(m * MINUTE);
    s.run({raise: ['k']});
  }
  assert.deepEqual(s.sent.map(n => n.message), ['Trader: k']);
  assert.deepEqual([s.marks(), readPending(s.dir)], [['k'], []]);
});

test('a Wi-Fi drop of an hour or a night loses nothing', (t) => {
  for(const hours of [1, 5]) {
    t.mock.timers.reset();
    const s = setup(t);
    for(let m = 0; m < hours * 60; m += 5) {
      s.at(m * MINUTE);
      s.run({raise: m === 0 ? ['first'] : []});
    }
    s.answer = {sent: true};
    s.sent.length = 0;
    s.at((hours * HOUR) + (12 * HOUR));
    s.run();
    assert.equal(s.sent.length, 1);
    assert.deepEqual([s.sent[0].message, s.marks(), s.of('alert_given_up')], ['Trader: first', ['first'], []]);
  }
});

test('too old: given up after 3 days, journaled, unmarked; a new one of the same id is kept and sent', (t) => {
  const s = setup(t);
  s.run({raise: ['k']});
  s.at((3 * 24 * HOUR) + MINUTE);
  s.answer = {sent: true};
  s.run();
  assert.equal(s.sent.length, 1, 'it is not sent any more');
  assert.deepEqual(s.of('alert_given_up').map(e => [e.id, /3 days/.test(e.reason)]), [[`${FILE}:k`, true]]);
  assert.deepEqual(s.marks(), []);
  s.run();
  assert.equal(s.of('alert_given_up').length, 1, 'said once');
  s.answer = DOWN;
  s.run({raise: ['k']});
  assert.equal(readPending(s.dir).length, 1);
});

test('every way out is journaled: also by a queue that is never drained, before its file is cleared, and when its run crashed first', (t) => {
  const s = setup(t);
  addPending(s.dir, {id: 'old', message: 'Trader: old', mark: {file: FILE, key: 'old'}});
  addPending(s.dir, {id: 'worn', message: 'Trader: worn', mark: {file: FILE, key: 'worn'}});
  const line = i => `\n${JSON.stringify({failed: 'worn', at: new Date(START + (i * HOUR)).toISOString()})}\n`;
  fs.appendFileSync(path.join(s.dir, PENDING_FILE), Array.from({length: 12}, (_, i) => line(i)).join(''));
  s.at(4 * 24 * HOUR);
  const old = new Date(START);
  fs.utimesSync(path.join(s.dir, PENDING_FILE), old, old);
  const q = s.queue();
  q.hold();
  q.release();
  assert.deepEqual(s.of('alert_given_up').map(e => e.id).sort(), ['old', 'worn']);
  assert.deepEqual(s.marks(), []);
  // Raised again without a drain before it.
  const s2dir = tmp();
  addPending(s2dir, {id: 'x', message: 'first', at: new Date(START).toISOString()});
  const given = [];
  const q2 = createAlertQueue(() => DOWN, {write: (event, d) => given.push({event, ...d})}, {stateDir: s2dir});
  q2.notify('second', {}, {id: 'x', durable: true});
  assert.deepEqual(readPending(s2dir).map(p => p.message), ['second']);
  assert.deepEqual(given.filter(e => e.event === 'alert_given_up').map(e => e.message), ['first']);
});

test('sends that timed out may have arrived: after three, one in half an hour; the report tries whatever it was', (t) => {
  const s = setup(t, {answer: LATE});
  const sentAt = [];
  for(let m = 0; m <= 120; m += 5) {
    s.at(m * MINUTE);
    const before = s.sent.length;
    s.run({raise: ['k']});
    sentAt.push(...s.sent.length > before ? [m] : []);
  }
  assert.deepEqual(sentAt, [0, 5, 10, 40, 70, 100], 'the first retries are prompt');
  s.answer = {sent: true};
  s.run({isLast: true});
  assert.deepEqual([s.sent.length, s.marks()], [7, ['k']]);
});

test('a phone that never answers in time: 12 counted failures, about 13 sends in six hours, and it ends', (t) => {
  const s = setup(t, {answer: LATE});
  s.run({raise: ['k']});
  for(let m = 5; m <= 12 * 60; m += 5) {
    s.at(m * MINUTE);
    s.run();
  }
  assert.ok(s.sent.length <= 15, `${s.sent.length}`);
  assert.deepEqual([s.of('alert_given_up').length, s.marks(), readPending(s.dir)], [1, [], []]);
});

test('swing runs every 30 minutes, give or take some seconds: its every run tries', (t) => {
  const s = setup(t, {answer: LATE});
  for(let i = 0; i < 6; i += 1) {
    s.at(i * ((30 * MINUTE) - 20e3));
    s.run({raise: ['k']});
  }
  assert.equal(s.sent.length, 6);
});

test('lines of an earlier version, without a time, count one each', () => {
  const dir = tmp();
  addPending(dir, {id: 'a', message: 'a'});
  fs.appendFileSync(path.join(dir, PENDING_FILE), `\n${JSON.stringify({failed: 'a'})}\n\n${JSON.stringify({cut: 'a'})}\n`);
  assert.equal(readPending(dir).length, 1);
  fs.appendFileSync(path.join(dir, PENDING_FILE), `\n${JSON.stringify({cut: 'a'})}\n`.repeat(9));
  assert.equal(readPending(dir).length, 1);
  fs.appendFileSync(path.join(dir, PENDING_FILE), `\n${JSON.stringify({cut: 'a'})}\n`);
  assert.equal(readPending(dir).length, 0);
});

test('when the phone works again: one message for all that is pending, each thing said once, each marked', (t) => {
  const s = setup(t);
  s.run({raise: ['one', 'two']});
  s.at(5 * MINUTE);
  s.run({raise: ['one', 'two', 'three']});
  addPending(s.dir, {id: 'again', message: 'Trader: three', opts: {title: 'T'}});
  fs.writeFileSync(path.join(s.dir, PENDING_FILE), pendingText(s.dir).replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  s.answer = {sent: true};
  s.sent.length = 0;
  s.at(20 * MINUTE);
  s.run({raise: ['one', 'two', 'three']});
  assert.equal(s.sent.length, 1, JSON.stringify(s.sent));
  assert.equal(s.sent[0].message, 'Trader: 3 alerts that could not be sent before. Nov 30 10:30 ET: one; Nov 30 10:30 ET: two; '
    + 'Nov 30 10:35 ET: three');
  assert.deepEqual([s.sent[0].priority, s.sent[0].thread, s.sent[0].title], ['high', 'ops', 'Trader alert']);
  assert.deepEqual([s.marks().sort(), readPending(s.dir)], [['one', 'three', 'two'], []]);
  s.at(25 * MINUTE);
  s.run({raise: ['one', 'two', 'three']});
  assert.equal(s.sent.length, 1);
});

test('many pending alerts: few messages, none longer than a message may be, nothing left out', (t) => {
  const s = setup(t, {answer: {sent: true}});
  for(let i = 0; i < 12; i += 1) {
    addPending(s.dir, {id: `n${i}`, message: `Trader: alert-${i}- ${'x'.repeat(600)}`, opts: {priority: i ? 'normal' : 'high'}});
  }
  s.run();
  assert.ok(s.sent.length <= 4, `${s.sent.length}`);
  s.sent.forEach(n => assert.ok(n.message.length <= 980, `${n.message.length}`));
  const all = s.sent.map(n => n.message).join(' ');
  for(let i = 0; i < 12; i += 1) {
    assert.ok(all.includes(`alert-${i}-`), `${i}`);
  }
  assert.deepEqual([s.sent[0].priority, s.sent[s.sent.length - 1].priority], ['high', undefined]);
  assert.deepEqual(readPending(s.dir), []);
});

test('one that cannot be passed to a program (a NUL) is sent without it', (t) => {
  const s = setup(t, {answer: {sent: true}});
  s.queue().notify('a\u0000b', {}, {id: 'x', durable: true});
  assert.deepEqual(s.sent.map(n => n.message), ['ab']);
});

test('--no-notify: no attempt, so nothing is counted', (t) => {
  const s = setup(t, {answer: {sent: false, reason: '--no-notify'}});
  for(let m = 0; m < 24 * 60; m += 30) {
    s.at(m * MINUTE);
    s.run({raise: ['k']});
  }
  assert.equal(readPending(s.dir).length, 1);
  assert.equal(/failed|cut/.test(pendingText(s.dir)), false);
});

test('a mark may have several keys, and they are written when it was sent', (t) => {
  const s = setup(t);
  s.queue().notify('m', {}, {id: 'x', durable: true, mark: {file: FILE, keys: ['a', 'b']}});
  assert.deepEqual(s.marks(), []);
  fs.writeFileSync(path.join(s.dir, PENDING_FILE), pendingText(s.dir).replaceAll(`"pid":${process.pid}`, '"pid":99999999'));
  s.answer = {sent: true};
  s.run();
  assert.deepEqual(s.marks().sort(), ['a', 'b']);
});

test('swing says that an alert was given up, too: its report names it; the app does, without what may be about others', () => {
  assert.ok(HALT_EVENTS.includes('alert_given_up'));
  const record = {event: 'alert_given_up', id: 'x', failures: 12, message: 'Trader: DAYX is disputed', reason: '12 failed sends: DAYX'};
  const shown = describeRecord(record, {isOurs: () => false});
  assert.equal(shown.kind, 'alert');
  assert.doesNotMatch(JSON.stringify(shown), /DAYX/);
});
