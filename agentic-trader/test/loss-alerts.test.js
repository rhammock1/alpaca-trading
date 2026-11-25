/* The day agent's grouped loss alerts. Temp directories, mocked clock, no phone. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {LOSS_FILE, createLossAlerts, groupText, readLosses} = require('../src/loss-alerts');
const {acquireLock} = require('../src/lock');
const {NO_NOTIFY} = require('../src/notify');

const MINUTE = 60e3;
const START = Date.parse('2026-11-23T15:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'loss-alerts-'));
const loss = (symbol, pnlUsd, o = {}) => ({symbol, pnlUsd, kind: 'stop', isRestated: false, ...o});

/**
 * @description A grouping on a mocked clock.
 * @param {Object} t Test context.
 * @param {Object} [o] {dir, answer (what send returns or throws)}.
 * @returns {Object} {dir, sent, events, alerts, at}
 */
function setup(t, {dir = tmp(), answer = () => ({sent: true})} = {}) {
  const sent = [];
  const events = [];
  const journal = {write: (event, data) => events.push({event, ...data})};
  const send = (message, opts) => {
    sent.push({message, ...opts});
    return answer();
  };
  const at = minutes => t.mock.timers.setTime(START + (minutes * MINUTE));
  return {dir, sent, events, alerts: createLossAlerts({stateDir: dir, journal, send}), at};
}

test('the first loss goes out at once; those of the next 30 minutes together, each once', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const s = setup(t);
  s.alerts.flush();
  assert.deepEqual([s.sent, fs.readdirSync(s.dir)], [[], []], 'nothing to say');
  s.alerts.record('loss:1', loss('SPY', -1.2));
  s.alerts.flush();
  assert.deepEqual(s.sent[0], {message: 'Loss: SPY −$1.20', title: 'Trader loss', thread: 'loss', priority: 'high'});
  s.at(5);
  s.alerts.record('loss:2', loss('QQQ', -0.4));
  s.alerts.record('loss:3', loss('QQQ', -0.1));
  s.alerts.flush();
  s.at(29.9);
  s.alerts.record('loss:4', loss('XOM', -2));
  s.alerts.flush();
  assert.equal(s.sent.length, 1);
  s.at(30);
  s.alerts.flush();
  assert.equal(s.sent[1].message, 'Losses: QQQ −$0.50 (2 sales), XOM −$2.00. Together −$2.50');
  s.at(90);
  s.alerts.flush();
  assert.equal(s.sent.length, 2);
  s.alerts.record('loss:2', loss('QQQ', -0.4)); // a replay after a crash: at least once
  s.alerts.flush();
  assert.equal(s.sent.length, 3);
});

test('a crash after the loss was recorded, or between the send and its mark, loses none', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const a = setup(t);
  a.alerts.record('loss:1', loss('SPY', -1));
  const b = setup(t, {dir: a.dir});
  b.alerts.flush();
  assert.equal(b.sent.length, 1);
  b.alerts.record('loss:2', loss('QQQ', -2));
  b.at(31);
  const file = path.join(b.dir, LOSS_FILE);
  // Killed while sending: the try is on record, the result is not.
  fs.appendFileSync(file, `\n${JSON.stringify({tried: new Date().toISOString()})}\n`);
  const c = setup(t, {dir: a.dir});
  c.at(36);
  c.alerts.flush();
  assert.equal(c.sent.length, 0, 'it may have been delivered: the distance is kept');
  c.at(62);
  c.alerts.flush();
  assert.match(c.sent[0].message, /QQQ −\$2\.00/);
  // A torn or foreign line is no reason to lose the others.
  c.alerts.record('loss:3', loss('XOM', -3));
  fs.appendFileSync(file, '\n{"loss":{"id":"x"');
  c.alerts.record('loss:4', loss('XOM', -4));
  assert.deepEqual(readLosses(c.dir).pending.map(l => l.id), ['loss:3', 'loss:4']);
});

