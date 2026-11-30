/*
 * The app server shows swing only: its figures come from swing's ledger, cost basis, closes and orders, never from the account
 * the day agent and the owner trade too. It writes nothing, and says why a figure is unknown. No network or Keychain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {createLedger} = require('../src/lots');
const {describeRecord} = require('../server/activity-text');
const {startSample} = require('./record-server-fixtures');
const {fsWrites} = require('./server-fs-spy');
const {MONITOR_RUN, POSITIONS, SLEEVE_EQUITY, alpacaPosition, fakeAlpaca, sampleLedger} = require('./server-state-fixture');

const TODAY = '2026-12-02';
const ROUTES = ['/v1/overview', '/v1/holdings', '/v1/symbols/MSFT', '/v1/symbols/XLE', '/v1/symbols/DAYA', '/v1/symbols/OWNB',
  '/v1/plan', '/v1/activity?days=30', '/v1/activity?kind=order', '/v1/activity?kind=alert', '/v1/bars/MSFT',
  '/v1/quotes?symbols=MSFT'];
const cents = v => Math.round(v * 100) / 100;
const sum = list => list.reduce((a, b) => a + b, 0);

/**
 * @description Runs fn against a sample server and closes it.
 * @param {Object} opts startSample options.
 * @param {Function} fn Called with the sample.
 * @returns {Promise<*>} fn's result
 */
async function withSample(opts, fn) {
  const s = await startSample(opts);
  try {
    return await fn(s);
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description The fake Alpaca client with some answers replaced.
 * @param {Object} over Method -> answer, or a function of the usual answer.
 * @returns {Object} client
 */
function alpacaWith(over) {
  const {client} = fakeAlpaca();
  const out = {...client};
  for(const [name, change] of Object.entries(over)) {
    out[name] = async (...args) => (typeof change === 'function' ? change(await client[name](...args)) : change);
  }
  return out;
}

/**
 * @description An open order as Alpaca lists it.
 * @param {string} tag Client order id.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} order
 */
const openOrder = (tag, over = {}) => ({
  id: `id-${tag}`,
  client_order_id: tag,
  symbol: 'JPM',
  side: 'buy',
  qty: '0.5',
  filled_qty: '0',
  limit_price: '245',
  status: 'new',
  submitted_at: '2026-12-02T15:46:30Z',
  ...over,
});

/**
 * @description Adds journal lines to a day's file.
 * @param {Object} dirs Directories.
 * @param {Object[]} records Records.
 * @param {string} [day] ET date.
 */
function journal(dirs, records, day = TODAY) {
  const lines = records.map((r, i) => `${JSON.stringify({
    ts: `${day}T15:46:${String(42 + (i % 17)).padStart(2, '0')}.000Z`,
    cycleId: MONITOR_RUN,
    ...r,
  })}\n`);
  fs.appendFileSync(path.join(dirs.logDir, `${day}.jsonl`), lines.join(''));
}

/**
 * @description Changes a JSON state file.
 * @param {Object} dirs Directories.
 * @param {string} name File name.
 * @param {Function} change Called with its contents; returns what to write.
 */
function editState(dirs, name, change) {
  const file = path.join(dirs.stateDir, name);
  fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, 'utf8')))));
}

const ledgerFile = dirs => path.join(dirs.stateDir, 'ledger.jsonl');
const overviewOf = opts => withSample(opts, async s => (await s.get('/v1/overview')).body);

/**
 * @description sha256 of every file under a directory.
 * @param {string} dir Directory.
 * @returns {string} hash
 */
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const names = fs.readdirSync(dir, {recursive: true}).sort();
  names.forEach((name) => {
    const st = fs.statSync(path.join(dir, name));
    h.update(`${name}|${st.size}|${st.mtimeMs}\n`);
    if(st.isFile()) {
      h.update(fs.readFileSync(path.join(dir, name)));
    }
  });
  return h.digest('hex');
}

// ---------------------------------------------------------------- property: only swing shows

/**
 * @description A seeded random number generator.
 * @param {number} seed Seed.
 * @returns {Function} () => number in [0, 1)
 */
function rng(seed) {
  let s = seed >>> 0; // eslint-disable-line no-bitwise
  return () => {
    /* eslint-disable no-bitwise */
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    /* eslint-enable no-bitwise */
  };
}

/**
 * @description What the day agent and the owner do around the sample: positions, orders, history and journal records.
 * @param {number} seed Seed.
 * @returns {Object} {alpaca: {method: change}, prepare}
 */
