/*
 * The trade history's sync: the agents' files into the database (history-db.js: the real schema and statements, in
 * memory). No database connection, network, keys or real files.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {registerSecret} = require('../src/journal');
const {getAgent} = require('../src/agents');
const {LOCK_KEY, historyFiles, syncHistory} = require('../history/sync');
const {hide} = require('../history/redact');
const {MAX_PAYLOAD_BYTES} = require('../history/rows');
const {MemoryServer, TABLES, TYPES, pgError} = require('./history-db');
const {DAY, DAY_LEDGER, NOW, SWING_LEDGER, adjustment, fill, journal, jsonl, makeAgents, makeWorld, put, rec, sync, synced} = require('./history-fixture');

const ids = (server, table, where = '1 = 1') => server.all(`SELECT id FROM ${table} WHERE ${where} ORDER BY id`).map(r => r.id);
const one = (server, sql) => {
  const rows = server.all(sql);
  assert.equal(rows.length, 1, sql);
  return rows[0];
};
const offsets = server => server.all('SELECT agent, file, byte_offset FROM sync_state ORDER BY agent, file');

/**
 * @description Every file under a directory, with its contents and times.
 * @param {string} dir Directory.
 * @returns {Object} path -> [text, modified]
 */
function treeOf(dir) {
  const names = fs.readdirSync(dir, {recursive: true}).sort();
  return Object.fromEntries(names.map((name) => {
    const st = fs.statSync(path.join(dir, name));
    return [name, [st.isFile() ? fs.readFileSync(path.join(dir, name), 'utf8') : null, st.mtimeMs]];
  }));
}

// ---------------------------------------------------------------- what is stored

test('a day of both agents: every table, by natural key', async () => {
  const {server, result} = await synced();
  assert.deepEqual([result.status, result.malformed, result.errors], ['ok', 0, []]);
  assert.deepEqual(server.all('SELECT * FROM agents ORDER BY id'), [
    {id: 'day', order_prefix: 'day-', sandbox_only: 1, sleeve_start_date: null, sleeve_start_usd: null},
    {id: 'swing', order_prefix: 'swg-', sandbox_only: 0, sleeve_start_date: '2026-11-13', sleeve_start_usd: '1000'},
  ]);
  assert.deepEqual(server.all('SELECT fill_id FROM fills ORDER BY fill_id').map(r => r.fill_id), [
    'adj1', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 's1', 's2']);
  assert.deepEqual(one(server, 'SELECT agent, day, sleeve_equity_usd, sleeve_cash_usd, realized_usd, unrealized_usd, day_pnl_usd, '
    + 'spy_day_return, spy_return_since_start FROM sleeve_daily WHERE agent = \'swing\''), {
    agent: 'swing',
    day: DAY,
    sleeve_equity_usd: '1060.1',
    sleeve_cash_usd: null,
    realized_usd: '60',
    unrealized_usd: null,
    day_pnl_usd: '12.34',
    spy_day_return: '0.0123',
    spy_return_since_start: '0.05',
  });
  assert.deepEqual(one(server, 'SELECT day_pnl_usd, claude_usd FROM sleeve_daily WHERE agent = \'day\''), {day_pnl_usd: '28.88', claude_usd: '0.5'});
});

test('ids of what comes from a line: agent, file and the line\'s offset', async () => {
  const {world, server} = await synced();
  const text = fs.readFileSync(path.join(world.swing.logDir, `${DAY}.jsonl`), 'utf8');
  const at = event => Buffer.byteLength(text.slice(0, text.lastIndexOf('\n', text.indexOf(`"event":"${event}"`)) + 1));
  assert.deepEqual(ids(server, 'reviews', 'agent = \'swing\' AND kind = \'review\''), [`swing:${DAY}.jsonl:${at('llm_decision')}`]);
  assert.deepEqual(ids(server, 'recommendations', 'is_accepted = 0'), [`swing:${DAY}.jsonl:${at('plan_rejected')}`]);
  assert.deepEqual(ids(server, 'events', 'event = \'halt\''), [`swing:${DAY}.jsonl:${at('halt')}`]);
  assert.deepEqual(ids(server, 'events', 'event = \'ledger_drop\''), ['day:ledger-drops.jsonl:0']);
});

test('reviews: weekly, check-in, day session and rehearsal, with cost, market view and what was offered', async () => {
  const {server} = await synced();
  const rows = server.all('SELECT agent, kind, review_id, session, model, cost_usd, market_view, candidates, offered, is_dry, ts '
    + 'FROM reviews ORDER BY agent, kind');
  const model = 'claude-opus-5-5';
  const base = {session: null, model, market_view: null, candidates: null, offered: null, is_dry: 0};
  assert.deepEqual(rows, [
    {
      ...base,
      agent: 'day',
      kind: 'day',
      review_id: 'dy20261124-0945',
      session: '09:45',
      cost_usd: '0.3',
      candidates: 3,
      offered: '["AAA","BBB","CCC"]',
      ts: `${DAY}T14:47:00.000000Z`,
    },
    {...base, agent: 'day', kind: 'rehearsal', review_id: null, model: null, cost_usd: '0.2', ts: `${DAY}T05:00:00.000000Z`},
    {...base, agent: 'swing', kind: 'check_in', review_id: 'ci1', cost_usd: '0.25', ts: `${DAY}T15:41:00.000000Z`},
    {...base, agent: 'swing', kind: 'review', review_id: 'rv1', cost_usd: '0.5', market_view: 'Calm.', candidates: 25, ts: `${DAY}T15:02:00.000000Z`},
  ]);
});

test('recommendations: accepted and rejected, with sizes, prices, sources, reasons and what became of them', async () => {
  const {server} = await synced();
  const rows = server.all('SELECT * FROM recommendations ORDER BY agent, is_accepted DESC');
  const [day, spy, zzzz] = rows;
  assert.deepEqual([day.entry_id, day.review_id, day.horizon, day.target_usd], ['dy20261124-0945-1', 'dy20261124-0945', 'same_day', '1500']);
  const review = one(server, 'SELECT id FROM reviews WHERE kind = \'review\'').id;
  const {payload, id, line_hash: lineHash, ...kept} = spy;
  assert.deepEqual(kept, {
    agent: 'swing',
    file: `${DAY}.jsonl`,
    line_offset: Number(id.split(':')[2]),
    generation: 0,
    ts: `${DAY}T15:03:00.000000Z`,
    review,
    review_id: 'rv1',
    cycle_id: 'rv1',
    entry_id: 'rv1-1',
    origin: 'review',
    symbol: 'SPY',
    action: 'buy',
    target_usd: '250.5',
    limit_price_max: '601',
    valid_until: '2026-11-30',
    stop_price: '570',
    target_price: '660',
    review_by: '2026-12-10',
    horizon: null,
    confidence: '0.7',
    thesis: 'Broad and cheap.',
    sources: '[{"type":"news","value":"news:1"}]',
    is_accepted: 1,
    reasons: '[]',
    plan_status: 'filled',
    is_dry: 0,
  });
  assert.match(lineHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(payload).entry.id, 'rv1-1');
  assert.deepEqual([zzzz.symbol, zzzz.target_usd, zzzz.is_accepted, zzzz.reasons, zzzz.review, zzzz.review_id], [
    'ZZZZ', '9000', 0, '["target_usd over the cap","confidence too low"]', review, 'rv1']);
});

test('orders: from the journal, the order plan and the ledger, the newest status last', async () => {
  const {server} = await synced();
  assert.deepEqual(one(server, 'SELECT * FROM orders WHERE order_id = \'o-f1\''), {
    order_id: 'o-f1',
    agent: 'day',
    client_order_id: 'day-run-entry-0',
    symbol: 'AAA',
    side: 'buy',
    qty: '10',
    limit_price: '100.5',
    order_type: 'limit',
    kind: 'entry',
    plan_entry_id: 'dy20261124-0945-1',
    exit_reason: null,
    horizon: 'same_day',
    stop_price: '95',
    target_price: '110',
    submitted_at: `${DAY}T14:49:00.000000Z`,
    status: 'accepted',
    status_at: `${DAY}T14:49:00.000000Z`,
    filled_qty: null,
    filled_avg_price: null,
  });
  const sold = one(server, 'SELECT * FROM orders WHERE order_id = \'o-s2\'');
  assert.deepEqual([sold.status, sold.filled_qty, sold.filled_avg_price, sold.qty], ['filled', '1', '660', '1']);
  assert.equal(server.all('SELECT * FROM orders').length, 10, 'the ledger\'s other orders, too');
});

test('an order of the other agent that was cancelled stays the other agent\'s; an older status never replaces a newer one', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const common = {orderId: 'o1', clientOrderId: 'day-x-entry-0', symbol: 'AAA'};
  journal(world.day, [
    rec('15:00', 'd', 'order_submitted', {...common, side: 'buy', qty: '3', limitPrice: '5', type: 'limit', status: 'new'}),
    rec('15:10', 'd', 'fill', {...common, side: 'buy', filledQty: '1', filledAvgPrice: '4.9', status: 'partially_filled'}),
  ]);
  journal(world.swing, [rec('15:20', 'm', 'order_cancelled', {...common, agent: 'day', status: 'canceled', filledQty: '1'})]);
  await sync(world, server);
  const row = one(server, 'SELECT agent, side, qty, status, filled_qty, filled_avg_price FROM orders');
  assert.deepEqual(row, {agent: 'day', side: 'buy', qty: '3', status: 'canceled', filled_qty: '1', filled_avg_price: '4.9'});
});

