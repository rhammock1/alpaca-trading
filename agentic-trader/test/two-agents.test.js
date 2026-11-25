/*
 * Swing on an account that the day agent and the owner trade too: swing's numbers, decisions, orders and files are what they
 * would be if they did not. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runReport} = require('../src/report');
const {runWeeklyReview} = require('../src/review');
const {readJournal} = require('../src/journal');
const {BrokerError} = require('../src/broker');
const h = require('./account-run-helpers');
const {Exchange, migratedState, daySync, swingOn, daysAgo} = require('./exchange');

const {buy, hold, writePlan, decision} = h;
const BASE = Date.parse('2026-12-01T16:00:00Z'); // a Tuesday, 11:00 in New York
const DAYS = 3;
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

// What is about the rest of the account, not about swing.
const ACCOUNT_EVENTS = new Set([
  'attribution', 'order_cancelled', 'account_disputed', 'account_guard_warning', 'fill_held_back', 'order_malformed',
]);
const ACCOUNT_FIELDS = ['ts', 'equity', 'lastEquity', 'cash', 'settledCashUsd', 'accountWarnings'];
const isAccountKey = k => /^(account_|fill_held_back)/.test(k);
const isAccountLine = l => /Paper account|^- (account_|fill_held_back)|^- none$/.test(l);
const isAccountNote = m => /is disputed|cannot be attributed/.test(m);
// order-agent.json remembers whose every order is, and what is held back of others'.
const isSwingAnswer = ([k, v]) => v !== 'day' && v !== 'none' && k !== 'heldBack' && k !== 'oldCursor' && k !== 'answeredOn';

/**
 * @description An agent's state files, normalized, without what they say about others.
 * @param {string} dir State directory.
 * @returns {Object} file -> value
 */
function stateOf(dir) {
  const out = {};
  const names = fs.readdirSync(dir).filter(n => fs.statSync(path.join(dir, n)).isFile() && n !== 'conflict-cancels.json');
  for(const name of names.sort()) {
    const text = normal(fs.readFileSync(path.join(dir, name), 'utf8'));
    const rows = text.split('\n').filter(Boolean);
    let value = name.endsWith('.jsonl') ? rows.map(r => JSON.parse(r)) : JSON.parse(text);
    if(name === 'order-agent.json') {
      value = Object.fromEntries(Object.entries(value).filter(isSwingAnswer));
    } else if(/^(extra-)?alerts(-|\.)/.test(name)) {
      value = Object.fromEntries(Object.entries(value).filter(([k]) => !isAccountKey(k)));
    }
    if(!/^(extra-)?alerts(-|\.)/.test(name) || Object.keys(value).length) {
      out[normal(name)] = sorted(value);
    }
  }
  return out;
}

/**
 * @description Swing's journal of every day, normalized, without what is about the account rather than swing.
 * @param {Object} dirs Directories.
 * @returns {string[]} records
 */
const journalOf = dirs => fs.readdirSync(dirs.logDir).sort().flatMap(n => readJournal(n.slice(0, 10), dirs.logDir))
  .filter(r => !ACCOUNT_EVENTS.has(r.event))
  .map((r) => {
    const copy = {...r};
    ACCOUNT_FIELDS.forEach(k => delete copy[k]);
    return normal(JSON.stringify(copy));
  })
  .sort();

/** The exchange, with a market that opens and closes, reads that fail for a whole run, and rows that are garbage. */
class Market extends Exchange {
  /** @param {Object} o Exchange options. */
  constructor(o) {
    super(o);
    this.isOpen = true;
    this.down = null;
    this.ghosts = [];
    this.badOrders = [];
    for(const name of ['getPositions', 'getAccount', 'getOrdersSince', 'getFillActivitiesSince', 'getSnapshots']) {
      const inner = this[name].bind(this);
      this[name] = async (...a) => {
        if(this.down === name) {
          throw new BrokerError('down', 503, null);
        }
        const out = await inner(...a);
        if(name === 'getFillActivitiesSince') {
          return [...out, ...this.ghosts];
        }
        return name === 'getOrdersSince' ? [...out, ...this.badOrders] : out;
      };
    }
    const snapshots = this.getSnapshots;
    this.getSnapshots = async (...a) => {
      const out = await snapshots(...a);
      if(out.SPY) {
        out.SPY.dailyBar = {c: this.state.prices.SPY, t: new Date().toISOString()};
      }
      return out;
    };
  }

  /** @returns {Promise<Object>} clock */
  async getClock() {
    const later = h2 => new Date(Date.now() + (h2 * 3600e3)).toISOString();
    return {is_open: this.isOpen, timestamp: new Date().toISOString(), next_open: later(18), next_close: later(5)};
  }
}

