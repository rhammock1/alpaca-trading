/*
 * The ledger commands: check, adjust, drop-held-back, release-order and migrate. Fixture broker and temp state directories only:
 * no network, Keychain, phone or real state.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {runLedger, parseLedgerArgs, ask} = require('../src/ledger-cli');
const {createAgentView} = require('../src/agent-view');
const {openAccountSession} = require('../src/account-session');
const {getAgent} = require('../src/agents');
const {BrokerError} = require('../src/broker');
const {appendDecisions, readDecisions} = require('../src/ledger-drops');
const {costBasisDiffs} = require('../src/ledger-agreement');
const {loadCooldowns, loadSleeve} = require('../src/ledger');
const {readJournal} = require('../src/journal');
const {appendLines, readLedger, summarize} = require('../src/lots');
const {acquireLock} = require('../src/lock');
const {runMonitor} = require('../src/monitor');
const {etDate} = require('../src/time');
const {makeLimits, makeDayLimits} = require('./helpers');
const {hold, writePlan} = require('./account-run-helpers');
const {Exchange, migratedState, swingOn, tmp, daysAgo, etDaysAgo} = require('./exchange');

const CLI = path.join(__dirname, '..', 'cli.js');
const TODAY = etDate();
const spy = (over = {}) => ({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 3, price: 600, at: daysAgo(4), ...over});

/**
 * @description Every file under a directory with its contents.
 * @param {string} dir Directory.
 * @returns {Object} path -> text
 */
function contents(dir) {
  const out = {};
  for(const name of fs.readdirSync(dir, {recursive: true}).sort()) {
    const file = path.join(dir, name);
    if(fs.statSync(file).isFile()) {
      out[name] = fs.readFileSync(file, 'utf8');
    }
  }
  return out;
}

/**
 * @description An exchange where swing has 3 SPY and day 2, and what the commands need on it.
 * @param {Object} [o] {ex, stateDir, dayDir, answer (what the owner types; a function of the text shown), isTTY, ...deps}.
 * @returns {Object} {ex, dirs, out, shown, notes, ledger: (args, over) => exit code}
 */
function setup({ex = null, stateDir, dayDir, answer = null, isTTY = true, agent = 'swing', ...over} = {}) {
  let exchange = ex;
  if(!exchange) {
    exchange = new Exchange({prices: {SPY: 610, MSFT: 400}});
    exchange.trade(spy());
    exchange.trade(spy({tag: 'day-c1-entry-0', qty: 2, price: 605, at: daysAgo(1)}));
  }
  const dirs = {
    stateDir: stateDir || migratedState(exchange, 'swing'),
    otherStateDir: dayDir === undefined ? migratedState(exchange, 'day') : dayDir,
    logDir: tmp(),
    reportDir: tmp(),
  };
  const out = [];
  const shown = [];
  const notes = [];
  const base = {
    broker: exchange,
    dirs,
    print: line => out.push(line),
    notify: (message, opts) => {
      notes.push({message, ...opts});
    },
    lock: {waitMs: 0},
    confirm: async (text) => {
      shown.push(text);
      const typed = typeof answer === 'function' ? answer(text) : answer;
      return typed === null ? /Type "([^"]+)"/.exec(text)[1] : typed;
    },
    ...over,
  };
  const ledger = (args, more = {}) => {
    const id = more.agent || agent;
    const loadLimits = () => ({limits: id === 'day' ? makeDayLimits() : makeLimits()});
    return runLedger({
      agent: getAgent(id),
      args,
      isTTY: more.isTTY === undefined ? isTTY : more.isTTY,
      deps: {loadLimits, ...base, ...more.deps},
    });
  };
  return {ex: exchange, dirs, out, shown, notes, ledger, text: () => out.join('\n')};
}

const adjustArgs = (over = {}) => {
  const o = {symbol: 'SPY', side: 'sell', qty: '1', price: '590', reason: 'sold by hand', ...over};
  return ['adjust', ...Object.entries(o).filter(([, v]) => v !== undefined).flatMap(([k, v]) => [`--${k}`, v])];
};
const events = (s, name) => readJournal(TODAY, s.dirs.logDir).filter(e => e.event === name);
const bookOf = s => loadSleeve(s.dirs.stateDir).book;
const agrees = dir => costBasisDiffs(dir, summarize(readLedger(dir)));
const backups = (s) => {
  const dir = path.join(s.dirs.stateDir, 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

/**
 * @description Runs fn and asserts that it rejects and changed nothing in the state, journal or on the exchange.
 * @param {Object} s Setup.
 * @param {Function} fn async.
 * @param {RegExp} why Expected message.
 */
async function refuses(s, fn, why) {
  const dirs = [s.dirs.stateDir, s.dirs.logDir, s.dirs.otherStateDir].filter(Boolean);
  const before = dirs.map(contents);
  await assert.rejects(fn(), why);
  assert.deepEqual(dirs.map(contents), before, String(why));
  assert.deepEqual([s.ex.submitted, s.ex.cancelled], [[], []]);
}

// ---------------------------------------------------------------- arguments

test('arguments: required, unknown, repeated and misplaced ones are refused before anything happens', () => {
  const bad = [
    [[], /usage: ledger/],
    [['nope'], /usage: ledger/],
    [['check', 'x'], /unexpected/],
    [['check', '--apply'], /--apply/],
    [['check', '--state-dir'], /--state-dir needs/],
    [['adjust'], /--symbol/],
    [adjustArgs({reason: undefined}), /--reason/],
    [adjustArgs({reason: ' '}), /--reason/],
    [adjustArgs({price: undefined}), /--price/],
    [[...adjustArgs(), '--qty', '2'], /more than once/],
    [[...adjustArgs(), '--key', 'x'], /--key/],
    [[...adjustArgs({'order-id': 'o'}), '--none-of-these'], /--none-of-these/],
    [['drop-held-back', '--key', 'k', '--reason', 'r', '--none-of-these'], /--none-of-these/],
    [adjustArgs({symbol: 'spy'}), /symbol/],
    [adjustArgs({side: 'short'}), /side/],
    [adjustArgs({qty: '0'}), /quantity/],
    [adjustArgs({qty: '-1'}), /quantity/],
    [adjustArgs({qty: '1e3'}), /quantity/],
    [adjustArgs({qty: '0.0000000001'}), /quantity/],
    [adjustArgs({price: '-1'}), /price/],
    [adjustArgs({price: 'x'}), /price/],
    [adjustArgs({qty: '--price'}), /--qty needs/],
    [[...adjustArgs(), '--state-dir', '/tmp/x'], /--state-dir is only for check and migrate/],
    [['drop-held-back', '--key', 'k', '--reason', 'r', '--state-dir', '/tmp/x'], /--state-dir is only for/],
    [['release-order', '--order-id', 'o', '--reason', 'r', '--state-dir', '/tmp/x'], /--state-dir is only for/],
    [['drop-held-back', '--reason', 'r'], /--key/],
    [['release-order', '--order-id', 'o'], /--reason/],
    [['settle-double', '--order-id', 'o', '--reason', 'r'], /--adjustment/],
    [['settle-double', '--order-id', 'o', '--adjustment', 'a', '--reason', 'r', '--apply'], /--apply/],
    [['settle-double', '--order-id', 'o', '--adjustment', 'a', '--reason', 'r', '--state-dir', '/tmp/x'], /--state-dir is only for/],
  ];
  for(const [args, why] of bad) {
    assert.throws(() => parseLedgerArgs(args), why, JSON.stringify(args));
  }
  assert.deepEqual(parseLedgerArgs(adjustArgs()).opts.qty, '1');
  assert.equal(parseLedgerArgs(adjustArgs({price: '0'})).opts.price, '0', 'written off');
});

test('cli: without a terminal every writing command refuses; --agent is taken; day has no migration', () => {
  // Keys that PaperBroker refuses: were a check here ever lost, no account could be reached.
  const env = {...process.env, APCA_API_KEY_ID: 'AK-refused-in-tests', APCA_API_SECRET_KEY: 'x'};
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, 'ledger', ...args], {encoding: 'utf8', timeout: 30000, input: '', env});
    return {status: r.status, text: `${r.stdout}${r.stderr}`};
  };
  for(const args of [
    adjustArgs(),
    [...adjustArgs(), '--agent', 'day'],
    ['drop-held-back', '--key', 'id x', '--reason', 'r'],
    ['release-order', '--order-id', 'x', '--reason', 'r'],
    ['settle-double', '--order-id', 'x', '--adjustment', 'a', '--reason', 'r'],
    ['migrate', '--apply'],
    ['migrate', '--apply', '--state-dir', tmp()],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 1, r.text);
    assert.match(r.text, /interactive terminal/);
  }
  assert.match(run('migrate', '--agent', 'day').text, /only swing/);
  assert.match(run('migrate', '--agent', 'both').text, /unknown agent/);
  assert.match(run('check', '--state-dir', path.join(os.tmpdir(), 'does-not-exist-1')).text, /does not exist/);
  assert.match(run('check', '--state-dir', path.join(__dirname, '..')).text, /copy/);
  assert.match(run('adjust').text, /--symbol/);
});

// ---------------------------------------------------------------- check

test('check: both agents, per symbol, exit 0 when all adds up, and not a byte written', async () => {
  const s = setup();
  const before = [s.dirs.stateDir, s.dirs.otherStateDir, s.dirs.logDir].map(contents);
  assert.equal(await s.ledger(['check'], {isTTY: false}), 0, s.text());
  assert.deepEqual([s.dirs.stateDir, s.dirs.otherStateDir, s.dirs.logDir].map(contents), before);
  assert.match(s.text(), /SPY\s+3\s+2\s+0\s+5\s+ok/);
  assert.match(s.text(), /swing: cost-basis\.json and ledger\.jsonl agree/);
  assert.match(s.text(), /day: cost-basis\.json and ledger\.jsonl agree/);
  assert.deepEqual([s.ex.submitted, s.ex.cancelled, s.notes], [[], [], []]);
});

test('check: says what is wrong, with the keys and ids the other commands take, and exits nonzero', async () => {
  const cases = {
    'held back': [(s) => {
      s.ex.fill(s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 1, limit: 600}));
      s.ex.state.orders = s.ex.state.orders.filter(o => o.client_order_id !== 'swg-c2-add-0');
    }, /held back.*key "id fill-/s],
    'lagging': [s => s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 1, at: new Date(), hidden: true})), /order .*SPY buy.*1 not in the ledger/],
    'day lagging': [s => s.ex.trade(spy({tag: 'day-c2-add-0', qty: 1, at: new Date(), hidden: true})), /day: order .*SPY buy/],
    'short': [(s) => {
      s.ex.extra.SPY = -1;
    }, /SPY\s+3\s+2\s+0\s+4\s+short/],
    'extra': [(s) => {
      s.ex.extra.MSFT = 2;
    }, /MSFT\s+0\s+0\s+0\s+2\s+extra/],
    'disagree': [(s) => {
      const file = path.join(s.dirs.stateDir, 'cost-basis.json');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...saved, book: {SPY: {qty: 4, avgCost: 600}}}));
    }, /swing: cost-basis\.json and ledger\.jsonl disagree: SPY quantity: cost-basis 4, ledger 3/],
    'P&L unknown': [(s) => {
      const file = path.join(s.dirs.stateDir, 'cost-basis.json');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const sleeve = {...saved.sleeve, realizedPnlUsd: 7, realizedUnknown: true};
      fs.writeFileSync(file, JSON.stringify({...saved, sleeve}));
    }, /swing: cost-basis\.json does not know its realized P&L \(realizedUnknown; it has 7, the ledger 0\)/],
    'not migrated': [s => fs.rmSync(path.join(s.dirs.stateDir, 'ledger.jsonl')), /swing: .*ledger migrat/],
    'damaged': [s => fs.appendFileSync(path.join(s.dirs.otherStateDir, 'ledger.jsonl'), '{}\n'), /day: .*line 2 is malformed/],
    'oversold': [s => appendLines(s.dirs.stateDir, [{...readLedger(s.dirs.stateDir)[0], fillId: 'x', side: 'sell', qty: '9', time: new Date().toISOString()}]), /SPY.*inconsistent/],
  };
  for(const [name, [change, why]] of Object.entries(cases)) {
    const s = setup();
    change(s);
    const before = [s.dirs.stateDir, s.dirs.otherStateDir].map(contents);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger(['check']), 1, name);
    assert.match(s.text(), why, name);
    assert.deepEqual([s.dirs.stateDir, s.dirs.otherStateDir].map(contents), before, name);
  }
});

test('check: a fill between the reads is looked at again, and new fills are no disagreement', async () => {
  const s = setup();
  const inner = s.ex.getPositions.bind(s.ex);
  let first = true;
  s.ex.getPositions = async () => {
    if(first) {
      first = false;
      s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 1, at: new Date()}));
    }
    return inner();
  };
  assert.equal(await s.ledger(['check']), 0, s.text());
  assert.match(s.text(), /SPY\s+4\s+2\s+0\s+6\s+ok/);
  assert.match(s.text(), /1 new fill/);
});

test('check: runs under the account lock', async () => {
  const s = setup();
  const lock = acquireLock(path.join(s.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  await assert.rejects(s.ledger(['check']), /account lock/);
  lock.release();
  let held = null;
  const inner = s.ex.getPositions.bind(s.ex);
  s.ex.getPositions = async () => {
    held = fs.existsSync(path.join(s.dirs.stateDir, 'cycle.lock'));
    return inner();
  };
  assert.equal(await s.ledger(['check']), 0);
  assert.equal(held, true);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, 'cycle.lock')), false);
});

test('check: an agent without state is left out; --state-dir reads a copy', async () => {
  const s = setup({dayDir: null});
  s.ex.state.orders = s.ex.state.orders.filter(o => !o.client_order_id.startsWith('day-'));
  s.ex.state.fills = s.ex.state.fills.filter(f => f.order_id.startsWith('a'));
  assert.equal(await s.ledger(['check']), 0, s.text());
  assert.match(s.text(), /day: no state/);
  const copy = tmp();
  fs.cpSync(s.dirs.stateDir, copy, {recursive: true});
  fs.rmSync(path.join(s.dirs.stateDir, 'ledger.jsonl'));
  assert.equal(await s.ledger(['check', '--state-dir', copy]), 0, s.text());
  assert.equal(await s.ledger(['check']), 1);
});