test('an order that only the other agent\'s journal tells of is its owner\'s all the same', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, [rec('15:20', 'm', 'order_cancelled', {orderId: 'o1', clientOrderId: 'day-x-entry-0', symbol: 'AAA', status: 'canceled'})]);
  await sync(world, server);
  assert.equal(one(server, 'SELECT agent FROM orders').agent, 'day');
});

test('a ledger line of the other agent, and a report of another day, are not taken', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'ledger.jsonl', jsonl([DAY_LEDGER[0]]));
  put(world.swing, 'reportDir', `${DAY}.json`, {day: '2026-11-23', sleeveEquityUsd: 1});
  const result = await sync(world, server);
  assert.equal(result.malformed, 2);
  assert.deepEqual([server.all('SELECT * FROM fills'), server.all('SELECT * FROM sleeve_daily')], [[], []]);
});

test('an order plan that came first reaches its order on a later sync, and a tightened one is updated', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const plan = {'day-x-entry-0': {planEntryId: 'e1', kind: 'entry', at: `${DAY}T15:00:00Z`, horizon: 'two_day', stop: 9, target: 12}};
  put(world.day, 'stateDir', 'order-plan.json', plan);
  await sync(world, server);
  journal(world.day, [rec('15:00', 'd', 'order_submitted', {orderId: 'o1', clientOrderId: 'day-x-entry-0', symbol: 'AAA', side: 'buy', qty: '3', limitPrice: '5', type: 'limit', status: 'new'})]);
  await sync(world, server);
  const read = () => one(server, 'SELECT plan_entry_id, horizon, stop_price FROM orders');
  assert.deepEqual(read(), {plan_entry_id: 'e1', horizon: 'two_day', stop_price: '9'});
  plan['day-x-entry-0'].stop = 9.5;
  put(world.day, 'stateDir', 'order-plan.json', plan);
  await sync(world, server);
  assert.equal(read().stop_price, '9.5');
});

test('lots: FIFO by buy and sell fill id, exact, with why they were sold', async () => {
  const {server} = await synced();
  const rows = server.all('SELECT agent, buy_fill_id AS b, sell_fill_id AS s, qty, cost_usd, proceeds_usd, pnl_usd, held_ms, '
    + 'exit_reason, kind, plan_entry_id, is_adjustment AS adj, trade_id IS NOT NULL AS is_trade FROM lots ORDER BY 1, 2, 3');
  const entry = 'dy20261124-0945-1';
  const lot = (agent, b, s, qty, cost, proceeds, pnl, minutes, reason, more = {}) => ({
    agent,
    b,
    s,
    qty,
    cost_usd: cost,
    proceeds_usd: proceeds,
    pnl_usd: pnl,
    held_ms: minutes * 60e3,
    exit_reason: reason,
    kind: 'exit',
    plan_entry_id: null,
    adj: 0,
    is_trade: 1,
    ...more,
  });
  assert.deepEqual(rows, [
    lot('day', 'f1', 'f3', '10', '1000', '1030', '30', 60, 'target', {plan_entry_id: entry}),
    lot('day', 'f2', 'f3', '2', '204', '206', '2', 55, 'target', {plan_entry_id: entry}),
    lot('day', 'f2', 'f4', '3', '306', '303', '-3', 80, 'deadline', {plan_entry_id: entry}),
    lot('day', 'f5', 'f6', '0.123456789', '1.23456789', '1.111111101', '-0.123456789', 30, 'stop'),
    lot('day', 'f7', 'adj1', '1', '50', '0', '-50', 20, null, {kind: null, adj: 1, is_trade: 0}),
    lot('swing', 's1', 's2', '1', '600', '660', '60', 8 * 1440, null, {kind: 'target', plan_entry_id: 'rv1-1'}),
  ]);
});

test('adjustments are stored and labelled, with the owner\'s reason, and are in no trade', async () => {
  const {server} = await synced();
  assert.deepEqual(one(server, 'SELECT fill_id, line_type, symbol, side, qty, price, reason, order_id FROM fills WHERE line_type <> \'fill\''), {fill_id: 'adj1', line_type: 'adjustment', symbol: 'CCC', side: 'sell', qty: '1', price: '0', reason: 'written off by the owner', order_id: null});
  assert.deepEqual(server.all('SELECT trade_id FROM lots WHERE symbol = \'CCC\''), [{trade_id: null}]);
});

test('a fill and an adjustment with one id are two rows', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'same', 'buy', 'AAA', '1', '5', `${DAY}T15:00:00Z`),
    adjustment('day', 'same', 'sell', 'AAA', '0.5', '0', `${DAY}T16:00:00Z`),
  ]));
  await sync(world, server);
  assert.deepEqual(server.all('SELECT line_type, qty FROM fills ORDER BY 1'), [
    {line_type: 'adjustment', qty: '0.5'}, {line_type: 'fill', qty: '1'}]);
});

test('quantities of 9 decimals and long prices stay exact', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'ledger.jsonl', jsonl([
    fill('swing', 'a', 'buy', 'AAA', '123456789.123456789', '0.000000000000000001', `${DAY}T15:00:00Z`),
    fill('swing', 'b', 'sell', 'AAA', '0.000000003', '987654321.123456789012345678', `${DAY}T16:00:00Z`),
  ]));
  await sync(world, server);
  assert.deepEqual(one(server, 'SELECT qty, price FROM fills WHERE fill_id = \'a\''), {qty: '123456789.123456789', price: '0.000000000000000001'});
  assert.deepEqual(one(server, 'SELECT qty, sell_price, cost_usd, proceeds_usd, pnl_usd FROM lots'), {
    qty: '0.000000003',
    sell_price: '987654321.123456789012345678',
    cost_usd: '0.000000000000000000000000003',
    proceeds_usd: '2.962962963370370367037037034',
    pnl_usd: '2.962962963370370367037037031',
  });
});

test('the schema: numeric for money and quantities, no floats, no account columns, timestamptz for times', () => {
  const money = [...TYPES].filter(([c]) => /_usd$|price|qty|confidence|return/.test(c));
  assert.ok(money.length > 15);
  assert.deepEqual(money.filter(([, type]) => type !== 'numeric'), []);
  const times = [...TYPES].filter(([c]) => c === 'ts' || /_at$/.test(c));
  assert.ok(times.length >= 8);
  assert.deepEqual(times.filter(([, type]) => type !== 'timestamptz'), []);
  const text = fs.readFileSync(path.join(__dirname, '..', 'history', 'schema.sql'), 'utf8');
  const code = text.replace(/--.*$/gm, '');
  assert.doesNotMatch(code, /\b(real|double|float|money|serial|drop|delete|truncate|alter|grant)\b/i);
  assert.deepEqual([...TYPES.keys()].filter(c => /equity|cash|buying_power/.test(c)), ['sleeve_equity_usd', 'sleeve_cash_usd']);
  assert.deepEqual([...code.matchAll(/CREATE (TABLE|INDEX)(?! IF NOT EXISTS)/g)], []);
  for(const t of ['agents', 'reviews', 'recommendations', 'orders', 'fills', 'lots', 'sleeve_daily', 'events', 'sync_state']) {
    assert.ok(TABLES.includes(t), t);
  }
});

test('events: halts, errors, check-ins and unknown ones by category; what every run says is left out', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, ['halt', 'daily_halt', 'order_error', 'checkin_deferred', 'trigger', 'realized_loss', 'ledger_oversell', 'gate_rejected',
    'some_new_event', 'account_snapshot', 'monitor_start', 'monitor_end', 'attribution', 'context', 'candidates', 'gate_approved', 'notify']
    .map(e => rec('15:00', 'c', e)));
  journal(world.swing, [rec('15:01', 'c', 'plan_event', {type: 'entry_not_reached', symbol: 'SPY'}),
    rec('15:01', 'c', 'plan_event', {type: 'suspected_split_or_bad_tick', symbol: 'SPY'})]);
  await sync(world, server);
  assert.deepEqual(Object.fromEntries(server.all('SELECT event, category FROM events').map(r => [r.event, r.category])), {
    halt: 'halt',
    daily_halt: 'halt',
    order_error: 'error',
    checkin_deferred: 'checkin',
    trigger: 'checkin',
    realized_loss: 'pnl',
    ledger_oversell: 'ledger',
    gate_rejected: 'rejection',
    some_new_event: 'other',
    plan_event: 'alert',
  });
});

test('dry runs are marked', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, [
    rec('15:00', 'rvd', 'review_start', {mode: 'dry-run'}),
    rec('15:02', 'rvd', 'llm_decision', {engine: 'claude', meta: {costUsd: 0.1}}),
    rec('15:03', 'rvd', 'plan_accepted', {entry: {id: 'rvd-1', symbol: 'SPY', action: 'buy', sources: []}}),
    rec('15:04', 'rvd', 'halt', {reason: 'x'}),
    rec('15:05', 'rvp', 'halt', {reason: 'x'}),
  ]);
  await sync(world, server);
  assert.deepEqual([...server.all('SELECT is_dry FROM reviews'), ...server.all('SELECT is_dry FROM recommendations'),
    ...server.all('SELECT is_dry FROM events ORDER BY line_offset')].map(r => r.is_dry), [1, 1, 1, 0]);
});

// ---------------------------------------------------------------- again and again

test('running it twice is identical, and the second run writes nothing but the agents', async () => {
  const {world, server} = await synced();
  const before = server.dump();
  server.writes = 0;
  const again = await sync(world, server, {now: new Date(NOW.getTime() + 900e3)});
  assert.deepEqual([again.status, again.changed, again.rows], ['ok', 0, 0]);
  assert.deepEqual(server.dump(), before);
  assert.ok(server.writes <= 3, `${server.writes} writes`);
});

