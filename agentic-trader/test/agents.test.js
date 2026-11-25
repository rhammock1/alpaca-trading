const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {getAgent, agentOfClientOrderId, assertAgentMode, activeKillSwitch} = require('../src/agents');
const paths = require('../src/paths');
const {evaluate, buildClientOrderId, isGateApproved} = require('../src/risk-gate');
const {loadLimits} = require('../src/limits');
const {applyPreset, resumeBuying} = require('../src/limits-cli');
const {buildSnapshot, submitApproved} = require('../src/cycle');
const {FixtureBroker} = require('../src/fixture-broker');
const {readHalts} = require('../server/state-read');
const {orderKind} = require('../server/activity-text');
const {main} = require('../cli');
const {NOW, makeLimits, makeDayLimits, makeSnapshot, openMarket} = require('./helpers');
const {sessionFor} = require('./swing-fixture');

const AGENT_DIR = path.join(__dirname, '..');
const PRESETS_DIR = path.join(AGENT_DIR, 'limit-presets');
const STANDARD = path.join(PRESETS_DIR, 'standard.json');
const DAY_LIMITS = path.join(AGENT_DIR, 'agents', 'day', 'risk-limits.json');
const DAY_DIR = path.join(AGENT_DIR, 'agents', 'day');
const IDS = ['swing', 'day'];

/**
 * @description A fresh temp directory.
 * @returns {string} path
 */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-agents-'));

/**
 * @description A buy of SPY that both agents' limits approve.
 * @returns {Object} intent
 */
const buy = () => ({
  symbol: 'SPY',
  side: 'buy',
  qty: 0.1,
  limit_price: 600,
  kind: 'entry',
  plan_entry_id: 'p1',
  confidence: 0.9,
  rationale: 'r',
});

/**
 * @description Evaluates one approvable buy.
 * @param {Object} [opts] evaluate options.
 * @param {Object} [limits] Frozen limits.
 * @returns {Object} gate result
 */
const gate = (opts = {}, limits = opts.agent === getAgent('day') ? makeDayLimits() : makeLimits()) => {
  const snapshot = makeSnapshot(opts.agent === getAgent('day') ? {agentId: 'day', lossFillTimes: {}} : {});
  return evaluate({intents: [buy()]}, snapshot, limits, {now: NOW, cycleId: 'c1', ...opts});
};

/**
 * @description Copies the program (no state, logs, reports, config or kill switch) into a temp directory, so the default
 *   paths, which hang off the source location, can be exercised without touching real state.
 * @returns {{dir: string, node: Function, cli: Function}} agentic-trader copy, and runners for a script and the CLI
 */
function sandbox() {
  const root = fs.realpathSync(tmp());
  const dir = path.join(root, 'agentic-trader');
  fs.mkdirSync(dir);
  for(const name of ['src', 'server', 'data-sources', 'limit-presets', 'cli.js', 'decision-engine.js', 'risk-limits.json', 'sources.json']) {
    fs.cpSync(path.join(AGENT_DIR, name), path.join(dir, name), {recursive: true});
  }
  fs.chmodSync(path.join(dir, 'risk-limits.json'), 0o444);
  fs.chmodSync(path.join(dir, 'sources.json'), 0o444);
  fs.symlinkSync(fs.realpathSync(path.join(AGENT_DIR, '..', 'node_modules')), path.join(root, 'node_modules'));
  const env = {PATH: process.env.PATH, HOME: root};
  const spawn = args => spawnSync(process.execPath, args, {cwd: dir, env, encoding: 'utf8', timeout: 30000, input: ''});
  return {dir, node: script => spawn(['-e', script]), cli: (...args) => spawn([path.join(dir, 'cli.js'), ...args])};
}

// ---------------------------------------------------------------- profiles

