/*
 * Exits get a second look at the price; an account known unsafe stays unsafe; Claude is not asked about what was just sold;
 * buys wait for their news. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../src/monitor');
const {runWeeklyReview} = require('../src/review');
const {acquireLock} = require('../src/lock');
const {PaperBroker} = require('../src/broker');
const {readPending} = require('../src/pending-alerts');
const {ceilCents} = require('../src/executor');
const {makeLimits} = require('./helpers');
const h = require('./account-run-helpers');

const {TODAY, sleep, cycleLock, events, readPlan, addDays, position, LiveBroker, hold, buy, writePlan, writeLedger} = h;
const {act, decision, setup, checkInSetup, withNews, reviewSetup} = h;

const held = (price, qty = 1) => new LiveBroker({
  positions: [position('MSFT', qty, 400, price)],
  prices: {MSFT: price, NVDA: 180},
});
const BOOK = {MSFT: {qty: 1, avgCost: 400}};
const quiet = deps => ({...deps.config, triggers: {dropFromEntryPct: 90, dropOnDayPct: 90}});

/**
 * @description Replaces a broker's n-th quote read (1 is the first snapshot).
 * @param {Object} broker Broker.
 * @param {Function} cb (n, quotes, symbols) => quotes, may throw or never settle.
 * @returns {Array} symbols of each read
 */
function onQuotes(broker, cb) {
  const reads = [];
  const inner = LiveBroker.prototype.getSnapshots;
  broker.getSnapshots = async (symbols, opts) => {
    reads.push({symbols, opts});
    return cb(reads.length, await inner.call(broker, symbols), symbols);
  };
  return reads;
}

const withPrice = (q, symbol, p) => ({...q, [symbol]: {...q[symbol], latestTrade: {p, t: q[symbol].latestTrade.t}}});

/**
 * @description A monitor without triggers, holding MSFT.
 * @param {Object} broker Broker.
 * @param {Object[]} entries Plan entries.
 * @param {Object} [over] Dependency overrides.
 * @returns {Object} setup
 */
function quietRun(broker, entries, over = {}) {
  const s = setup({broker, ...over});
  s.deps.config = quiet(s.deps);
  writePlan(s.dirs, entries);
  return s;
}

// ---------------------------------------------------------------- E: the second look

test('E: one bad low print does not sell: refused, journaled, alerted once a day (Q4)', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => (n % 2 === 1 ? withPrice(q, 'MSFT', 360) : q));
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  const res = await runMonitor(s);
  assert.deepEqual(broker.sent, []);
  assert.equal(res.rejected, 1);
  const [r] = events(s.dirs, 'gate_rejected');
  assert.equal(r.intent.symbol, 'MSFT');
  assert.match(r.reasons.join(), /price moved/);
  await runMonitor(s);
  const alerts = s.notes.filter(n => /^Couldn't sell MSFT: .*price moved/.test(n.message));
  assert.equal(alerts.length, 1, JSON.stringify(s.notes));
});

test('E: one bad high print does not sell at the target', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => (n % 2 === 1 ? withPrice(q, 'MSFT', 520) : q));
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  await runMonitor(s);
  assert.deepEqual(broker.sent, []);
});

test('E: a move within the sell band sells, priced and gated on the second price', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => withPrice(q, 'MSFT', n === 1 ? 369 : 371));
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  const [o] = broker.submitted;
  assert.equal(o.referencePrice, 371);
  assert.equal(o.limitPrice, ceilCents(371 * 0.99));
});

test('E: the band is the limits\' own (maxLimitDeviationPct)', async () => {
  for(const [second, sells] of [[369 * 1.0099, true], [369 * 1.0101, false]]) {
    const broker = held(400);
    onQuotes(broker, (n, q) => withPrice(q, 'MSFT', n === 1 ? 369 : second));
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(quietRun(broker, [hold('MSFT', 370, 500)]));
    assert.equal(broker.sent.length === 1, sells, String(second));
  }
});