function othersWorld(seed) {
  const random = rng(seed);
  const pick = list => list[Math.floor(random() * list.length)];
  const shared = POSITIONS.map(p => p.symbol);
  const foreign = ['DAYA', 'OWNB', 'DAYC'];
  const extraRow = symbol => alpacaPosition({symbol, qty: cents(random() * 9) + 1, avg: 50, price: 55, lastday: 54});
  const positions = (rows) => {
    const more = rows.map((row) => {
      if(random() < 0.4) {
        return row;
      }
      // Alpaca's row covers everybody's shares: only its prices are anyone's.
      const p = POSITIONS.find(x => x.symbol === row.symbol);
      return alpacaPosition({...p, qty: p.qty + 1 + cents(random() * 5), avg: p.avg * (0.8 + (random() * 0.4))});
    });
    return [...more, ...foreign.filter(() => random() < 0.8).map(extraRow)].sort(() => random() - 0.5);
  };
  const orders = Array.from({length: 1 + Math.floor(random() * 6)}, (_, i) => openOrder(
    pick(['day-x-entry-1', 'day-x-exit-2', 'manual-77', 'ios-abc', null]),
    {id: `foreign-order-${i}`, symbol: pick([...shared, ...foreign, 'JPM']), side: pick(['buy', 'sell']), filled_qty: pick(['0', '0.2'])},
  ));
  const foreignTag = () => pick(['day-x-entry-9', 'day-x-stop-8', 'manual-77']);
  const records = Array.from({length: 4 + Math.floor(random() * 10)}, (_, i) => pick([
    () => ({event: 'fill', orderId: `foreign-order-${i}`, clientOrderId: foreignTag(), symbol: pick([...shared, ...foreign]), side: 'buy', filledQty: '3', filledAvgPrice: '77.77'}),
    () => ({event: 'fill', orderId: `foreign-order-${i}`, symbol: pick(foreign), side: 'sell', filledQty: '3', filledAvgPrice: '77.77'}),
    () => ({event: 'order_submitted', orderId: `foreign-order-${i}`, clientOrderId: foreignTag(), symbol: pick([...shared, ...foreign]), side: 'buy', qty: '3', limitPrice: '77.77'}),
    () => ({event: 'order_cancelled', orderId: `foreign-order-${i}`, clientOrderId: 'day-x-entry-9', symbol: pick([...shared, ...foreign]), agent: 'day', status: 'canceled', filledQty: '0'}),
    () => ({event: 'order_cancel_failed', orderId: `foreign-order-${i}`, clientOrderId: 'day-x-entry-9', symbol: pick([...shared, ...foreign]), agent: 'day', error: 'x'}),
    () => ({event: 'conflict_cancel_dry_run', orderId: `foreign-order-${i}`, clientOrderId: 'day-x-entry-9', symbol: pick([...shared, ...foreign]), agent: 'day'}),
    () => ({event: 'account_disputed', symbol: pick(foreign), swing: '0', day: '7.5', alpaca: '9.25', status: pick(['extra', 'short', 'error'])}),
  ])());
  const at = Object.fromEntries(foreign.map(s => [s, pick(['extra', 'short', 'error'])]));
  records.push({event: 'attribution', agents: {}, heldBack: 0, lagging: 0, disputed: at});
  const dayFill = (symbol, n) => ({
    v: 1,
    type: 'fill',
    fillId: `day-fill-${n}`,
    orderId: `foreign-day-${n}`,
    clientOrderId: 'day-x-entry-9',
    agent: 'day',
    symbol,
    side: 'buy',
    qty: '7.5',
    price: '77.77',
    time: '2026-12-02T14:50:00Z',
    planEntryId: null,
    kind: 'entry',
  });
  return {
    alpaca: {
      getPositions: positions,
      getOpenOrders: list => [...list, ...orders],
      getAccount: a => ({...a, equity: String(cents(random() * 1e6)), last_equity: String(cents(random() * 1e6)), cash: '1'}),
      getPortfolioHistory: h => ({...h, equity: h.equity.map(() => cents(random() * 1e6))}),
      getActivities: [{id: 'x', activity_type: 'FILL', order_id: 'foreign-order-0', symbol: 'DAYA', side: 'buy', qty: '1', price: '77.77'}],
    },
    prepare: (dirs) => {
      const dayDir = path.join(dirs.root, 'day-state');
      createLedger(dayDir, [dayFill('DAYA', 1), dayFill('MSFT', 2)]);
      fs.writeFileSync(path.join(dayDir, 'conflict-cancels.json'), JSON.stringify({cancels: [], rejections: []}));
      journal(dirs, records);
      journal(dirs, records.filter(r => r.event === 'fill'), '2026-11-30');
    },
  };
}

/**
 * @description What every route answers, without what may differ: the clock, item ids (line numbers) and the account's equity,
 *   the one figure that is the account's by contract.
 * @param {Object} s Sample.
 * @returns {Promise<{bodies: Object, text: string}>} answers by route, and all of their text
 */
async function answers(s) {
  const bodies = {};
  let text = '';
  for(const route of ROUTES) {
    // eslint-disable-next-line no-await-in-loop
    const r = await s.get(route);
    bodies[route] = {...r.body, paperAccountEquity: null};
    if(r.body.items) {
      bodies[route].items = r.body.items.map(i => ({...i, id: null}));
    }
    text += JSON.stringify({...bodies[route], symbol: null});
  }
  return {bodies, text};
}