test('swing paths unchanged', () => {
  const swing = getAgent('swing');
  assert.deepEqual({...swing}, {
    id: 'swing',
    prefix: 'swg-',
    sandboxOnly: false,
    capCountsBuysOnly: false,
    limitsPath: path.join(AGENT_DIR, 'risk-limits.json'),
    configPath: path.join(AGENT_DIR, 'config.json'),
    stateDir: path.join(AGENT_DIR, 'state'),
    logDir: path.join(AGENT_DIR, 'logs'),
    reportDir: path.join(AGENT_DIR, 'reports'),
    killSwitchPaths: [path.join(AGENT_DIR, 'KILL_SWITCH'), path.join(AGENT_DIR, 'KILL_SWITCH_swing')],
  });
  assert.equal(swing.limitsPath, paths.RISK_LIMITS_PATH);
  assert.equal(swing.configPath, paths.AGENT_CONFIG_PATH);
  assert.equal(swing.stateDir, paths.STATE_DIR);
  assert.equal(swing.logDir, paths.LOG_DIR);
  assert.equal(swing.reportDir, paths.REPORT_DIR);
  assert.equal(swing.killSwitchPaths[0], paths.KILL_SWITCH_PATH);
});

test('day profile lives in agents/day', () => {
  assert.deepEqual({...getAgent('day')}, {
    id: 'day',
    prefix: 'day-',
    sandboxOnly: true,
    capCountsBuysOnly: true,
    limitsPath: path.join(DAY_DIR, 'risk-limits.json'),
    configPath: path.join(DAY_DIR, 'config.json'),
    stateDir: path.join(DAY_DIR, 'state'),
    logDir: path.join(DAY_DIR, 'logs'),
    reportDir: path.join(DAY_DIR, 'reports'),
    killSwitchPaths: [path.join(AGENT_DIR, 'KILL_SWITCH'), path.join(AGENT_DIR, 'KILL_SWITCH_day')],
  });
});

test('profiles are frozen singletons', () => {
  for(const id of IDS) {
    const a = getAgent(id);
    assert.equal(getAgent(id), a);
    assert.ok(Object.isFrozen(a));
    assert.ok(Object.isFrozen(a.killSwitchPaths));
  }
});

test('unknown agent throws', () => {
  for(const id of ['', 'Swing', 'DAY', 'night', 'constructor', '__proto__', 'toString', undefined, null, 0, ['day'], {}, Symbol('day')]) {
    assert.throws(() => getAgent(id), /unknown agent/);
  }
});

test('agentOfClientOrderId goes by exact prefix', () => {
  assert.equal(agentOfClientOrderId('swg-c1-entry-0'), 'swing');
  assert.equal(agentOfClientOrderId('day-c1-entry-0'), 'day');
  for(const id of ['manual-1', 'SWG-c1-entry-0', 'Day-1', 'xswg-1', ' day-1', 'day_1', 'swing-1', 'dayx-1', '', null, undefined, 7, ['day-1'], {}]) {
    assert.equal(agentOfClientOrderId(id), null);
  }
});

// ---------------------------------------------------------------- order ids

test('prefix in client order id', () => {
  assert.equal(gate().approved[0].clientOrderId, 'swg-c1-entry-0');
  assert.equal(gate({agent: undefined}).approved[0].clientOrderId, 'swg-c1-entry-0');
  assert.equal(gate({agent: getAgent('swing')}).approved[0].clientOrderId, 'swg-c1-entry-0');
  const [order] = gate({agent: getAgent('day')}).approved;
  assert.equal(order.clientOrderId, 'day-c1-entry-0');
  assert.ok(isGateApproved(order));
  assert.equal(agentOfClientOrderId(order.clientOrderId), 'day');
});

test('client order ids keep their format and 48-character maximum for both agents', () => {
  for(const id of IDS) {
    const agent = getAgent(id);
    const long = gate({agent, cycleId: 'x-'.repeat(100)}).approved[0].clientOrderId;
    assert.equal(long.length, 48);
    assert.match(long, new RegExp(`^${agent.prefix}x+-entry-0$`));
    assert.equal(buildClientOrderId('c-1', 'stop', 12, agent), `${agent.prefix}c1-stop-12`);
  }
  assert.equal(buildClientOrderId('c-1', 'stop', 12), 'swg-c1-stop-12');
});

