/*
 * A day run killed (SIGKILL) before and after every request it makes and at every state file it replaces; the runs after it put
 * everything right. Each killed run is a process of its own, on a fixture exchange in a file. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {agentOfClientOrderId} = require('../src/agents');
const {readLedger, parseQty} = require('../src/lots');
const {tmp} = require('./exchange');
const {DayMarket, buyOf, dayOn, et, loadMarket, marketText} = require('./day-market');

const MON = '2026-11-23';
const CHILD = path.join(__dirname, 'fixtures', 'day-run-child.js');
const LANES = 6;

/**
 * @description Runs a child to its end.
 * @param {string} file Its arguments.
 * @returns {Promise<string|null>} the signal that ended it
 */
const ended = file => new Promise((resolve) => {
  spawn(process.execPath, [CHILD, file], {stdio: 'ignore'}).on('exit', (code, signal) => resolve(signal));
});

/**
 * @description The day agent just before a run with everything to do: NVDA's resting stop is to be priced again, MSFT's target
 *   is reached, JPM's entry is over and JPM's order open, AAPL is to be bought, and swing has an open buy of MSFT in the way.
 * @param {Object} t Test context.
 * @returns {Promise<Object>} see dayOn
 */
async function busy(t) {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:30')});
  const d = dayOn(new DayMarket(), {t});
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'MSFT'), buyOf(d.ex, 'XOM', {horizon: 'two_day'})]);
  d.ex.frozen.add('NVDA').add('JPM').add('AAPL');
  await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'JPM')]);
  d.ex.state.prices.NVDA = 174;
  await d.runAt(MON, '12:10');
  // The 12:15 session's plan, without a run of its own after it.
  const {submitOrder, cancelOrder} = d.ex;
  const notYet = async () => {
    throw new Error('not yet');
  };
  Object.assign(d.ex, {submitOrder: notYet, cancelOrder: notYet});
  await d.sessionAt(MON, '12:16', [buyOf(d.ex, 'AAPL')]);
  Object.assign(d.ex, {submitOrder, cancelOrder});
  Object.assign(d.ex.state.prices, {NVDA: 165, MSFT: 425});
  d.ex.place({tag: 'swg-z-add-0', symbol: 'MSFT', side: 'buy', qty: 1, limit: 300});
  d.at(MON, '12:22');
  return d;
}

/**
 * @description A copy of everything, for one killed run.
 * @param {Object} d From dayOn.
 * @param {Object} kill See day-run-child.js.
 * @returns {Object} {dirs, file, market, calls}
 */
function copyOf(d, kill) {
  const root = tmp();
  const dirs = {stateDir: path.join(root, 'state'), logDir: path.join(root, 'logs')};
  fs.cpSync(d.dirs.stateDir, dirs.stateDir, {recursive: true});
  fs.cpSync(d.dirs.logDir, dirs.logDir, {recursive: true});
  const [file, market, calls] = ['args.json', 'market.json', 'calls.json'].map(f => path.join(root, f));
  fs.writeFileSync(market, marketText(d.ex));
  fs.writeFileSync(file, JSON.stringify({dirs, market, calls, now: Date.now(), kill}));
  return {dirs, file, market, calls};
}

/**
 * @description The runs after a killed one, and what must hold then.
 * @param {Object} t Test context.
 * @param {Object} c From copyOf.
 * @param {string} label For messages.
 * @returns {Promise<void>} Resolves when it does.
 */