test('a database that lost what it knew of the files gets the same rows again', async () => {
  const {world, server} = await synced();
  const before = server.dump(['sync_state']);
  server.sqlite.exec('DELETE FROM sync_state');
  await sync(world, server);
  assert.deepEqual(server.dump(['sync_state']), before);
});

test('in many small steps, or all at once: the same rows', async () => {
  const {world, server} = await synced();
  const steps = new MemoryServer();
  const target = makeAgents();
  // A plan is only ever there after the journal's lines about it, as when it is really saved.
  const names = fs.readdirSync(world.root, {recursive: true})
    .filter(n => fs.statSync(path.join(world.root, n)).isFile());
  const rank = n => (/\/logs\//.test(n) && 1) || (/ledger/.test(n) && 2) || 3;
  names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
  for(const name of names) {
    const all = fs.readFileSync(path.join(world.root, name));
    const cuts = /jsonl$/.test(name) ? [0.2, 0.21, 0.5, 0.77, 1].map(x => Math.floor(all.length * x)) : [all.length];
    let done = 0;
    for(const cut of cuts) {
      fs.appendFileSync(path.join(target.root, name), all.subarray(done, cut));
      done = cut;
      // eslint-disable-next-line no-await-in-loop
      await sync(target, steps);
    }
  }
  assert.deepEqual(steps.dump(['sync_state']), server.dump(['sync_state']));
});

test('only what was added is written; every byte before it is as it was', async () => {
  const {world, server} = await synced();
  const before = one(server, 'SELECT byte_offset FROM sync_state WHERE agent = \'swing\' AND file LIKE \'2026%\'').byte_offset;
  journal(world.swing, [rec('16:00', 'mon3', 'halt', {reason: 'again'})]);
  server.statements = [];
  const result = await sync(world, server);
  assert.deepEqual([result.changed, result.rows], [1, 1]);
  const inserted = server.statements.filter(s => /^INSERT INTO events/.test(s.sql));
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].params[0], `swing:${DAY}.jsonl:${before}`);
});

test('a partial last line is left for next time, also in the middle of a character', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const line = Buffer.from(`${JSON.stringify(rec('15:00', 'c', 'halt', {reason: 'naïve — ünïcode 🙂'}))}\n`);
  const file = path.join(world.swing.logDir, `${DAY}.jsonl`);
  const whole = Buffer.from(jsonl([rec('14:00', 'c', 'halt', {reason: 'first'})]));
  for(const cut of [1, line.indexOf(Buffer.from('🙂')) + 2, line.length - 1]) {
    fs.writeFileSync(file, Buffer.concat([whole, line.subarray(0, cut)]));
    // eslint-disable-next-line no-await-in-loop
    const result = await sync(world, server);
    assert.equal(result.malformed, 0);
    assert.equal(server.all('SELECT * FROM events').length, 1, `cut at ${cut}`);
    assert.equal(offsets(server)[0].byte_offset, whole.length);
  }
  fs.appendFileSync(file, '\n');
  await sync(world, server);
  const rows = server.all('SELECT payload FROM events ORDER BY line_offset');
  assert.equal(JSON.parse(rows[1].payload).reason, 'naïve — ünïcode 🙂');
});

test('lines that are no record are counted, kept as events without their text, and skipped', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const good = JSON.stringify(rec('15:00', 'c', 'halt', {reason: 'ok'}));
  put(world.swing, 'logDir', `${DAY}.jsonl`, `{"event":"halt","key":"SECRETTEXT\n[1]\nnull\n"x"\n\n{"ts":1}\n${good}\n`);
  put(world.swing, 'stateDir', 'ledger.jsonl', `${JSON.stringify(SWING_LEDGER[0])}\nnot json\n`);
  const result = await sync(world, server);
  assert.deepEqual([result.status, result.malformed], ['ok', 6]);
  assert.equal(server.all('SELECT * FROM events WHERE event = \'halt\'').length, 1);
  const bad = server.all('SELECT event, category, file, payload FROM events WHERE event = \'sync_malformed_line\'');
  assert.equal(bad.length, 6);
  assert.ok(bad.every(r => r.category === 'error'));
  assert.ok(!JSON.stringify(bad).includes('SECRETTEXT'));
  const again = await sync(world, server);
  assert.equal(again.malformed, 0, 'said once');
});

test('a ledger with a line that cannot be read makes no lots until it can: no figure that cannot be proven', async () => {
  const {world, server} = await synced();
  const before = server.all('SELECT * FROM lots ORDER BY 1, 2, 3');
  const file = path.join(world.day.stateDir, 'ledger.jsonl');
  fs.appendFileSync(file, `garbage\n${jsonl([fill('day', 'f9', 'sell', 'DDD', '2', '30', `${DAY}T19:00:00Z`)])}`);
  const result = await sync(world, server);
  assert.equal(result.malformed, 1);
  assert.deepEqual(server.all('SELECT * FROM lots ORDER BY 1, 2, 3'), before);
  assert.equal(server.all('SELECT * FROM fills WHERE fill_id = \'f9\'').length, 1);
  fs.appendFileSync(file, jsonl([fill('day', 'g1', 'buy', 'EEE', '2', '30', `${DAY}T19:05:00Z`)]));
  await sync(world, server);
  assert.deepEqual(server.all('SELECT * FROM lots ORDER BY 1, 2, 3'), before, 'the line is still there');
  put(world.day, 'stateDir', 'ledger.jsonl', fs.readFileSync(file, 'utf8').replace('garbage\n', ''));
  await sync(world, server);
  assert.equal(server.all('SELECT * FROM lots WHERE sell_fill_id = \'f9\'').length, 1);
});

test('a fill that comes late but is older changes the matching: no lot is left over', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const file = put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'b2', 'buy', 'AAA', '1', '10', `${DAY}T15:00:00Z`),
    fill('day', 's1', 'sell', 'AAA', '1', '12', `${DAY}T16:00:00Z`),
  ]));
  await sync(world, server);
  fs.appendFileSync(file, jsonl([fill('day', 'b1', 'buy', 'AAA', '1', '11', `${DAY}T14:00:00Z`)]));
  await sync(world, server);
  assert.deepEqual(server.all('SELECT buy_fill_id, sell_fill_id, pnl_usd FROM lots'), [
    {buy_fill_id: 'b1', sell_fill_id: 's1', pnl_usd: '1'}]);
});

test('the ledger of a new paper account: what the old one sold stays, and nothing of it is matched with the new', async () => {
  const {world, server} = await synced();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'n1', 'buy', 'DDD', '1', '30', '2026-11-25T15:00:00Z'),
    fill('day', 'n2', 'sell', 'DDD', '1', '31', '2026-11-25T16:00:00Z', {exitReason: 'target'}),
  ]));
  await sync(world, server);
  const rows = server.all('SELECT buy_fill_id AS b, sell_fill_id AS s FROM lots WHERE agent = \'day\' ORDER BY 1, 2');
  assert.deepEqual(rows.map(r => `${r.b}-${r.s}`), ['f1-f3', 'f2-f3', 'f2-f4', 'f5-f6', 'f7-adj1', 'n1-n2']);
  assert.equal(server.all('SELECT * FROM fills WHERE agent = \'day\'').length, DAY_LEDGER.length + 2);
});

test('lots of another agent are not touched', async () => {
  const {world, server} = await synced();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([fill('day', 's1', 'buy', 'DDD', '1', '30', `${DAY}T15:00:00Z`)]));
  await sync(world, server);
  assert.equal(server.all('SELECT * FROM lots WHERE agent = \'swing\'').length, 1);
});

// ---------------------------------------------------------------- files that change under it

test('a file that was cut is read again from its start', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const lines = [1, 2, 3].map(n => rec(`15:0${n}`, 'c', 'halt', {reason: `r${n}`}));
  const file = journal(world.swing, lines);
  await sync(world, server);
  fs.truncateSync(file, Buffer.byteLength(jsonl(lines.slice(0, 1))));
  await sync(world, server);
  fs.appendFileSync(file, jsonl([rec('15:09', 'c', 'halt', {reason: 'a longer one after the cut'})]));
  await sync(world, server);
  const reasons = server.all('SELECT payload FROM events ORDER BY ts').map(r => JSON.parse(r.payload).reason);
  assert.deepEqual(reasons, ['r1', 'r3', 'a longer one after the cut']);
  assert.equal(offsets(server)[0].byte_offset, fs.statSync(file).size);
});

test('cut and grown past where it was before anybody looked: noticed by its lines', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const file = journal(world.swing, [rec('15:01', 'c', 'halt', {reason: 'old'})]);
  await sync(world, server);
  const {ino} = fs.statSync(file);
  fs.truncateSync(file, 0);
  fs.appendFileSync(file, jsonl([rec('15:02', 'c', 'abort', {reason: 'new 1'}), rec('15:03', 'c', 'abort', {reason: 'new 2'})]));
  assert.equal(fs.statSync(file).ino, ino, 'the same file');
  await sync(world, server);
  assert.deepEqual(server.all('SELECT payload FROM events WHERE event = \'abort\' ORDER BY ts').map(r => JSON.parse(r.payload).reason), [
    'new 1', 'new 2']);
});

test('rotation: a new file under the old name is read from its start, and what the old one said is kept', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const file = journal(world.swing, [rec('15:00', 'c', 'monitor_start'), rec('15:01', 'c', 'halt', {reason: 'before'})]);
  await sync(world, server);
  fs.renameSync(file, `${file}.1`);
  journal(world.swing, [rec('16:00', 'c', 'monitor_end', {mode: 'paper'}), rec('16:01', 'c', 'halt', {reason: 'after it was rotated'})]);
  const result = await sync(world, server);
  assert.equal(result.status, 'ok');
  assert.deepEqual(server.all('SELECT payload FROM events ORDER BY ts').map(r => JSON.parse(r.payload).reason), ['before', 'after it was rotated']);
});