test('the gate takes its prefix only from a known profile object', () => {
  const day = getAgent('day');
  const lookalikes = [{...day}, Object.freeze({...day}), Object.create(day), new Proxy(day, {})];
  const fakes = [null, 'day', 'day-', {}, {prefix: 'swg-'}, ...lookalikes];
  for(const agent of fakes) {
    assert.throws(() => gate({agent}), /known agent profile/);
    const empty = () => evaluate({intents: []}, makeSnapshot(), makeLimits(), {now: NOW, agent});
    assert.throws(empty, /known agent profile/);
    assert.throws(() => buildClientOrderId('c1', 'entry', 0, agent), /known agent profile/);
  }
  assert.equal(gate({prefix: 'day-'}).approved[0].clientOrderId, 'swg-c1-entry-0');
});

test('kind parsed for both prefixes', () => {
  for(const id of IDS) {
    const {prefix} = getAgent(id);
    for(const kind of ['entry', 'add', 'trim', 'exit', 'stop', 'target']) {
      assert.equal(orderKind(`${prefix}c1-${kind}-0`), kind);
      assert.equal(orderKind(`${prefix}2026-c1-${kind}-12`), kind);
    }
  }
  for(const id of ['manual-1', 'abc-c1-stop-0', 'xday-c1-stop-0', 'dayx-c1-stop-0', 'DAY-c1-stop-0', null, undefined, 5]) {
    assert.equal(orderKind(id), '');
  }
});

// ---------------------------------------------------------------- kill switch

test('kill switch: shared stops both, own stops one', () => {
  const real = fs.existsSync;
  const on = (present) => {
    fs.existsSync = p => p === path.join(AGENT_DIR, present);
    try {
      return IDS.filter(id => activeKillSwitch(getAgent(id).killSwitchPaths) !== null);
    } finally {
      fs.existsSync = real;
    }
  };
  assert.deepEqual(on('KILL_SWITCH'), ['swing', 'day']);
  assert.deepEqual(on('KILL_SWITCH_swing'), ['swing']);
  assert.deepEqual(on('KILL_SWITCH_day'), ['day']);
  assert.deepEqual(on('KILL_SWITCH_other'), []);
});

test('activeKillSwitch returns the file that is on, and refuses to guess', () => {
  const dir = tmp();
  const [a, b] = ['A', 'B'].map(n => path.join(dir, n));
  assert.equal(activeKillSwitch([a, b]), null);
  assert.equal(activeKillSwitch(a), null);
  fs.writeFileSync(b, '');
  assert.equal(activeKillSwitch([a, b]), b);
  assert.equal(activeKillSwitch(b), b);
  fs.writeFileSync(a, '');
  assert.equal(activeKillSwitch([a, b]), a);
  // With nothing to check it must not report "off".
  for(const bad of [undefined, null, '', [], [a, undefined], [''], 5, {}]) {
    assert.throws(() => activeKillSwitch(bad), /kill switch paths/);
  }
});

test('snapshot and submit honor any of several kill switch files', async () => {
  const dir = tmp();
  const killSwitchPath = [path.join(dir, 'KILL_SWITCH'), path.join(dir, 'KILL_SWITCH_swing')];
  const journal = {write: () => {}};
  const opts = {symbols: ['SPY'], accountGuard: {reasons: []}, journal, stateDir: dir, logDir: dir, killSwitchPath};
  const calls = [];
  const broker = {
    submitOrder: async (a) => {
      calls.push(a);
      return {};
    },
  };
  const order = {approved: [{symbol: 'SPY'}], broker, journal, killSwitchPath, closing: openMarket()};
  const submit = () => submitApproved({...order, cycleStartedAt: Date.now()});

  const snapshot = async () => {
    const session = await sessionFor(new FixtureBroker(), {stateDir: dir, logDir: dir});
    return buildSnapshot(session, makeLimits(), opts);
  };
  assert.equal((await snapshot()).killSwitchActive, false);
  assert.equal((await submit()).length, 1);
  for(const file of killSwitchPath) {
    fs.writeFileSync(file, '');
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await snapshot()).killSwitchActive, true);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await submit()).length, 0);
    fs.rmSync(file);
  }
  assert.equal(calls.length, 1);
});

