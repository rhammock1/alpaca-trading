/*
 * Swing on an account the day agent trades too: swing's numbers, decisions, orders and files are what they would be if the
 * day agent did not exist. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runReport} = require('../src/report');
const {runWeeklyReview} = require('../src/review');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const h = require('./account-run-helpers');
const {Exchange, migratedState, daySync, swingOn, daysAgo} = require('./exchange');

const {buy, hold, writePlan, decision} = h;
const PRICES = {SPY: 600, MSFT: 400, NVDA: 180, XOM: 100, AAPL: 200};
const SYMBOLS = Object.keys(PRICES);

/**
 * @description A repeatable source of numbers.
 * @param {number} seed Seed.
 * @returns {Function} () => number in [0, 1)
 */
function random(seed) {
  let x = (seed * 2654435761) % 4294967296;
  return () => {
    x = ((x * 1664525) + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

/**
 * @description Text without what differs between any two runs: ids with a clock in them, times and digests.
 * @param {string} text Text.
 * @returns {string} text
 */
const normal = text => text
  .replace(/\b(mn|ci|rv)\d{14}[0-9a-f]{4}/g, '$1RUN')
  .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME')
  .replace(/"waitedMs":\d+/g, '"waitedMs":0')
  .replace(/"sha256":"[0-9a-f]{64}"/g, '"sha256":"X"');

/**
 * @description A value with its keys, and its lists, in a fixed order. Sells that wait for a cancel go out after the others,
 *   which is the one thing about the order of events the other agent may change.
 * @param {*} v Value.
 * @returns {*} sorted copy
 */
function sorted(v) {
  if(Array.isArray(v)) {
    return v.map(sorted).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  if(v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])]));
  }
  return v;
}

/**
 * @description An agent's state files, normalized. order-agent.json remembers who placed which order, the other agent's
 *   too; those answers are the one thing that may differ.
 * @param {string} dir State directory.
 * @returns {Object} file -> text
 */
function stateOf(dir) {
  const out = {};
  for(const name of fs.readdirSync(dir).filter(n => fs.statSync(path.join(dir, n)).isFile()).sort()) {
    const text = normal(fs.readFileSync(path.join(dir, name), 'utf8'));
    const rows = text.split('\n').filter(Boolean);
    const value = name.endsWith('.jsonl') ? rows.map(r => JSON.parse(r)) : JSON.parse(text);
    if(name === 'order-agent.json') {
      Object.keys(value).filter(k => value[k] === 'day').forEach(k => delete value[k]);
    }
    out[normal(name)] = sorted(value);
  }
  return out;
}

// What a journal may say about the rest of the account.
const ACCOUNT_EVENTS = new Set(['attribution', 'order_cancelled']);
const ACCOUNT_FIELDS = ['ts', 'equity', 'lastEquity', 'cash', 'settledCashUsd'];

/**
 * @description Swing's journal, normalized, without what is about the account rather than swing.
 * @param {Object} dirs Directories.
 * @returns {string[]} records
 */
const journalOf = dirs => readJournal(etDate(), dirs.logDir).filter(r => !ACCOUNT_EVENTS.has(r.event)).map((r) => {
  const copy = {...r};
  ACCOUNT_FIELDS.forEach(k => delete copy[k]);
  return normal(JSON.stringify(copy));
}).sort();

/**
 * @description The day agent (and its order placing) doing something at random.
 * @param {Exchange} ex Exchange.
 * @param {Function} rnd Random source.
 * @param {Object} day {holds: Map of symbol -> whole shares, n}.
 */
function dayActs(ex, rnd, day) {
  day.n += 1;
  const pick = list => list[Math.floor(rnd() * list.length)];
  const symbol = pick(SYMBOLS);
  const price = ex.state.prices[symbol] * (0.9 + (rnd() * 0.2));
  const tag = kind => `day-c${day.n}-${kind}-0`;
  const hidden = rnd() < 0.3; // its activity is published late
  const have = day.holds.get(symbol) || 0;
  const roll = rnd();
  if(roll < 0.4 || (!have && roll < 0.6)) {
    const qty = 1 + Math.floor(rnd() * 5);
    ex.trade({tag: tag('entry'), symbol, side: 'buy', qty, price: Number(price.toFixed(2)), hidden});
    day.holds.set(symbol, have + qty);
  } else if(roll < 0.6) {
    const qty = 1 + Math.floor(rnd() * have);
    ex.trade({tag: tag('target'), symbol, side: 'sell', qty, price: Number(price.toFixed(2)), hidden});
    day.holds.set(symbol, have - qty);
  } else if(roll < 0.85) {
    ex.place({tag: tag('entry'), symbol, side: 'buy', qty: 2, limit: Number((price / 2).toFixed(2))}); // stays open
  } else if(have && symbol !== 'NVDA') { // swing buys NVDA: an open sell of it is the one thing that holds swing back
    ex.place({tag: tag('target'), symbol, side: 'sell', qty: 1, limit: Number((price * 2).toFixed(2))});
    day.holds.set(symbol, have - 1); // reserved
  }
  if(rnd() < 0.5) {
    ex.hidden.forEach(id => id.startsWith('fill-b') && rnd() < 0.5 && ex.hidden.delete(id));
  }
}

