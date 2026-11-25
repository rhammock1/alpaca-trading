const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {sendNotification, notifyOnce, alertDaily, resetFlagSupport, titleFor, MAX_MESSAGE} = require('../src/notify');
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
  const script = '#!/bin/sh\n[ "$1" = --help ] && { echo \'--priority\'; exit 0; }\nfor a; do m="$a"; done\n'
    + `printf '%s' "$m" > '${out}'\n`;
  fs.writeFileSync(bin, script, {mode: 0o755});
  return {bin, out};
}

/**
 * @description Fake notify CLI that appends one line of argv per send to args.txt (not for --help). Its --help lists
 *   --priority unless oldVersion; `failMode` makes sends fail: 'error' exits 1 on the first send only, 'hang' sleeps.
 * @param {string} dir Directory.
 * @param {Object} [opts] {oldVersion, failMode, timeoutHelp}.
 * @returns {{bin: string, calls: Function}} bin path and a reader returning the recorded argv lines
 */
function argvCli(dir, {oldVersion = false, failMode = ''} = {}) {
  const bin = path.join(dir, 'notify');
  const log = path.join(dir, 'args.txt');
  const flag = path.join(dir, 'failed-once');
  const help = oldVersion ? 'echo old' : 'echo "[--priority high|normal]"';
  const fail = failMode === 'error' ? `[ -e '${flag}' ] || { : > '${flag}'; exit 1; }\n` : '';
  const script = `#!/bin/sh\n[ "$1" = --help ] && { ${help}; exit 0; }\n${fail}printf '%s\\n' "$*" >> '${log}'\n`;
  fs.writeFileSync(bin, script, {mode: 0o755});
  return {bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])};
}

test('loss alert passes --priority high --thread loss', () => {
  resetFlagSupport();
  const {bin, calls} = argvCli(tmp());
  const res = sendNotification('Loss: ABC', {title: 'Trader loss', paths: [bin], priority: 'high', thread: 'loss'});
  assert.equal(res.sent, true);
  assert.deepEqual(calls(), ['--title Trader loss --priority high --thread loss -- Loss: ABC']);
});

test('review summary passes --thread review, normal priority', () => {
  resetFlagSupport();
  const {bin, calls} = argvCli(tmp());
  sendNotification('Weekly review: ok', {title: 'Trader review', paths: [bin], thread: 'review'});
  assert.deepEqual(calls(), ['--title Trader review --priority normal --thread review -- Weekly review: ok']);
});

test('old notify without flags: detected once via --help, sent without flags', () => {
  resetFlagSupport();
  const dir = tmp();
  const {bin, calls} = argvCli(dir, {oldVersion: true});
  const logDir = tmp();
  const journal = new Journal({cycleId: 't', dir: logDir, echo: false});
  const ctx = {
    stateDir: tmp(),
    journal,
    isDry: false,
    today: '2026-11-20',
    // A probe that times out (a loaded machine) keeps the flags, as it should: here it must not.
    notify: (m, o) => sendNotification(m, {...o, paths: [bin], probeTimeoutMs: 60000}),
  };
  alertDaily(ctx, 'k1', 'first', {thread: 'halt', priority: 'high'});
  alertDaily(ctx, 'k2', 'second', {thread: 'halt', priority: 'high'});
  assert.deepEqual(calls(), ['--title Trader alert -- first', '--title Trader alert -- second']);
  const flagged = readJournal(etDate(), logDir).filter(e => e.event === 'notify_flags_unsupported');
  assert.equal(flagged.length, 1, 'journaled exactly once per process');
  resetFlagSupport();
});

test('a transient non-flag failure is not retried and keeps the flags for the next call', () => {
  resetFlagSupport();
  const {bin, calls} = argvCli(tmp(), {failMode: 'error'});
  const opts = {paths: [bin], priority: 'high', thread: 'loss'};
  const first = sendNotification('one', opts);
  assert.equal(first.sent, false);
  assert.equal(first.flagsUnsupported, undefined);
  assert.deepEqual(calls(), [], 'no plain retry');
  assert.equal(sendNotification('two', opts).sent, true);
  assert.deepEqual(calls(), ['--title Agentic trader --priority high --thread loss -- two']);
});