test('the app server reports whichever kill switch is on', () => {
  const dir = tmp();
  const files = [path.join(dir, 'KILL_SWITCH'), path.join(dir, 'KILL_SWITCH_swing')];
  assert.deepEqual(readHalts(null, dir, '2026-11-24', files), {killSwitch: false, halts: []});
  for(const file of files) {
    fs.writeFileSync(file, '');
    const {killSwitch, halts} = readHalts(null, dir, '2026-11-24', files);
    assert.equal(killSwitch, true);
    assert.equal(halts.length, 1);
    assert.equal(halts[0].kind, 'kill_switch');
    assert.equal(halts[0].reason, `${path.basename(file)} file present; no orders are placed`);
    assert.equal(halts[0].since, fs.statSync(file).mtime.toISOString());
    fs.rmSync(file);
  }
});

test('by default swing honors KILL_SWITCH and KILL_SWITCH_swing but not KILL_SWITCH_day', () => {
  const {dir, node} = sandbox();
  const script = `
    const {runMonitor} = require('./src/monitor');
    const {runWeeklyReview} = require('./src/review');
    const {buildSnapshot, submitApproved} = require('./src/cycle');
    const {openAccountSession} = require('./src/account-session');
    const {getAgent} = require('./src/agents');
    const {FixtureBroker} = require('./src/fixture-broker');
    const {loadLimits} = require('./src/limits');
    const {createStateRoutes} = require('./server/routes');
    const journal = {write: () => {}};
    const deps = {notify: () => ({sent: false}), config: {}, anthropicKey: null, dataSourceConfig: {}, broker: new Proxy({}, {
      get: () => () => { throw new Error('network'); },
    })};
    (async () => {
      const session = await openAccountSession({broker: new FixtureBroker(), agent: getAgent('swing'), stateDir: 'state',
        logDir: 'logs', journal, alertCtx: {stateDir: 'state', journal, isDry: true}, persist: false});
      const {limits} = loadLimits();
      const snap = await buildSnapshot(session, limits, {
        symbols: ['SPY'], accountGuard: {reasons: []}, journal});
      const clock = {is_open: true, next_close: new Date(Date.now() + 5 * 3600e3).toISOString()};
      const closing = {snapshot: {takenAt: new Date().toISOString(), clock}, limits};
      const broker = {submitOrder: async () => ({})};
      const sent = await submitApproved({approved: [{symbol: 'SPY'}], broker, journal, cycleStartedAt: Date.now(), closing});
      const fail = async () => { throw new Error('x'); };
      const alpaca = {getAccount: async () => ({}), getPositions: async () => [], getOpenOrders: async () => []};
      const api = await createStateRoutes().overview({
        stateDir: 'state', logDir: 'logs', limits: {}, config: {}, alpaca, now: () => new Date()}).catch(e => ({body: {status: {killSwitch: e.message}}}));
      const monitor = await runMonitor({dryRun: true, offline: true, deps});
      const review = await runWeeklyReview({dryRun: true, offline: true, deps});
      console.log('RESULT ' + JSON.stringify({
        snapshot: snap.killSwitchActive, submitted: sent.length, api: api.body.status.killSwitch,
        monitor: monitor.halted === 'kill switch', review: review.halted === 'kill switch'}));
    })();`;
  const go = (file) => {
    const p = file && path.join(dir, file);
    if(p) {
      fs.writeFileSync(p, '');
    }
    const r = node(script);
    if(p) {
      assert.ok(fs.existsSync(p), 'a run never removes the switch');
      fs.rmSync(p);
    }
    const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '));
    assert.ok(line, r.stderr + r.stdout);
    return JSON.parse(line.slice(7));
  };
  const on = {snapshot: true, submitted: 0, api: true, monitor: true, review: true};
  const off = {snapshot: false, submitted: 1, api: false, monitor: false, review: false};
  assert.deepEqual(go('KILL_SWITCH'), on);
  assert.deepEqual(go('KILL_SWITCH_swing'), on);
  assert.deepEqual(go('KILL_SWITCH_day'), off);
  assert.deepEqual(go(null), off);
});