/**
 * @description Swing's fortnight: several runs with prices, fills, a check-in, a review and a report, all decided by the
 *   seed alone.
 * @param {number} seed Seed.
 * @param {boolean} withDay Whether the day agent trades the account too.
 * @returns {Promise<Object>} everything swing did and wrote
 */
async function live(seed, withDay) {
  const rnd = random(seed);
  const dayRnd = random(seed + 7919);
  const ex = new Exchange({prices: {...PRICES}});
  const at = daysAgo(5);
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.3, price: 610, at});
  ex.trade({tag: 'swg-c1-entry-1', symbol: 'MSFT', side: 'buy', qty: 0.3, price: 390, at});
  ex.trade({tag: 'swg-c1-entry-2', symbol: 'XOM', side: 'buy', qty: 1, price: 105, at});
  const stateDir = migratedState(ex, 'swing');
  const dayDir = withDay ? migratedState(ex, 'day') : null;
  const day = {holds: new Map(), n: 0};
  const contexts = [];
  const answer = async (ctx) => {
    contexts.push(normal(JSON.stringify(ctx)));
    return decision([]);
  };
  const s = swingOn(ex, {stateDir, dayDir, engine: {kind: 'test', checkIn: answer, review: answer}});
  writePlan(s.dirs, [hold('SPY', 560, 660), hold('MSFT', 370, 430), hold('XOM', 80, 130), buy('NVDA', 185, 300)]);
  const results = [];
  const between = async () => {
    for(let i = 0; withDay && i < 1 + Math.floor(dayRnd() * 4); i += 1) {
      dayActs(ex, dayRnd, day);
    }
    if(withDay && dayRnd() < 0.5) {
      await daySync(ex, dayDir);
    }
  };
  /* eslint-disable no-await-in-loop */
  for(let run = 0; run < 4; run += 1) {
    await between();
    const {haltReasons, buyHaltReasons, submitted, approved, rejected, checkIns, halted} = await runMonitor(s);
    results.push({haltReasons, buyHaltReasons, submitted, approved, rejected, checkIns, halted});
    await between();
    // What swing sent fills, wholly or in part, at its limit.
    const draws = Object.fromEntries(SYMBOLS.map(x => [x, [rnd(), rnd()]]));
    for(const o of ex.open.filter(x => x.client_order_id.startsWith('swg-'))) {
      const [size, late] = draws[o.symbol];
      ex.fill(o, {qty: size < 0.3 ? Number((Number(o.qty) / 2).toFixed(4)) : undefined, hidden: late < 0.2});
    }
    if(rnd() < 0.7) {
      ex.hidden.forEach(id => id.startsWith('fill-a') && ex.hidden.delete(id));
    }
    for(const symbol of SYMBOLS) {
      const move = rnd();
      ex.state.prices[symbol] = Number((ex.state.prices[symbol] * (0.94 + (move * 0.11))).toFixed(2));
    }
  }
  await between();
  const review = await runWeeklyReview(s);
  await between();
  const report = await runReport(s);
  /* eslint-enable no-await-in-loop */
  return {
    results,
    sent: ex.sent.map(o => JSON.stringify(o)).sort(),
    cancelled: ex.cancelled.length,
    others: ex.state.orders.filter(o => o.client_order_id.startsWith('day-')).length,
    review: [review.accepted, review.rejected, review.halted],
    report: normal(report.md).split('\n').sort(),
    phone: report.lines,
    contexts,
    state: stateOf(stateDir),
    journal: journalOf(s.dirs),
    notes: s.notes.map(n => normal(n.message)).sort(),
  };
}

test('property: whatever the day agent does, swing\'s decisions, orders, figures and files are those of a run without it', async () => {
  const seen = {sells: 0, buys: 0, cancels: 0, contexts: 0, losses: 0};
  for(let seed = 1; seed <= 25; seed += 1) {
    // eslint-disable-next-line no-await-in-loop
    const [alone, shared] = await Promise.all([live(seed, false), live(seed, true)]);
    assert.ok(shared.others > 5, 'the day agent traded');
    for(const key of ['results', 'sent', 'review', 'report', 'phone', 'contexts', 'state', 'journal', 'notes']) {
      assert.deepEqual(shared[key], alone[key], `seed ${seed}: ${key}`);
    }
    seen.sells += alone.sent.filter(o => /"sell"/.test(o)).length;
    seen.buys += alone.sent.filter(o => /"buy"/.test(o)).length;
    seen.cancels += shared.cancelled;
    seen.contexts += alone.contexts.length;
    seen.losses += alone.notes.filter(n => /^Loss/.test(n)).length;
  }
  assert.ok(Object.values(seen).every(n => n > 5), `it must see everything happen: ${JSON.stringify(seen)}`);
});