async function recovered(t, c, label) {
  const ex = loadMarket(new DayMarket(), fs.readFileSync(c.market, 'utf8'));
  const d = dayOn(ex, {t, dirs: c.dirs});
  const of = id => ex.state.orders.filter(o => agentOfClientOrderId(o.client_order_id) === id);
  const net = symbol => ex.state.fills.filter(f => f.symbol === symbol && of('day').some(o => o.id === f.order_id))
    .reduce((sum, f) => sum + (f.side === 'buy' ? parseQty(f.qty) : -parseQty(f.qty)), 0n);
  /* eslint-disable no-await-in-loop */
  for(const time of ['12:27', '12:32', '12:37', '12:42']) {
    const out = await d.runAt(MON, time);
    assert.equal(out.halted, undefined, `${label} ${time}: ${JSON.stringify(out)}`);
    const open = ex.open.filter(o => agentOfClientOrderId(o.client_order_id) === 'day').map(o => `${o.symbol} ${o.side}`);
    assert.equal(new Set(open).size, open.length, `${label}: open twice: ${open}`);
    if(time === '12:32') {
      ['NVDA', 'MSFT', 'AAPL', 'JPM'].forEach(s => ex.frozen.delete(s));
      ex.step();
    }
  }
  /* eslint-enable no-await-in-loop */
  assert.deepEqual([net('NVDA'), net('MSFT'), net('JPM')], [0n, 0n, 0n], `${label}: what was due is sold, what was over is not bought`);
  assert.ok(net('XOM') > 0n, label);
  // Bought at most once: at its plan's price, or not at all if its session was over by then.
  const aapl = of('day').filter(o => o.symbol === 'AAPL' && Number(o.filled_qty) > 0);
  assert.equal(aapl.length, 1, `${label}: AAPL`);
  const sells = s => of('day').filter(o => o.symbol === s && o.side === 'sell' && Number(o.filled_qty) > 0);
  assert.deepEqual([sells('NVDA').length, sells('MSFT').length], [1, 1], label);
  const ids = ex.state.orders.map(o => o.client_order_id);
  assert.equal(new Set(ids).size, ids.length, label);
  // The books have each fill once.
  const book = new Map();
  const signed = l => (l.side === 'buy' ? parseQty(l.qty) : -parseQty(l.qty));
  readLedger(c.dirs.stateDir).forEach(l => book.set(l.symbol, (book.get(l.symbol) || 0n) + signed(l)));
  book.forEach((units, symbol) => assert.equal(units, net(symbol), `${label}: the ledger's ${symbol}`));
  const basis = JSON.parse(fs.readFileSync(path.join(c.dirs.stateDir, 'cost-basis.json'), 'utf8'));
  assert.deepEqual(Object.keys(basis.book).sort(), ['AAPL', 'XOM'], label);
  assert.equal(basis.sleeve.realizedUnknown, false, label);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.dirs.stateDir, 'day-run.json'), 'utf8')).pendingExits, [], label);
  assert.deepEqual(fs.readdirSync(c.dirs.stateDir).filter(f => f.endsWith('.lock')), [], label);
  assert.equal(readLedger(c.dirs.stateDir).find(l => l.symbol === 'NVDA' && l.side === 'sell').exitReason, 'stop', label);
}

test('killed at any point of a run, the next runs finish it and nothing is done twice', async (t) => {
  const d = await busy(t);
  const whole = copyOf(d, null);
  assert.equal(await ended(whole.file), null);
  const {out, calls, renames} = JSON.parse(fs.readFileSync(whole.calls, 'utf8'));
  // The scene does what it says: both agents' cancels, a sell, a replaced exit, an expired entry and a buy.
  assert.deepEqual([out.submitted, out.cancelled], [3, 2], JSON.stringify(out));
  assert.equal(calls.filter(c => c === 'cancelOrder').length, 3);
  assert.ok(calls.length > 25 && renames > 4, `${calls.length} calls, ${renames} renames`);
  const kills = [
    ...calls.map((c, i) => ({point: 'before', n: i + 1})),
    ...calls.map((c, i) => ({point: 'after', n: i + 1})).filter(({n}) => /^(submit|cancel)Order$/.test(calls[n - 1])),
    ...Array.from({length: renames}, (_, i) => ({point: 'rename', n: i + 1})),
  ];
  const copies = kills.map(kill => ({kill, ...copyOf(d, kill)}));
  const queue = [...copies];
  const signals = new Map();
  await Promise.all(Array.from({length: LANES}, async () => {
    while(queue.length) {
      const c = queue.shift();
      // eslint-disable-next-line no-await-in-loop
      signals.set(c, await ended(c.file));
    }
  }));
  const killed = copies.filter(c => signals.get(c) === 'SIGKILL');
  t.diagnostic(`${killed.length} of ${copies.length} killed: ${calls.length} requests, ${renames} renames`);
  assert.ok(killed.length >= copies.length - 3, `${killed.length} of ${copies.length} were killed`);
  for(const c of killed) {
    d.at(MON, '12:22');
    // eslint-disable-next-line no-await-in-loop
    await recovered(t, c, `killed ${c.kill.point} ${c.kill.n} (${calls[c.kill.n - 1]})`);
  }
});