test('a timed-out send is not retried', () => {
  resetFlagSupport();
  const dir = tmp();
  const log = path.join(dir, 'sends.txt');
  const bin = path.join(dir, 'notify');
  fs.writeFileSync(
    bin, 
    `#!/bin/sh\n[ "$1" = --help ] && { echo '--priority'; exit 0; }\necho x >> '${log}'\nexec sleep 60\n`,
    {mode: 0o755},
  );
  // Only this test waits for a timeout, longer until the script has started; the others allow the 60 s default.
  for(let timeoutMs = 500; !fs.existsSync(log) && timeoutMs < 60000; timeoutMs *= 2) {
    const res = sendNotification('slow', {paths: [bin], priority: 'high', thread: 'halt', timeoutMs});
    assert.deepEqual([res.sent, res.timedOut], [false, true]);
  }
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, 'sent exactly once');
});

test('message is redacted before flags/clip', () => {
  resetFlagSupport();
  const secret = 'FLAGSECRET-straddle-0003';
  registerSecret(secret);
  const {bin, calls} = argvCli(tmp());
  sendNotification(`${'z'.repeat(MAX_MESSAGE - 5)}${secret}`, {paths: [bin], priority: 'high', thread: 'ops'});
  const [line] = calls();
  assert.ok(line.startsWith('--title Agentic trader --priority high --thread ops -- '));
  assert.ok(!line.includes(secret.slice(0, 5)));
});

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
  const {runMonitor} = require('./swing-fixture'); // eslint-disable-line global-require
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
  const {runWeeklyReview} = require('./swing-fixture'); // eslint-disable-line global-require
  const secret = 'REVSECRET-0000000000005';
  registerSecret(secret);
  const {dirs, deps, notes} = runSetup();
  deps.engine = {kind: 'broken', review: async () => ({output: null, error: `upstream said ${secret}`, meta: {}})};
  await runWeeklyReview({dryRun: false, dirs, deps});
  assert.ok(notes.length >= 1);
  assert.ok(notes.every(n => !n.message.includes(secret.slice(0, 6))), JSON.stringify(notes));
  assert.ok(notes.some(n => n.message.includes('[REDACTED]')));
});

test('titles name the agent, once', () => {
  const cases = [['Trader alert', 'Swing trader alert'], ['Trader', 'Swing trader'], ['Trader loss', 'Swing trader loss'],
    [undefined, 'Swing trader'], ['Agentic trader', 'Swing trader'], ['Swing trader', 'Swing trader'],
    ['Swing trader loss', 'Swing trader loss'], ['Traders meet', 'Swing trader Traders meet']];
  for(const [title, want] of cases) {
    assert.equal(titleFor('swing', title), want);
    assert.equal(titleFor('day', title), want.replace(/^Swing/, 'Day'));
  }
});

test('what the runs send by themselves names the swing trader in its title', async () => {
  resetFlagSupport();
  // eslint-disable-next-line global-require
  const {runMonitor, runWeeklyReview, runReport} = require('./swing-fixture');
  const {bin, calls} = argvCli(tmp());
  const over = {notify: undefined, config: {notify: {paths: [bin]}, llm: {}}};
  const broken = () => {
    const s = runSetup(over);
    s.deps.broker.getAccount = async () => {
      throw new Error('down');
    };
    return s;
  };
  await runMonitor(broken());
  await runWeeklyReview(broken());
  await assert.rejects(runReport(broken()));
  assert.ok(calls().length >= 3, calls().join('\n'));
  assert.ok(calls().every(l => l.startsWith('--title Swing trader')), calls().join('\n'));
  resetFlagSupport();
});