test('check: a state directory without books is an agent that has not started, for either agent and whichever is asked', async () => {
  const dayDir = tmp();
  fs.writeFileSync(path.join(dayDir, 'day-calendar.json'), '{}');
  const s = setup({dayDir});
  s.ex.state.orders = s.ex.state.orders.filter(o => !o.client_order_id.startsWith('day-'));
  s.ex.state.fills = s.ex.state.fills.filter(f => f.order_id.startsWith('a'));
  assert.equal(await s.ledger(['check']), 0, s.text());
  assert.match(s.text(), /day: not started/);
  assert.match(s.text(), /all adds up/);
  const dirs = {...s.dirs, stateDir: dayDir, otherStateDir: s.dirs.stateDir};
  assert.equal(await s.ledger(['check'], {agent: 'day', deps: {dirs}}), 0, s.text());
  assert.deepEqual(fs.readdirSync(dayDir), ['day-calendar.json']);
  // Not hidden: one of the files alone, and shares that nobody's books have.
  fs.writeFileSync(path.join(dayDir, 'cost-basis.json'), '{');
  assert.equal(await s.ledger(['check']), 1);
  fs.rmSync(path.join(dayDir, 'cost-basis.json'));
  fs.writeFileSync(path.join(dayDir, 'ledger.jsonl'), '{garbage\n{"more"\n');
  assert.equal(await s.ledger(['check']), 1);
  const lost = setup({dayDir: tmp()});
  assert.equal(await lost.ledger(['check']), 1, 'day has shares but no books');
  assert.match(lost.text(), /SPY.*extra/);
});

// ---------------------------------------------------------------- adjust

test('adjust: shows before and after, asks for symbol and quantity, backs up, and both files agree', async () => {
  const s = setup();
  const before = contents(s.dirs.stateDir);
  assert.equal(await s.ledger(adjustArgs()), 0, s.text());
  assert.match(s.shown[0], /swing/);
  assert.match(s.shown[0], /SPY.*3.*600.*->.*2.*600/s);
  assert.match(s.shown[0], /Type "SPY 1"/);
  const line = readLedger(s.dirs.stateDir).at(-1);
  assert.deepEqual([line.type, line.agent, line.symbol, line.side, line.qty, line.price, line.reason, line.orderId], ['adjustment', 'swing', 'SPY', 'sell', '1', '590', 'sold by hand', undefined]);
  assert.deepEqual(bookOf(s), {SPY: {qty: 2, avgCost: 600}});
  assert.equal(loadSleeve(s.dirs.stateDir).sleeve.realizedPnlUsd, -10);
  assert.deepEqual(agrees(s.dirs.stateDir), []);
  const saved = backups(s);
  assert.deepEqual(saved.map(f => f.replace(/\.\d{8}T\d{9}Z$/, '')), ['cost-basis.json', 'ledger.jsonl']);
  saved.forEach(f => assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'backups', f), 'utf8'), before[f.replace(/\.\d{8}T\d{9}Z$/, '')]));
  const [e] = events(s, 'ledger_adjusted');
  assert.deepEqual([e.symbol, e.side, e.qty, e.price, e.beforeQty, e.afterQty, e.reason, e.id], ['SPY', 'sell', '1', '590', '3', '2', 'sold by hand', line.id]);
  // Booked like any sale: the loss, its cooldown and its alert, which names the agent.
  assert.equal(events(s, 'realized_loss').length, 1);
  assert.ok(loadCooldowns(s.dirs.stateDir).SPY > TODAY);
  assert.deepEqual(s.notes.map(n => n.title), ['Swing trader loss']);
  assert.deepEqual([s.ex.submitted, s.ex.cancelled], [[], []]);
  // Not again by the next run.
  const m = swingOn(s.ex, {stateDir: s.dirs.stateDir, dayDir: s.dirs.otherStateDir});
  m.dirs.logDir = s.dirs.logDir;
  writePlan(m.dirs, [hold('SPY', 1, 900)]);
  await runMonitor(m);
  assert.deepEqual(bookOf(s), {SPY: {qty: 2, avgCost: 600}});
  assert.equal(loadSleeve(s.dirs.stateDir).sleeve.realizedPnlUsd, -10);
  assert.equal(events(s, 'ledger_oversell').length + events(s, 'cost_basis_disagrees').length, 0);
});

test('adjust: buys, fractions, a new symbol, a write-off, and the day agent', async () => {
  const s = setup();
  assert.equal(await s.ledger(adjustArgs({side: 'buy', qty: '0.123456789', price: '630'})), 0);
  assert.equal(readLedger(s.dirs.stateDir).at(-1).qty, '0.123456789');
  assert.equal(await s.ledger(adjustArgs({symbol: 'MSFT', side: 'buy', qty: '2.50', price: '400'})), 0);
  assert.match(s.shown.at(-1), /Type "MSFT 2\.5"/);
  assert.equal(await s.ledger(adjustArgs({symbol: 'MSFT', qty: '2.5', price: '0'})), 0);
  assert.deepEqual(Object.keys(bookOf(s)), ['SPY']);
  assert.deepEqual(agrees(s.dirs.stateDir), []);
  const d = setup({agent: 'day'});
  [d.dirs.stateDir, d.dirs.otherStateDir] = [d.dirs.otherStateDir, d.dirs.stateDir];
  assert.equal(await d.ledger(adjustArgs({qty: '2', price: '610'})), 0);
  assert.equal(readLedger(d.dirs.stateDir).at(-1).agent, 'day');
  assert.deepEqual(bookOf(d), {});
  assert.match(d.shown[0], /day/);
});

test('adjust refuses: no terminal, other typing, too much, no ledger, no sleeve, unreadable state, changes meanwhile', async () => {
  const s = setup();
  await refuses(s, () => s.ledger(adjustArgs(), {isTTY: false}), /interactive terminal/);
  for(const typed of ['', 'SPY', '1', 'SPY 2', 'spy 1', 'yes', 'y']) {
    // eslint-disable-next-line no-await-in-loop
    await refuses(s, () => s.ledger(adjustArgs(), {deps: {confirm: async () => typed}}), /confirmation failed/);
  }
  await refuses(s, () => s.ledger(adjustArgs({qty: '3.000000001'})), /negative/);
  await refuses(s, () => s.ledger(adjustArgs({symbol: 'MSFT'})), /negative/);
  const noLedger = setup();
  fs.rmSync(path.join(noLedger.dirs.stateDir, 'ledger.jsonl'));
  await refuses(noLedger, () => noLedger.ledger(adjustArgs()), /migrat/);
  const noSleeve = setup();
  fs.rmSync(path.join(noSleeve.dirs.stateDir, 'cost-basis.json'));
  await refuses(noSleeve, () => noSleeve.ledger(adjustArgs()), /cost-basis\.json|sleeve/);
  const broken = setup();
  fs.writeFileSync(path.join(broken.dirs.stateDir, 'cost-basis.json'), '{torn');
  await refuses(broken, () => broken.ledger(adjustArgs()), /cost-basis\.json|JSON/);
  const limits = setup();
  const badLimits = () => {
    throw new Error('risk-limits.json is writable');
  };
  await refuses(limits, () => limits.ledger(adjustArgs(), {deps: {loadLimits: badLimits}}), /risk-limits/);
  // A run between the question and the answer: the owner must look again.
  const moved = setup();
  const confirm = async (text) => {
    moved.ex.trade(spy({tag: 'swg-c9-trim-0', side: 'sell', qty: 1, at: new Date()}));
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await refuses(moved, () => moved.ledger(adjustArgs(), {deps: {confirm}}), /changed while/);
  const locked = setup();
  const lock = acquireLock(path.join(locked.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  await assert.rejects(locked.ledger(adjustArgs()), /account lock/);
  lock.release();
});

test('adjust: the account lock is not held while the owner types', async () => {
  const s = setup();
  let heldThen = null;
  const confirm = async (text) => {
    heldThen = fs.existsSync(path.join(s.dirs.stateDir, 'cycle.lock'));
    return /Type "([^"]+)"/.exec(text)[1];
  };
  assert.equal(await s.ledger(adjustArgs(), {deps: {confirm}}), 0);
  assert.equal(heldThen, false);
});

test('adjust: --order-id is required while an order or row of the symbol is unsettled, lists them, and must fit', async () => {
  const lagging = setup();
  const o = lagging.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, price: 620, at: daysAgo(2), hidden: true}));
  const buy = over => adjustArgs({side: 'buy', qty: '2', price: '620', ...over});
  const must = new RegExp(`--order-id.*${o.id}`, 's');
  await refuses(lagging, () => lagging.ledger(buy()), must);
  await refuses(lagging, () => lagging.ledger(adjustArgs()), must);
  await refuses(lagging, () => lagging.ledger(buy({'order-id': 'other'})), must);
  await refuses(lagging, () => lagging.ledger(buy({'order-id': o.id, 'qty': '2.5'})), /only 2/);
  await refuses(lagging, () => lagging.ledger(adjustArgs({'order-id': o.id})), /is a buy/);
  await refuses(lagging, () => lagging.ledger(buy({'order-id': o.id, 'symbol': 'MSFT'})), /not one of|SPY/);
  // Another symbol is nobody's business.
  assert.equal(await lagging.ledger(adjustArgs({symbol: 'MSFT', side: 'buy', qty: '1', price: '400'})), 0);
  assert.equal(await lagging.ledger(buy({'order-id': o.id})), 0);
  const line = readLedger(lagging.dirs.stateDir).at(-1);
  assert.equal(line.orderId, o.id);
  assert.equal(etDate(new Date(line.time)), etDaysAgo(2), 'dated when the order filled');
  assert.equal(bookOf(lagging).SPY.qty, 5);
  // The late activity does not count again.
  lagging.ex.hidden.clear();
  const view = createAgentView({broker: lagging.ex, agent: getAgent('swing'), stateDir: lagging.dirs.stateDir});
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '5');
  assert.deepEqual(view.laggingOrders(), []);
  await refuses(lagging, () => lagging.ledger(buy({'order-id': o.id})), /not one of|no unsettled/);

  const open = setup();
  const p = open.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 2, limit: 620});
  open.ex.fill(p, {qty: 1, hidden: true});
  await refuses(open, () => open.ledger(buy({'order-id': p.id, 'qty': '1'})), /still open/);

  // Cancelled after 2 of 3: no more than those 2 can be missing. It is dated when it filled, not when it was sent.
  const partly = setup();
  const q = partly.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 3, limit: 620, at: daysAgo(3)});
  partly.ex.fill(q, {qty: 2, at: daysAgo(2), hidden: true});
  q.status = 'canceled';
  await refuses(partly, () => partly.ledger(buy({'order-id': q.id, 'qty': '2.5'})), /only 2 /);
  assert.equal(await partly.ledger(buy({'order-id': q.id})), 0, partly.text());
  assert.equal(etDate(new Date(readLedger(partly.dirs.stateDir).at(-1).time)), etDaysAgo(2));
  // Open when last seen, and gone from Alpaca since: it may have filled all it was for.
  const gone = setup();
  const g = gone.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 2, limit: 620, at: daysAgo(1)});
  await createAgentView({broker: gone.ex, agent: getAgent('swing'), stateDir: gone.dirs.stateDir}).sync({persist: true});
  gone.ex.state.orders = gone.ex.state.orders.filter(o2 => o2 !== g);
  await refuses(gone, () => gone.ledger(buy({'order-id': g.id, 'qty': '2.5'})), /only 2 /);
  assert.equal(await gone.ledger(buy({'order-id': g.id})), 0, gone.text());
  assert.equal(etDate(new Date(readLedger(gone.dirs.stateDir).at(-1).time)), etDaysAgo(1), 'when it was sent: no more is known');

  // An order whose symbol cannot be read concerns every symbol; an unreadable filled quantity has no limit.
  const odd = setup();
  const x = odd.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, at: daysAgo(1), hidden: true}));
  Object.assign(x, {symbol: null, filled_qty: null});
  await refuses(odd, () => odd.ledger(buy()), new RegExp(x.id));
  assert.equal(await odd.ledger(buy({'order-id': x.id})), 0, odd.text());
  assert.equal(bookOf(odd).SPY.qty, 5);
});

test('adjust: held-back and dropped rows of the symbol need their order id too', async () => {
  const heldBack = (over = {}) => {
    const s = setup();
    const o = s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, price: 620, at: daysAgo(1), ...over}));
    s.ex.state.orders = s.ex.state.orders.filter(q => q !== o); // Alpaca does not find it
    return {s, o, key: `id fill-${o.id}-2`};
  };
  const a = heldBack();
  const buy = over => adjustArgs({side: 'buy', qty: '2', price: '620', ...over});
  await refuses(a.s, () => a.s.ledger(buy()), new RegExp(`held back.*${a.o.id}`, 's'));
  await refuses(a.s, () => a.s.ledger(adjustArgs({'order-id': a.o.id})), /is a buy/);
  assert.equal(await a.s.ledger(['drop-held-back', '--key', a.key, '--reason', 'r']), 0, a.s.text());
  await refuses(a.s, () => a.s.ledger(buy()), new RegExp(`dropped.*${a.o.id}`, 's'));
  assert.equal(await a.s.ledger(buy({'order-id': a.o.id})), 0, a.s.text());
  assert.equal(await a.s.ledger(buy({side: 'sell', qty: '1', price: '620'})), 0, 'settled: nothing is outstanding');
  // The owner of the row turns up, the cache is lost: 4, whatever happens (never 6).
  fs.rmSync(path.join(a.s.dirs.stateDir, 'order-agent.json'));
  a.s.ex.state.orders.push(a.o);
  const view = createAgentView({broker: a.s.ex, agent: getAgent('swing'), stateDir: a.s.dirs.stateDir});
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '4');
  assert.deepEqual(view.lagging(), {});
  // A row of another symbol, or a malformed one of the other agent's, is no reason.
  const c = heldBack({symbol: 'MSFT'});
  assert.equal(await c.s.ledger(adjustArgs({side: 'buy'})), 0, c.s.text());
  const d = setup();
  const theirs = d.ex.trade(spy({tag: 'day-c2-add-0', qty: 1, at: daysAgo(1)}));
  d.ex.state.fills.find(f => f.order_id === theirs.id).price = 'x';
  assert.equal(await d.ledger(adjustArgs({side: 'buy'})), 0, d.text());
  // Nor is one that was dropped.
  const b = heldBack({tag: 'day-c2-add-0'});
  assert.equal(await b.s.ledger(['drop-held-back', '--key', b.key, '--reason', 'r']), 0);
  b.s.ex.state.orders.push(b.o);
  assert.equal(await b.s.ledger(adjustArgs({side: 'buy'})), 0, b.s.text());
});

