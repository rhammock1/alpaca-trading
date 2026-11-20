const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {sendNotification, notifyOnce, MAX_MESSAGE} = require('../src/notify');
const {registerSecret, redact, redactClip, Journal, readJournal} = require('../src/journal');
const {loadDataSourceConfig} = require('../src/credentials');
const {etDate} = require('../src/time');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));

/**
 * @description Writes a fake notify CLI that records its message argument into a file. No network, no phone.
 * @param {string} dir Directory for the script and its output.
 * @returns {{bin: string, out: string}} paths
 */
function fakeCli(dir) {
  const bin = path.join(dir, 'notify');
  const out = path.join(dir, 'out.txt');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$4" > '${out}'\n`, {mode: 0o755});
  return {bin, out};
}

test('sendNotification redacts the whole message before the length limit', () => {
  const secret = 'NOTIFYSECRET-straddle-0001';
  registerSecret(secret);
  const dir = tmp();
  const {bin, out} = fakeCli(dir);
  const message = `${'x'.repeat(MAX_MESSAGE - 6)}${secret} tail`;
  const res = sendNotification(message, {paths: [bin]});
  assert.equal(res.sent, true);
  const sent = fs.readFileSync(out, 'utf8');
  assert.ok(sent.length <= MAX_MESSAGE);
  assert.ok(!sent.includes(secret.slice(0, 6)), 'no fragment of the secret is sent');
});

test('redactClip redacts before slicing: a secret straddling the 150-character cut does not leak', () => {
  const secret = 'CLIPSECRET-straddle-000002';
  registerSecret(secret);
  const text = `${'y'.repeat(140)}${secret} more`;
  const naive = redact(text.slice(0, 150));
  assert.ok(naive.includes(secret.slice(0, 10)), 'slice-then-redact leaks (sanity check)');
  const clipped = redactClip(text, 150);
  assert.equal(clipped.length, 150);
  assert.ok(!clipped.includes(secret.slice(0, 6)));
});

test('loadDataSourceConfig registers SEC_USER_AGENT as a secret', () => {
  const ua = 'Unit Tester unit-tester-ua@example.com';
  const cfg = loadDataSourceConfig({dotenvPath: path.join(tmp(), 'missing.env'), env: {SEC_USER_AGENT: ua}});
  assert.equal(cfg.secUserAgent, ua);
  assert.equal(redact(`agent ${ua} here`), 'agent [REDACTED] here');
});

test('notifyOnce sends once per key per day; dry runs journal instead', () => {
  const stateDir = tmp();
  const logDir = tmp();
  const journal = new Journal({cycleId: 't', dir: logDir, echo: false});
  const sent = [];
  const notify = (m, o) => sent.push({m, ...o});
  const ctx = {stateDir, journal, isDry: false, notify};
  notifyOnce(ctx, `alerts-${etDate()}.json`, 'k1', 'first', 'T');
  notifyOnce(ctx, `alerts-${etDate()}.json`, 'k1', 'again', 'T');
  notifyOnce(ctx, `alerts-${etDate()}.json`, 'k2', 'other', 'T');
  assert.deepEqual(sent.map(s => s.m), ['first', 'other']);
  notifyOnce({...ctx, isDry: true}, `alerts-${etDate()}.json`, 'k3', 'dry', 'T');
  assert.equal(sent.length, 2);
  assert.ok(readJournal(etDate(), logDir).some(e => e.event === 'alert_dry_run' && e.key === 'k3'));
});

test('notifyOnce redacts the message it sends', () => {
  const secret = 'ONCESECRET-0000000003';
  registerSecret(secret);
  const sent = [];
  const ctx = {
    stateDir: tmp(),
    journal: new Journal({cycleId: 't', dir: tmp(), echo: false}),
    isDry: false,
    notify: m => sent.push(m),
  };
  notifyOnce(ctx, 'alerts-x.json', 'k', `boom ${secret}`, 'T');
  assert.deepEqual(sent, ['boom [REDACTED]']);
});

/**
 * @description Monitor/review test dependencies: temp dirs, fixture broker, injected notify. No network or Keychain.
 * @param {Object} [over] Dependency overrides.
 * @returns {{dirs: Object, deps: Object, notes: Object[]}} setup
 */
function runSetup(over = {}) {
  /* eslint-disable global-require */
  const {FixtureBroker} = require('../src/fixture-broker');
  const {StubDecisionEngine} = require('../decision-engine');
  const {makeLimits} = require('./helpers');
  /* eslint-enable global-require */
  const notes = [];
  const deps = {
    broker: new FixtureBroker(),
    engine: new StubDecisionEngine(),
    anthropicKey: 'sk-test-not-a-real-key',
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'x'},
    sources: {domains: ['sec.gov'], sha256: 'y'},
    config: {notify: {paths: []}},
    notify: (message, opts) => notes.push({message, ...opts}),
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    ...over,
  };
  return {dirs: {stateDir: tmp(), logDir: tmp(), reportDir: tmp()}, deps, notes};
}

test('monitor_error: a secret straddling the 150-character cut leaks into neither phone nor journal', async () => {
  const {runMonitor} = require('../src/monitor'); // eslint-disable-line global-require
  const secret = 'MONSECRET-straddle-0000004';
  registerSecret(secret);
  const {dirs, deps, notes} = runSetup();
  Object.defineProperty(deps, 'config', {
    enumerable: true,
    get() {
      throw new Error(`${'z'.repeat(140)}${secret}`);
    },
  });
  const res = await runMonitor({dirs, deps});
  assert.equal(res.halted, 'error');
  const frag = secret.slice(0, 6);
  assert.ok(notes.length >= 1);
  assert.ok(notes.every(n => !n.message.includes(frag)), JSON.stringify(notes));
  const raw = fs.readFileSync(path.join(dirs.logDir, `${etDate()}.jsonl`), 'utf8');
  assert.ok(!raw.includes(frag));
});

test('review alerts are redacted', async () => {
  const {runWeeklyReview} = require('../src/review'); // eslint-disable-line global-require
  const secret = 'REVSECRET-0000000000005';
  registerSecret(secret);
  const {dirs, deps, notes} = runSetup();
  deps.engine = {kind: 'broken', review: async () => ({output: null, error: `upstream said ${secret}`, meta: {}})};
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.ok(notes.length >= 1);
  assert.ok(notes.every(n => !n.message.includes(secret.slice(0, 6))), JSON.stringify(notes));
  assert.ok(notes.some(n => n.message.includes('[REDACTED]')));
});