test('E: a price that has fallen further confirms the stop and is sold at the lower price', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => withPrice(q, 'MSFT', n === 1 ? 365 : 340));
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
  assert.equal(broker.submitted[0].limitPrice, ceilCents(340 * 0.99), 'not resting above the market');
});

test('E: a second look that fails, hangs, is empty or is older sends the sell on the first price, journaled', async () => {
  const cases = {
    throws: () => {
      throw new Error('quotes down');
    },
    hangs: () => new Promise(() => {}),
    empty: () => ({}),
    garbage: q => ({...q, MSFT: {latestTrade: {p: 'x', t: new Date().toISOString()}}}),
    older: q => ({...q, MSFT: {latestTrade: {p: 400, t: new Date(Date.now() - 600e3).toISOString()}}}),
  };
  for(const [name, second] of Object.entries(cases)) {
    const broker = held(400);
    const reads = onQuotes(broker, (n, q) => (n === 1 ? withPrice(q, 'MSFT', 360) : second(q)));
    const s = quietRun(broker, [hold('MSFT', 370, 500)], {deadlines: {secondLookMs: 40}});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(broker.sent, [['MSFT', 'stop']], name);
    assert.equal(broker.submitted[0].referencePrice, 360, name);
    assert.equal(events(s.dirs, 'second_quote_failed').length, 1, name);
    assert.equal(reads.length, name === 'throws' || name === 'hangs' ? 3 : 2, `${name}: one retry after an error, none otherwise`);
  }
});

test('E: the retry is used when it works', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => {
    if(n === 2) {
      throw new Error('blip');
    }
    return n === 1 ? withPrice(q, 'MSFT', 360) : q;
  });
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  await runMonitor(s);
  assert.deepEqual(broker.sent, [], '400 on the retry: a bad print');
});

test('E: only symbols with price-triggered sells are read again, quickly; plan exits and trims are not', async () => {
  const broker = new LiveBroker({
    positions: [position('MSFT', 1, 400, 360), position('AAPL', 1, 200, 200), position('XOM', 2, 100, 100)],
    prices: {MSFT: 360, AAPL: 200, XOM: 100},
  });
  const reads = onQuotes(broker, (n, q) => q);
  const s = quietRun(broker, [
    hold('MSFT', 370, 500),
    {...hold('AAPL', 1, 900), action: 'exit', exitPlan: null},
    {...hold('XOM', 1, 900), action: 'trim', targetUsd: 100},
  ]);
  await runMonitor(s);
  assert.deepEqual(broker.sent.sort(), [['AAPL', 'exit'], ['MSFT', 'stop'], ['XOM', 'trim']]);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1].symbols, ['MSFT']);
  assert.equal(reads[1].opts.quick, true);

  const none = held(400);
  const noneReads = onQuotes(none, (n, q) => q);
  await runMonitor(quietRun(none, [hold('MSFT', 370, 500)]));
  assert.equal(noneReads.length, 1);
});

test('E: the second stage looks twice too', async () => {
  const broker = new LiveBroker({
    positions: [position('MSFT', 1, 400, 360), position('AAPL', 1, 200, 200)],
    prices: {MSFT: 360, AAPL: 200},
  });
  let after = 0;
  let called = false;
  onQuotes(broker, (n, q) => {
    after += called ? 1 : 0;
    return called && after === 1 ? withPrice(q, 'AAPL', 150) : q; // bad print in the second stage's snapshot
  });
  const s = checkInSetup(() => {
    called = true;
  }, {broker, entries: [hold('MSFT', 300, 500), hold('AAPL', 180, 300)]});
  await runMonitor(s);
  assert.equal(s.calls.length, 1);
  assert.equal(after, 2);
  assert.deepEqual(broker.sent, []);
  assert.ok(events(s.dirs, 'gate_rejected').some(r => r.intent.symbol === 'AAPL' && /price moved/.test(r.reasons.join())));
});