test('property: nothing the day agent or the owner does shows anywhere', async () => {
  const own = openOrder('swg-mon1-entry-1');
  const alone = await withSample({alpaca: alpacaWith({getOpenOrders: [own]})}, answers);
  assert.match(alone.text, /MSFT/);
  for(let seed = 1; seed <= 25; seed += 1) {
    const world = othersWorld(seed);
    const getOpenOrders = () => world.alpaca.getOpenOrders([own]);
    const alpaca = alpacaWith({...world.alpaca, getOpenOrders});
    // eslint-disable-next-line no-await-in-loop
    const shared = await withSample({alpaca, prepare: world.prepare}, answers);
    for(const route of ROUTES) {
      assert.deepEqual(shared.bodies[route], alone.bodies[route], `seed ${seed} ${route}`);
    }
    assert.ok(!/DAYA|OWNB|DAYC|day-x|foreign|manual-77|ios-abc|77\.77|7\.5 sh|9\.25/.test(shared.text), `seed ${seed}`);
  }
});

test('a held-back fill, and what stood in swing\'s way, name no one else\'s symbol, shares or orders', async () => {
  const records = [
    {event: 'fill_held_back', fillId: 'f', orderId: 'foreign-1', symbol: 'DAYA', reason: 'order lookup failed: GET /v2/orders/foreign-1'},
    {event: 'fill_held_back', fillId: 'g', orderId: 'foreign-2', symbol: 'MSFT', reason: 'order lookup failed: timed out'},
    {event: 'fill_held_back_dropped', fillId: 'f', orderId: 'foreign-1', symbol: 'DAYA', reason: 'it was the day agent\'s DAYA'},
    {event: 'position_malformed', symbol: 'OWNB', reason: 'listed twice'},
    {event: 'other_agent_unreadable', agent: 'day', error: 'ledger.jsonl line 3 is malformed: malformed symbol "DAYA"'},
    {event: 'skipped_other_agent_sell', symbol: 'JPM', kind: 'entry', agent: 'day', orderId: 'foreign-3'},
    {event: 'account_disputed', symbol: 'MSFT', swing: '0.4012', day: '7.5', alpaca: '9.25', status: 'extra'},
    {event: 'account_disputed', symbol: 'XLE', swing: '1.4703', day: '7.5', alpaca: '2', status: 'short'},
    {event: 'order_cancelled', orderId: 'o-jpm', clientOrderId: 'swg-mon1-entry-1', symbol: 'JPM', agent: 'swing', status: 'canceled', filledQty: '0'},
  ];
  await withSample({prepare: dirs => journal(dirs, records)}, async ({get}) => {
    const {body, text} = await get('/v1/activity?days=1');
    assert.ok(!/DAYA|OWNB|foreign|7\.5|9\.25|\bday\b/i.test(text.replace(/"days":1|No buys[^"]*/g, '')), text);
    const item = title => body.items.find(i => i.title === title);
    assert.equal(item('Fill held back').kind, 'alert');
    assert.ok(item('Fill held back · MSFT'));
    assert.ok(item('Held-back fill dropped'));
    assert.ok(item('Unusable position from Alpaca'));
    assert.ok(item('The other agent\'s ledger is unreadable'));
    assert.ok(item('Buy skipped · JPM'));
    assert.ok(item('Buy cancelled · JPM'), 'its own cancelled order shows');
    assert.match(item('Disputed shares · MSFT').body, /more shares than the agents own.*0\.4012.*Not bought/);
    assert.match(item('Disputed shares · XLE').body, /fewer shares than the agents own.*1\.4703.*Neither bought nor sold/);
  });
  assert.equal(describeRecord({event: 'account_disputed', symbol: 'DAYA', status: 'extra'}, {isOurs: s => s === 'MSFT'}), null);
});

test('records from before the ledger name no one else\'s symbol either', async () => {
  const records = [
    {event: 'cost_basis_unknown', symbol: 'OWNB', qty: '7.5', price: '77.77', orderId: 'foreign-1'},
    {event: 'sell_exceeds_book', symbol: 'DAYA', excessQty: 7.5, orderId: 'foreign-2'},
    {event: 'fill_invalid', symbol: 'DAYC', side: 'buy', qty: '7.5', price: 'x', id: 'f'},
    {event: 'cost_basis_unknown', symbol: 'MSFT', qty: '1', price: '400', orderId: 'o1'},
    {event: 'sell_exceeds_book', symbol: 'XLE', excessQty: 1, orderId: 'o2'},
    {event: 'fill_invalid', symbol: 'NVDA', side: 'buy', qty: 'x', price: '1', id: 'g'},
    {event: 'fill_invalid', side: 'buy', qty: '7.5', price: '77.77', id: 'h'},
  ];
  await withSample({prepare: dirs => journal(dirs, records)}, async ({get}) => {
    const {body, text} = await get('/v1/activity?days=1');
    assert.ok(!/OWNB|DAYA|DAYC|7\.5|77\.77|foreign/.test(text), text);
    const titles = body.items.map(i => i.title);
    const ours = ['Cost basis unknown · MSFT', 'Sell larger than the book · XLE', 'Unusable fill · NVDA'];
    ours.forEach(t => assert.ok(titles.includes(t), t));
  });
});

// ---------------------------------------------------------------- figures

test('positions, allocation and the sleeve are swing\'s shares at Alpaca\'s prices', async () => {
  // Everybody's shares and average cost; only the prices may be used.
  const getPositions = rows => rows.map((p) => {
    const s = POSITIONS.find(x => x.symbol === p.symbol);
    return alpacaPosition({...s, qty: s.qty * 3, avg: s.avg * 2});
  });
  await withSample({alpaca: alpacaWith({getPositions})}, async ({get}) => {
    const o = (await get('/v1/overview')).body;
    assert.equal(o.sleeve.equityUsd, SLEEVE_EQUITY);
    assert.equal(o.sleeve.unknownReason, null);
    const value = sum(POSITIONS.map(p => p.qty * p.price));
    assert.equal(o.invested.valueUsd, cents(value));
    assert.equal(o.invested.positions, 5);
    assert.equal(o.sleeve.investedUsd, cents(value));
    const nvda = o.allocation.find(a => a.label === 'NVDA');
    assert.equal(nvda.valueUsd, cents(1.09 * 194.8));
    const h = (await get('/v1/holdings')).body;
    assert.equal(h.unknownReason, null);
    for(const p of POSITIONS) {
      const row = h.positions.find(x => x.symbol === p.symbol);
      const values = [p.price, p.avg, p.price - p.avg].map(x => cents(p.qty * x));
      const want = [p.qty, p.avg, p.price, ...values];
      const got = [row.qty, row.avgCost, row.price, row.valueUsd, row.costUsd, row.unrealizedUsd];
      assert.deepEqual(got, want, p.symbol);
      assert.equal(row.unrealizedPct, Math.round(((p.price / p.avg) - 1) * 1e4) / 100);
    }
    // Held since before today: from yesterday's close. Bought today: from what was paid.
    assert.equal(h.positions.find(x => x.symbol === 'NVDA').dayChangeUsd, cents(1.09 * (194.8 - 191.2)));
    assert.equal(h.positions.find(x => x.symbol === 'COST').dayChangeUsd, cents(0.195 * (933.9 - 931.2)));
    assert.deepEqual((await get('/v1/symbols/MSFT')).body.position.qty, 0.4012);
  });
});

test('a symbol bought before and today is measured from each lot\'s own start', async () => {
  const prepare = (dirs) => {
    const line = {...sampleLedger()[3], fillId: 'f2', orderId: 'o2', qty: '0.5', price: '190', time: '2026-12-02T15:00:00Z'};
    fs.appendFileSync(ledgerFile(dirs), `${JSON.stringify(line)}\n`);
    const avg = ((1.09 * 182.4) + (0.5 * 190)) / 1.59;
    editState(dirs, 'cost-basis.json', c => ({...c, book: {...c.book, NVDA: {qty: 1.59, avgCost: avg}}}));
  };
  await withSample({prepare}, async ({get}) => {
    const row = (await get('/v1/holdings')).body.positions.find(x => x.symbol === 'NVDA');
    assert.equal(row.qty, 1.59);
    assert.equal(row.dayChangeUsd, cents((1.09 * (194.8 - 191.2)) + (0.5 * (194.8 - 190))));
  });
});

test('a position without an Alpaca price has no value, and the sleeve says so', async () => {
  const without = rows => rows.filter(p => p.symbol !== 'XLE');
  const garbled = rows => rows.map(p => (p.symbol === 'XLE' ? {...p, current_price: 'x'} : p));
  for(const change of [without, garbled]) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({alpaca: alpacaWith({getPositions: change})}, async ({get}) => {
      const o = (await get('/v1/overview')).body;
      assert.equal(o.sleeve.state, 'unknown');
      assert.match(o.sleeve.unknownReason, /XLE/);
      const unknown = [o.sleeve.equityUsd, o.invested.valueUsd, o.sleeve.investedUsd, o.today.changeUsd];
      assert.deepEqual(unknown, [null, null, null, null]);
      assert.equal(o.invested.positions, 5);
      const row = (await get('/v1/holdings')).body.positions.find(p => p.symbol === 'XLE');
      const figures = [row.qty, row.avgCost, row.price, row.valueUsd, row.unrealizedUsd, row.dayChangeUsd];
      assert.deepEqual(figures, [1.4703, 93.13, null, null, null, null]);
    });
  }
});

test('only swing\'s open buys reserve cash', async () => {
  const getOpenOrders = [openOrder('swg-mon1-entry-1'), openOrder('day-x-entry-1'), openOrder('manual', {qty: '9'}), null, {}];
  const o = await overviewOf({alpaca: alpacaWith({getOpenOrders})});
  assert.equal(o.sleeve.openBuyUsd, 122.5);
  assert.equal(o.sleeve.equityUsd, SLEEVE_EQUITY);
  assert.equal(o.sleeve.cashUsd, cents(1000 - 9.84 - sum(POSITIONS.map(p => p.qty * p.avg)) - 122.5));
});

test('day P&L is the sleeve\'s own change since its last close, by the gate\'s rules, else unknown with a reason', async () => {
  const close = v => dirs => fs.writeFileSync(path.join(dirs.stateDir, 'sleeve-close.json'), JSON.stringify(v));
  const at = async prepare => (await overviewOf({prepare})).today;
  const gain = cents(SLEEVE_EQUITY - 990);
  const pctOf = (c, base) => Math.round((c / base) * 1e4) / 100;
  assert.deepEqual(await at(close({date: '2026-12-01', equityUsd: 990})), {changeUsd: gain, changePct: pctOf(gain, 990), unknownReason: null});
  // Dated today: the close before it counts.
  assert.equal((await at(close({date: TODAY, equityUsd: 1, previous: {date: '2026-12-01', equityUsd: 990}}))).changeUsd, gain);
  assert.equal((await at(close({date: '2026-11-27', equityUsd: 990}))).changeUsd, gain, '5 days old');
  const unknown = [
    [close({date: '2026-11-26', equityUsd: 990}), /2026-11-26/],
    [close({date: TODAY, equityUsd: 990}), /no close/],
    [close({date: 'x'}), /unreadable/],
    [dirs => fs.rmSync(path.join(dirs.stateDir, 'sleeve-close.json')), /no close/],
    [dirs => fs.rmSync(ledgerFile(dirs)), /ledger\.jsonl/],
  ];
  for(const [prepare, why] of unknown) {
    // eslint-disable-next-line no-await-in-loop
    const t = await at(prepare);
    assert.deepEqual([t.changeUsd, t.changePct], [null, null]);
    assert.match(t.unknownReason, why);
  }
  const firstDay = dirs => editState(dirs, 'cost-basis.json', c => ({...c, sleeve: {...c.sleeve, startDate: TODAY}}));
  assert.equal((await at(firstDay)).changeUsd, cents(SLEEVE_EQUITY - 1000), 'first day: from the starting capital');
});

test('the series is the sleeve\'s recorded equity, not the account\'s history', async () => {
  await withSample({}, async ({get, dirs, calls}) => {
    const o = (await get('/v1/overview')).body;
    assert.ok(!calls.some(c => c.method === 'getPortfolioHistory'));
    const point = date => o.series.find(p => p.date === date);
    const report = JSON.parse(fs.readFileSync(path.join(dirs.reportsDir, '2026-11-17.json'), 'utf8'));
    assert.equal(point('2026-11-17').traderPct, Math.round(((report.sleeveEquityUsd / 1000) - 1) * 1e4) / 100);
    // A recorded close is better than a report; a day with neither, or an unusable one, has no figure.
    assert.equal(point('2026-12-01').traderPct, Math.round((((SLEEVE_EQUITY - 6.4) / 1000) - 1) * 1e4) / 100);
    assert.deepEqual(o.series[0], {date: '2026-11-02', traderPct: 0, spyPct: 0});
  });
  const prepare = (dirs) => {
    const write = (day, v) => fs.writeFileSync(path.join(dirs.reportsDir, `${day}.json`), v);
    write('2026-11-17', JSON.stringify({day: '2026-11-17', sleeveEquityUsd: null}));
    write('2026-11-18', '{torn');
    write('2026-11-19', JSON.stringify({day: '2026-11-20', sleeveEquityUsd: 5}));
    write('2026-11-01', JSON.stringify({day: '2026-11-01', sleeveEquityUsd: 418000}));
    write('2026-12-03', JSON.stringify({day: '2026-12-03', sleeveEquityUsd: 5}));
    fs.rmSync(path.join(dirs.reportsDir, '2026-11-23.json'));
  };
  const o = await overviewOf({prepare});
  for(const day of ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-23']) {
    assert.equal(o.series.find(p => p.date === day).traderPct, null, day);
    assert.notEqual(o.series.find(p => p.date === day).spyPct, null, day);
  }
  assert.ok(o.series.every(p => p.date >= '2026-11-02' && p.date <= TODAY));
  // Before SPY has traded today (a weekend, or before the open) there is no point of today.
  const early = await overviewOf({
    alpaca: alpacaWith({
      getBars: b => ({SPY: b.SPY.filter(x => !x.t.startsWith(TODAY))}),
      getLatestTrades: () => ({trades: {SPY: {t: '2026-12-01T20:59:00Z', p: 600}}}),
    }),
  });
  assert.equal(early.series.at(-1).date, '2026-12-01');
  await withSample({prepare: dirs => fs.rmSync(dirs.reportsDir, {recursive: true})}, async (s) => {
    const {series} = (await s.get('/v1/overview')).body;
    assert.equal(series.at(-1).traderPct, Math.round(((SLEEVE_EQUITY / 1000) - 1) * 1e4) / 100);
    assert.equal(fs.existsSync(s.dirs.reportsDir), false);
  });
});

test('buysThisWeek counts swing\'s orders and fills, without buys a sell cancelled unfilled', async () => {
  const bought = (id, symbol, tag = `swg-${id}-entry-1`) => ({event: 'order_submitted', orderId: id, clientOrderId: tag, symbol, side: 'buy', qty: '1'});
  const cancel = (orderId, over = {}) => ({orderId, clientOrderId: 'swg-x', symbol: 'X', date: TODAY, at: '2026-12-02T15:00:00Z', doneAt: '2026-12-02T15:00:01Z', ...over});
  const write = (dir, cancels) => {
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'conflict-cancels.json'), JSON.stringify({cancels, rejections: []}));
  };
  const prepare = (dirs) => {
    journal(dirs, [
      bought('b1', 'AAA'), bought('b2', 'BBB'), bought('b3', 'CCC'), bought('b4', 'DDD'),
      bought('d1', 'DAYA', 'day-x-entry-1'), bought('m1', 'OWNB', 'manual-1'), bought('n1', 'OWNB', null),
      {...bought('s1', 'EEE'), side: 'sell'},
    ]);
    journal(dirs, [bought('old', 'OLD')], '2026-11-27'); // last week
    write(dirs.stateDir, [cancel('b1'), cancel('b4', {doneAt: undefined}), cancel('o-nvda')]);
    write(path.join(dirs.root, 'day-state'), [cancel('b2')]);
    const line = {...sampleLedger()[4], fillId: 'late', orderId: 'unjournaled', symbol: 'FFF', qty: '1', price: '10'};
    fs.appendFileSync(ledgerFile(dirs), `${JSON.stringify(line)}\n`);
    editState(dirs, 'cost-basis.json', c => ({...c, book: {...c.book, FFF: {qty: 1, avgCost: 10}}}));
  };
  const {buysThisWeek} = await overviewOf({prepare});
  assert.deepEqual(buysThisWeek.symbols, ['CCC', 'COST', 'DDD', 'FFF', 'NVDA']);
  assert.equal(buysThisWeek.count, 5);
  assert.equal(buysThisWeek.unknownReason, null);
});

// ---------------------------------------------------------------- unknown, never zero

test('a missing, unreadable or disagreeing ledger makes the figures null with a reason, not zero and not the account\'s', async () => {
  const cases = {
    'missing': [dirs => fs.rmSync(ledgerFile(dirs)), /ledger\.jsonl is missing/],
    'malformed': [dirs => fs.appendFileSync(ledgerFile(dirs), '{"v":1}\n'), /ledger\.jsonl.*line 7/],
    'another agent\'s': [(dirs) => {
      fs.writeFileSync(ledgerFile(dirs), fs.readFileSync(ledgerFile(dirs), 'utf8').replace('"agent":"swing"', '"agent":"day"'));
    }, /another agent/],
    'a directory': [(dirs) => {
      fs.rmSync(ledgerFile(dirs));
      fs.mkdirSync(ledgerFile(dirs));
    }, /ledger\.jsonl/],
    'other quantity': [dirs => editState(dirs, 'cost-basis.json', c => ({...c, book: {...c.book, MSFT: {qty: 9, avgCost: 420.05}}})), /disagree.*MSFT quantity/],
    'other cost': [dirs => editState(dirs, 'cost-basis.json', c => ({...c, book: {...c.book, MSFT: {qty: 0.4012, avgCost: 1}}})), /disagree.*MSFT average/],
    'other P&L': [dirs => editState(dirs, 'cost-basis.json', c => ({...c, sleeve: {...c.sleeve, realizedPnlUsd: 50}})), /disagree.*realized/],
    'not booked yet': [(dirs) => {
      const line = {...sampleLedger()[0], fillId: 'new', orderId: 'new'};
      fs.appendFileSync(ledgerFile(dirs), `${JSON.stringify(line)}\n`);
    }, /disagree.*MSFT/],
    'cost basis unreadable': [dirs => fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '{torn'), /cost-basis\.json/],
  };
  for(const [name, [prepare, why]] of Object.entries(cases)) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({prepare}, async ({get}) => {
      const o = (await get('/v1/overview')).body;
      assert.equal(o.sleeve.state, 'unknown', name);
      for(const block of [o.sleeve, o.today, o.invested, o.buysThisWeek]) {
        assert.match(block.unknownReason, why, name);
      }
      const figures = [o.sleeve.equityUsd, o.sleeve.cashUsd, o.sleeve.investedUsd, o.today.changeUsd, o.today.changePct,
        o.invested.valueUsd, o.invested.positions, o.cash.sleeveCashUsd, o.cash.availableUsd, o.buysThisWeek.count];
      assert.deepEqual(figures, figures.map(() => null), name);
      assert.deepEqual([o.allocation, o.buysThisWeek.symbols], [[], []], name);
      assert.ok(o.sleeve.reasons.length > 0);
      if(/missing|malformed|unreadable/.test(name)) {
        assert.deepEqual(o.sleeve.reasons, [o.sleeve.unknownReason], name);
      }
      assert.match(o.sleeve.message, /^Sleeve unknown \(/);
      const h = (await get('/v1/holdings')).body;
      assert.match(h.unknownReason, why, name);
      for(const p of h.positions) {
        assert.deepEqual(
          [p.qty, p.avgCost, p.valueUsd, p.costUsd, p.unrealizedUsd, p.unrealizedPct, p.dayChangeUsd],
          [null, null, null, null, null, null, null],
          name,
        );
      }
      const m = (await get('/v1/symbols/MSFT')).body;
      assert.match(m.unknownReason, why, name);
      assert.ok(m.position === null || m.position.qty === null, name);
      // What one of the two files still proves is held is listed, with its price; a pending buy of it is not a new entry.
      if(name !== 'missing') {
        assert.ok(h.positions.some(p => p.symbol === 'MSFT' && p.price === 438.2 && p.plan), name);
      }
    });
  }
});