test('a replaced file whose lines moved counts each line once', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const calls = [1, 2, 3].map(n => rec(`15:0${n}`, `c${n}`, 'llm_decision', {engine: 'claude', meta: {costUsd: n}}));
  const halts = [1, 2].map(n => rec(`16:0${n}`, 'h', 'halt', {reason: `h${n}`}));
  const recs = [1, 2].map(n => rec(`17:0${n}`, 'h', 'plan_rejected', {action: {symbol: 'A', action: 'buy'}, reasons: [`no ${n}`]}));
  const file = journal(world.swing, [rec('15:00', 'x', 'halt', {reason: 'taken out later'}), ...calls, ...halts, ...recs]);
  await sync(world, server);
  fs.writeFileSync(`${file}.tmp`, jsonl([...calls, ...halts, ...recs]));
  fs.renameSync(`${file}.tmp`, file);
  await sync(world, server);
  assert.deepEqual(server.all('SELECT cost_usd FROM reviews ORDER BY 1').map(r => r.cost_usd), ['1', '2', '3']);
  assert.equal(server.all('SELECT * FROM recommendations').length, 2);
  const reasons = server.all('SELECT payload FROM events ORDER BY ts').map(r => JSON.parse(r.payload).reason);
  assert.deepEqual(reasons.filter(r => r !== 'taken out later'), ['h1', 'h2']);
  const known = server.dump();
  await sync(world, server);
  assert.deepEqual(server.dump(), known);
});

test('a copy put in a file\'s place is read again, and changes nothing but the generation', async () => {
  const {world, server} = await synced();
  const before = server.dump(['sync_state']);
  const file = path.join(world.swing.logDir, `${DAY}.jsonl`);
  fs.copyFileSync(file, `${file}.tmp`);
  fs.renameSync(`${file}.tmp`, file);
  await sync(world, server);
  const strip = rows => rows.map(r => ({...r, generation: 0}));
  const now = server.dump(['sync_state']);
  assert.deepEqual(Object.values(now).map(strip), Object.values(before).map(strip));
  const of = sql => server.all(sql).map(r => r.generation);
  assert.deepEqual(of('SELECT DISTINCT generation FROM events WHERE agent = \'swing\''), [1]);
  assert.deepEqual(of('SELECT generation FROM sync_state WHERE agent = \'swing\' AND file LIKE \'2026%\''), [1]);
});

test('lines that moved keep what the plan says of them', async () => {
  const {world, server} = await synced();
  const file = path.join(world.swing.logDir, `${DAY}.jsonl`);
  fs.writeFileSync(`${file}.tmp`, fs.readFileSync(file, 'utf8').split('\n').slice(1).join('\n'));
  fs.renameSync(`${file}.tmp`, file);
  await sync(world, server);
  assert.deepEqual(server.all('SELECT plan_status FROM recommendations WHERE entry_id = \'rv1-1\''), [{plan_status: 'filled'}]);
  assert.deepEqual(server.all('SELECT market_view FROM reviews WHERE kind = \'review\''), [{market_view: 'Calm.'}]);
});

test('a plan whose review is not there yet gives it its market view once it is', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'plan.json', {version: 1, reviewId: 'rv5', createdAt: NOW.toISOString(), marketView: 'Later.', entries: []});
  await sync(world, server);
  journal(world.swing, [rec('15:02', 'rv5', 'llm_decision', {meta: {costUsd: 1}})]);
  await sync(world, server);
  assert.equal(one(server, 'SELECT market_view FROM reviews').market_view, 'Later.');
});

test('appends during a sync are taken by the next one, whole', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const file = journal(world.swing, [rec('15:00', 'c', 'halt', {reason: 'r0'})]);
  let n = 0;
  server.before = async (sql) => {
    if(/^INSERT INTO events/.test(sql) && n < 3) {
      n += 1;
      fs.appendFileSync(file, `${JSON.stringify(rec(`15:0${n}`, 'c', 'halt', {reason: `r${n}`}))}${n === 3 ? '' : '\n'}`);
    }
  };
  await sync(world, server);
  assert.equal(offsets(server)[0].byte_offset < fs.statSync(file).size, true);
  for(let i = 0; i < 3; i += 1) {
    await sync(world, server); // eslint-disable-line no-await-in-loop
  }
  fs.appendFileSync(file, '\n');
  await sync(world, server);
  assert.deepEqual(server.all('SELECT payload FROM events ORDER BY ts').map(r => JSON.parse(r.payload).reason), ['r0', 'r1', 'r2', 'r3']);
});

test('a plan saved during a sync: its entries are not counted twice', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const entry = {id: 'rv9-1', symbol: 'SPY', action: 'buy', sources: [], status: 'active', thesis: 't', confidence: 0.5};
  let isDone = false;
  journal(world.swing, [rec('15:00', 'c', 'halt', {reason: 'r0'})]);
  server.before = async (sql) => {
    if(/^INSERT INTO events/.test(sql) && !isDone) {
      isDone = true;
      journal(world.swing, [rec('15:01', 'rv9', 'llm_decision', {meta: {costUsd: 1}}), rec('15:02', 'rv9', 'plan_accepted', {entry})]);
      put(world.swing, 'stateDir', 'plan.json', {version: 1, reviewId: 'rv9', createdAt: NOW.toISOString(), marketView: 'View', entries: [entry]});
    }
  };
  await sync(world, server);
  await sync(world, server);
  assert.equal(server.all('SELECT * FROM recommendations').length, 1);
  assert.equal(one(server, 'SELECT market_view FROM reviews').market_view, 'View');
});

test('a plan of which the journal says nothing is stored all the same, once', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'plan.json', {
    version: 1,
    reviewId: 'rv0',
    createdAt: `${DAY}T15:00:00.000Z`,
    marketView: 'View',
    entries: [{id: 'rv0-1', symbol: 'SPY', action: 'hold', status: 'active', sources: [], thesis: 't', confidence: 0.5}],
  });
  await sync(world, server);
  await sync(world, server);
  assert.deepEqual(server.all('SELECT id, plan_status, is_accepted FROM recommendations'), [
    {id: 'swing:plan.json:rv0-1', plan_status: 'active', is_accepted: 1}]);
});

test('files that cannot be read, or are not what they should be, stop nothing else', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'plan.json', '{"half');
  put(world.swing, 'stateDir', 'cost-basis.json', '[]');
  put(world.swing, 'stateDir', 'order-plan.json', '5');
  put(world.day, 'stateDir', 'day-rehearsals.json', '{"date":"x","costUsd":"a"}');
  put(world.day, 'reportDir', `${DAY}.json`, '{');
  fs.rmSync(path.join(world.swing.stateDir, 'ledger.jsonl'));
  fs.mkdirSync(path.join(world.swing.stateDir, 'ledger.jsonl'));
  const result = await sync(world, server);
  assert.equal(result.status, 'ok');
  assert.equal(result.malformed, 5);
  assert.equal(result.errors.length, 1, 'the directory');
  assert.equal(server.all('SELECT * FROM lots WHERE agent = \'day\'').length, 5);
  // Mended: what was said about it is gone.
  put(world.day, 'reportDir', `${DAY}.json`, {day: DAY, sleeveEquityUsd: 1});
  await sync(world, server);
  assert.deepEqual(ids(server, 'events', 'file LIKE \'reports/%\''), []);
  assert.equal(one(server, 'SELECT sleeve_equity_usd FROM sleeve_daily WHERE agent = \'day\'').sleeve_equity_usd, '1');
});

test('no directories at all: nothing to do', async () => {
  const world = makeAgents();
  fs.rmSync(world.root, {recursive: true});
  const result = await sync(world, new MemoryServer());
  assert.deepEqual([result.status, result.changed, result.errors], ['ok', 0, []]);
});

test('only dated journals, dated reports and the known state files are read', () => {
  const world = makeWorld();
  for(const name of [`${DAY}.jsonl.1`, 'launchd-monitor.out.log', 'x.jsonl', `${DAY}.md`]) {
    put(world.swing, 'logDir', name, 'x');
  }
  put(world.swing, 'reportDir', `${DAY}.md`, 'x');
  put(world.swing, 'stateDir', 'order-agent.json', '{}');
  put(world.swing, 'stateDir', '.env', 'X=1');
  const names = historyFiles([world.swing]).map(f => f.name).sort();
  assert.deepEqual(names, [`${DAY}.jsonl`, 'cost-basis.json', 'ledger.jsonl', 'plan.json', `reports/${DAY}.json`]);
  const real = historyFiles().map(f => f.path);
  const dirs = ['swing', 'day'].map(getAgent).flatMap(a => [a.logDir, a.stateDir, a.reportDir]);
  assert.ok(real.every(p => dirs.includes(path.dirname(p))), 'by the profiles');
});

test('nothing is written to the agents\' files, and no lock is taken', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  const before = treeOf(world.root);
  const calls = [];
  const names = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'linkSync', 'truncateSync', 'writeSync'];
  const real = names.map(name => [name, fs[name]]);
  const {openSync} = fs;
  names.forEach((name) => {
    fs[name] = (...args) => calls.push([name, args[0]]);
  });
  fs.openSync = (file, flags, ...rest) => {
    if(flags !== 'r') {
      calls.push(['openSync', file, flags]);
    }
    return openSync(file, flags, ...rest);
  };
  try {
    await sync(world, server);
    journal.call(null, world.swing, []); // (the spy sees a write)
  } finally {
    real.forEach(([name, fn]) => {
      fs[name] = fn;
    });
    fs.openSync = openSync;
  }
  assert.deepEqual(calls.map(c => c[0]), ['appendFileSync']);
  assert.deepEqual(treeOf(world.root), before);
});