// ---------------------------------------------------------------- limits

test('sandboxOnly refuses live', () => {
  const day = getAgent('day');
  const paper = makeLimits();
  assert.doesNotThrow(() => assertAgentMode(day, paper));
  const lives = [
    {...paper, mode: 'live'},
    {...paper, mode: undefined},
    {...paper, liveTrading: {enabled: true}},
    {...paper, liveTrading: {enabled: 'false'}},
    {...paper, liveTrading: {}},
    {...paper, liveTrading: null},
    {}, null, undefined,
  ];
  for(const limits of lives) {
    assert.throws(() => assertAgentMode(day, limits), /day agent is sandbox-only/);
    assert.doesNotThrow(() => assertAgentMode(getAgent('swing'), limits));
  }
  for(const agent of [undefined, null, 'day', {...day}, {...day, sandboxOnly: false}]) {
    assert.throws(() => assertAgentMode(agent, paper), /known agent profile/);
  }
  const live = Object.freeze({...paper, mode: 'live'});
  assert.throws(() => gate({agent: day}, live), /sandbox-only/);
});

test('loadLimits for an agent reads that agent\'s file, and never falls back', () => {
  const dir = tmp();
  const missing = path.join(dir, 'risk-limits.json');
  assert.throws(() => loadLimits({agent: getAgent('day'), filePath: missing}), /limits file for the day agent not found/);
  assert.throws(() => loadLimits({agent: {...getAgent('day')}}), /known agent profile/);
  fs.copyFileSync(DAY_LIMITS, missing);
  fs.chmodSync(missing, 0o444);
  assert.equal(loadLimits({agent: getAgent('day'), filePath: missing}).limits.mode, 'paper');
  for(const over of [{mode: 'live'}, {liveTrading: {enabled: true}}]) {
    fs.chmodSync(missing, 0o644);
    fs.writeFileSync(missing, JSON.stringify({...JSON.parse(fs.readFileSync(DAY_LIMITS, 'utf8')), ...over}));
    fs.chmodSync(missing, 0o444);
    assert.throws(() => loadLimits({agent: getAgent('day'), filePath: missing}), /sandbox-only/);
  }
  assert.equal(loadLimits().path, getAgent('swing').limitsPath);
  assert.equal(loadLimits({agent: getAgent('swing')}).path, getAgent('swing').limitsPath);
});

test('applyPreset refuses the day agent before anything else, and refuses a live preset for swing', async () => {
  const dir = tmp();
  const limitsPath = path.join(dir, 'risk-limits.json');
  const day = getAgent('day');
  const args = {presetName: 'aggressive', isTTY: true, confirm: async () => 'aggressive', agent: day, limitsPath};
  await assert.rejects(applyPreset(args), /the day agent has no presets/);
  assert.equal(fs.existsSync(limitsPath), false);
  fs.copyFileSync(STANDARD, limitsPath);
  fs.chmodSync(limitsPath, 0o444);
  await assert.rejects(applyPreset({...args, agent: {...day}}), /known agent profile/);
  await assert.rejects(applyPreset({...args, isTTY: false}), /no presets/);
  const swing = {...args, agent: getAgent('swing')};
  await assert.rejects(applyPreset({...swing, isTTY: false}), /interactive terminal/);
  const presetsDir = tmp();
  fs.writeFileSync(path.join(presetsDir, 'aggressive.json'), JSON.stringify({...makeLimits(), mode: 'live'}));
  await assert.rejects(applyPreset({...swing, presetsDir}), /mode must be "paper"/);
  assert.equal((await applyPreset(swing)).changed, true);
  assert.deepEqual(fs.readFileSync(limitsPath), fs.readFileSync(path.join(PRESETS_DIR, 'aggressive.json')));
  assert.equal(fs.statSync(limitsPath).mode.toString(8).slice(-3), '444');
});