test('filled but not booked yet: the sleeve waits for the next run instead of showing the money back', async () => {
  const gone = {id: 'o-jpm', client_order_id: 'swg-mon1-entry-1', symbol: 'JPM', side: 'buy', qty: '0.5', filled_qty: '0', status: 'new'};
  const submitted = {event: 'order_submitted', orderId: 'o-jpm', clientOrderId: 'swg-mon1-entry-1', symbol: 'JPM', side: 'buy', qty: '0.5'};
  const lagging = list => dirs => editState(dirs, 'order-agent.json', c => ({...c, laggingOrders: list}));
  const open = (over = {}) => alpacaWith({getOpenOrders: [openOrder('swg-mon1-entry-1', {id: 'o-jpm', ...over})]});
  const cases = [
    // prepare, alpaca, lags
    [dirs => journal(dirs, [submitted]), undefined, true], // sent by the last run, and no longer open
    [dirs => journal(dirs, [submitted]), open(), false],
    [dirs => journal(dirs, [submitted]), open({filled_qty: '0.2'}), true],
    [dirs => journal(dirs, [{...submitted, clientOrderId: 'day-x-entry-1'}]), undefined, false],
    [lagging([gone]), undefined, true], // open at the last sync
    [lagging([gone]), open(), false],
    [lagging([{...gone, status: 'canceled'}]), undefined, false],
    [lagging([{...gone, status: 'filled', filled_qty: '0.5'}]), undefined, true],
    [(dirs) => {
      journal(dirs, [submitted]);
      lagging([{...gone, status: 'canceled'}])(dirs);
    }, undefined, false],
    [lagging([{...gone, status: 'canceled', filled_qty: null}]), undefined, true],
    [lagging([{...gone, status: 'rejected', filled_qty: null}]), undefined, false],
    [lagging([{...gone, id: 'o-nvda', symbol: 'NVDA', qty: '1.09', filled_qty: '1.09', status: 'filled'}]), undefined, false], // booked
    [dirs => journal(dirs, [{...submitted, orderId: 'o-nvda', symbol: 'NVDA', qty: '1.09'}]), undefined, false],
    [dirs => editState(dirs, 'order-agent.json', c => ({...c, lastSyncAt: '2026-12-02T15:47:00.000Z'})), undefined, false],
    [(dirs) => {
      journal(dirs, [submitted]); // the sync after it settled it: it expired unfilled
      editState(dirs, 'order-agent.json', c => ({...c, lastSyncAt: '2026-12-02T15:47:00.000Z'}));
    }, undefined, false],
    [(dirs) => {
      journal(dirs, [{...submitted, ts: '2026-12-02T14:00:00.000Z'}]);
      editState(dirs, 'order-agent.json', c => ({...c, lastSyncAt: undefined})); // unknown: anything sent today counts
    }, undefined, true],
  ];
  for(const [i, [prepare, alpaca, lags]] of cases.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const o = await overviewOf({prepare, ...alpaca ? {alpaca} : {}});
    assert.equal(o.sleeve.state, lags ? 'unknown' : 'ok', `case ${i}`);
    if(lags) {
      assert.match(o.sleeve.unknownReason, /not in the ledger yet: JPM/, `case ${i}`);
      assert.equal(o.sleeve.equityUsd, null);
    }
  }
});