/**
 * @description Swing has 3 SPY and an order of 2 that vanished from Alpaca and was released.
 * @param {string} side Side.
 * @returns {Promise<Object>} {s, o (the order), adj (adjust arguments for 2), appear (its fill turns up)}
 */
async function releasedAt(side) {
  const s = setup();
  const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side, qty: 2, limit: 610, at: daysAgo(1)});
  await createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir}).sync({persist: true});
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
  const adj = (over, ...more) => [...adjustArgs({side, qty: '2', price: '610', ...over}), ...more];
  return {s, o, adj, appear: () => s.ex.fill(o, {at: new Date(Date.now() - 3600e3)})};
}
const viewOn = async (s) => {
  const view = createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir});
  await view.sync({persist: true});
  return view;
};

test('adjust: a released order must be named, or said not to be meant; a late fill of it never counts twice', async () => {
  for(const side of ['buy', 'sell']) {
    /* eslint-disable no-await-in-loop */
    const after = side === 'buy' ? '5' : '1';
    const a = await releasedAt(side);
    await refuses(a.s, () => a.s.ledger(a.adj()), new RegExp(`released.*${a.o.id}`, 's'));
    await refuses(a.s, () => a.s.ledger(a.adj({'side': side === 'buy' ? 'sell' : 'buy', 'order-id': a.o.id})), /is a /);
    await refuses(a.s, () => a.s.ledger(a.adj({'qty': '2.5', 'order-id': a.o.id})), /only 2 |negative/);
    assert.equal(await a.s.ledger(a.adj({'order-id': a.o.id})), 0, a.s.text());
    assert.equal(etDate(new Date(readLedger(a.s.dirs.stateDir).at(-1).time)), etDaysAgo(1), 'when it was sent');
    a.appear();
    const view = await viewOn(a.s);
    assert.equal(view.book().SPY.qty, after, side);
    assert.deepEqual([view.inconsistentSymbols(), view.heldBackFills()], [[], []]);
    assert.equal(await a.s.ledger(adjustArgs({side: 'buy', qty: '1', price: '610'})), 0, 'settled: not asked again');

    const b = await releasedAt(side);
    await refuses(b.s, () => b.s.ledger(b.adj({}, '--none-of-these'), {deps: {confirm: async () => 'SPY 2'}}), /confirmation failed/);
    assert.equal(await b.s.ledger(b.adj({}, '--none-of-these')), 0, b.s.text());
    assert.match(b.s.shown.at(-1), /Type "SPY 2 none of these"/);
    assert.match(b.s.shown.at(-1), new RegExp(`NOT for.*${b.o.id}`, 's'));
    assert.deepEqual(readLedger(b.s.dirs.stateDir).at(-1).notFor, [b.o.id]);
    assert.deepEqual(events(b.s, 'ledger_adjusted').at(-1).notFor, [b.o.id]);
    b.appear();
    const held = await viewOn(b.s);
    assert.equal(held.book().SPY.qty, after, side);
    assert.deepEqual([held.inconsistentSymbols(), held.possibleDoubleCounts()], [[], ['SPY']]);
    // Buys of it stop and the owner is told; nothing is booked.
    const m = swingOn(b.s.ex, {stateDir: b.s.dirs.stateDir, dayDir: b.s.dirs.otherStateDir});
    m.dirs.logDir = b.s.dirs.logDir;
    writePlan(m.dirs, []);
    await runMonitor(m);
    assert.deepEqual(b.s.ex.sent, []);
    const quiet = {write: () => {}};
    const session = await openAccountSession({
      broker: b.s.ex,
      agent: getAgent('swing'),
      stateDir: b.s.dirs.stateDir,
      otherStateDir: b.s.dirs.otherStateDir,
      logDir: tmp(),
      journal: quiet,
      alertCtx: {stateDir: b.s.dirs.stateDir, journal: quiet, isDry: true, notify: () => {}},
      persist: false,
    });
    assert.match(session.status().buyBlocks.SPY, /^possible double count: an order has filled/);
    assert.equal(m.notes.filter(n => /SPY.*counted twice/.test(n.message)).length, 1);
    assert.equal(bookOf(b.s).SPY.qty, Number(after));
    assert.equal(await b.s.ledger(['check']), 1);
    assert.match(b.s.text(), /SPY.*counted twice/);
    /* eslint-enable no-await-in-loop */
  }
});

test('adjust: --none-of-these is for dropped rows and released orders only', async () => {
  // A row nobody owns, dropped: without the flag the symbol could not be adjusted any more.
  const s = setup();
  const o = s.ex.trade(spy({tag: 'mystery', side: 'sell', qty: 1, at: daysAgo(1)}));
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['drop-held-back', '--key', `id fill-${o.id}-1`, '--reason', 'nobody\'s']), 0, s.text());
  const buy = adjustArgs({side: 'buy', qty: '2', price: '610'});
  await refuses(s, () => s.ledger(buy), /--none-of-these/);
  assert.equal(await s.ledger([...buy, '--none-of-these']), 0, s.text());
  assert.equal(bookOf(s).SPY.qty, 5);
  assert.deepEqual(readLedger(s.dirs.stateDir).at(-1).notFor, [o.id]);
  // The flag without anything to say it about is a mistake.
  const none = setup();
  await refuses(none, () => none.ledger([...buy, '--none-of-these']), /nothing/);
  // Lagging orders and held-back rows have to be settled.
  const lagging = setup();
  lagging.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, at: daysAgo(2), hidden: true}));
  await refuses(lagging, () => lagging.ledger([...buy, '--none-of-these']), /--order-id/);
  const row = setup();
  const r = row.ex.trade(spy({tag: 'mystery', qty: 1, at: daysAgo(0.1)}));
  row.ex.state.orders = row.ex.state.orders.filter(q => q !== r);
  await refuses(row, () => row.ledger([...buy, '--none-of-these']), /--order-id/);
  // A partly filled order that was released is still open to the rest.
  const p = setup();
  const q = p.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 2, limit: 610, at: daysAgo(1)});
  p.ex.fill(q, {qty: 1, at: daysAgo(1)});
  await viewOn(p);
  p.ex.state.orders = p.ex.state.orders.filter(x => x !== q);
  assert.equal(await p.ledger(['release-order', '--order-id', q.id, '--reason', 'lost']), 0, p.text());
  await refuses(p, () => p.ledger(buy), /released/);
  await refuses(p, () => p.ledger([...buy, '--order-id', q.id]), /only 1 /);
  // Its other share turns up by itself: nothing is open any more.
  p.ex.fill(q, {qty: 1, at: daysAgo(0.01)});
  assert.equal(await p.ledger(buy), 0, p.text());
  assert.equal(bookOf(p).SPY.qty, 7);
});

test('adjust: an order is listed once, is settled by one adjustment that names it, and the list must still hold', async () => {
  const {s, o, adj} = await releasedAt('buy');
  // Alpaca shows it again, filled, without its fill: it lags, which binds more than its release.
  s.ex.state.orders.push(o);
  s.ex.fill(o, {at: daysAgo(0.5), hidden: true});
  await assert.rejects(s.ledger(adj({}, '--none-of-these')), (err) => {
    assert.match(err.message, /--order-id/);
    assert.equal(err.message.split(o.id).length - 1, 1, err.message);
    return true;
  });
  const t = await releasedAt('buy');
  assert.equal(await t.s.ledger(t.adj({'qty': '1', 'order-id': t.o.id})), 0, t.s.text());
  assert.equal(await t.s.ledger(t.adj({qty: '1'})), 0, t.s.text());
  const u = await releasedAt('buy');
  const confirm = async (text) => {
    appendDecisions(u.s.dirs.stateDir, [{v: 1, type: 'drop', key: 'id z', orderId: 'z', symbol: 'SPY', side: 'buy', reason: 'r', at: new Date().toISOString()}]);
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await assert.rejects(u.s.ledger(u.adj({}, '--none-of-these'), {deps: {confirm}}), /changed while/);
  assert.equal(readLedger(u.s.dirs.stateDir).length, 1);
});

test('adjust: refuses while cost-basis.json lacks an adjustment that the ledger has', async () => {
  const s = setup();
  const onStep = (step) => {
    if(step === 'append') {
      throw new Error('crash');
    }
  };
  await assert.rejects(s.ledger(adjustArgs(), {deps: {onStep}}), /next run/);
  const before = contents(s.dirs.stateDir);
  await assert.rejects(s.ledger(adjustArgs()), /not booked.*next run/s);
  assert.deepEqual(contents(s.dirs.stateDir), before);
  const m = swingOn(s.ex, {stateDir: s.dirs.stateDir, dayDir: s.dirs.otherStateDir});
  writePlan(m.dirs, [hold('SPY', 1, 900)]);
  await runMonitor(m);
  assert.equal(await s.ledger(adjustArgs()), 0, s.text());
  assert.equal(bookOf(s).SPY.qty, 1);
});

test('adjust: a buy that never appeared, dated when it filled, mends a ledger that sold it already', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, price: 620, at: daysAgo(3), hidden: true}));
  s.ex.trade(spy({tag: 'swg-c3-exit-0', side: 'sell', qty: 5, price: 640, at: daysAgo(2)}));
  const m = swingOn(s.ex, {stateDir: s.dirs.stateDir, dayDir: s.dirs.otherStateDir});
  m.dirs.logDir = s.dirs.logDir;
  writePlan(m.dirs, []);
  await runMonitor(m);
  assert.equal(await s.ledger(adjustArgs({'side': 'buy', 'qty': '2', 'price': '620', 'order-id': o.id})), 0, s.text());
  const view = createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir});
  await view.sync({persist: true});
  assert.deepEqual([view.inconsistentSymbols(), view.book()], [[], {}]);
  assert.deepEqual(agrees(s.dirs.stateDir).filter(d => !/realized/.test(d)), []);
});

test('adjust: a crash after the backup changes nothing; after the append, the next run books it, once', async () => {
  const crash = at => ({
    onStep: (step) => {
      if(step === at) {
        throw new Error('crash');
      }
    },
  });
  const s = setup();
  const before = contents(s.dirs.stateDir);
  await assert.rejects(s.ledger(adjustArgs(), {deps: crash('backup')}), /crash/);
  const left = contents(s.dirs.stateDir);
  assert.equal(backups(s).length, 2);
  ['ledger.jsonl', 'cost-basis.json'].forEach(f => assert.equal(left[f], before[f]));
  assert.deepEqual(events(s, 'ledger_adjusted'), []);

  const t = setup();
  await assert.rejects(t.ledger(adjustArgs(), {deps: crash('append')}), /is in the ledger.*next run/s);
  assert.equal(readLedger(t.dirs.stateDir).length, 2);
  assert.deepEqual(bookOf(t), {SPY: {qty: 3, avgCost: 600}});
  assert.equal(events(t, 'ledger_adjusted').length, 1, 'journaled when it was written');
  const m = swingOn(t.ex, {stateDir: t.dirs.stateDir, dayDir: t.dirs.otherStateDir});
  writePlan(m.dirs, [hold('SPY', 1, 900)]);
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(m);
    assert.deepEqual(bookOf(t), {SPY: {qty: 2, avgCost: 600}});
    assert.equal(loadSleeve(t.dirs.stateDir).sleeve.realizedPnlUsd, -10);
  }
  assert.deepEqual(agrees(t.dirs.stateDir), []);

  // The append itself fails: nothing but the backup is left.
  const u = setup();
  const was = contents(u.dirs.stateDir);
  await assert.rejects(u.ledger(adjustArgs(), {
    deps: {
      append: () => {
        throw new Error('disk full');
      },
    },
  }), /disk full/);
  ['ledger.jsonl', 'cost-basis.json'].forEach(f => assert.equal(contents(u.dirs.stateDir)[f], was[f]));
});

test('adjust: when the two files disagreed before, it says they still do', async () => {
  const s = setup();
  const file = path.join(s.dirs.stateDir, 'cost-basis.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...saved, sleeve: {...saved.sleeve, realizedPnlUsd: 5}}));
  assert.equal(await s.ledger(adjustArgs({side: 'buy', price: '600'})), 1);
  assert.match(s.shown[0], /disagree/);
  assert.match(s.text(), /still disagree/);
});

// ---------------------------------------------------------------- drop-held-back

test('drop-held-back: by key, with a typed confirmation, for good, journaled', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'mystery', qty: 2, at: daysAgo(0.1)}));
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  s.ex.extra.SPY = 0;
  const key = `id fill-${o.id}-2`;
  const drop = (over = {}) => ['drop-held-back', '--key', over.key || key, '--reason', 'the owner\'s'];
  await refuses(s, () => s.ledger(drop(), {isTTY: false}), /interactive terminal/);
  await refuses(s, () => s.ledger(drop(), {deps: {confirm: async () => 'yes'}}), /confirmation failed/);
  await refuses(s, () => s.ledger(drop({key: 'id nope'})), /no fill.*held back.*id fill-/s);
  assert.equal(await s.ledger(drop()), 0, s.text());
  assert.match(s.shown.at(-1), /SPY.*buy.*2/s);
  assert.deepEqual([...readDecisions(s.dirs.stateDir).drops.keys()], [key]);
  assert.deepEqual(events(s, 'fill_held_back_dropped').map(e => e.reason), ['the owner\'s']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'order-agent.json'), 'utf8')).heldBack, []);
  await assert.rejects(s.ledger(drop()), /no fill/);
  assert.deepEqual([s.ex.submitted, s.ex.cancelled, s.notes], [[], [], []]);
  // A bare fill id works too; a row without an id is named by its text.
  const t = setup();
  const row = {activity_type: 'FILL', symbol: 'SPY', side: 'sell', qty: 'x', order_id: 'gone', price: '1', transaction_time: new Date().toISOString()};
  t.ex.state.fills.push(row);
  t.ex.getPositions = async () => [];
  assert.equal(await t.ledger(drop({key: `row ${JSON.stringify(row)}`})), 0, t.text());
  const u = setup();
  const v = u.ex.trade(spy({tag: 'mystery', qty: 2, at: daysAgo(0.1)}));
  u.ex.state.orders = u.ex.state.orders.filter(q => q !== v);
  assert.equal(await u.ledger(drop({key: `fill-${v.id}-2`})), 0, u.text());
});

test('drop-held-back: a row that resolved while the owner typed is not dropped', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 2, at: daysAgo(0.1)}));
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  const confirm = async (text) => {
    s.ex.state.orders.push(o);
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await assert.rejects(s.ledger(['drop-held-back', '--key', `id fill-${o.id}-2`, '--reason', 'r'], {deps: {confirm}}), /no fill/);
  assert.equal(readDecisions(s.dirs.stateDir).drops.size, 0);
});