test('E: a dry run looks twice as well', async () => {
  const broker = held(400);
  onQuotes(broker, (n, q) => (n === 1 ? withPrice(q, 'MSFT', 360) : q));
  const s = quietRun(broker, [hold('MSFT', 370, 500)]);
  const res = await runMonitor({dryRun: true, ...s});
  assert.equal(res.approved, 0);
  assert.equal(res.rejected, 1);
});

test('E: a quick quote read makes one attempt with a 5 s timeout; a normal one still retries', async () => {
  const calls = [];
  const fetchImpl = async (url, o) => {
    calls.push(o.signal);
    throw new Error('network');
  };
  const broker = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, fetchImpl, async () => {});
  const real = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return real.call(AbortSignal, ms);
  };
  try {
    await assert.rejects(broker.getSnapshots(['SPY'], {quick: true}));
    assert.deepEqual(timeouts, [5000]);
    await assert.rejects(broker.getSnapshots(['SPY']));
    assert.equal(calls.length, 4);
  } finally {
    AbortSignal.timeout = real;
  }
});

// ---------------------------------------------------------------- A: last known unsafe account

test('A: an account unsafe before the call and unreadable after it blocks sells too', async () => {
  let down = false;
  const broker = held(360);
  broker.state.config.suspend_trade = true;
  const inner = broker.getAccountConfigurations.bind(broker);
  broker.getAccountConfigurations = async () => {
    if(down) {
      throw new Error('timeout');
    }
    return inner();
  };
  const s = checkInSetup(() => {
    down = true;
    broker.setPrice('MSFT', 340);
  }, {broker, entries: [hold('MSFT', 350, 500)]});
  await runMonitor(s);
  assert.deepEqual(broker.sent, []);
  assert.ok(events(s.dirs, 'gate_rejected').some(r => /suspended/.test(r.reasons.join())));
});

test('A: a config read that succeeds after the call replaces the earlier reasons', async () => {
  const broker = held(360);
  broker.state.config.suspend_trade = true;
  const s = checkInSetup(() => {
    broker.state.config.suspend_trade = false;
    broker.setPrice('MSFT', 340);
  }, {broker, entries: [hold('MSFT', 350, 500)]});
  await runMonitor(s);
  assert.deepEqual(broker.sent, [['MSFT', 'stop']]);
});

// ---------------------------------------------------------------- B: Claude and what was just sold

test('B: no check-in about a position this run sold completely (Q5), and its cap is not used', async () => {
  const s = checkInSetup(() => [], {entries: [hold('MSFT', 370, 500)], broker: held(360)});
  const res = await runMonitor(s);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']]);
  assert.equal(s.calls.length, 0);
  assert.equal(res.checkIns, 0);
  assert.equal(fs.readdirSync(s.dirs.stateDir).some(f => f.startsWith('checkins-')), false);
  assert.ok(events(s.dirs, 'trigger_suppressed').some(e => /being sold/.test(e.reason)));
  assert.equal(events(s.dirs, 'account_lock_reacquired').length, 0, 'nothing to ask: one lock hold');
});

test('B: with nothing left to ask, buys go in the same lock hold and count against the sells of this run', async () => {
  const limits = {limits: makeLimits({maxOrdersPerDay: 1}), sha256: 'x'};
  for(const [over, sent] of [[{}, [['MSFT', 'stop'], ['NVDA', 'entry']]], [{limits}, [['MSFT', 'stop']]]]) {
    const s = checkInSetup(() => [], {entries: [hold('MSFT', 370, 500), buy('NVDA', 185, 60)], broker: held(360), ...over});
    writeLedger(s.dirs, BOOK);
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.calls.length, 0);
    assert.deepEqual(s.deps.broker.sent, sent);
  }
});