test('an order in doubt (a possible double count) does not make the sleeve unknown, nor does one settled as the same', async () => {
  const order = {id: 'o-x', client_order_id: 'swg-mon1-entry-1', symbol: 'MSFT', side: 'buy', qty: '1', filled_qty: '1', status: 'filled'};
  const adjustment = {
    v: 1,
    type: 'adjustment',
    id: 'a1',
    agent: 'swing',
    symbol: 'MSFT',
    side: 'buy',
    qty: '1',
    price: '420.05',
    time: '2026-11-20T15:00:00Z',
    reason: 'r',
    notFor: ['o-x'],
  };
  const state = (over, decision) => (dirs) => {
    fs.appendFileSync(ledgerFile(dirs), `${JSON.stringify({...adjustment, ...over})}\n`);
    editState(dirs, 'cost-basis.json', c => ({...c, book: {...c.book, MSFT: {qty: 1.4012, avgCost: 420.05}}}));
    editState(dirs, 'order-agent.json', c => ({...c, laggingOrders: [order]}));
    if(decision) {
      const line = {v: 1, type: decision, orderId: 'o-x', adjustmentId: 'a1', symbol: 'MSFT', side: 'buy', qty: '1', fillIds: [], reason: 'r', at: '2026-11-30T15:00:00Z'};
      fs.writeFileSync(path.join(dirs.stateDir, 'ledger-drops.jsonl'), `${JSON.stringify(line)}\n`);
    }
  };
  const known = async prepare => (await overviewOf({prepare})).sleeve.state;
  assert.equal(await known(state({})), 'ok');
  assert.equal(await known(state({}, 'same')), 'ok');
  assert.equal(await known(state({}, 'different')), 'unknown');
  assert.equal(await known(state({notFor: undefined})), 'unknown');
});