/**
 * @description The rest of the account doing something at random: the day agent, the owner, and Alpaca's money and rows.
 * @param {Market} ex Exchange.
 * @param {Function} rnd Random source.
 * @param {Object} day {holds: Map of symbol -> whole shares, owner: same for the owner, n}.
 */
function othersAct(ex, rnd, day) {
  day.n += 1;
  const pick = list => list[Math.floor(rnd() * list.length)];
  const symbol = pick(SYMBOLS);
  const price = Number((ex.state.prices[symbol] * (0.9 + (rnd() * 0.2))).toFixed(2));
  const tag = kind => `day-c${day.n}-${kind}-0`;
  const hidden = rnd() < 0.3; // its activity is published late
  const have = day.holds.get(symbol) || 0;
  const roll = rnd();
  if(roll < 0.3 || (!have && roll < 0.5)) {
    const qty = 1 + Math.floor(rnd() * 5);
    ex.trade({tag: tag('entry'), symbol, side: 'buy', qty, price, hidden});
    day.holds.set(symbol, have + qty);
  } else if(roll < 0.45) {
    const qty = 1 + Math.floor(rnd() * have);
    ex.trade({tag: tag('target'), symbol, side: 'sell', qty, price, hidden});
    day.holds.set(symbol, have - qty);
  } else if(roll < 0.65) {
    const o = ex.place({tag: tag('entry'), symbol, side: 'buy', qty: 2, limit: Number((price / 2).toFixed(2))}); // stays open
    if(rnd() < 0.4) { // filled in part, then maybe cancelled or expired
      ex.fill(o, {qty: 1, hidden});
      day.holds.set(symbol, have + 1);
      o.status = pick(['partially_filled', 'canceled', 'expired']);
    }
  } else if(roll < 0.8 && have && symbol !== 'NVDA') { // swing buys NVDA: an open sell of it is what may hold swing back
    const o = ex.place({tag: tag('target'), symbol, side: 'sell', qty: 1, limit: Number((price * 2).toFixed(2))});
    day.holds.set(symbol, have - 1); // reserved
    o.status = pick(['new', 'canceled', 'expired']);
  } else if(roll < 0.9 && symbol !== 'NVDA') { // the owner, by hand
    const own = day.owner.get(symbol) || 0;
    const isBuy = !own || rnd() < 0.6;
    ex.trade({tag: `manual-${day.n}`, symbol, side: isBuy ? 'buy' : 'sell', qty: 1, price, hidden});
    day.owner.set(symbol, own + (isBuy ? 1 : -1));
  } else {
    const row = {order_id: `lost-${day.n}`, symbol: 'AAPL', transaction_time: new Date().toISOString()};
    ex.ghosts.push(pick([
      {...row, id: `g${day.n}`, side: 'buy', qty: 'x', price: '1'},
      {...row, id: `g${day.n}`, side: 'sell', qty: '1', price: '200'},
      {...row, side: 'buy', qty: '1', price: '200'},
    ]));
    ex.badOrders.push(pick([null, {id: day.n}, {id: 'x', client_order_id: null}]));
  }
  const cash = 900000 + Math.floor(rnd() * 100000);
  const money = {cash: String(cash), buying_power: String(cash), non_marginable_buying_power: String(cash)};
  Object.assign(ex.state.account, money, {
    equity: String(cash + (rnd() * 5000)),
    last_equity: String(cash + (rnd() * 5000)),
    daytrade_count: Math.floor(rnd() * 6),
  });
  ex.hidden.forEach(id => !id.startsWith('fill-a') && rnd() < 0.3 && ex.hidden.delete(id));
}

/**
 * @description Runs fn with the clock set to BASE, and lets it move the clock.
 * @param {Function} fn Called with (move: ms => void).
 * @returns {Promise<*>} fn's result
 */
async function atBase(fn) {
  const Real = global.Date;
  let offset = BASE - Real.now();
  global.Date = class extends Real {
    /** @param {...*} a Date arguments. */
    constructor(...a) {
      super(...a.length ? a : [Real.now() + offset]);
    }

    /** @returns {number} moved clock */
    static now() {
      return Real.now() + offset;
    }
  };
  try {
    return await fn((ms) => {
      offset += ms;
    });
  } finally {
    global.Date = Real;
  }
}

/**
 * @description Several days of swing's: runs with prices, fills, failing reads, check-ins, a review and a report a day, all
 *   decided by the seed alone.
 * @param {number} seed Seed.
 * @param {boolean} withOthers Whether the day agent and the owner trade the account too.
 * @returns {Promise<Object>} everything swing did and wrote
 */