test('resumeBuying touches only the state directory it is given', () => {
  const [swing, day] = [tmp(), tmp()];
  for(const [own, other] of [[swing, day], [day, swing]]) {
    for(const d of [own, other]) {
      fs.writeFileSync(path.join(d, 'drawdown-halt.json'), '{}');
      fs.writeFileSync(path.join(d, 'equity-hwm.json'), '{"hwm":1234}');
    }
    assert.deepEqual(resumeBuying({stateDir: own}), {cleared: true});
    assert.equal(fs.existsSync(path.join(own, 'drawdown-halt.json')), false);
    assert.equal(fs.readFileSync(path.join(other, 'drawdown-halt.json'), 'utf8'), '{}');
    assert.equal(fs.readFileSync(path.join(other, 'equity-hwm.json'), 'utf8'), '{"hwm":1234}');
  }
});

// ---------------------------------------------------------------- CLI

test('cli: a bad --agent throws before anything runs', async () => {
  for(const cmd of ['monitor', 'review', 'report', 'check', 'limits', 'resume']) {
    for(const id of ['night', 'Day', 'constructor', '']) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(main([cmd, '--agent', id]), /unknown agent/, `${cmd} ${id}`);
    }
    for(const rest of [['--agent'], ['--agent', '--dry-run']]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(main([cmd, ...rest]), /--agent needs/, cmd);
    }
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(main([cmd, '--agent', 'day', '--agent', 'swing']), /more than once/);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(main([cmd, '--agent=day']), /unknown flag/);
  }
  for(const cmd of ['serve', 'enforce-account', 'cycle', 'bogus']) {
    for(const id of IDS) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(main([cmd, '--agent', id]), /--agent is only for/, cmd);
    }
  }
  await assert.rejects(main(['--agent', 'day', 'monitor']), /unexpected argument/);
});