// ---------------------------------------------------------------- the database

test('a database error leaves the offsets and the rows as they were; the next run catches up', async () => {
  const {world, server} = await synced();
  const before = server.dump();
  journal(world.swing, [rec('16:00', 'mon3', 'halt', {reason: 'one'}), rec('16:01', 'mon3', 'halt', {reason: 'two'})]);
  const file = path.join(world.day.stateDir, 'ledger.jsonl');
  fs.appendFileSync(file, jsonl([fill('day', 'f9', 'sell', 'DDD', '2', '30', `${DAY}T19:00:00Z`)]));
  let n = 0;
  server.failOn = (sql) => {
    n += /^INSERT INTO (events|lots)/.test(sql) ? 1 : 0;
    return /^INSERT INTO (events|lots)/.test(sql) && n % 2 === 0 ? pgError('23514', 'refused') : null;
  };
  const result = await sync(world, server);
  assert.deepEqual([result.status, result.errors.length], ['ok', 2]);
  assert.deepEqual(server.dump(), before, 'no half of a file');
  server.failOn = () => null;
  await sync(world, server);
  assert.deepEqual(server.all('SELECT payload FROM events WHERE cycle_id = \'mon3\' ORDER BY ts').map(r => JSON.parse(r.payload).reason), ['one', 'two']);
  assert.equal(server.all('SELECT * FROM lots WHERE sell_fill_id = \'f9\'').length, 1);
});

test('an error in one file does not keep the others from being read', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  server.failOn = (sql, params) => (/^INSERT INTO lots/.test(sql) && params.includes('swing') ? pgError('22P02', 'bad') : null);
  const result = await sync(world, server);
  assert.deepEqual(result.errors.map(e => [e.agent, e.file]), [['swing', 'ledger.jsonl']]);
  assert.equal(server.all('SELECT * FROM lots').length, 5);
});

test('a file that may not be read, and an error that is the program\'s own, are those files\' errors', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  fs.chmodSync(path.join(world.swing.stateDir, 'ledger.jsonl'), 0o000);
  server.failOn = (sql) => {
    if(/^INSERT INTO sleeve_daily/.test(sql)) {
      throw new TypeError('x is not a function');
    }
    return null;
  };
  const result = await sync(world, server);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.errors.map(e => [e.agent, e.file]), [['swing', 'ledger.jsonl'], ['swing', `reports/${DAY}.json`],
    ['day', `reports/${DAY}.json`]]);
  assert.match(result.errors[0].error, /EACCES/);
  assert.equal(server.all('SELECT * FROM lots').length, 5);
});

test('when an agent\'s journal could not be stored, its plan waits', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  server.failOn = (sql, params) => (/^INSERT INTO reviews/.test(sql) && params.includes('swing') ? pgError('22P02', 'bad') : null);
  await sync(world, server);
  assert.deepEqual(server.all('SELECT id FROM recommendations WHERE agent = \'swing\''), []);
  server.failOn = () => null;
  await sync(world, server);
  const whole = (await synced()).server;
  assert.deepEqual(server.dump(['sync_state']), whole.dump(['sync_state']));
});

test('a connection that is lost ends the run at once', async () => {
  for(const err of [pgError('57P01', 'terminating connection'), pgError('ECONNRESET', 'reset'), new Error('Connection terminated'),
    pgError('08006', 'x'), pgError('57P03', 'the database system is starting up'), pgError('53300', 'too many connections'),
    pgError('25P03', 'idle-in-transaction timeout'), Object.assign(pgError('EPIPE', 'write EPIPE'), {syscall: 'write'}),
    new Error('Query read timeout')]) {
    const world = makeWorld();
    const server = new MemoryServer();
    server.failOn = sql => (/^INSERT INTO events/.test(sql) ? err : null);
    // eslint-disable-next-line no-await-in-loop
    const result = await sync(world, server);
    assert.equal(result.status, 'unreachable', err.code);
    assert.equal(server.statements.filter(s => /^INSERT INTO events/.test(s.sql)).length, 1);
  }
});

test('an error that says nothing of the connection is that file\'s: the others are stored', async () => {
  const fs5 = Object.assign(new Error('ETIMEDOUT: connection timed out, open'), {code: 'ETIMEDOUT', syscall: 'open', path: '/x'});
  for(const err of [pgError('57014', 'canceling statement due to statement timeout'), pgError('53100', 'disk full'), pgError('XX001', 'bad page'),
    pgError('58030', 'I/O error'), pgError('EACCES', 'permission denied'), fs5, new TypeError('connection is undefined'),
    new RangeError('timeout out of range'), pgError('42703', 'column "x" of relation "events" does not exist')]) {
    const world = makeWorld();
    const server = new MemoryServer();
    server.failOn = sql => (/^INSERT INTO events/.test(sql) ? err : null);
    // eslint-disable-next-line no-await-in-loop
    const result = await sync(world, server);
    assert.equal(result.status, 'ok', err.message);
    assert.ok(result.errors.some(e => e.agent === 'swing' && e.file === `${DAY}.jsonl`), err.message);
    assert.equal(result.errors[0].code, err.code);
    assert.equal(server.all('SELECT * FROM lots').length, 6, 'the ledgers');
    assert.equal(server.all('SELECT * FROM sleeve_daily').length, 2, 'the reports');
  }
});

test('an error before any file: lost only when the connection is; its code is kept', async () => {
  const of = async (err) => {
    const server = new MemoryServer();
    server.failOn = sql => (/^INSERT INTO agents/.test(sql) ? err : null);
    return sync(makeWorld(), server);
  };
  const {status, error, code} = await of(pgError('57P03', 'starting up'));
  assert.deepEqual([status, error, code], ['unreachable', 'starting up', '57P03']);
  const failed = await of(pgError('42501', 'permission denied for table agents'));
  assert.deepEqual([failed.status, failed.error, failed.code], ['failed', 'permission denied for table agents', '42501']);
  assert.equal((await of(new TypeError('connection is undefined'))).status, 'failed');
});

// ---------------------------------------------------------------- minors of round 1

test('a fill id that is in the ledger again is stored as it first was, as the lots take it; also in a later sync', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const first = fill('day', 'a', 'buy', 'AAA', '1', '10', `${DAY}T15:00:00Z`);
  const again = {...first, qty: '7', price: '99', orderId: 'other'};
  const file = put(world.day, 'stateDir', 'ledger.jsonl', jsonl([first, again]));
  await sync(world, server);
  fs.appendFileSync(file, jsonl([again, adjustment('day', 'a', 'sell', 'AAA', '1', '0', `${DAY}T16:00:00Z`)]));
  await sync(world, server);
  assert.deepEqual(server.all('SELECT line_type, qty, price, order_id FROM fills ORDER BY 1'), [
    {line_type: 'adjustment', qty: '1', price: '0', order_id: null}, {line_type: 'fill', qty: '1', price: '10', order_id: 'o-a'}]);
  assert.deepEqual(server.all('SELECT order_id FROM orders'), [{order_id: 'o-a'}]);
});

test('a run that goes on after midnight: the next file knows what the last one said of it, whenever each is read', async () => {
  const before = [
    rec('04:50', 'rvm', 'review_start', {mode: 'dry-run'}),
    rec('04:51', 'rvm', 'candidates', {count: 7}),
    rec('04:52', 'rvn', 'llm_decision', {meta: {costUsd: 1}}),
  ];
  const after = [
    rec('05:01', 'rvm', 'llm_decision', {meta: {costUsd: 2}}),
    rec('05:02', 'rvm', 'plan_accepted', {entry: {id: 'rvm-1', symbol: 'SPY', action: 'buy', sources: []}}),
    rec('05:03', 'rvn', 'plan_rejected', {action: {symbol: 'QQQ'}, reasons: ['no']}),
    rec('05:04', 'rvm', 'halt'),
  ];
  const dumps = [];
  for(const isInSteps of [false, true]) {
    const world = makeAgents();
    const server = new MemoryServer();
    journal(world.swing, before, '2026-11-23');
    if(isInSteps) {
      await sync(world, server); // eslint-disable-line no-await-in-loop
    }
    journal(world.swing, after, DAY);
    await sync(world, server); // eslint-disable-line no-await-in-loop
    const [two] = server.all('SELECT candidates, is_dry FROM reviews WHERE cost_usd = \'2\'');
    assert.deepEqual(two, {candidates: 7, is_dry: 1});
    assert.deepEqual(server.all('SELECT is_dry FROM events'), [{is_dry: 1}]);
    const [one1] = server.all('SELECT review, review_id FROM recommendations WHERE is_accepted = 0');
    assert.deepEqual(one1, {review: server.all('SELECT id FROM reviews WHERE cost_usd = \'1\'')[0].id, review_id: 'rvn'});
    dumps.push(server.dump(['sync_state']));
  }
  assert.deepEqual(dumps[1], dumps[0]);
});

test('what did not change is not counted', async () => {
  const {world, server} = await synced();
  const file = path.join(world.swing.logDir, `${DAY}.jsonl`);
  fs.appendFileSync(file, '{"half');
  for(const agent of [world.swing, world.day]) {
    const p = path.join(agent.stateDir, 'ledger.jsonl');
    fs.utimesSync(p, new Date(), new Date(Date.now() + 5000));
  }
  const plan = path.join(world.swing.stateDir, 'plan.json');
  fs.utimesSync(plan, new Date(), new Date(Date.now() + 5000));
  const result = await sync(world, server);
  assert.deepEqual([result.changed, result.rows], [0, 0]);
  fs.appendFileSync(path.join(world.day.stateDir, 'ledger.jsonl'), jsonl([fill('day', 'f9', 'sell', 'DDD', '2', '30', `${DAY}T19:00:00Z`)]));
  const more = await sync(world, server);
  assert.deepEqual([more.changed, more.rows], [1, 3], 'the fill, its order and its lot');
});