const live = (seed, withOthers) => atBase(async (move) => {
  const rnd = random(seed);
  const otherRnd = random(seed + 7919);
  const ex = new Market({prices: {...PRICES}});
  const at = daysAgo(5);
  ex.trade({tag: 'swg-c1-entry-0', symbol: 'SPY', side: 'buy', qty: 0.3, price: 610, at});
  ex.trade({tag: 'swg-c1-entry-1', symbol: 'MSFT', side: 'buy', qty: 0.3, price: 390, at});
  ex.trade({tag: 'swg-c1-entry-2', symbol: 'XOM', side: 'buy', qty: 1, price: 105, at});
  const stateDir = migratedState(ex, 'swing');
  const dayDir = withOthers ? migratedState(ex, 'day') : null;
  const day = {holds: new Map(), owner: new Map(), n: 0};
  const contexts = [];
  const answer = async (ctx) => {
    contexts.push(normal(JSON.stringify(ctx)));
    return decision([]);
  };
  const s = swingOn(ex, {stateDir, dayDir, engine: {kind: 'test', checkIn: answer, review: answer}});
  const dated = e => ({
    ...e,
    entry: e.entry && {...e.entry, validUntil: '2026-12-20'},
    exitPlan: {...e.exitPlan, reviewBy: '2026-12-20'},
  });
  writePlan(s.dirs, [hold('SPY', 560, 660), hold('MSFT', 370, 430), hold('XOM', 80, 130), buy('NVDA', 185, 300)].map(dated));
  const results = [];
  const reports = [];
  const closes = [];
  const between = async () => {
    for(let i = 0; withOthers && i < 1 + Math.floor(otherRnd() * 4); i += 1) {
      othersAct(ex, otherRnd, day);
    }
    if(withOthers && otherRnd() < 0.5) {
      await daySync(ex, dayDir);
    }
  };
  /* eslint-disable no-await-in-loop */
  for(let d = 0; d < DAYS; d += 1) {
    ex.isOpen = true;
    for(let run = 0; run < 3; run += 1) {
      await between();
      ex.down = rnd() < 0.12 ? ['getPositions', 'getAccount', 'getOrdersSince', 'getFillActivitiesSince'][Math.floor(rnd() * 4)] : null;
      const {haltReasons, buyHaltReasons, submitted, approved, rejected, checkIns, halted} = await runMonitor(s);
      results.push({haltReasons, buyHaltReasons, submitted, approved, rejected, checkIns, halted});
      ex.down = null;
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
        const change = rnd();
        ex.state.prices[symbol] = Number((ex.state.prices[symbol] * (0.95 + (change * 0.1))).toFixed(2));
      }
      move(30 * 60e3);
    }
    ex.open.forEach((o) => { // day orders end with the day
      o.status = 'expired';
    });
    ex.isOpen = false;
    await between();
    const report = await runReport(s);
    reports.push(normal(report.md).split('\n').filter(l => !isAccountLine(l)), report.lines);
    closes.push(fs.readFileSync(path.join(stateDir, 'sleeve-close.json'), 'utf8'));
    move((24 * 3600e3) - (90 * 60e3));
  }
  await between();
  const review = await runWeeklyReview(s);
  /* eslint-enable no-await-in-loop */
  return {
    results,
    sent: ex.sent.map(o => JSON.stringify(o)).sort(),
    cancelled: ex.cancelled.length,
    others: ex.state.orders.filter(o => !o.client_order_id.startsWith('swg-')).length,
    review: [review.accepted, review.rejected, review.halted],
    reports: reports.map(r => [...r].sort()),
    closes,
    contexts,
    state: stateOf(stateDir),
    journal: journalOf(s.dirs),
    notes: s.notes.map(n => normal(n.message)).filter(m => !isAccountNote(m)).sort(),
  };
});

test('property: whatever the day agent, the owner and Alpaca do, swing\'s decisions, orders, figures and files are its own', async () => {
  const seen = {sells: 0, buys: 0, cancels: 0, contexts: 0, losses: 0, closes: 0, failures: 0};
  for(let seed = 1; seed <= 25; seed += 1) {
    // One after the other: they share the clock.
    // eslint-disable-next-line no-await-in-loop
    const alone = await live(seed, false);
    // eslint-disable-next-line no-await-in-loop
    const shared = await live(seed, true);
    assert.ok(shared.others > 5, 'the others traded');
    for(const key of ['results', 'sent', 'review', 'reports', 'closes', 'contexts', 'state', 'journal', 'notes']) {
      assert.deepEqual(shared[key], alone[key], `seed ${seed}: ${key}`);
    }
    seen.sells += alone.sent.filter(o => /"sell"/.test(o)).length;
    seen.buys += alone.sent.filter(o => /"buy"/.test(o)).length;
    seen.cancels += shared.cancelled;
    seen.contexts += alone.contexts.length;
    seen.losses += alone.notes.filter(n => /^Loss/.test(n)).length;
    seen.closes += new Set(alone.closes).size;
    seen.failures += alone.results.filter(r => r.halted).length;
  }
  assert.ok(Object.values(seen).every(n => n >= 5), `it must see everything happen: ${JSON.stringify(seen)}`);
});