test('B: no check-in about a position with an open sell for all of it, but one with a partial sell is asked', async () => {
  const open = qty => ({id: 'r1', client_order_id: 'swg-x-trim-0', symbol: 'MSFT', side: 'sell', qty, filled_qty: '0', limit_price: '480', status: 'new'});
  for(const [qty, calls] of [['2', 0], ['1', 1]]) {
    const broker = held(360, 2);
    broker.state.openOrders = [open(qty)];
    const s = checkInSetup(() => [], {entries: [hold('MSFT', 300, 500)], broker});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.calls.length, calls, qty);
    if(calls) {
      assert.deepEqual(s.calls[0].pendingSells, {MSFT: 1});
    }
  }
});

test('B: a filing behind a dropped trigger stays new (the sell may not fill)', async () => {
  const edgar = {recentFilings: async () => [{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}]};
  const s = checkInSetup(() => [], {entries: [hold('MSFT', 370, 500)], broker: held(360), edgar});
  const seen = path.join(s.dirs.stateDir, 'edgar-seen.json');
  fs.writeFileSync(seen, JSON.stringify({MSFT: ['edgar:old']}));
  await runMonitor(s);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), {MSFT: ['edgar:old']});
});

/**
 * @description A run that trims MSFT (2 of 4 shares) in stage 1 and then asks Claude about it.
 * @param {Object} action Claude's action for MSFT.
 * @returns {Promise<Object>} setup after the run
 */
async function trimThenAsk(action) {
  const broker = withNews(new LiveBroker({positions: [position('MSFT', 4, 300, 100)], prices: {MSFT: 100}}));
  const s = checkInSetup(ctx => [act({symbol: 'MSFT', sources: [{type: 'id', value: ctx.sourceIds[0]}], ...action})], {
    broker,
    entries: [{...hold('MSFT', 50, 500), action: 'trim', targetUsd: 200}],
  });
  writeLedger(s.dirs, {MSFT: {qty: 4, avgCost: 300}});
  await runMonitor(s);
  return s;
}

test('B: for a partial sell Claude is told what is pending; its buy, add or hold is not merged over the entry', async () => {
  const entry = {limit_price_max: 105, valid_until: addDays(TODAY, 3)};
  const exitPlan = {stop_price: 90, target_price: 150, review_by: addDays(TODAY, 9)};
  for(const action of [
    {action: 'add', target_usd: 350, entry, exit_plan: exitPlan},
    {action: 'buy', target_usd: 350, entry, exit_plan: exitPlan},
    {action: 'hold', exit_plan: exitPlan},
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const s = await trimThenAsk(action);
    assert.deepEqual(s.deps.broker.sent, [['MSFT', 'trim']]);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.calls[0].pendingSells, {MSFT: 2});
    assert.deepEqual(readPlan(s.dirs).entries.map(e => [e.action, e.status]), [['trim', 'active']], action.action);
    assert.match(events(s.dirs, 'checkin_discarded')[0].reason, /ordered by this run/);
    const seen = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, `triggers-seen-${TODAY}.json`), 'utf8'));
    assert.ok('drop_from_entry:MSFT' in seen, 'it was answered: not asked again');
  }
});

test('B: an exit of a partly sold position still merges', async () => {
  const s = await trimThenAsk({action: 'exit'});
  assert.deepEqual(readPlan(s.dirs).entries.map(e => e.action), ['exit']);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'trim']], 'sold by the next run');
});