test('a plan that waits for its review is not counted each time', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.swing, 'stateDir', 'plan.json', {version: 1, reviewId: 'rv5', createdAt: NOW.toISOString(), marketView: 'x', entries: []});
  await sync(world, server);
  assert.deepEqual((await sync(world, server)).changed, 0);
});

test('two syncs at once: the second does nothing; the lock is let go, also after an error', async () => {
  const world = makeWorld();
  const server = new MemoryServer();
  const [a, b] = [server.connect(), server.connect()];
  const files = historyFiles([world.swing, world.day]);
  let second;
  server.before = async (sql) => {
    if(/^INSERT INTO agents/.test(sql) && !second) {
      second = {};
      second = await syncHistory({files, db: b, now: NOW});
    }
  };
  const first = await syncHistory({files, db: a, now: NOW});
  assert.deepEqual([first.status, second.status], ['ok', 'locked']);
  server.before = async () => {};
  assert.equal(server.locks.size, 0);
  server.failOn = sql => (/^SELECT .* FROM sync_state/.test(sql) ? pgError('42501', 'no') : null);
  await assert.rejects(syncHistory({files, db: a, now: NOW}), /no/);
  assert.equal(server.locks.size, 0);
  assert.match(LOCK_KEY, /^\d+$/);
  assert.ok(BigInt(LOCK_KEY) < 2n ** 63n, 'a Postgres bigint');
});

test('a second sync that is locked out makes no tables', async () => {
  const server = new MemoryServer();
  const [a, b] = [server.connect(), server.connect()];
  await a.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
  assert.equal((await syncHistory({files: [], db: b, now: NOW})).status, 'locked');
  assert.deepEqual(server.statements.map(s => s.sql).filter(s => /CREATE/.test(s)), []);
});

test('a database of a later version is refused', async () => {
  const {world, server} = await synced();
  server.sqlite.exec('UPDATE schema_version SET version = 99');
  await assert.rejects(sync(world, server), /version 99/);
});

test('one transaction for each file, and every statement in it', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, [rec('15:00', 'c', 'halt')], '2026-11-23');
  journal(world.swing, [rec('15:00', 'c', 'halt')], '2026-11-24');
  const db = server.connect();
  const log = [];
  let isOpen = false;
  const spy = {
    query: async (sql, params) => {
      log.push(['outside', sql]);
      return db.query(sql, params);
    },
    transaction: (fn, opts) => db.transaction(async (tx) => {
      assert.equal(isOpen, false);
      isOpen = true;
      log.push(['begin']);
      const out = await fn({query: (...args) => log.push(['inside', args[0]]) && tx.query(...args)});
      isOpen = false;
      return out;
    }, opts),
  };
  await syncHistory({files: historyFiles([world.swing]), db: spy, now: NOW});
  assert.deepEqual(log.filter(([where, sql]) => where === 'outside' && /^(INSERT|UPDATE|DELETE)/.test(sql)), []);
  const perFile = log.filter(([, sql]) => /^INSERT INTO sync_state/.test(sql || '')).length;
  assert.equal(perFile, 2);
  assert.equal(log.filter(([where]) => where === 'begin').length, 3, 'the agents, and two files');
});

// ---------------------------------------------------------------- what may not be in it

test('planted secrets are in no table', async () => {
  const secret = `PKPLANTED${crypto.randomBytes(8).toString('hex')}`;
  const tricky = `sk-"quoted\\${crypto.randomBytes(8).toString('hex')}`;
  registerSecret(secret);
  registerSecret(tricky);
  const world = makeAgents();
  const server = new MemoryServer();
  const s = `x ${secret} y ${tricky}`;
  const all = {note: s, nested: {list: [s, {deep: s}], apiKey: 'plain-value-under-a-secret-name', [`key ${secret}`]: 1}, symbol: s, error: s, type: s, reason: s};
  journal(world.swing, [
    rec('15:00', `run ${secret}`, 'review_start', {mode: 'paper', ...all}),
    rec('15:01', `run ${secret}`, 'candidates', {count: 1}),
    rec('15:01', `run ${secret}`, 'context', {candidates: [s]}),
    rec('15:02', `run ${secret}`, 'llm_decision', {engine: s, kind: `day ${s}`, session: s, reviewId: s, meta: {model: s, costUsd: 1, authorization: `Bearer ${s}`}, error: s, skipped: s, ...all}),
    rec('15:03', `run ${secret}`, 'plan_accepted', {entry: {id: `e ${secret}-1`, symbol: s, action: s, horizon: s, thesis: s, sources: [{type: 'web', value: s}], entry: {validUntil: s}, exitPlan: {reviewBy: s}, origin: s}}),
    rec('15:03', 'c', 'plan_rejected', {action: {symbol: s, action: s, thesis: s, sources: [s]}, reasons: [s], origin: s}),
    rec('15:04', 'c', 'halt', all),
    rec('15:04', 'c', `event ${secret}`, all),
    rec('15:05', 'c', 'order_submitted', {orderId: s, clientOrderId: `swg-${secret}-entry-0`, symbol: s, side: s, type: s, status: s}),
    rec('15:06', 'c', 'fill', {orderId: s, clientOrderId: s, symbol: s, side: s, status: s}),
    rec('15:07', 'c', 'plan_saved', {reviewId: s}),
  ]);
  journal(world.swing, [], DAY);
  put(world.swing, 'stateDir', 'ledger.jsonl', jsonl([
    {...fill('swing', `fill ${secret}`, 'buy', 'AAA', '1', '1', `${DAY}T15:00:00Z`), orderId: s, clientOrderId: s, planEntryId: s, kind: s},
    {...fill('swing', `sale ${secret}`, 'sell', 'AAA', '1', '2', `${DAY}T16:00:00Z`), orderId: s, kind: s},
    {...adjustment('swing', `adj ${secret}`, 'buy', 'AAA', '1', '1', `${DAY}T17:00:00Z`), reason: s, orderId: s, notFor: undefined},
  ]));
  put(world.swing, 'stateDir', 'ledger-drops.jsonl', jsonl([
    {v: 1, type: 'settled', orderId: s, symbol: s, side: s, qty: s, submittedAt: s, reason: s, at: `${DAY}T15:00:00Z`}]));
  put(world.swing, 'stateDir', 'plan.json', {
    version: 1,
    reviewId: s,
    createdAt: `${DAY}T15:00:00Z`,
    marketView: s,
    notes: s,
    entries: [{id: s, symbol: s, action: s, status: s, sources: [s], thesis: s, confidence: 1}],
  });
  put(world.swing, 'stateDir', 'order-plan.json', {[`swg-${secret}-entry-0`]: {planEntryId: s, kind: s, at: `${DAY}T15:00:00Z`, horizon: s, exitReason: s}});
  put(world.swing, 'stateDir', 'cost-basis.json', {sleeve: {startDate: s, startingCapitalUsd: 1000}});
  put(world.swing, 'reportDir', `${DAY}.json`, {day: DAY, note: s, perf: {note: s}});
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  const dump = server.dump();
  for(const table of ['reviews', 'recommendations', 'orders', 'fills', 'lots', 'sleeve_daily', 'events']) {
    assert.ok(dump[table].length, table);
  }
  const text = JSON.stringify(dump);
  for(const bad of [secret, secret.slice(0, 20), tricky, tricky.slice(-16), 'plain-value-under-a-secret-name', 'Bearer']) {
    assert.ok(!text.includes(bad), bad);
  }
  assert.ok(text.includes('[REDACTED]'));
});