// ---------------------------------------------------------------- new fields

test('disputed symbols, held-back fills and each agent\'s kill switch', async () => {
  const plain = await overviewOf({});
  assert.deepEqual([plain.disputedSymbols, plain.heldBackFills], [[], 0]);
  assert.deepEqual(plain.killSwitches, {swing: false, day: false});
  const note = (disputed, over = {}) => ({event: 'attribution', agents: {}, disputed, ...over});
  const at = records => ({prepare: dirs => journal(dirs, records)});
  const disputed = async records => (await overviewOf(at(records))).disputedSymbols;
  // Swing's own, and what it plans to buy; never anybody else's.
  assert.deepEqual(await disputed([note({XLE: 'extra', JPM: 'extra', DAYA: 'short', OWNB: 'extra'})]), ['JPM', 'XLE']);
  assert.deepEqual(await disputed([note({XLE: 'extra'}), note({})]), [], 'the latest run counts');
  assert.deepEqual(await disputed([
    note({XLE: 'extra'}),
    {event: 'monitor_start', mode: 'dry-run', cycleId: 'dry1'},
    note({MSFT: 'short'}, {cycleId: 'dry1'}),
  ]), ['XLE'], 'a dry run\'s account may be a fixture');
  const short = await overviewOf(at([note({XLE: 'short'})]));
  assert.equal(short.sleeve.state, 'unknown');
  assert.match(short.sleeve.unknownReason, /XLE short/);
  const none = await overviewOf({
    prepare: (dirs) => {
      const file = path.join(dirs.logDir, `${TODAY}.jsonl`);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      fs.writeFileSync(file, lines.filter(l => !l.includes('"attribution"')).join('\n'));
      fs.rmSync(path.join(dirs.stateDir, 'order-agent.json'));
    },
  });
  assert.deepEqual([none.disputedSymbols, none.heldBackFills], [null, null], 'unknown is not none');
  const held = list => dirs => editState(dirs, 'order-agent.json', c => ({...c, heldBack: list}));
  const row = {row: {id: 'h1', order_id: 'foreign', symbol: 'DAYA'}, isConflict: false, isNotOurs: false};
  assert.equal((await overviewOf({prepare: held([row, {...row, row: {id: 'h2'}}])})).heldBackFills, 2);
  assert.equal((await overviewOf({prepare: held('x')})).heldBackFills, null);
  await withSample({}, async ({get, dirs}) => {
    fs.writeFileSync(path.join(dirs.root, 'KILL_SWITCH_day'), '');
    const o = (await get('/v1/overview')).body;
    assert.deepEqual([o.killSwitches, o.status.killSwitch, o.status.halts], [{swing: false, day: true}, false, []]);
    fs.writeFileSync(dirs.killSwitchPath, '');
    assert.deepEqual((await get('/v1/overview')).body.killSwitches.swing, true);
  });
});