test('cli: monitor, review and report never run for day, and write nothing', () => {
  const {dir, cli} = sandbox();
  const before = fs.readdirSync(dir).sort();
  const tries = [
    ['monitor'], ['monitor', '--dry-run'], ['monitor', '--in-window'], ['monitor', '--dry-run', '--offline'],
    ['review'], ['review', '--scheduled'], ['review', '--dry-run'], ['report'], ['report', '--scheduled', '--no-notify'],
  ];
  for(const args of tries) {
    const r = cli(...args, '--agent', 'day');
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, new RegExp(`the day agent has no ${args[0]} yet`));
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test('cli: check, limits show and resume for day say the limits file is missing, and create nothing', () => {
  const {dir, cli} = sandbox();
  const before = fs.readdirSync(dir).sort();
  for(const args of [['check'], ['limits', 'show'], ['resume']]) {
    const r = cli(...args, '--agent', 'day');
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.stderr.trim(), `agentic-trader: risk limits file for the day agent not found at ${path.join(dir, 'agents', 'day', 'risk-limits.json')}`);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test('cli: resume clears only the chosen agent', () => {
  const {dir, cli} = sandbox();
  const states = {swing: path.join(dir, 'state'), day: path.join(dir, 'agents', 'day', 'state')};
  const logs = {swing: path.join(dir, 'logs'), day: path.join(dir, 'agents', 'day', 'logs')};
  fs.mkdirSync(path.join(dir, 'agents', 'day'), {recursive: true});
  fs.copyFileSync(DAY_LIMITS, path.join(dir, 'agents', 'day', 'risk-limits.json'));
  fs.chmodSync(path.join(dir, 'agents', 'day', 'risk-limits.json'), 0o444);
  const halt = id => path.join(states[id], 'drawdown-halt.json');
  const arm = () => IDS.forEach((id) => {
    fs.mkdirSync(states[id], {recursive: true});
    fs.writeFileSync(halt(id), '{}');
    fs.writeFileSync(path.join(states[id], 'equity-hwm.json'), '{"hwm":1234}');
  });
  for(const [args, own, other] of [[['--agent', 'day'], 'day', 'swing'], [['--agent', 'swing'], 'swing', 'day'], [[], 'swing', 'day']]) {
    arm();
    fs.rmSync(logs.swing, {recursive: true, force: true});
    fs.rmSync(logs.day, {recursive: true, force: true});
    const r = cli('resume', ...args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^${own}: drawdown halt cleared`, 'm'));
    assert.equal(fs.existsSync(halt(own)), false);
    assert.equal(fs.readFileSync(path.join(states[own], 'equity-hwm.json'), 'utf8'), '{"hwm":null}\n');
    assert.equal(fs.existsSync(halt(other)), true);
    assert.equal(fs.readFileSync(path.join(states[other], 'equity-hwm.json'), 'utf8'), '{"hwm":1234}');
    assert.equal(fs.existsSync(logs[own]), true);
    assert.equal(fs.existsSync(logs[other]), false);
  }
});

test('cli: resume names the agent when no halt was active', () => {
  const {cli} = sandbox();
  const r = cli('resume');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^swing: no drawdown halt was active/m);
});

test('cli: check names the agent', () => {
  const {dir, node} = sandbox();
  fs.mkdirSync(path.join(dir, 'agents', 'day'), {recursive: true});
  fs.copyFileSync(DAY_LIMITS, path.join(dir, 'agents', 'day', 'risk-limits.json'));
  fs.chmodSync(path.join(dir, 'agents', 'day', 'risk-limits.json'), 0o444);
  // Credential lookups are stubbed before cli.js loads them: no Keychain, no .env, no network.
  const script = args => `
    Object.assign(require('./src/credentials'), {loadAnthropicKeyFromKeychain: () => null, loadAlpacaPaperCredentials: () => null});
    require('./cli').main(${JSON.stringify(args)});`;
  for(const [args, id] of [[['check'], 'swing'], [['check', '--agent', 'swing'], 'swing'], [['check', '--agent', 'day'], 'day']]) {
    const r = node(script(args));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).agent, id);
  }
});

test('loading the profiles creates no directories', () => {
  const {dir, node} = sandbox();
  const r = node('const a = require("./src/agents"); a.getAgent("day"); a.getAgent("swing"); require("./src/risk-gate"); require("./cli");');
  assert.equal(r.status, 0, r.stderr);
  for(const name of ['agents', 'state', 'logs', 'reports']) {
    assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  }
});

test('gitignore covers both agents\' runtime files', () => {
  const root = path.join(AGENT_DIR, '..');
  const ignored = [
    'KILL_SWITCH', 'KILL_SWITCH_swing', 'KILL_SWITCH_day', 'config.json', 'state/x', 'logs/x', 'reports/x',
    'agents/day/config.json', 'agents/day/state/x', 'agents/day/logs/x', 'agents/day/reports/x',
  ];
  const check = f => spawnSync('git', ['check-ignore', '-q', '--no-index', `agentic-trader/${f}`], {cwd: root}).status;
  for(const f of ignored) {
    assert.equal(check(f), 0, f);
  }
  for(const f of ['agents/day/risk-limits.json', 'agents/day/config.example.json', 'src/agents.js']) {
    assert.equal(check(f), 1, f);
  }
});