test('B: Q1, over two runs: a stopped-out position is not bought back', async () => {
  const broker = withNews(new LiveBroker({positions: [position('MSFT', 1, 300, 360)], prices: {MSFT: 360}}));
  const s = checkInSetup(ctx => [act({
    symbol: 'MSFT',
    action: 'add',
    target_usd: 700,
    entry: {limit_price_max: 365, valid_until: addDays(TODAY, 3)},
    exit_plan: {stop_price: 330, target_price: 500, review_by: addDays(TODAY, 9)},
    sources: [{type: 'id', value: ctx.sourceIds[0]}],
  })], {broker, entries: [hold('MSFT', 370, 500)]});
  writeLedger(s.dirs, {MSFT: {qty: 1, avgCost: 300}});
  s.deps.config = {...s.deps.config, triggers: {dropFromEntryPct: 8, dropOnDayPct: -100}};
  await runMonitor(s);
  assert.deepEqual(readPlan(s.dirs).entries.map(e => e.action), ['hold']);
  const journal = path.join(s.dirs.logDir, `${TODAY}.jsonl`);
  const aged = new Date(Date.now() - 1800e3).toISOString();
  fs.writeFileSync(journal, fs.readFileSync(journal, 'utf8').replace(/"ts":"[^"]+"/g, `"ts":"${aged}"`));
  broker.submitted = [];
  broker.state.positions = [];
  await runMonitor(s);
  assert.deepEqual(broker.sent, []);
});

// ---------------------------------------------------------------- C: news and filings have their own time

/**
 * @description A run with a buy of NVDA whose entry is older than its news, and MSFT held.
 * @param {Object} over {edgar, broker changes via deps}.
 * @returns {Object} setup
 */
function newsRun(over = {}) {
  const broker = held(400);
  broker.getNews = async symbols => ({news: [{id: 9, headline: 'bad', created_at: new Date().toISOString(), symbols, source: 's'}]});
  const s = setup({
    broker,
    engine: {
      kind: 't',
      checkIn: async () => {
        s.n += 1;
        return decision([]);
      },
    },
    deadlines: {triggerDataMs: 100},
    ...over,
  });
  s.n = 0;
  s.deps.config = quiet(s.deps);
  writeLedger(s.dirs, BOOK);
  writePlan(s.dirs, [hold('MSFT', 300, 500), {...buy('NVDA', 185, 60), createdAt: '2026-11-01T00:00:00Z'}]);
  return s;
}

test('C: slow EDGAR does not remove the news check from buys (Q2)', async () => {
  for(const edgar of [{recentFilings: () => sleep(200).then(() => [])}, {recentFilings: () => new Promise(() => {})}]) {
    const s = newsRun({edgar});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.equal(s.n, 1, 'the news triggered its check-in');
    assert.ok(events(s.dirs, 'context_error').some(e => e.source === 'trigger_filings'));
  }
});

test('C: slow news does not remove filings', async () => {
  const s = newsRun({edgar: {recentFilings: async () => [{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}]}});
  fs.writeFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), JSON.stringify({MSFT: ['edgar:old']}));
  let n = 0;
  s.deps.broker.getNews = async () => {
    n += 1;
    return n === 1 ? new Promise(() => {}) : {news: []};
  };
  await runMonitor(s);
  assert.equal(s.n, 1, 'the filing triggered its check-in');
  assert.deepEqual(s.deps.broker.sent, [], 'the buy waits: its news is unknown');
  assert.ok(events(s.dirs, 'buy_held_no_news').some(e => e.symbol === 'NVDA'));
});

test('C: what finished in time is kept: one hung symbol does not hide another\'s filing', async () => {
  const broker = new LiveBroker({
    positions: [position('MSFT', 1, 400, 400), position('AAPL', 1, 200, 200)],
    prices: {MSFT: 400, AAPL: 200},
  });
  const edgar = {
    recentFilings: s => (s === 'AAPL' ? new Promise(() => {})
      : Promise.resolve([{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}])),
  };
  const s = newsRun({broker, edgar});
  fs.writeFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), JSON.stringify({MSFT: ['edgar:old'], AAPL: ['edgar:old']}));
  writePlan(s.dirs, [hold('MSFT', 300, 500), hold('AAPL', 100, 300)]);
  await runMonitor(s);
  assert.equal(s.n, 1);
  const seen = JSON.parse(fs.readFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), 'utf8'));
  assert.ok(seen.MSFT.includes('edgar:new'));
  assert.deepEqual(seen.AAPL, ['edgar:old']);
});