test('drop-held-back: a row that changed while the owner typed is not dropped', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'mystery', qty: 2, at: daysAgo(0.1)}));
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  const confirm = async (text) => {
    s.ex.state.fills.find(f => f.order_id === o.id).qty = '2.5';
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await assert.rejects(s.ledger(['drop-held-back', '--key', `id fill-${o.id}-2`, '--reason', 'r'], {deps: {confirm}}), /changed while/);
  assert.equal(readDecisions(s.dirs.stateDir).drops.size, 0);
});

// ---------------------------------------------------------------- release-order

test('release-order: an order that changed while the owner typed is not released', async () => {
  const changes = {
    'filled more': (s, o) => {
      s.ex.fill(o, {qty: 1, hidden: true});
      s.ex.getOrder = async () => ({...o, status: 'canceled', filled_qty: null});
    },
    'another answer': (s, o) => {
      s.ex.getOrder = async () => ({...o, status: 'canceled', filled_qty: null});
    },
  };
  for(const [name, change] of Object.entries(changes)) {
    const s = setup();
    const o = s.ex.place({tag: 'swg-c2-exit-0', symbol: 'SPY', side: 'sell', qty: 2, limit: 650});
    // eslint-disable-next-line no-await-in-loop
    await createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir}).sync({persist: true});
    s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
    const confirm = async (text) => {
      change(s, o);
      return /Type "([^"]+)"/.exec(text)[1];
    };
    const release = s.ledger(['release-order', '--order-id', o.id, '--reason', 'r'], {deps: {confirm}});
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(release, /changed while/, name);
    assert.equal(readDecisions(s.dirs.stateDir).settled.size, 0, name);
  }
});

test('a prompt whose input ends is a refusal, not a silent success', async () => {
  const {PassThrough} = require('stream'); // eslint-disable-line global-require
  const streams = () => ({input: new PassThrough(), output: new PassThrough()});
  const ended = streams();
  const asked = ask('Type "x":', ended);
  ended.input.end();
  await assert.rejects(asked, /confirmation failed/);
  const typed = streams();
  const answer = ask('Type "x":', typed);
  typed.input.write('x\n');
  assert.equal(await answer, 'x');
});

test('release-order: only what Alpaca lost, or cannot say; typed; journaled; then nothing is reserved', async () => {
  const s = setup();
  const o = s.ex.place({tag: 'swg-c2-exit-0', symbol: 'SPY', side: 'sell', qty: 1, limit: 650});
  const release = (id = o.id) => ['release-order', '--order-id', id, '--reason', 'lost'];
  await refuses(s, () => s.ledger(release(), {isTTY: false}), /interactive terminal/);
  await refuses(s, () => s.ledger(release()), /lists it as open/);
  const view = createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir});
  await view.sync({persist: true});
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  await refuses(s, () => s.ledger(release('nope')), /no unsettled order/);
  await refuses(s, () => s.ledger(release(), {deps: {confirm: async () => 'release'}}), /confirmation failed/);
  const inner = s.ex.getOrder.bind(s.ex);
  s.ex.getOrder = async () => {
    throw new BrokerError('down', 503, null);
  };
  await refuses(s, () => s.ledger(release()), /could not be read/);
  s.ex.getOrder = inner;
  assert.equal(await s.ledger(release()), 0, s.text());
  assert.match(s.shown.at(-1), /404/);
  assert.deepEqual([...readDecisions(s.dirs.stateDir).settled.keys()], [o.id]);
  assert.deepEqual(events(s, 'ledger_order_released').map(e => e.reason), ['lost']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'order-agent.json'), 'utf8')).laggingOrders, []);
  assert.equal(await s.ledger(['check']), 0, s.text());
  assert.deepEqual([s.ex.submitted, s.ex.cancelled], [[], []]);
});

test('release-order: shares known to have filled are pointed out', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'swg-c2-trim-0', side: 'sell', qty: 1, at: daysAgo(1), hidden: true}));
  const view = createAgentView({broker: s.ex, agent: getAgent('swing'), stateDir: s.dirs.stateDir});
  await view.sync({persist: true});
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'r']), 0, s.text());
  assert.match(s.shown[0], /1 share.*filled.*adjust/s);
});

// ---------------------------------------------------------------- settle-double

/**
 * @description An adjustment that was said not to be for a released order of the same shares, and the order's return.
 * @param {Object} o {side, qty, listed ('filled': with its fill; 'hidden': its fill still to come; 'no': the fill alone),
 *   isOther (the adjustment was for other shares, which Alpaca has too)}.
 * @returns {Promise<Object>} {s, o (order), adjustment (its id), left (shares in the book)}
 */
async function doubted({side, qty, listed, isOther = false}) {
  const s = setup();
  const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side, qty, limit: 610, at: daysAgo(1)});
  await viewOn(s);
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
  const args = adjustArgs({side, qty: String(qty), price: '610'});
  assert.equal(await s.ledger([...args, '--none-of-these']), 0, s.text());
  if(isOther) {
    s.ex.extra.SPY = side === 'buy' ? qty : -qty;
  }
  if(listed !== 'no') {
    s.ex.state.orders.push(o);
  }
  s.ex.fill(o, {at: daysAgo(0.5), hidden: listed === 'hidden'});
  return {s, o, adjustment: readLedger(s.dirs.stateDir).at(-1).id, left: side === 'buy' ? 3 + qty : 3 - qty};
}

/**
 * @description A monitor run on the setup's state.
 * @param {Object} s Setup.
 * @param {Object[]} entries Plan.
 * @returns {Promise<Object>} {m (its setup), sent (what it sent)}
 */
async function monitorRun(s, entries) {
  const m = swingOn(s.ex, {stateDir: s.dirs.stateDir, dayDir: s.dirs.otherStateDir});
  m.deps.config = {...m.deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}};
  writePlan(m.dirs, entries);
  const before = s.ex.sent.length;
  await runMonitor(m);
  return {m, sent: s.ex.sent.slice(before)};
}

/**
 * @description What a run knows of the account.
 * @param {Object} s Setup.
 * @returns {Promise<Object>} {status, view}
 */
async function sessionOn(s) {
  const quiet = {write: () => {}};
  const session = await openAccountSession({
    broker: s.ex,
    agent: getAgent('swing'),
    stateDir: s.dirs.stateDir,
    otherStateDir: s.dirs.otherStateDir,
    logDir: tmp(),
    journal: quiet,
    alertCtx: {stateDir: s.dirs.stateDir, journal: quiet, isDry: true, notify: () => {}},
    persist: true,
  });
  await session.check();
  return {status: session.status(), view: session.view};
}

const settle = (o, adjustment, ...more) => ['settle-double', '--order-id', o.id, '--adjustment', adjustment, '--reason', 'r', ...more];
const CASES = [
  ['buy', 2], ['sell', 2], ['sell', 3], // sells: a part, and all of it
].flatMap(([side, qty]) => ['filled', 'hidden', 'no'].map(listed => ({side, qty, listed})));

test('while a double count is possible the account adds up, sells of proven shares go, the symbol is not bought', async () => {
  for(const c of CASES) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const {s, o, left} = await doubted(c);
    const {status, view} = await sessionOn(s);
    // A sell in doubt counts as sold in the account check (it may be); here it was not, so shares seem to be left over.
    const disputed = c.side === 'sell' ? {SPY: 'extra'} : {};
    assert.deepEqual([status.disputed, status.lagging, status.buyHalts], [disputed, [], []], name);
    assert.deepEqual([Object.keys(status.buyBlocks), view.possibleDoubleCounts()], [['SPY'], ['SPY']], name);
    assert.equal((view.book().SPY || {qty: '0'}).qty, String(left), name);
    const [position] = await view.getPositions();
    const available = {buy: String(left), sell: '0'}[c.side];
    assert.equal(position ? position.qty_available : available, available, `${name}: a sell stays reserved until decided`);
    assert.equal(!position || position.market_value !== null, true, name);
    const {m, sent} = await monitorRun(s, [hold('SPY', 615, 900)]);
    assert.deepEqual(sent.map(x => [x[0], x[1], x[3]]), c.side === 'buy' ? [['SPY', 'sell', 3]] : [], name); // the adjusted ones are from today
    assert.equal(m.notes.filter(n => /SPY.*counted twice/.test(n.message)).length, 1, name);
    assert.deepEqual(m.notes.filter(n => /SHORT|never arrived/.test(n.message)), [], name);
    const snapshot = readJournal(TODAY, m.dirs.logDir).filter(e => e.event === 'hwm_skipped_sleeve_unknown');
    assert.deepEqual(snapshot, [], `${name}: the sleeve is known`);
    assert.equal(await s.ledger(['check']), 1, name);
    assert.match(s.text(), new RegExp(`settle-double --agent swing --order-id ${o.id} --adjustment adj-`), name);
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double: the same shares: the order books nothing, and all blocks end', async () => {
  for(const c of CASES) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const {s, o, adjustment, left} = await doubted(c);
    const before = contents(s.dirs.stateDir);
    await refuses(s, () => s.ledger(settle(o, adjustment), {isTTY: false}), /interactive terminal/);
    await refuses(s, () => s.ledger(settle(o, adjustment), {deps: {confirm: async () => 'same'}}), /confirmation failed/);
    await refuses(s, () => s.ledger(settle(o, 'nope')), /no adjustment nope.*adj-/s);
    await refuses(s, () => s.ledger(settle({id: 'nope'}, adjustment)), /nope/);
    assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name} ${s.text()}`);
    assert.match(s.shown.at(-1), new RegExp(`${o.id}.*${adjustment}.*SAME`, 's'));
    assert.equal(bookOf(s).SPY ? bookOf(s).SPY.qty : 0, left, name);
    assert.deepEqual(agrees(s.dirs.stateDir), [], name);
    assert.ok(backups(s).length > 2, name);
    for(const file of ['ledger.jsonl', 'cost-basis.json', 'ledger-drops.jsonl']) {
      const last = backups(s).filter(f => f.startsWith(`${file}.`)).at(-1);
      assert.equal(fs.readFileSync(path.join(s.dirs.stateDir, 'backups', last), 'utf8'), before[file], file);
    }
    const [e] = events(s, 'ledger_double_settled');
    assert.deepEqual([e.symbol, e.orderId, e.adjustmentId, e.verdict], ['SPY', o.id, adjustment, 'same']);
    s.ex.hidden.clear();
    assert.deepEqual((await viewOn(s)).releasedOrders(), [], name);
    if(c.listed === 'no') {
      s.ex.state.orders.push(o); // Alpaca lists it later
    }
    fs.rmSync(path.join(s.dirs.stateDir, 'order-agent.json'));
    const {status, view} = await sessionOn(s);
    assert.deepEqual([status.disputed, status.buyBlocks, status.lagging], [{}, {}, []], name);
    assert.deepEqual([view.possibleDoubleCounts(), view.heldBackFills(), view.laggingOrders()], [[], [], []], name);
    assert.equal((view.book().SPY || {qty: '0'}).qty, String(left), name);
    const [position] = await view.getPositions();
    assert.equal(position ? position.qty_available : '0', String(left), name);
    const {sent} = await monitorRun(s, [hold('SPY', 615, 900)]);
    const older = c.side === 'buy' ? 3 : left; // what was adjusted today stays until tomorrow
    assert.deepEqual(sent.map(x => [x[1], x[3]]), older ? [['sell', older]] : [], name);
    assert.equal(await s.ledger(adjustArgs({side: 'buy', qty: '1', price: '610'})), 0, `${name}: nothing is asked any more ${s.text()}`);
    await assert.rejects(s.ledger(settle(o, adjustment)), /nothing to settle|is not in doubt/);
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double --not-double: other shares: the fills are booked, and all blocks end; never below zero', async () => {
  for(const c of CASES) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const isOther = c.side === 'buy';
    const {s, o, adjustment} = await doubted({...c, isOther});
    const not = settle(o, adjustment, '--not-double');
    if(!isOther) {
      // Swing had 3 and sold them: it cannot have sold as many again.
      await refuses(s, () => s.ledger(not), /negative/);
      assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name}: the other way out`);
      continue; // eslint-disable-line no-continue
    }
    assert.equal(await s.ledger(not), 0, `${name} ${s.text()}`);
    assert.match(s.shown.at(-1), /OTHER/);
    assert.equal(events(s, 'ledger_double_settled')[0].verdict, 'different');
    s.ex.hidden.clear();
    const {status, view} = await sessionOn(s);
    assert.deepEqual([status.disputed, status.buyBlocks], [{}, {}], name);
    assert.deepEqual([view.possibleDoubleCounts(), view.heldBackFills(), view.book().SPY.qty], [[], [], '7'], name);
    /* eslint-enable no-await-in-loop */
  }
  // A sell of 1 that was other shares.
  const {s, o, adjustment} = await doubted({side: 'sell', qty: 1, listed: 'filled', isOther: true});
  assert.equal(await s.ledger(settle(o, adjustment, '--not-double')), 0, s.text());
  assert.equal(bookOf(s).SPY.qty, 1);
  assert.deepEqual((await sessionOn(s)).status.disputed, {});
});