// ---------------------------------------------------------------- read-only

test('the server writes nothing, whatever state it finds', async () => {
  const states = [
    () => {},
    othersWorld(7).prepare,
    dirs => fs.rmSync(ledgerFile(dirs)),
    dirs => fs.appendFileSync(ledgerFile(dirs), '{"torn'),
    dirs => fs.rmSync(path.join(dirs.stateDir, 'order-agent.json')),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'order-agent.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'conflict-cancels.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'cost-basis.json'), '{torn'),
  ];
  for(const [i, prepare] of states.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({prepare}, async ({get, dirs}) => {
      const before = treeHash(dirs.root);
      for(const route of ROUTES) {
        // eslint-disable-next-line no-await-in-loop
        const r = await get(route);
        assert.equal(r.status, 200, `${i} ${route} ${r.text}`);
      }
      assert.equal(treeHash(dirs.root), before, `state ${i}`);
    });
  }
});

test('swing\'s Claude spend is read without a write-class call (no mkdir), and an unreadable file is still flagged', async () => {
  const states = [
    () => {},
    dirs => fs.rmSync(path.join(dirs.stateDir, 'anthropic-usage-2026-12.json')),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'anthropic-usage-2026-12.json'), '{torn'),
    dirs => fs.writeFileSync(path.join(dirs.stateDir, 'anthropic-usage-2026-12.json'), '{"totalUsd": -1}'),
  ];
  const spends = [];
  for(const prepare of states) {
    // eslint-disable-next-line no-await-in-loop
    await withSample({prepare}, async ({get}) => {
      let body;
      const writes = await fsWrites(async () => {
        ({body} = await get('/v1/overview'));
      });
      assert.deepEqual(writes, []);
      spends.push([body.spend.spentUsd, body.spend.unreadable]);
    });
  }
  assert.deepEqual(spends, [[6.2, false], [0, false], [0, true], [0, true]]);
});

test('the server never loads what trades, syncs or repairs: broker, view, session, lock, ledger commands', () => {
  const dir = path.join(__dirname, '..');
  const script = `require(${JSON.stringify(path.join(dir, 'server', 'index.js'))});
    console.log(JSON.stringify(Object.keys(require.cache).map(f => require('path').basename(f))));`;
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000});
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout);
  assert.ok(loaded.includes('lots.js'));
  assert.ok(loaded.includes('day-trades.js'), 'the day endpoints are in the graph');
  for(const name of ['broker.js', 'agent-view.js', 'account-session.js', 'account-lock.js', 'conflicts.js', 'ledger-cli.js',
    'risk-gate.js', 'cycle.js', 'monitor.js', 'review.js', 'report.js', 'executor.js', 'limits-cli.js', 'day-session.js',
    'day-executor.js', 'day-report.js', 'day-pass.js', 'day-run.js', 'day-runner.js', 'day-planning.js', 'day-cancels.js']) {
    assert.ok(!loaded.includes(name), name);
  }
});