test('C: a buy whose news is unknown is held for this run only; exits go regardless', async () => {
  const bad = {
    error: async () => {
      throw new Error('news down');
    },
    malformed: async () => ({nope: 1}),
    hung: () => new Promise(() => {}),
  };
  for(const [name, getNews] of Object.entries(bad)) {
    const s = newsRun();
    s.deps.broker.setPrice('MSFT', 290);
    s.deps.broker.getNews = getNews;
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent, [['MSFT', 'stop']], name);
    assert.deepEqual(events(s.dirs, 'buy_held_no_news').map(e => e.symbol), ['NVDA'], name);
    s.deps.broker.state.positions = [];
    s.deps.broker.submitted = [];
    s.deps.broker.getNews = async () => ({news: []});
    writeLedger(s.dirs, {});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(s.deps.broker.sent, [['NVDA', 'entry']], `${name}: next run`);
  }
});

test('C: a buy from this check-in counts on the news read for it; if that failed, it is held for this run too', async () => {
  const edgar = {recentFilings: async () => [{id: 'edgar:new', form: '8-K', filedAt: TODAY, description: 'd', url: 'u'}]};
  for(const readable of [true, false]) {
    const broker = new LiveBroker({positions: [position('MSFT', 1, 100, 90)], prices: {MSFT: 90}});
    broker.getNews = async () => {
      if(!readable) {
        throw new Error('news down');
      }
      return {news: []};
    };
    const s = checkInSetup(() => [act({
      symbol: 'MSFT',
      action: 'add',
      target_usd: 200,
      entry: {limit_price_max: 95, valid_until: addDays(TODAY, 3)},
      exit_plan: {stop_price: 70, target_price: 150, review_by: addDays(TODAY, 20)},
      sources: [{type: 'id', value: 'edgar:new'}],
    })], {broker, edgar, entries: [hold('MSFT', 70, 150)]});
    fs.writeFileSync(path.join(s.dirs.stateDir, 'edgar-seen.json'), JSON.stringify({MSFT: ['edgar:old']}));
    writeLedger(s.dirs, {MSFT: {qty: 1, avgCost: 100}});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor(s);
    assert.deepEqual(readPlan(s.dirs).entries.map(e => e.action), ['add'], 'merged either way');
    assert.deepEqual(broker.sent, readable ? [['MSFT', 'add']] : []);
    assert.equal(events(s.dirs, 'buy_held_no_news').length, readable ? 0 : 1);
  }
});

// ---------------------------------------------------------------- minors

/**
 * @description Journals an order another run submitted 5 s ago.
 * @param {Object} dirs Directories.
 * @param {Object} o {symbol, side, orderId}.
 */
function otherRunOrdered(dirs, o) {
  const row = {ts: new Date(Date.now() - 5000).toISOString(), cycleId: 'mn-other', event: 'order_submitted', ...o};
  fs.appendFileSync(path.join(dirs.logDir, `${TODAY}.jsonl`), `${JSON.stringify(row)}\n`);
}

test('minor 1: a sell is held back after a just-placed sell that filled or is unlisted, not after a listed buy', async () => {
  const at = new Date().toISOString();
  const listed = (side, status, filled) => [{id: 'o1', symbol: 'MSFT', side, status, filled_qty: filled, submitted_at: at, created_at: at}];
  const run = async (side, orders) => {
    const broker = held(360);
    broker.state.orders = orders;
    const s = quietRun(broker, [hold('MSFT', 370, 500)]);
    otherRunOrdered(s.dirs, {symbol: 'MSFT', side, orderId: 'o1'});
    s.deps.limits = {limits: makeLimits({blockSameDaySells: false}), sha256: 'x'};
    await runMonitor(s);
    return broker.sent.length;
  };
  assert.equal(await run('sell', listed('sell', 'filled', '1')), 0, 'filled: the position may lag');
  assert.equal(await run('sell', listed('sell', 'canceled', '0.5')), 0, 'partly filled');
  assert.equal(await run('sell', []), 0, 'unlisted sell');
  assert.equal(await run(undefined, []), 0, 'unlisted, side unknown');
  assert.equal(await run('sell', listed('sell', 'canceled', '0')), 1, 'listed and nothing filled');
  assert.equal(await run('buy', listed('buy', 'filled', '1')), 1, 'listed buy');
  assert.equal(await run('buy', []), 0, 'unlisted buy');
});