test('settle-double: an order that filled more than the adjustment covers: it covers what it has, and says how to book the rest', async () => {
  const start = async (adjusted, filled) => {
    const s = setup();
    const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 3, limit: 610, at: daysAgo(1)});
    await viewOn(s);
    s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
    assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
    const args = adjustArgs({side: 'buy', qty: adjusted, price: '610'});
    assert.equal(await s.ledger([...args, '--none-of-these']), 0, s.text());
    const adjustment = readLedger(s.dirs.stateDir).at(-1).id;
    s.ex.fill(o, {qty: filled, at: daysAgo(0.5)});
    return {s, o, adjustment};
  };
  for(const isListed of [true, false]) {
    /* eslint-disable no-await-in-loop */
    const {s, o, adjustment} = await start('2', 3);
    if(isListed) {
      s.ex.state.orders.push(o);
    }
    // It covers what it has; the rest is nobody else's to cover, so the owner is told how to book it.
    assert.equal(await s.ledger(settle(o, adjustment)), 0, s.text());
    assert.match(s.shown.at(-1), /covers 2 of the 3/);
    assert.match(s.text(), new RegExp(`book the rest.*--side buy --qty 1 --order-id ${o.id}`, 's'));
    const part = await sessionOn(s);
    assert.deepEqual([part.view.book().SPY.qty, part.view.heldBackFills().length], ['5', 1], 'the rest is still open');
    assert.equal(await s.ledger(adjustArgs({'side': 'buy', 'qty': '1', 'price': '610', 'order-id': o.id})), 0, s.text());
    await assert.rejects(s.ledger(settle(o, adjustment)), /is not in doubt|no adjustment/);
    const {status, view} = await sessionOn(s);
    assert.deepEqual([view.book().SPY.qty, status.disputed, status.buyBlocks], ['6', {}, {}]);
    const less = await start('2', 1);
    if(isListed) {
      less.s.ex.state.orders.push(Object.assign(less.o, {status: 'canceled'}));
    }
    assert.equal(await less.s.ledger(settle(less.o, less.adjustment)), 0, less.s.text());
    assert.match(less.s.shown.at(-1), /1 more than/);
    // What turns up beyond what was settled is in doubt again, never covered by mistake.
    if(!isListed) {
      less.s.ex.fill(less.o, {qty: 1, at: daysAgo(0.1)});
      const again = await sessionOn(less.s);
      assert.deepEqual([again.view.book().SPY.qty, again.view.heldBackFills().length], ['5', 1]);
    }
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double: refuses while the order is open, and when things changed while the owner typed; crashes lose nothing', async () => {
  const {s, o, adjustment} = await doubted({side: 'buy', qty: 2, listed: 'filled'});
  Object.assign(o, {status: 'partially_filled'});
  await refuses(s, () => s.ledger(settle(o, adjustment)), /still open/);
  Object.assign(o, {status: 'filled'});
  const confirm = async (text) => {
    s.ex.trade(spy({tag: 'swg-c9-add-0', qty: 1, at: new Date()}));
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await assert.rejects(s.ledger(settle(o, adjustment), {deps: {confirm}}), /changed while/);
  assert.equal(readDecisions(s.dirs.stateDir).doubles.size, 0);
  assert.deepEqual(backups(s).filter(f => f.startsWith('ledger-drops')), [], 'seen before anything was written');
  for(const at of ['backup', 'append']) {
    /* eslint-disable no-await-in-loop */
    const t = await doubted({side: 'buy', qty: 2, listed: 'filled', isOther: true});
    const onStep = (step) => {
      if(step === at) {
        throw new Error('crash');
      }
    };
    await assert.rejects(t.s.ledger(settle(t.o, t.adjustment, '--not-double'), {deps: {onStep}}), at === 'backup' ? /crash/ : /next run/);
    await monitorRun(t.s, []);
    assert.equal(bookOf(t.s).SPY.qty, at === 'backup' ? 5 : 7, at);
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double: two adjustments that excluded the order: same ends it for both, other shares one by one', async () => {
  const two = async () => {
    const {s, o, adj, appear} = await releasedAt('buy');
    assert.equal(await s.ledger(adj({}, '--none-of-these')), 0, s.text());
    assert.equal(await s.ledger(adj({qty: '1'}, '--none-of-these')), 0, s.text());
    const ids = readLedger(s.dirs.stateDir).filter(l => l.type === 'adjustment').map(l => l.id);
    appear();
    s.ex.state.orders.push(o);
    return {s, o, ids};
  };
  const {s, o, ids} = await two();
  s.ex.extra.SPY = 1;
  assert.equal(await s.ledger(settle(o, ids[0])), 0, s.text());
  const {status, view} = await sessionOn(s);
  assert.deepEqual([view.book().SPY.qty, status.buyBlocks, status.disputed], ['6', {}, {}]);
  const t = await two();
  t.s.ex.extra.SPY = 3;
  assert.equal(await t.s.ledger(settle(t.o, t.ids[0], '--not-double')), 0, t.s.text());
  assert.deepEqual((await sessionOn(t.s)).view.possibleDoubleCounts(), ['SPY']);
  assert.equal(await t.s.ledger(settle(t.o, t.ids[1], '--not-double')), 0, t.s.text());
  const after = await sessionOn(t.s);
  assert.deepEqual([after.view.book().SPY.qty, after.status.buyBlocks, after.status.disputed], ['8', {}, {}]);
  // Nothing to settle before anything has turned up.
  const u = await releasedAt('buy');
  assert.equal(await u.s.ledger(u.adj({}, '--none-of-these')), 0);
  await refuses(u.s, () => u.s.ledger(settle(u.o, readLedger(u.s.dirs.stateDir).at(-1).id)), /is not in doubt/);
});

// ---------------------------------------------------------------- settled in parts

/**
 * @description Swing has 8 SPY and day 2. An order of swing's for 6 vanished and was released; adjustments were made without it.
 * @param {Object} o {side, adjusted (quantities of the adjustments)}.
 * @returns {Promise<Object>} {s, o, ids (of the adjustments), fill: (qty, isListed) => its fill appears, end (swing's SPY when all is
 *   settled as the same shares)}
 */
async function vanished({side, adjusted = ['6']}) {
  const ex = new Exchange({prices: {SPY: 610, MSFT: 400}});
  ex.trade(spy({qty: 8}));
  ex.trade(spy({tag: 'day-c1-entry-0', qty: 2, price: 605, at: daysAgo(1)}));
  const s = setup({ex});
  const o = ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side, qty: 6, limit: 610, at: daysAgo(1)});
  await viewOn(s);
  ex.state.orders = ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
  for(const qty of adjusted) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger([...adjustArgs({side, qty, price: '610'}), '--none-of-these']), 0, s.text());
  }
  const ids = readLedger(s.dirs.stateDir).filter(l => l.type === 'adjustment').map(l => l.id);
  let hours = 12;
  const fill = (qty, isListed) => {
    if(isListed && !ex.state.orders.includes(o)) {
      ex.state.orders.push(o);
    }
    hours -= 1;
    return ex.fill(o, {qty, at: new Date(Date.now() - (hours * 3600e3))});
  };
  return {s, o, ids, fill, end: side === 'buy' ? '14' : '2'};
}

/**
 * @description What a run knows of SPY.
 * @param {Object} s Setup.
 * @returns {Promise<Object>} {qty, available, held (quantities held back), doubles, blocks, disputed, lagging, inconsistent, orders}
 */
async function spyOn(s) {
  const {status, view} = await sessionOn(s);
  const [position] = await view.getPositions();
  return {
    qty: (view.book().SPY || {qty: '0'}).qty,
    available: position ? position.qty_available : '0',
    held: view.heldBackFills().map(f => f.qty),
    doubles: view.possibleDoubleCounts(),
    blocks: Object.keys(status.buyBlocks),
    disputed: status.disputed,
    lagging: status.lagging,
    inconsistent: view.inconsistentSymbols(),
    orders: view.laggingOrders().map(x => x.orderId),
  };
}
const sells = async s => (await monitorRun(s, [hold('SPY', 615, 900)])).sent.map(x => [x[0], x[1], x[3]]);
const decided = s => [...readDecisions(s.dirs.stateDir).doubles.values()].map(d => [d.type, d.qty, d.part]);
const SETTLED = {held: [], doubles: [], blocks: [], disputed: {}, lagging: [], inconsistent: [], orders: []};
const PARTS = ['buy', 'sell'].flatMap(side => [false, true].map(isListed => ({side, isListed})));