// Nothing registered these: made up, in the shape of the real ones, put together here so that no scanner takes them for real.
const hex = n => crypto.createHash('sha512').update(`planted ${n}`).digest('hex');
const KEY_ID = `PK${hex(1).toUpperCase().slice(0, 18)}`;
const LIVE_ID = `AK${hex(2).toUpperCase().slice(0, 24)}`;
const SECRET = `aB${hex(3).slice(0, 38)}`;
const BASE64 = Buffer.from(hex(4)).toString('base64').slice(0, 44);
const PLANTED = [
  [`key ${KEY_ID} was refused`, [KEY_ID]],
  [`(${LIVE_ID})`, [LIVE_ID]],
  [`${KEY_ID}:${SECRET}`, [KEY_ID, SECRET]],
  [`${KEY_ID} / ${SECRET}`, [KEY_ID, SECRET]],
  [`APCA-API-KEY-ID: ${KEY_ID}, APCA-API-SECRET-KEY: ${SECRET}`, [KEY_ID, SECRET]],
  [`APCA_API_SECRET_KEY=${SECRET}`, [SECRET]],
  [`{"secretKey":"${SECRET}"}`, [SECRET]],
  [`{\\"api_key\\":\\"${SECRET}\\"}`, [SECRET]],
  [`https://api.example.com/x?api_key=${hex(5).slice(0, 32)}&y=1`, [hex(5).slice(0, 32)]],
  [`the secret is ${SECRET}.`, [SECRET]],
  [`token ${BASE64}`, [BASE64]],
  [`password = '${BASE64}'`, [BASE64]],
  [`sk-ant-api03-${BASE64.replace(/\W/g, '_')}-x`, [BASE64.replace(/\W/g, '_').slice(0, 20)]],
  [`Authorization: Bearer ${BASE64}`, [BASE64]],
  [`bearer ${hex(6).slice(0, 12)}`, [hex(6).slice(0, 12)]],
  [`Authorization: Basic ${BASE64}`, [BASE64]],
  [`eyJhbGciOiJI.${hex(7).slice(0, 20)}.${hex(8).slice(0, 20)}`, [hex(7).slice(0, 20), hex(8).slice(0, 20)]],
  ['User-Agent: Some Person some.person+sec@planted.co.uk', ['Some Person', 'some.person', 'planted.co']],
  ['mail some.person@example.com now', ['some.person@example.com']],
  [`-----BEGIN PRIVATE KEY-----\n${BASE64}\n-----END PRIVATE KEY-----`, [BASE64]],
  // As they stand in JSON inside of JSON, and in URLs.
  [`{\\"a\\":\\"x\\n${KEY_ID}\\n${SECRET}\\"}`, [KEY_ID, SECRET]],
  [`x\\t${LIVE_ID}\\r${SECRET}`, [LIVE_ID, SECRET]],
  [`x\\u0022${KEY_ID}\\u0022:\\u0022${SECRET}`, [KEY_ID, SECRET]],
  [`?id%3D${KEY_ID}%26s%3D${SECRET}`, [KEY_ID, SECRET]],
  [`%22${LIVE_ID}%22%3A%22${SECRET}%22`, [LIVE_ID, SECRET]],
  [`xsk-ant-api03-${hex(10).slice(0, 30)}`, [hex(10).slice(0, 30)]],
  [`9sk-ant-${hex(11).slice(0, 12)}`, [hex(11).slice(0, 12)]],
  [`key%3Dsk-ant-${hex(12).slice(0, 30)}`, [hex(12).slice(0, 30)]],
  [`x\\nsk-proj-${hex(13).slice(0, 30)}`, [hex(13).slice(0, 30)]],
  [`x%22sk-${hex(14).slice(0, 30)}`, [hex(14).slice(0, 30)]],
  // Names with spaces, and the bare "key".
  [`api key: ${SECRET}`, [SECRET]],
  [`secret key is ${SECRET}`, [SECRET]],
  [`private key: ${SECRET}`, [SECRET]],
  [`access key = ${SECRET}`, [SECRET]],
  [`key=${SECRET}`, [SECRET]],
  [`alpaca_key: "${SECRET}"`, [SECRET]],
  [`%22secret%22%3A%22${SECRET}%22`, [SECRET]],
  // Short ones.
  ['password=hunter2', ['hunter2']],
  ['passwd: s3cr!t', ['s3cr!t']],
  ['?apikey=abcdefghijk&x=1', ['abcdefghijk']],
  ['api key = qwertyui', ['qwertyui']],
  ['secret: "tr0ub4"', ['tr0ub4']],
  ['{\\"password\\":\\"opensesame\\"}', ['opensesame']],
  ['password%3Dletmein1', ['letmein1']],
];

test('what looks like a secret is in no table, though nobody registered it', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const lines = PLANTED.map(([s], i) => rec('15:00', `c${i}`, 'halt', {reason: s, [s]: [{deep: s}], [`list ${s}`]: [s]}));
  journal(world.swing, [
    ...lines,
    ...PLANTED.map(([s], i) => rec('15:01', `c${i} ${s}`, 'plan_accepted', {entry: {id: `e ${s}`, symbol: s, action: s, thesis: s, sources: [{type: 'web', value: s}, s]}})),
    ...PLANTED.map(([s]) => rec('15:02', 'c', 'plan_rejected', {action: {symbol: s, thesis: s, sources: [s]}, reasons: [s]})),
    ...PLANTED.map(([s]) => rec('15:03', s, 'llm_decision', {engine: s, meta: {model: s, costUsd: 1}, error: s, skipped: s})),
    ...PLANTED.map(([s], i) => rec('15:04', 'c', 'order_submitted', {orderId: `${i} ${s}`, clientOrderId: s, symbol: s, side: 'buy', status: s})),
    rec('15:05', 'c', 'halt', {'User-Agent': 'Some Person', 'cookie': 'id=1', 'x-apca-thing': 'short', 'apca-x': 'shorty'}),
  ]);
  put(world.swing, 'stateDir', 'ledger.jsonl', jsonl(PLANTED.map(([s], i) => (
    {...adjustment('swing', `${i} ${s}`, 'buy', 'AAA', '1', '1', `${DAY}T17:00:00Z`), reason: s, orderId: s}))));
  put(world.swing, 'stateDir', 'plan.json', {version: 1, reviewId: PLANTED[0][0], createdAt: NOW.toISOString(), marketView: PLANTED.map(p => p[0]).join('\n'), entries: []});
  put(world.swing, 'reportDir', `${DAY}.json`, {day: DAY, notes: PLANTED.map(p => p[0])});
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  const dump = server.dump();
  const n = PLANTED.length;
  assert.deepEqual([dump.events.length, dump.fills.length, dump.reviews.length], [n + 1, n, n]);
  const text = JSON.stringify(dump);
  for(const bad of [...PLANTED.flatMap(p => p[1]), 'id=1', 'shorty']) {
    assert.ok(!text.includes(bad), bad);
  }
});

test('what only resembles a secret stays as it is', async () => {
  const kept = ['The token economy grew; the secret sauce is management of working capital.', 'tokens: 123456', 'key: margins',
    'the key is what management says', 'KEY takeaways: 20 growth drivers',
    'o-61e69015-8549-4bfd-b9c3-01e75843f47d', '20261124093500123::61e69015-8549-4bfd-b9c3-01e75843f47d', 'day-20261124T1445-entry-0',
    'rv20261122230000ab12-1', 'dy20261124-0945-1', 'PKG', 'AKAM', 'news:123456789', 'bought @ 12.50, sold @ 13', 'Basic Materials',
    'https://www.sec.gov/Archives/edgar/data/320193/000032019326000123/0000320193-26-000123-index.htm', 'a bearer market', 'bearer instruments are rare', 'Basic Industries', hex(9)];
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, kept.map(reason => rec('15:00', 'c', 'halt', {reason})));
  await sync(world, server);
  assert.deepEqual(server.all('SELECT payload FROM events ORDER BY line_offset').map(r => JSON.parse(r.payload).reason), kept);
});

test('looking for secrets takes no long time, whatever the text', () => {
  const long = 200000;
  for(const s of ['a'.repeat(long), 'a.'.repeat(long / 2), '@'.repeat(long), 'PK'.repeat(long / 2), 'token '.repeat(long / 6), 'sk-'.repeat(long / 3),
    ' '.repeat(long), '-----BEGIN PRIVATE KEY-----'.repeat(long / 27), `token ${'a'.repeat(long)}`, 'a@a.'.repeat(long / 4), 'eyJ'.repeat(long / 3),
    'user-agent:'.repeat(long / 11), 'key_id= '.repeat(long / 8), 'cash '.repeat(long / 5), 'cash'.repeat(long / 4),
    'password='.repeat(long / 9), '%22'.repeat(long / 3), '\\\\'.repeat(long / 2), 'secret '.repeat(long / 7), 'equity('.repeat(long / 7), '1'.repeat(long)]) {
    const before = performance.now();
    hide(s);
    assert.ok(performance.now() - before < 2000, s.slice(0, 20));
  }
});

test('a secret that a NUL byte splits, or that straddles a cut, leaves nothing behind', async () => {
  const secret = `SPLIT${crypto.randomBytes(12).toString('hex')}`;
  registerSecret(secret);
  const world = makeAgents();
  const server = new MemoryServer();
  const long = 'a'.repeat(3990);
  journal(world.swing, [
    rec('15:00', 'c', 'halt', {reason: `${secret.slice(0, 10)}\u0000${secret.slice(10)}`, lone: '\ud800x'}),
    rec('15:01', 'c', 'plan_accepted', {entry: {id: 'e-1', symbol: 'A', action: 'buy', sources: [], thesis: `${long}${secret}`}}),
    rec('15:01', 'c', 'plan_accepted', {entry: {id: 'e-2', symbol: 'A', action: 'buy', sources: [], thesis: `${secret.slice(0, 12)}\u0000${secret.slice(12)}`}}),
    rec('15:02', 'c', 'halt', {reason: `${'b'.repeat(MAX_PAYLOAD_BYTES - 100)}${secret}${'c'.repeat(5000)}`}),
  ]);
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  const text = JSON.stringify(server.dump());
  assert.ok(!text.includes(secret.slice(0, 9)) && !text.includes(secret.slice(-8)));
});

test('payloads are at most 20 kB, and say when they were cut', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, [
    rec('15:00', 'c', 'halt', {reason: '\u{1F642}"\\\n'.repeat(20000)}),
    rec('15:01', 'c', 'halt', {list: Array.from({length: 20000}, (_, i) => i)}),
    rec('15:02', 'c', 'plan_rejected', {action: {symbol: 'A', action: 'buy', sources: Array.from({length: 5000}, () => 'source source')}, reasons: Array.from({length: 5000}, () => 'reason')}),
    rec('15:03', 'c', 'halt', {reason: 'short'}),
    rec('15:04', 'c', 'halt', {reason: '\u{1F642}'.repeat(9000)}),
  ]);
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  const cells = [...server.all('SELECT payload AS p FROM events'), ...server.all('SELECT payload AS p FROM recommendations'),
    ...server.all('SELECT sources AS p FROM recommendations'), ...server.all('SELECT reasons AS p FROM recommendations')].map(r => r.p);
  assert.equal(MAX_PAYLOAD_BYTES, 20000);
  assert.ok(cells.every(p => Buffer.byteLength(p) <= MAX_PAYLOAD_BYTES), cells.map(p => Buffer.byteLength(p)).join());
  assert.equal(cells.filter(p => JSON.parse(p).isClipped === true).length, 6);
});