test('minor 2: what halted buys is in monitor_end', async () => {
  const s = quietRun(held(400), [hold('MSFT', 370, 500), buy('NVDA', 185, 60)]);
  writeLedger(s.dirs, BOOK);
  const inner = s.deps.broker.getFillActivitiesSince.bind(s.deps.broker);
  s.deps.broker.getFillActivitiesSince = async (since) => {
    if(Date.now() - since.getTime() > 4.5 * 86400e3) {
      throw new Error('activities down');
    }
    return inner(since);
  };
  const res = await runMonitor(s);
  assert.ok(res.buyHaltReasons.includes('fill reconcile failed'), JSON.stringify(res));
  assert.deepEqual(events(s.dirs, 'monitor_end')[0].buyHaltReasons, res.buyHaltReasons);
});

test('minor 5: the weekly review passes its deadline signal to the engine', async () => {
  let opts = null;
  const s = reviewSetup(() => []);
  s.deps.engine = {
    kind: 'test',
    review: (ctx, o) => {
      opts = o;
      return new Promise(() => {});
    },
  };
  s.deps.deadlines = {reviewMs: 30, graceMs: 10};
  await runWeeklyReview(s);
  assert.equal(opts.signal.aborted, true);
});

test('minor 5: "Couldn\'t sell" and "exits not sent" survive a crash before they are sent', async () => {
  const refused = held(360);
  onQuotes(refused, (n, q) => (n === 1 ? withPrice(q, 'MSFT', 300) : q));
  const down = quietRun(refused, [hold('MSFT', 350, 500)], {
    notify: () => {
      throw new Error('phone out of reach');
    },
  });
  await runMonitor(down);
  assert.deepEqual(readPending(down.dirs.stateDir).map(p => p.id), [`exit-alerts-${TODAY}.json:MSFT`]);

  const gate = held(360);
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  onQuotes(gate, (n, q) => ({...q, MSFT: {...q.MSFT, latestTrade: {p: 360, t: hourAgo}}}));
  const stale = quietRun(gate, [hold('MSFT', 370, 500)], {
    notify: () => {
      throw new Error('phone out of reach');
    },
  });
  await runMonitor(stale);
  assert.deepEqual(readPending(stale.dirs.stateDir).map(p => p.id), [`exit-alerts-${TODAY}.json:MSFT`]);

  const s = checkInSetup((ctx, {dirs}) => {
    s.lock = acquireLock(cycleLock(dirs));
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {
    notify: () => {
      throw new Error('phone out of reach');
    },
  });
  await runMonitor(s);
  s.lock.release();
  assert.ok(readPending(s.dirs.stateDir).some(p => p.id === `alerts-${TODAY}.json:exits_not_sent:MSFT`));
});

test('a holder that lets go during the second stage\'s wait: the exit goes', async () => {
  const s = checkInSetup((ctx, {dirs}) => {
    const lock = acquireLock(cycleLock(dirs), {label: 'day runner'});
    setTimeout(lock.release, 700);
    return [act({symbol: 'MSFT', action: 'exit'})];
  }, {broker: held(360)});
  delete s.deps.accountLock;
  const res = await runMonitor(s);
  assert.equal(res.halted, undefined);
  assert.deepEqual(s.deps.broker.sent, [['MSFT', 'exit']]);
  assert.ok(events(s.dirs, 'account_lock_reacquired')[0].waitedMs >= 500);
});