test('settle-double in parts (a, b): a later fill of the order is in doubt again, not booked; the same answer settles it', async () => {
  for(const c of PARTS) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const {s, o, ids: [adjustment], fill, end} = await vanished(c);
    const older = c.side === 'buy' ? [['SPY', 'sell', 8]] : [['SPY', 'sell', 2]]; // what was adjusted today stays until tomorrow
    fill(2, false);
    assert.deepEqual((await spyOn(s)).held, ['2'], name);
    assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name} ${s.text()}`);
    assert.match(s.shown.at(-1), /4 more than/, name);
    assert.deepEqual(decided(s), [['same', '2', 1]], name);
    const first = await spyOn(s);
    assert.deepEqual([first.qty, first.held, first.doubles, first.blocks], [end, [], [], []], name);
    assert.deepEqual(first.inconsistent, [], name);

    // The rest of the order fills. The adjustment has 4 left that may be these.
    fill(4, c.isListed);
    const again = await spyOn(s);
    assert.deepEqual([again.qty, again.held, again.doubles, again.blocks], [end, ['4'], ['SPY'], ['SPY']], `${name}: not booked`);
    assert.deepEqual([again.inconsistent, again.lagging], [[], []], name);
    assert.equal(again.available, c.side === 'buy' ? end : '0', `${name}: a sell stays reserved`);
    s.out.length = 0;
    assert.equal(await s.ledger(['check']), 1, name);
    assert.match(s.text(), new RegExp(`settle-double --agent swing --order-id ${o.id} --adjustment ${adjustment}`), name);
    await refuses(s, () => s.ledger(settle(o, adjustment), {deps: {confirm: async () => 'same SPY 6'}}), /confirmation failed/);
    if(c.side === 'sell') {
      assert.deepEqual(await sells(s), [], `${name}: the monitor sells none of them meanwhile`);
    }

    assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name} ${s.text()}`);
    assert.match(s.shown.at(-1), /SAME/, name);
    assert.deepEqual(decided(s), [['same', '2', 1], ['same', '4', 2]], `${name}: a second line, which counts`);
    assert.deepEqual(events(s, 'ledger_double_settled').map(e => e.qty), ['2', '4'], name);
    assert.deepEqual(await spyOn(s), {...SETTLED, qty: end, available: end}, name);
    assert.deepEqual(agrees(s.dirs.stateDir), [], name);
    assert.deepEqual(await sells(s), older, name);

    // Said again, it changes nothing and says so; neither does losing the cache, or Alpaca listing the order after all.
    const before = contents(s.dirs.stateDir)['ledger-drops.jsonl'];
    await assert.rejects(s.ledger(settle(o, adjustment)), /nothing to settle|is not in doubt/);
    assert.equal(contents(s.dirs.stateDir)['ledger-drops.jsonl'], before, name);
    fs.rmSync(path.join(s.dirs.stateDir, 'order-agent.json'));
    if(!c.isListed) {
      s.ex.state.orders.push(o);
    }
    const late = await spyOn(s);
    assert.deepEqual([late.qty, late.held, late.doubles, late.orders, late.inconsistent], [end, [], [], [], []], name);
    // The adjustment is used up: it cannot stand for another order's shares as well.
    const next = s.ex.trade(spy({tag: 'swg-c3-add-0', side: c.side, qty: 1, price: 610, at: daysAgo(0.2), hidden: true}));
    await assert.rejects(s.ledger(settle(next, adjustment)), /is not in doubt/, name);
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double in parts: the later fill can also be other shares (--not-double), or be booked for the order by hand', async () => {
  for(const c of PARTS) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const {s, o, ids: [adjustment], fill} = await vanished(c);
    fill(2, false);
    assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name} ${s.text()}`);
    fill(4, c.isListed);
    const not = settle(o, adjustment, '--not-double');
    if(c.side === 'sell') {
      // Swing had 8 and the adjustment sold 6: it cannot have sold 4 more.
      await refuses(s, () => s.ledger(not), /negative/);
      await refuses(s, () => s.ledger(adjustArgs({'qty': '4', 'price': '610', 'order-id': o.id})), /negative/);
      assert.equal(await s.ledger(settle(o, adjustment)), 0, `${name}: the way out ${s.text()}`);
      assert.deepEqual(await spyOn(s), {...SETTLED, qty: '2', available: '2'}, name);
      continue; // eslint-disable-line no-continue
    }
    s.ex.extra.SPY = 4; // the rest of what was adjusted came from elsewhere
    assert.equal(await s.ledger(not), 0, `${name} ${s.text()}`);
    assert.deepEqual(decided(s), [['same', '2', 1], ['different', undefined, 2]], name);
    assert.deepEqual(await spyOn(s), {...SETTLED, qty: '18', available: '18'}, `${name}: booked, and the pair is closed`);
    assert.deepEqual(agrees(s.dirs.stateDir), [], name);
    await assert.rejects(s.ledger(not), /nothing to settle|is not in doubt/);

    const t = await vanished(c);
    t.fill(2, false);
    assert.equal(await t.s.ledger(settle(t.o, t.ids[0])), 0, `${name} ${t.s.text()}`);
    t.fill(4, c.isListed);
    t.s.ex.extra.SPY = 4;
    const byHand = adjustArgs({'side': 'buy', 'qty': '4', 'price': '610', 'order-id': t.o.id});
    assert.equal(await t.s.ledger(byHand), 0, `${name} ${t.s.text()}`);
    assert.deepEqual(await spyOn(t.s), {...SETTLED, qty: '18', available: '18'}, name);
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double in parts (c): two adjustments for one order are settled one after the other, in either order', async () => {
  for(const c of PARTS.flatMap(p => [[0, 1], [1, 0]].map(order => ({...p, order})))) {
    /* eslint-disable no-await-in-loop */
    const name = JSON.stringify(c);
    const {s, o, ids, fill, end} = await vanished({...c, adjusted: ['2', '4']});
    const [one, other] = c.order.map(i => ids[i]);
    const [qty, rest] = c.order.map(i => ['2', '4'][i]);
    fill(6, c.isListed);
    const start = await spyOn(s);
    assert.deepEqual([start.qty, start.held, start.doubles, start.available], [end, ['6'], ['SPY'], c.side === 'buy' ? end : '0'], name);
    if(c.side === 'sell') {
      await refuses(s, () => s.ledger(settle(o, one, '--not-double')), /negative/);
    }

    assert.equal(await s.ledger(settle(o, one)), 0, `${name} ${s.text()}`);
    assert.match(s.shown.at(-1), new RegExp(`covers ${qty} of the 6`), name);
    assert.match(s.shown.at(-1), new RegExp(`Type "same SPY ${qty}"`), name);
    assert.match(s.text(), new RegExp(`${rest} of order ${o.id}.*settle-double --agent swing --order-id ${o.id} --adjustment ${other}`, 's'), name);
    assert.doesNotMatch(s.text(), /book the rest/, `${name}: the other adjustment has shares left`);
    const half = await spyOn(s);
    assert.deepEqual([half.qty, half.doubles, half.blocks, half.inconsistent], [end, ['SPY'], ['SPY'], []], name);
    assert.deepEqual(half.held, ['6'], `${name}: its one fill is not covered yet`);
    assert.equal(half.available, c.side === 'buy' ? end : '0', `${name}: the other 4 stay reserved`);
    if(c.side === 'sell') {
      assert.deepEqual(await sells(s), [], `${name}: the monitor sells none of them meanwhile`);
    }
    await assert.rejects(s.ledger(settle(o, one)), /no adjustment/, `${name}: it has nothing left`);

    assert.equal(await s.ledger(settle(o, other)), 0, `${name} ${s.text()}`);
    assert.deepEqual(decided(s), [['same', qty, 1], ['same', rest, 1]], name);
    const covered = [...readDecisions(s.dirs.stateDir).doubles.values()].map(d => [d.fillIds.length, d.fillQty]);
    assert.deepEqual(covered, [[0, '0'], [1, '6']], `${name}: the fill is covered once the two together cover it whole`);
    assert.deepEqual(events(s, 'ledger_double_settled').map(e => e.qty), [qty, rest], name);
    assert.deepEqual(await spyOn(s), {...SETTLED, qty: end, available: end}, name);
    assert.deepEqual(agrees(s.dirs.stateDir), [], name);
    assert.deepEqual(await sells(s), c.side === 'buy' ? [['SPY', 'sell', 8]] : [['SPY', 'sell', 2]], name);
    await assert.rejects(s.ledger(settle(o, other)), /nothing to settle|is not in doubt/);
    // The day agent's shares were never in it, and bought shares can be adjusted again.
    assert.equal(loadSleeve(s.dirs.otherStateDir).book.SPY.qty, 2, name);
    const dayDirs = {...s.dirs, stateDir: s.dirs.otherStateDir, otherStateDir: s.dirs.stateDir, logDir: tmp()};
    const bought = adjustArgs({side: 'buy', qty: '1', price: '610'});
    if(c.isListed) { // (the fill of an order that Alpaca cannot find is held back in the day agent's view too)
      assert.equal(await s.ledger(bought, {agent: 'day', deps: {dirs: dayDirs}}), 0, `${name} ${s.text()}`);
    }
    /* eslint-enable no-await-in-loop */
  }
});

test('settle-double in parts: a crash loses and repeats nothing; decisions from before there were parts mean what they did', async () => {
  for(const at of ['backup', 'append']) {
    /* eslint-disable no-await-in-loop */
    const {s, o, ids: [adjustment], fill} = await vanished({side: 'sell'});
    fill(2, false);
    assert.equal(await s.ledger(settle(o, adjustment)), 0, s.text());
    fill(4, at === 'append');
    const onStep = (step) => {
      if(step === at) {
        throw new Error('crash');
      }
    };
    await assert.rejects(s.ledger(settle(o, adjustment), {deps: {onStep}}), at === 'backup' ? /crash/ : /next run/);
    assert.equal(decided(s).length, at === 'backup' ? 1 : 2, at);
    await monitorRun(s, []);
    const after = await spyOn(s);
    assert.deepEqual([after.qty, after.held, after.inconsistent], ['2', at === 'backup' ? ['4'] : [], []], at);
    if(at === 'backup') {
      assert.equal(await s.ledger(settle(o, adjustment)), 0, s.text());
    } else {
      await assert.rejects(s.ledger(settle(o, adjustment)), /nothing to settle|is not in doubt/);
    }
    assert.deepEqual(decided(s), [['same', '2', 1], ['same', '4', 2]], at);
    assert.deepEqual(await spyOn(s), {...SETTLED, qty: '2', available: '2'}, at);
    /* eslint-enable no-await-in-loop */
  }

  // A decision that does not count (here: its line is lost before it is read back) is never reported as settled.
  const lost = await vanished({side: 'buy'});
  lost.fill(2, false);
  const file = path.join(lost.s.dirs.stateDir, 'ledger-drops.jsonl');
  const onStep = (step) => {
    if(step === 'append') {
      const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      fs.writeFileSync(file, `${rows.slice(0, -1).join('\n')}\n`);
    }
  };
  lost.s.out.length = 0;
  const settling = lost.s.ledger(settle(lost.o, lost.ids[0]), {deps: {onStep}});
  await assert.rejects(settling, /nothing changed.*nothing is settled/s);
  assert.doesNotMatch(lost.s.text(), /settled/);
  assert.deepEqual((await spyOn(lost.s)).held, ['2']);

  // What a decision covered stays covered when Alpaca no longer returns that fill: a later one is not covered in its place.
  const gone = await vanished({side: 'buy'});
  const early = gone.fill(2, false);
  assert.equal(await gone.s.ledger(settle(gone.o, gone.ids[0])), 0, gone.s.text());
  gone.s.ex.state.fills = gone.s.ex.state.fills.filter(f => f.id !== early.id);
  gone.fill(4, false);
  const kept = await spyOn(gone.s);
  assert.deepEqual([kept.qty, kept.held, kept.doubles], ['14', ['4'], ['SPY']]);

  // A drops file as it was written before: the first decision counts, the second (which did nothing then) still does nothing.
  for(const isListed of [false, true]) {
    /* eslint-disable no-await-in-loop */
    const {s, o, ids: [adjustment], fill} = await vanished({side: 'buy'});
    const line = {v: 1, type: 'same', orderId: o.id, adjustmentId: adjustment, symbol: 'SPY', side: 'buy', reason: 'r', at: new Date().toISOString()};
    const [f1, f2] = [fill(2, false), fill(4, isListed)];
    appendDecisions(s.dirs.stateDir, [{...line, qty: '2', fillIds: [f1.id], fillQty: '2'}, {...line, qty: '4', fillIds: [f2.id], fillQty: '4'}]);
    const old = await spyOn(s);
    assert.deepEqual([old.qty, old.held, old.doubles], ['14', ['4'], ['SPY']], `in doubt, not booked, not covered unasked (${isListed})`);
    assert.equal(await s.ledger(settle(o, adjustment)), 0, s.text());
    assert.deepEqual(decided(s), [['same', '2', undefined], ['same', '4', 1]]);
    assert.deepEqual(await spyOn(s), {...SETTLED, qty: '14', available: '14'}, String(isListed));
    /* eslint-enable no-await-in-loop */
  }
});

test('P1: a sell in doubt that was real does not withhold exits, listed or not, in either agent\'s check', async () => {
  for(const isListed of [true, false]) {
    /* eslint-disable no-await-in-loop */
    const ex = new Exchange({prices: {SPY: 610, MSFT: 400}});
    ex.trade(spy({qty: 6}));
    ex.trade(spy({tag: 'day-c1-entry-0', qty: 4, price: 605, at: daysAgo(1)}));
    const s = setup({ex});
    const o = ex.place({tag: 'swg-c2-trim-0', symbol: 'SPY', side: 'sell', qty: 2, limit: 610, at: daysAgo(1)});
    await viewOn(s);
    ex.state.orders = ex.state.orders.filter(q => q !== o);
    assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
    ex.trade(spy({tag: 'owner-by-hand', side: 'sell', qty: 1, price: 610, at: daysAgo(0.6)}));
    assert.equal(await s.ledger([...adjustArgs({qty: '1', price: '610'}), '--none-of-these']), 0, s.text());
    if(isListed) {
      ex.state.orders.push(o);
    }
    ex.fill(o, {at: daysAgo(0.5)});
    const {status, view} = await sessionOn(s);
    assert.deepEqual([status.disputed, status.lagging, Object.keys(status.buyBlocks)], [{}, [], ['SPY']], String(isListed));
    const [position] = await view.getPositions();
    assert.equal(position.qty_available, '3', 'the sell stays reserved');
    const {m, sent} = await monitorRun(s, [hold('SPY', 615, 900)]);
    assert.deepEqual(sent.map(x => [x[0], x[1], x[3]]), [['SPY', 'sell', 3]], String(isListed));
    assert.deepEqual(m.notes.filter(n => /SHORT/.test(n.message)), []);
    assert.deepEqual(readJournal(TODAY, m.dirs.logDir).filter(e => e.event === 'hwm_skipped_sleeve_unknown'), []);
    // The day agent's own check counts it too.
    const quiet = {write: () => {}};
    const day = await openAccountSession({
      broker: ex,
      agent: getAgent('day'),
      stateDir: s.dirs.otherStateDir,
      otherStateDir: s.dirs.stateDir,
      logDir: tmp(),
      journal: quiet,
      alertCtx: {stateDir: s.dirs.otherStateDir, journal: quiet, isDry: true, notify: () => {}},
      persist: false,
    });
    await day.check();
    assert.deepEqual(day.status().disputed, {}, String(isListed));
    /* eslint-enable no-await-in-loop */
  }
});

test('P2: no buy is adjusted into either agent\'s books while an order in the symbol is in doubt', async () => {
  for(const listed of ['filled', 'hidden', 'no']) {
    /* eslint-disable no-await-in-loop */
    const {s, o, adjustment} = await doubted({side: 'buy', qty: 2, listed, isOther: true});
    const buy = adjustArgs({side: 'buy', qty: '2', price: '610'});
    const dayDirs = {...s.dirs, stateDir: s.dirs.otherStateDir, otherStateDir: s.dirs.stateDir, logDir: tmp()};
    const day = args => s.ledger(args, {agent: 'day', deps: {dirs: dayDirs}});
    const why = new RegExp(`settle-double --agent swing --order-id ${o.id}`);
    await refuses(s, () => day(buy), why);
    await refuses(s, () => s.ledger(buy), why);
    await refuses(s, () => s.ledger([...buy, '--none-of-these']), why);
    assert.equal(await day(adjustArgs({symbol: 'MSFT', side: 'buy', qty: '1', price: '400'})), 0, `another symbol ${s.text()}`);
    assert.equal(await s.ledger(settle(o, adjustment, '--not-double')), 0, s.text());
    if(listed !== 'no') {
      s.ex.hidden.clear();
      assert.equal(await day(adjustArgs({side: 'buy', qty: '1', price: '610'})), 0, `settled ${s.text()}`);
    }
    /* eslint-enable no-await-in-loop */
  }
  // An order whose symbol cannot be read could be any.
  const {s, o} = await doubted({side: 'buy', qty: 2, listed: 'hidden'});
  o.symbol = null;
  await refuses(s, () => s.ledger(adjustArgs({symbol: 'MSFT', side: 'buy', qty: '1', price: '400'})), /settle-double|--order-id/);
  const dayDirs = {...s.dirs, stateDir: s.dirs.otherStateDir, otherStateDir: s.dirs.stateDir, logDir: tmp()};
  const msft = adjustArgs({symbol: 'MSFT', side: 'buy', qty: '1', price: '400'});
  await refuses(s, () => s.ledger(msft, {agent: 'day', deps: {dirs: dayDirs}}), /settle-double --agent swing/);
  // Nor while the other agent's books cannot be read. A sell may be booked.
  const t = setup();
  fs.appendFileSync(path.join(t.dirs.otherStateDir, 'ledger.jsonl'), '{}\n');
  await refuses(t, () => t.ledger(adjustArgs({side: 'buy'})), /day.*books cannot be read/);
  assert.equal(await t.ledger(adjustArgs()), 0, t.text());
  const none = setup({dayDir: null});
  assert.equal(await none.ledger(adjustArgs({side: 'buy'})), 0, 'no other agent');
});

/**
 * @description The options of the commands that a text advises: one object per `ledger <action> ...` in it.
 * @param {string} text Text.
 * @param {string} action Action.
 * @returns {Object[]} options by name
 */
const advised = (text, action) => [...text.matchAll(new RegExp(`ledger ${action}((?: --[a-z-]+ [A-Za-z0-9.-]+)+)`, 'g'))]
  .map(m => Object.fromEntries([...m[1].matchAll(/--([a-z-]+) ([A-Za-z0-9.-]+)/g)].map(x => [x[1], x[2]])));

test('4c m1: the advice about two vanished buys can be followed: neither refuses the other\'s', async () => {
  const s = setup();
  const [x, y] = ['swg-c2-add-0', 'swg-c3-add-0']
    .map(tag => s.ex.place({tag, symbol: 'SPY', side: 'buy', qty: 3, limit: 610, at: daysAgo(1)}));
  await viewOn(s);
  s.ex.state.orders = s.ex.state.orders.filter(o => o !== x && o !== y);
  for(const {id} of [x, y]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger(['release-order', '--order-id', id, '--reason', 'lost']), 0, s.text());
  }
  const buy = (id, qty) => adjustArgs({'side': 'buy', qty, 'price': '610', 'order-id': id});
  assert.equal(await s.ledger(buy(x.id, '2')), 0, s.text());
  assert.equal(await s.ledger(buy(y.id, '2')), 0, s.text());
  s.ex.fill(x, {at: daysAgo(0.5)});
  s.ex.fill(y, {at: daysAgo(0.4)});
  const half = await sessionOn(s);
  assert.deepEqual([half.view.book().SPY.qty, half.view.possibleDoubleCounts()], ['7', []]);
  assert.equal(half.view.doubtfulOrders().length, 2);

  assert.equal(await s.ledger(['check']), 1);
  const ids = advised(s.text(), 'adjust').map(o => o['order-id']);
  assert.deepEqual(ids.sort(), [x.id, y.id].sort());
  // Nothing but the orders in doubt themselves, and no more of them than is missing.
  await refuses(s, () => s.ledger(buy(x.id, '1.5')), /only 1 /);
  await refuses(s, () => s.ledger([...adjustArgs({side: 'buy', qty: '1', price: '610'}), '--none-of-these']), /in doubt/);
  for(const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger(buy(id, '1')), 0, s.text());
  }
  const {status, view} = await sessionOn(s);
  assert.deepEqual([view.book().SPY.qty, view.heldBackFills(), status.disputed, status.buyBlocks], ['9', [], {}, {}]);
  assert.deepEqual(view.doubtfulOrders(), []);
});

test('4c m1: an order that is not in doubt itself is still refused while another is', async () => {
  const {s} = await doubted({side: 'buy', qty: 2, listed: 'filled', isOther: true});
  const o = s.ex.trade(spy({tag: 'swg-c7-add-0', qty: 1, price: 610, at: daysAgo(0.4)}));
  await viewOn(s);
  s.ex.trade(spy({tag: 'swg-c8-add-0', qty: 1, price: 610, at: daysAgo(0.3), hidden: true}));
  const lagging = s.ex.state.orders.at(-1);
  const buy = id => adjustArgs({'side': 'buy', 'qty': '1', 'price': '610', 'order-id': id});
  await refuses(s, () => s.ledger(buy(lagging.id)), /in doubt/);
  await refuses(s, () => s.ledger(buy(o.id)), /in doubt|not one of the unsettled/);
});

test('4c m1: an order in doubt of which the missing quantity is unknown has no cap: refused while another is in doubt', async () => {
  const s = setup();
  const orders = ['swg-c2-add-0', 'swg-c3-add-0']
    .map(tag => s.ex.place({tag, symbol: 'SPY', side: 'buy', qty: 3, limit: 610, at: daysAgo(1)}));
  orders.forEach(o => s.ex.fill(o, {at: daysAgo(0.5)}));
  // Alpaca loses both orders; their fills, which nobody can attribute, are dropped; the shares are adjusted as other ones.
  s.ex.state.orders = s.ex.state.orders.filter(o => !orders.includes(o));
  for(const {key} of (await sessionOn(s)).view.heldBackFills()) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger(['drop-held-back', '--key', key, '--reason', 'lost']), 0, s.text());
  }
  assert.equal(await s.ledger([...adjustArgs({side: 'buy', qty: '3', price: '610'}), '--none-of-these']), 0, s.text());
  // They come back, one with a filled quantity that cannot be read.
  s.ex.state.orders.push(...orders);
  orders[0].filled_qty = 'junk';
  const {view} = await sessionOn(s);
  const missing = Object.fromEntries(view.doubtfulOrders().map(d => [d.orderId, [d.missingQty, d.isInDoubt]]));
  assert.deepEqual(missing, {[orders[0].id]: [null, true], [orders[1].id]: ['3', true]});
  const buy = (o, qty) => adjustArgs({'side': 'buy', qty, 'price': '610', 'order-id': o.id});
  await refuses(s, () => s.ledger(buy(orders[0], '300')), /in doubt/);
  await refuses(s, () => s.ledger(buy(orders[1], '4')), /only 3 /);
});

/**
 * @description An order of swing's for 3 SPY that Alpaca lost and that was NOT released, adjusted for 2, and whose fill of 3 then
 *   appeared.
 * @param {Object} [o] {side, first (called with the setup before the order is placed)}.
 * @returns {Promise<{s: Object, o: Object}>} setup and order
 */
async function adjustedInPart({side = 'buy', first = async () => {}} = {}) {
  const s = setup();
  await first(s);
  const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side, qty: 3, limit: 610, at: daysAgo(1)});
  await viewOn(s);
  s.ex.state.orders = s.ex.state.orders.filter(x => x !== o);
  assert.equal(await s.ledger(adjustArgs({side, 'qty': '2', 'price': '610', 'order-id': o.id})), 0, s.text());
  s.ex.fill(o, {at: daysAgo(0.5)});
  return {s, o};
}

test('concern 5: the rest of a vanished order that was not released is in doubt: check says what to do, and it can be done', async () => {
  const {s, o} = await adjustedInPart();
  const {view} = await sessionOn(s);
  assert.deepEqual(view.doubtfulOrders().map(d => [d.orderId, d.missingQty, d.isInDoubt, d.isOpen]), [[o.id, '1', true, false]]);
  assert.equal(await s.ledger(['check']), 1);
  assert.deepEqual(advised(s.text(), 'adjust').map(a => a['order-id']), [o.id]);
  // Nothing else of the symbol is adjusted meanwhile, not even by the other agent.
  const other = adjustArgs({side: 'buy', qty: '1', price: '610'});
  await refuses(s, () => s.ledger(other), /in doubt/);
  const dayDirs = {...s.dirs, stateDir: s.dirs.otherStateDir, otherStateDir: s.dirs.stateDir, logDir: tmp()};
  await refuses(s, () => s.ledger(other, {agent: 'day', deps: {dirs: dayDirs}}), /in doubt/);
  const rest = qty => adjustArgs({'side': 'buy', qty, 'price': '610', 'order-id': o.id});
  await refuses(s, () => s.ledger(rest('2')), /only 1 /);
  assert.equal(await s.ledger(rest('1')), 0, s.text());
  const done = await sessionOn(s);
  assert.deepEqual([done.view.book().SPY.qty, done.view.heldBackFills(), done.view.doubtfulOrders()], ['6', [], []]);
});

test('concern 5: settle-double works for it', async () => {
  for(const side of ['buy', 'sell']) {
    /* eslint-disable no-await-in-loop */
    let spare = null;
    const first = async (s) => {
      assert.equal(await s.ledger(adjustArgs({side, qty: '1', price: '610'})), 0, s.text());
      spare = readLedger(s.dirs.stateDir).at(-1).id;
    };
    const {s, o} = await adjustedInPart({side, first});
    // While Alpaca cannot say, or still has it, it may be open.
    const inner = s.ex.getOrder.bind(s.ex);
    s.ex.getOrder = async () => {
      throw new BrokerError('down', 503, null);
    };
    await refuses(s, () => s.ledger(settle(o, spare)), /still open/);
    s.ex.getOrder = inner;
    assert.equal(await s.ledger(settle(o, spare)), 0, s.text());
    const {view} = await sessionOn(s);
    assert.deepEqual([view.heldBackFills(), view.doubtfulOrders()], [[], []], side);
    assert.equal((view.book().SPY || {qty: '0'}).qty, side === 'buy' ? '6' : '0');
    /* eslint-enable no-await-in-loop */
  }
});

test('concern 5: a vanished order whose fills its adjustments cover is not in doubt', async () => {
  const s = setup();
  const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 3, limit: 610, at: daysAgo(1)});
  await viewOn(s);
  s.ex.state.orders = s.ex.state.orders.filter(x => x !== o);
  assert.equal(await s.ledger(adjustArgs({'side': 'buy', 'qty': '2', 'price': '610', 'order-id': o.id})), 0, s.text());
  s.ex.fill(o, {qty: 1.5, at: daysAgo(0.5)});
  const {view} = await sessionOn(s);
  assert.deepEqual([view.doubtfulOrders(), view.heldBackFills()], [[], []]);
  // More of it, beyond them: 1.5 of which 0.5 is still covered.
  s.ex.fill(o, {at: daysAgo(0.4)});
  assert.deepEqual((await sessionOn(s)).view.doubtfulOrders().map(d => d.missingQty), ['1']);
});

test('4c m2: after --not-double on one of two adjustments the advice leaves it out, and can be followed to the end', async () => {
  // 6 filled; the owner had adjusted 2 and 4 without it: the 4 are other shares, the 2 are of this order.
  const {s, o, ids: [two, four], fill} = await vanished({side: 'buy', adjusted: ['2', '4']});
  fill(6, true);
  s.ex.extra.SPY = 4;
  assert.equal(await s.ledger(settle(o, two)), 0, s.text());
  assert.deepEqual(advised(s.text(), 'settle-double').map(x => x.adjustment), [four]);
  assert.equal(await s.ledger(settle(o, four, '--not-double')), 0, s.text());
  const printed = s.text().slice(s.text().lastIndexOf('settled'));
  assert.deepEqual(advised(printed, 'settle-double'), [], printed);
  const [book] = advised(printed, 'adjust');
  assert.deepEqual([book.symbol, book.side, book.qty, book['order-id']], ['SPY', 'buy', '4', o.id], printed);
  const args = Object.entries({...book, price: '610', reason: 'r'}).flatMap(([k, v]) => [`--${k}`, v]);
  assert.equal(await s.ledger(['adjust', ...args.filter((x, i) => x !== '--agent' && args[i - 1] !== '--agent')]), 0, s.text());
  assert.deepEqual(await spyOn(s), {...SETTLED, qty: '18', available: '18'});
});

test('M1, M2: an adjustment for an order covers its quantity and no more; advice and list agree on what is left', async () => {
  const start = async () => {
    const s = setup();
    const o = s.ex.place({tag: 'swg-c2-trim-0', symbol: 'SPY', side: 'sell', qty: 3, limit: 610, at: daysAgo(1)});
    await viewOn(s);
    s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
    assert.equal(await s.ledger(['release-order', '--order-id', o.id, '--reason', 'lost']), 0, s.text());
    return {s, o};
  };
  const sell = (o, qty) => adjustArgs({'qty': qty, 'price': '610', 'order-id': o.id});
  const a = await start();
  assert.equal(await a.s.ledger(sell(a.o, '1')), 0, a.s.text());
  a.s.ex.fill(a.o, {qty: 2, at: daysAgo(0.5)});
  const {status, view} = await sessionOn(a.s);
  assert.deepEqual([view.book().SPY.qty, view.heldBackFills().length, status.disputed], ['2', 1, {}]);
  assert.equal((await view.getPositions())[0].qty_available, '1', 'one more of it may be sold already');
  await refuses(a.s, () => a.s.ledger(adjustArgs({qty: '1', price: '610'})), new RegExp(`--order-id.*${a.o.id}`, 's'));
  await refuses(a.s, () => a.s.ledger(sell(a.o, '2')), /only 1 /);
  assert.equal(await a.s.ledger(sell(a.o, '1')), 0, a.s.text());
  const done = await sessionOn(a.s);
  const result = v => [v.view.book(), v.view.heldBackFills(), v.status.disputed, v.status.buyBlocks];
  assert.equal(done.view.book().SPY.qty, '1');
  assert.deepEqual(result(done).slice(1), [[], {}, {}]);

  // Two held-back rows of one order: 3 filled, 1 adjusted without it.
  const b = await start();
  assert.equal(await b.s.ledger([...adjustArgs({qty: '1', price: '610'}), '--none-of-these']), 0, b.s.text());
  b.s.ex.fill(b.o, {qty: 2, at: daysAgo(0.5)});
  b.s.ex.fill(b.o, {qty: 1, at: daysAgo(0.4)});
  const {id} = readLedger(b.s.dirs.stateDir).at(-1);
  assert.equal(await b.s.ledger(settle(b.o, id)), 0, b.s.text());
  assert.match(b.s.text(), /book the rest.*--qty 2 --order-id/s);
  await refuses(b.s, () => b.s.ledger(sell(b.o, '2.5')), /only 2 |negative/);
  assert.equal(await b.s.ledger(sell(b.o, '2')), 0, b.s.text());
  const end = await sessionOn(b.s);
  assert.deepEqual(result(end), [{}, [], {}, {}]);
});

test('M3: what can be missing of a vanished order is what the ledger does not have of it', async () => {
  const s = setup();
  const o = s.ex.place({tag: 'swg-c2-add-0', symbol: 'SPY', side: 'buy', qty: 3, limit: 610, at: daysAgo(1)});
  s.ex.fill(o, {qty: 1, at: daysAgo(1)});
  await viewOn(s);
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  const buy = qty => adjustArgs({'side': 'buy', qty, 'price': '610', 'order-id': o.id});
  await refuses(s, () => s.ledger(buy('3')), /only 2 /);
  assert.equal(await s.ledger(buy('2')), 0, s.text());
});

test('M4: settle-double takes any adjustment of the symbol and side with shares left, for a finished order with some missing', async () => {
  const start = async (side) => {
    const s = setup();
    assert.equal(await s.ledger(adjustArgs({side, qty: '2', price: '610'})), 0, s.text());
    const {id} = readLedger(s.dirs.stateDir).at(-1);
    const o = s.ex.trade(spy({tag: 'swg-c2-add-0', side, qty: 2, price: 610, at: daysAgo(0.5), hidden: true}));
    return {s, o, id};
  };
  const {s, o, id} = await start('buy');
  await refuses(s, () => s.ledger(settle(o, id, '--not-double')), /was not said/);
  assert.equal(await s.ledger(settle(o, id)), 0, s.text());
  s.ex.hidden.clear();
  const {view, status} = await sessionOn(s);
  assert.deepEqual([view.book().SPY.qty, view.laggingOrders(), status.disputed, status.buyBlocks], ['5', [], {}, {}]);
  // Its shares are taken now; another side, another symbol or a named one never had any.
  const again = s.ex.trade(spy({tag: 'swg-c3-add-0', qty: 1, price: 610, at: daysAgo(0.4), hidden: true}));
  await refuses(s, () => s.ledger(settle(again, id)), /is not in doubt/);
  const t = await start('sell');
  const buy = t.s.ex.trade(spy({tag: 'swg-c3-add-0', qty: 1, price: 610, at: daysAgo(0.4), hidden: true}));
  await refuses(t.s, () => t.s.ledger(settle(buy, t.id)), /no adjustment|is not in doubt/);
  const u = await start('buy');
  assert.equal(await u.s.ledger(adjustArgs({'side': 'buy', 'qty': '1', 'price': '610', 'order-id': u.o.id})), 0, u.s.text());
  const named = readLedger(u.s.dirs.stateDir).find(l => l.orderId === u.o.id && l.type === 'adjustment').id;
  await refuses(u.s, () => u.s.ledger(settle(u.o, named)), /no adjustment/);
  assert.equal(await u.s.ledger(settle(u.o, u.id)), 0, u.s.text());
});

test('the drop prompt says what to do with a row that was the agent\'s, and what can hide a gap', async () => {
  const s = setup();
  const o = s.ex.trade(spy({tag: 'mystery', qty: 2, at: daysAgo(0.1)}));
  s.ex.state.orders = s.ex.state.orders.filter(q => q !== o);
  assert.equal(await s.ledger(['drop-held-back', '--key', `id fill-${o.id}-2`, '--reason', 'r']), 0);
  assert.match(s.shown[0], /ledger adjust --order-id[^]*instead[^]*your own shares[^]*hide/i);
});

// ---------------------------------------------------------------- migrate

/**
 * @description Swing's state as it is before the migration, with a report.
 * @param {Object} [o] {report ({day, sleeveEquityUsd} or null), ...setup}.
 * @returns {Object} setup
 */
function unmigrated({report = {day: etDaysAgo(1), sleeveEquityUsd: 4321.09}, ...over} = {}) {
  const s = setup({dayDir: null, ...over});
  ['ledger.jsonl', 'sleeve-close.json'].forEach(f => fs.rmSync(path.join(s.dirs.stateDir, f)));
  // A session on any day asked about.
  s.ex.getCalendar = async a => [{date: a, open: '09:30', close: '16:00'}];
  if(report) {
    fs.writeFileSync(path.join(s.dirs.reportDir, `${report.day}.json`), JSON.stringify(report));
  }
  return s;
}
const closeOf = dir => JSON.parse(fs.readFileSync(path.join(dir, 'sleeve-close.json'), 'utf8'));

test('migrate: dry by default: proves what it would write, and writes nothing', async () => {
  const s = unmigrated();
  const before = [s.dirs.stateDir, s.dirs.logDir, s.dirs.reportDir].map(contents);
  assert.equal(await s.ledger(['migrate'], {isTTY: false}), 0, s.text());
  assert.deepEqual([s.dirs.stateDir, s.dirs.logDir, s.dirs.reportDir].map(contents), before);
  assert.match(s.text(), /1 fill/);
  assert.match(s.text(), /SPY.*3.*=.*3.*600.*=.*600/s);
  assert.match(s.text(), /realized P&L.*0.*=.*0/i);
  assert.match(s.text(), new RegExp(`sleeve-close\\.json.*4321\\.09.*${etDaysAgo(1)}`));
  assert.match(s.text(), /nothing was written/i);
});

test('migrate --apply: typed, backed up, ledger and close written, and the next run trades on it', async () => {
  const s = unmigrated();
  const before = contents(s.dirs.stateDir);
  await refuses(s, () => s.ledger(['migrate', '--apply'], {isTTY: false}), /interactive terminal/);
  await refuses(s, () => s.ledger(['migrate', '--apply'], {deps: {confirm: async () => 'y'}}), /confirmation failed/);
  assert.equal(await s.ledger(['migrate', '--apply']), 0, s.text());
  assert.deepEqual(readLedger(s.dirs.stateDir).map(l => [l.symbol, l.qty]), [['SPY', '3']]);
  assert.deepEqual(closeOf(s.dirs.stateDir), {date: etDaysAgo(1), equityUsd: 4321.09});
  assert.equal(contents(s.dirs.stateDir)['cost-basis.json'], before['cost-basis.json']);
  const [dir] = backups(s);
  assert.match(dir, /^migrate\.\d{8}T\d{9}Z$/);
  assert.deepEqual(contents(path.join(s.dirs.stateDir, 'backups', dir)), before);
  assert.equal(events(s, 'ledger_migrated').length, 1);
  assert.equal(events(s, 'sleeve_close_seeded').length, 1);
  assert.equal(await s.ledger(['check']), 1, 'day has shares but no state here');
  await assert.rejects(s.ledger(['migrate', '--apply']), /already exists/);
  const session = await openAccountSession({
    broker: s.ex,
    agent: getAgent('swing'),
    stateDir: s.dirs.stateDir,
    logDir: s.dirs.logDir,
    journal: {write: () => {}},
    alertCtx: {stateDir: s.dirs.stateDir, journal: {write: () => {}}, isDry: true, notify: () => {}},
    persist: true,
  });
  assert.equal(session.failed, false);
  assert.equal(session.view.book().SPY.qty, '3');
});

test('migrate: a mismatch refuses, dry and applied, and says what differs', async () => {
  for(const change of [
    c => ({...c, book: {SPY: {qty: 3.000000002, avgCost: 600}}}),
    c => ({...c, book: {SPY: {qty: 3, avgCost: 600.00001}}}),
    c => ({...c, sleeve: {...c.sleeve, realizedPnlUsd: 0.01}}),
    c => ({...c, book: {...c.book, MSFT: {qty: 1, avgCost: 1}}}),
  ]) {
    const s = unmigrated();
    const file = path.join(s.dirs.stateDir, 'cost-basis.json');
    fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, 'utf8')))));
    // eslint-disable-next-line no-await-in-loop
    await refuses(s, () => s.ledger(['migrate']), /migration refused: .*(SPY|MSFT|realized)/);
    // eslint-disable-next-line no-await-in-loop
    await refuses(s, () => s.ledger(['migrate', '--apply']), /migration refused/);
  }
});

test('migrate --apply: fills that arrive while the owner types are not written unseen', async () => {
  const s = unmigrated();
  const confirm = async (text) => {
    s.ex.trade(spy({tag: 'swg-c2-add-0', qty: 1, at: new Date()}));
    const file = path.join(s.dirs.stateDir, 'cost-basis.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({...c, book: {SPY: {qty: 4, avgCost: 600}}}));
    return /Type "([^"]+)"/.exec(text)[1];
  };
  await assert.rejects(s.ledger(['migrate', '--apply'], {deps: {confirm}}), /changed since/);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, 'ledger.jsonl')), false);
  assert.equal(fs.existsSync(path.join(s.dirs.stateDir, 'sleeve-close.json')), false);
});

test('migrate --state-dir: a rehearsal writes only inside the copy', async () => {
  const s = unmigrated();
  const copy = tmp();
  fs.cpSync(s.dirs.stateDir, copy, {recursive: true});
  const others = () => [s.dirs.stateDir, s.dirs.logDir, s.dirs.reportDir].map(contents);
  const before = others();
  assert.equal(await s.ledger(['migrate', '--state-dir', copy]), 0, s.text());
  assert.equal(fs.existsSync(path.join(copy, 'ledger.jsonl')), false);
  assert.equal(await s.ledger(['migrate', '--state-dir', copy, '--apply']), 0, s.text());
  assert.deepEqual(others(), before);
  assert.equal(readLedger(copy).length, 1);
  assert.equal(closeOf(copy).equityUsd, 4321.09);
  assert.equal(readJournal(TODAY, path.join(copy, 'logs')).filter(e => e.event === 'ledger_migrated').length, 1);
  assert.match(s.shown.at(-1), new RegExp(copy));
  assert.equal(await s.ledger(['check', '--state-dir', copy]), 1);
  assert.match(s.text(), /swing: cost-basis\.json and ledger\.jsonl agree/);
  // The trader's own directories are never a copy; nor is one whose backups or logs point elsewhere.
  for(const dir of [path.join(__dirname, '..', 'state'), path.join(__dirname, '..'), path.join(__dirname, '..', '..')]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(s.ledger(['migrate', '--state-dir', dir]), /copy|does not exist/);
  }
  // Nor is the state directory of another checkout: limits lie beside it.
  const elsewhere = path.join(tmp(), 'state');
  fs.cpSync(s.dirs.stateDir, elsewhere, {recursive: true});
  fs.writeFileSync(path.join(elsewhere, '..', 'risk-limits.json'), '{}');
  const asItWas = contents(elsewhere);
  await assert.rejects(s.ledger(['migrate', '--state-dir', elsewhere, '--apply']), /copy/);
  assert.deepEqual(contents(elsewhere), asItWas);
  // Or anything inside one, however deep, and a checkout's own directory around it.
  const deep = path.join(elsewhere, 'a', 'b');
  fs.cpSync(s.dirs.stateDir, deep, {recursive: true});
  const checkout = tmp();
  fs.mkdirSync(path.join(checkout, 'agentic-trader'));
  fs.writeFileSync(path.join(checkout, 'agentic-trader', 'cli.js'), '');
  const inside = path.join(checkout, 'docs', 'state');
  fs.cpSync(s.dirs.stateDir, inside, {recursive: true});
  const direct = tmp();
  fs.cpSync(s.dirs.stateDir, direct, {recursive: true});
  fs.writeFileSync(path.join(direct, 'risk-limits.json'), '{}');
  const alias = path.join(tmp(), 'alias');
  fs.symlinkSync(deep, alias);
  for(const dir of [deep, inside, checkout, direct, alias]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(s.ledger(['migrate', '--state-dir', dir]), /copy/, dir);
  }
  const link = path.join(tmp(), 'link');
  fs.symlinkSync(path.join(__dirname, '..', 'src'), link);
  await assert.rejects(s.ledger(['migrate', '--state-dir', link]), /copy/);
  const tricky = tmp();
  fs.cpSync(s.dirs.stateDir, tricky, {recursive: true});
  fs.symlinkSync(s.dirs.reportDir, path.join(tricky, 'backups'));
  await assert.rejects(s.ledger(['migrate', '--state-dir', tricky, '--apply']), /symbolic link/);
  assert.deepEqual(others(), before);
});

test('migrate: the close is seeded only from a report of an earlier day, or of today after its close', async () => {
  const at = iso => ({now: () => new Date(iso)});
  // Wednesday 2026-12-02; the session closes 16:00 ET (21:00 UTC).
  const day = '2026-12-02';
  const evening = at('2026-12-02T22:00:00Z');
  const written = (s, name, iso) => {
    const file = path.join(s.dirs.reportDir, name);
    fs.utimesSync(file, new Date(iso), new Date(iso));
  };
  // Fixed dates: the fill is from 2026-11-27, the sleeve from 2026-11-23.
  const fixed = () => {
    const ex = new Exchange({prices: {SPY: 610}});
    ex.trade(spy({at: new Date('2026-11-27T15:00:00Z')}));
    return ex;
  };
  const startOn = (s, date) => {
    const file = path.join(s.dirs.stateDir, 'cost-basis.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"startDate":"[^"]+"/, `"startDate":"${date}"`));
  };
  const seeded = async (report, deps, change = () => {}) => {
    const s = unmigrated({report, ex: fixed(), ...deps});
    startOn(s, '2026-11-23');
    s.ex.getCalendar = async (a, b) => [day, '2026-12-01', '2026-11-25', '2026-01-05']
      .map(date => ({date, open: '09:30', close: '16:00'})).filter(r => r.date >= a && r.date <= b);
    if(report) {
      written(s, `${report.day}.json`, '2026-12-02T21:30:00Z');
    }
    change(s);
    assert.equal(await s.ledger(['migrate', '--apply']), 0, s.text());
    const file = path.join(s.dirs.stateDir, 'sleeve-close.json');
    return {close: fs.existsSync(file) ? closeOf(s.dirs.stateDir) : null, text: s.text()};
  };
  const good = {day, sleeveEquityUsd: 4000};
  const none = async (report, deps, change) => {
    const r = await seeded(report, deps, change);
    assert.equal(r.close, null, r.text);
    assert.match(r.text, /buys will wait/);
  };
  const ok = async (report, deps, change) => {
    assert.deepEqual((await seeded(report, deps, change)).close, {date: report.day, equityUsd: 4000});
  };
  await ok(good, evening);
  await ok({...good, day: '2026-12-01'}, evening);
  assert.match((await seeded({...good, day: '2026-12-01'}, evening)).text, /2026-12-02T21:30:00\.000Z/, 'when it was made');
  // Made during its own session, or on a day without one: not a close.
  await none({...good, day: '2026-12-01'}, evening, s => written(s, '2026-12-01.json', '2026-12-01T19:00:00Z'));
  await none({...good, day: '2026-11-28'}, evening);
  const extra = (d, equity = 4000) => (s) => {
    fs.writeFileSync(path.join(s.dirs.reportDir, `${d}.json`), JSON.stringify({day: d, sleeveEquityUsd: equity}));
    written(s, `${d}.json`, `${d}T22:00:00Z`);
  };
  // The newest is of a day without a session: the newest of a session day within 5 days counts instead.
  const back = await seeded({day: '2026-11-29', sleeveEquityUsd: 9}, at('2026-11-30T12:00:00Z'), extra('2026-11-25'));
  assert.deepEqual(back.close, {date: '2026-11-25', equityUsd: 4000});
  assert.match(back.text, /2026-11-29.*no session/);
  await none({day: '2026-11-29', sleeveEquityUsd: 9}, evening, extra('2026-11-25')); // more than 5 days ago
  await none({day: '2026-11-29', sleeveEquityUsd: 9}, at('2026-11-30T12:00:00Z'), extra('2026-11-25', null));
  await none({day: '2026-11-29', sleeveEquityUsd: 9}, at('2026-11-30T12:00:00Z'), (s) => {
    extra('2026-11-25')(s);
    s.ex.getCalendar = async () => {
      throw new BrokerError('down', 503, null);
    };
  });
  await none(good, at('2026-12-02T20:00:00Z')); // during the session
  await none(good, evening, s => written(s, `${day}.json`, '2026-12-02T20:59:00Z')); // made before the close
  await none(good, evening, (s) => { // the file was copied since: the journal knows when it was made
    fs.writeFileSync(path.join(s.dirs.logDir, `${day}.jsonl`), `${JSON.stringify({ts: '2026-12-02T19:00:00Z', event: 'report'})}\n`);
  });
  await ok(good, evening, (s) => {
    fs.writeFileSync(path.join(s.dirs.logDir, `${day}.jsonl`), `${JSON.stringify({ts: '2026-12-02T19:00:00Z', event: 'report'})}\n`
      + `${JSON.stringify({ts: '2026-12-02T21:20:00Z', event: 'report'})}\n`);
  });
  await ok(good, at('2026-12-02T22:00:00Z'), (s) => { // a half day
    s.ex.getCalendar = async () => [{date: day, open: '09:30', close: '13:00'}];
  });
  for(const calendar of [async () => [], async () => [{date: day}], async () => [{date: day, close: 'x'}], async () => {
    throw new BrokerError('down', 503, null);
  }]) {
    // eslint-disable-next-line no-await-in-loop
    await none(good, evening, (s) => {
      s.ex.getCalendar = calendar;
    });
  }
  await none(null, evening);
  await none({day, sleeveEquityUsd: null}, evening);
  await none({day: '2026-12-01', sleeveEquityUsd: 'x'}, evening);
  await none({day: '2026-01-05', sleeveEquityUsd: 4000}, evening); // before the sleeve started
  await none(null, evening, s => fs.writeFileSync(
    path.join(s.dirs.reportDir, '2026-12-01.json'),
    JSON.stringify({day: '2026-11-30', sleeveEquityUsd: 4000}),
  ));
  // The newest report decides, even when it says nothing.
  await none({...good, day: '2026-12-01'}, evening, (s) => {
    fs.writeFileSync(path.join(s.dirs.reportDir, '2026-12-02.json'), JSON.stringify({day, sleeveEquityUsd: null}));
  });
  // Old, but the only one: seeded, and said to be too old.
  const old = await seeded({day: '2026-11-25', sleeveEquityUsd: 4000}, evening);
  assert.equal(old.close.date, '2026-11-25');
  assert.match(old.text, /buys will wait/);
  // A close on record is never replaced.
  const s = unmigrated();
  fs.writeFileSync(path.join(s.dirs.stateDir, 'sleeve-close.json'), JSON.stringify({date: etDaysAgo(2), equityUsd: 7}));
  assert.equal(await s.ledger(['migrate', '--apply']), 0);
  assert.equal(closeOf(s.dirs.stateDir).equityUsd, 7);
});

test('migrate --apply: a crash after the backup or the close leaves a state that migrates again', async () => {
  for(const at of ['backup', 'close']) {
    const s = unmigrated();
    const onStep = (step) => {
      if(step === at) {
        throw new Error('crash');
      }
    };
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(s.ledger(['migrate', '--apply'], {deps: {onStep}}), /crash/);
    assert.equal(fs.existsSync(path.join(s.dirs.stateDir, 'ledger.jsonl')), false);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await s.ledger(['migrate', '--apply']), 0, s.text());
    assert.equal(readLedger(s.dirs.stateDir).length, 1);
    assert.equal(closeOf(s.dirs.stateDir).equityUsd, 4321.09);
  }
});

test('migrate: another agent, or a broker that fails, writes nothing', async () => {
  const s = unmigrated();
  await refuses(s, () => s.ledger(['migrate'], {agent: 'day'}), /only swing/);
  s.ex.getFillActivitiesSince = async () => {
    throw new BrokerError('down', 503, null);
  };
  await refuses(s, () => s.ledger(['migrate', '--apply']), /down/);
});