test('what was not delivered goes with the next run; what may have been keeps its distance; muted is no try', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const dir = tmp();
  const failed = setup(t, {dir, answer: () => ({sent: false, reason: 'down'})});
  failed.alerts.record('loss:1', loss('SPY', -1));
  failed.alerts.flush();
  assert.equal(failed.events[0].event, 'notify_failed');
  const boom = () => {
    throw new Error('boom');
  };
  const thrown = setup(t, {dir, answer: boom});
  thrown.at(5);
  thrown.alerts.flush();
  const muted = setup(t, {dir, answer: () => NO_NOTIFY});
  muted.alerts.flush();
  assert.deepEqual([thrown.sent.length, muted.sent.length, muted.events], [1, 1, []]);
  const slow = setup(t, {dir, answer: () => ({sent: false, timedOut: true, reason: 'late'})});
  slow.at(10);
  slow.alerts.flush();
  slow.at(15);
  slow.alerts.flush();
  assert.equal(slow.sent.length, 1);
  const ok = setup(t, {dir});
  ok.at(41);
  ok.alerts.flush();
  assert.equal(ok.sent.length, 1);
  assert.deepEqual(readLosses(dir).pending, []);
});

test('only one process sends; a log with nothing pending begins again after a day', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const s = setup(t);
  s.alerts.record('loss:1', loss('SPY', -1));
  const other = acquireLock(path.join(s.dir, 'loss-alerts.lock'), {label: 'other'});
  s.alerts.flush();
  assert.equal(s.sent.length, 0);
  other.release();
  s.alerts.flush();
  assert.equal(s.sent.length, 1);
  const file = path.join(s.dir, LOSS_FILE);
  const {size} = fs.statSync(file);
  t.mock.timers.setTime(Date.now() + (25 * 3600e3));
  s.alerts.record('loss:2', loss('QQQ', -2));
  assert.ok(fs.statSync(file).size < size);
  t.mock.timers.setTime(Date.now() + (25 * 3600e3));
  s.alerts.record('loss:3', loss('XOM', -3));
  assert.deepEqual(readLosses(s.dir).pending.map(l => l.id), ['loss:2', 'loss:3'], 'what is pending stays');
});

test('a message holds as many as fit; the rest goes with the next one', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const s = setup(t);
  for(let i = 0; i < 120; i += 1) {
    s.alerts.record(`loss:${i}`, loss(`SYM${i}`, -i - 0.01));
  }
  for(let i = 0; readLosses(s.dir).pending.length && i < 10; i += 1) {
    s.at(i * 31);
    s.alerts.flush();
  }
  assert.ok(s.sent.length > 1 && s.sent.every(x => x.message.length <= 960));
  const all = s.sent.map(x => x.message).join(' ');
  for(let i = 0; i < 120; i += 1) {
    assert.ok(all.includes(`SYM${i} −$${i}.01`), `SYM${i}`);
  }
  assert.equal(groupText([{id: '1', ...loss('SPY', -2, {isRestated: true})}]).message, 'Loss: SPY (restated) −$2.00');
});

test('a group of less than a dollar is sent at normal priority, one of a dollar or more at high', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: START});
  const cases = [
    [[['SPY', -0.4], ['QQQ', -0.59]], 'normal'],
    [[['SPY', -0.4], ['QQQ', -0.6]], 'high'],
    [[['SPY', -0.999]], 'high'],
    [[['SPY', -0.2], ['QQQ', -3, {isRestated: true}]], 'high'],
    [[['SPY', -0.2], ['QQQ', 0.9, {isRestated: true}]], 'high'],
    [[['SPY', -0.01]], 'normal'],
  ];
  cases.forEach(([losses, priority], i) => {
    const s = setup(t);
    losses.forEach(([symbol, usd, o], n) => s.alerts.record(`loss:${n}`, loss(symbol, usd, o)));
    s.alerts.flush();
    assert.deepEqual(s.sent.map(n => n.priority), [priority], `${i}`);
  });
});