test('nothing of the Alpaca account: no equity or cash in any row', async () => {
  const {world, server} = await synced();
  journal(world.swing, [rec('17:00', 'c', 'halt', {equity: '98765.43', account: {cash: '87654.32'}, deep: [{last_equity: 98765.43, buying_power: '87654.32', settledCashUsd: 87654.32}]})]);
  await sync(world, server);
  assert.doesNotMatch(JSON.stringify(server.dump()), /98765\.43|87654\.32/);
});

// Statements that make a reason, warning or message in which the account's figures can be: every template with a value in it.
const reasonTexts = file => [...fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').matchAll(/`([^`]*\$\{[^`]*)`/g)].map(m => m[1])
  .filter(t => /cash|buying.?power|equity|market.?value|settled|\bnum\(account/i.test(t.replace(/us_equity|non-equity/g, '')));
// What is in such a text and is not the account's: an order's own size, and words.
const OWN = [[/^notional/, '11.11'], [/^which$/, 'settled'], [/^(unpriced|symbol)\b/, 'AAA']];

test('the account\'s amounts are masked in every reason that account-guard.js and risk-gate.js can give', async () => {
  const texts = [...reasonTexts('account-guard.js'), ...reasonTexts('risk-gate.js')];
  assert.ok(texts.length >= 4, texts.join('\n'));
  const AMOUNTS = ['98765.43', '-98765.43', '98,765.43', '$98765.43', '9876543', '9.876543e+21', '98765'];
  const fillIn = (t, a) => t.replace(/\$\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g, (all, expression) => {
    const own = OWN.find(([re]) => re.test(expression.trim()));
    return own ? own[1] : a;
  });
  const reasons = texts.flatMap(t => AMOUNTS.map(a => fillIn(t, a)));
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, reasons.flatMap((r, i) => [
    rec('15:00', `c${i}`, 'account_guard_warning', {warnings: [r], text: JSON.stringify({deep: r})}),
    rec('15:00', `c${i}`, 'gate_rejected', {intent: {symbol: 'SPY', side: 'buy'}, reasons: [r]}),
    rec('15:00', `c${i}`, 'plan_rejected', {action: {symbol: 'SPY', action: r, thesis: r, sources: [r]}, reasons: [r]}),
    rec('15:00', `c${i}`, 'plan_accepted', {entry: {id: `e-${i}`, symbol: 'SPY', action: 'buy', thesis: r, sources: [{type: 'x', value: r}]}}),
    rec('15:00', `c${i}`, 'llm_decision', {error: r, skipped: r, meta: {note: r}}),
  ]));
  put(world.swing, 'reportDir', `${DAY}.json`, {day: DAY, notes: reasons});
  await sync(world, server);
  const dump = JSON.stringify(server.dump());
  assert.doesNotMatch(dump, /98,?765|876543/);
  assert.match(dump, /\[AMOUNT\]/);
  assert.match(dump, /11\.11/, 'an order\'s own size stays');
});

test('the account\'s amounts, as account-guard.js really says them, as Alpaca does, and in other words', async () => {
  const {checkAccount} = require('../src/account-guard'); // eslint-disable-line global-require
  const account = {multiplier: '1', shorting_enabled: false, status: 'ACTIVE', currency: 'USD', pattern_day_trader: false};
  const said = [
    ...checkAccount({...account, cash: '-98765.43', buying_power: '1'}).reasons,
    ...checkAccount({...account, cash: '87654.32', buying_power: '98765.43', short_market_value: '-76543.21'}).reasons,
  ];
  assert.ok(said.length >= 4);
  const others = ['Drawdown halt: equity $98765.43 is 5.0% below high-water $87654.32.', 'insufficient buying power {"buying_power":"98765.43"}',
    'x {\\"cash\\":\\"87654.32\\",\\"last_equity\\":98765.43}', 'settledCashUsd=98765.43', 'Settled cash: 87,654.32 USD', 'Cash (98765.43)',
    'EQUITY = 98765.43', 'non_marginable_buying_power: 87654.32', 'daytrading buying power of $98765.43'];
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, [...said, ...others].map(reason => rec('15:00', 'c', 'halt', {reason, [reason]: 1})));
  journal(world.swing, [rec('15:01', 'c', 'drawdown_halt', {hwm: 98765.43, equity: 87654.32, drawdownPct: 0.1}),
    rec('15:01', 'c', 'halt', {detail: {nonMarginableBuyingPower: 98765.43, short_market_value: '76543.21', daytrading_buying_power: 98765.43}})]);
  await sync(world, server);
  assert.doesNotMatch(JSON.stringify(server.dump()), /98,?765|87,?654|76543/);
});

test('what only mentions such words keeps its figures, and ids and symbols are never masked', async () => {
  const kept = ['asset class is not us_equity, price 12.34', 'class us_equity (tier 2)', 'non-equity position X (3 sh)', 'cashflow grew 12%', 'sold 3 at 12.50; cash unknown',
    'Equity Residential. 12 analysts'];
  const world = makeAgents();
  const server = new MemoryServer();
  journal(world.swing, kept.map(reason => rec('15:00', 'cash 12', 'halt', {reason, symbol: 'CASH'})));
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'cash-1', 'buy', 'CASH', '1', '10', `${DAY}T15:00:00Z`),
    fill('day', 'cash-2', 'sell', 'CASH', '1', '12', `${DAY}T16:00:00Z`),
  ]));
  await sync(world, server);
  const rows = server.all('SELECT payload, symbol, cycle_id FROM events ORDER BY line_offset');
  assert.deepEqual(rows.map(r => JSON.parse(r.payload).reason), kept);
  assert.ok(rows.every(r => r.symbol === 'CASH' && r.cycle_id === 'cash 12'));
  assert.equal(one(server, 'SELECT trade_id FROM lots').trade_id, `day:CASH:${DAY}T15:00:00.000000Z`);
  assert.equal(server.all('SELECT * FROM fills').length, 2);
});

test('text that would be code is stored as the text it is', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const evil = '\'); DROP TABLE lots; DELETE FROM fills; --';
  const dollar = '$1 $$ ${x} :name ? \\\' "quoted"'; // eslint-disable-line no-template-curly-in-string
  journal(world.swing, [
    rec('15:00', evil, 'plan_rejected', {action: {symbol: evil, action: dollar, thesis: evil, sources: [evil]}, reasons: [evil, dollar]}),
    rec('15:01', evil, 'plan_accepted', {entry: {id: evil, symbol: evil, action: 'buy', thesis: dollar, sources: []}}),
    rec('15:02', evil, evil, {symbol: evil}),
    rec('15:03', evil, 'order_submitted', {orderId: evil, clientOrderId: evil, symbol: evil, side: 'buy', qty: evil, limitPrice: '1; DROP TABLE lots'}),
  ]);
  put(world.swing, 'stateDir', 'order-plan.json', {[evil]: {planEntryId: evil, kind: evil, at: `${DAY}T15:00:00Z`}});
  put(world.swing, 'stateDir', 'ledger.jsonl', jsonl([
    {...fill('swing', evil, 'buy', 'AAA', '1', '1', `${DAY}T15:00:00Z`), planEntryId: evil}]));
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  assert.equal(one(server, 'SELECT thesis FROM recommendations WHERE is_accepted = 0').thesis, evil);
  assert.equal(one(server, 'SELECT thesis FROM recommendations WHERE is_accepted = 1').thesis, dollar);
  const order = server.all('SELECT * FROM orders').find(o => o.order_id === evil);
  assert.deepEqual([order.plan_entry_id, order.qty, order.limit_price], [evil, null, null]);
  assert.equal(one(server, 'SELECT fill_id FROM fills').fill_id, evil);
  const texts = new Set(server.statements.map(s => s.sql));
  assert.ok([...texts].every(sql => !sql.includes('DROP')), 'no value is in a statement');
});

test('numbers that are none, or no plain amount, are left out', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const of = (hhmm, costUsd) => `{"ts":"${DAY}T${hhmm}:00.000Z","cycleId":"c","event":"llm_decision","meta":{"costUsd":${costUsd}}}\n`;
  put(world.swing, 'logDir', `${DAY}.jsonl`, ['1e-7', '1e400', '"0.10"', '"1e5"', '"NaN"', 'null', '{}', '-0.5', '0.1', '1e30']
    .map((v, i) => of(`15:0${i}`, v)).join(''));
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(server.all('SELECT cost_usd FROM reviews ORDER BY ts').map(r => r.cost_usd), [
    '0.0000001', null, '0.10', null, null, null, null, '-0.5', '0.1', null]);
});

test('times that are none are left out; others are kept in UTC to the microsecond', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  const times = [`${DAY}T10:00:00.123456789-05:00`, 'yesterday', '0000-01-01T00:00:00Z', null, '9999-12-31T23:59:59-23:00'];
  journal(world.swing, times.map(ts => ({ts, cycleId: 'c', event: 'halt'})));
  const result = await sync(world, server);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(server.all('SELECT ts FROM events ORDER BY line_offset').map(r => r.ts), [
    `${DAY}T15:00:00.123456Z`, null, null, null, null]);
});

test('every statement has its values as parameters', async () => {
  const {server} = await synced();
  for(const {sql, params} of server.statements.filter(s => /^(INSERT|UPDATE|DELETE)/.test(s.sql))) {
    assert.ok(params.length > 0, sql);
    assert.doesNotMatch(sql, /'/, sql);
  }
});
