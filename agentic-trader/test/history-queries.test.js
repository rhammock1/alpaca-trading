/*
 * What the history prints: numbers worked out by hand from history-fixture.js. No database connection, network or real
 * files.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const decimal = require('../history/decimal');
const {readSummary, readTrades, summaryText, tradesText} = require('../history/queries');
const {MemoryServer} = require('./history-db');
const {DAY, fill, journal, jsonl, makeAgents, put, rec, sync, synced} = require('./history-fixture');

const MINUTE = 60e3;

test('decimals: exact, plain, and rounded to cents as the report rounds', () => {
  assert.equal(decimal.sum([]), '0');
  assert.equal(decimal.sum(['0.1', '0.2', '-0.30']), '0');
  assert.equal(decimal.sum(['123456789012345678901234567890.000000001', '0.000000001']), '123456789012345678901234567890.000000002');
  assert.equal(decimal.subtract('1', '1.000000000000000000000000001'), '-0.000000000000000000000000001');
  assert.equal(decimal.subtract('1', '-1'), '2');
  assert.deepEqual(['0.005', '0.0049', '-0.005', '-0.0051', '1', '-1.5', '-0.001', '2.675'].map(decimal.cents), [1n, 0n, 0n, -1n, 100n, -150n, 0n, 268n]);
  assert.deepEqual([['1', '2'], ['2', '1.5'], ['1.0', '1']].map(([a, b]) => decimal.compare(a, b)), [-1, 1, 0]);
  for(const bad of ['', '1e5', ' 1', '.5', '1.', 'NaN', 1, null, '1;2']) {
    assert.throws(() => decimal.sum([bad]), /not a plain decimal/);
  }
});

test('trades: one for each holding, with its lots together', async () => {
  const {server} = await synced();
  const {trades, adjustments} = await readTrades(server.connect(), {});
  assert.deepEqual(trades, [
    {
      agent: 'swing',
      symbol: 'SPY',
      openedAt: new Date('2026-11-16T15:00:00Z'),
      lastSaleAt: new Date(`${DAY}T15:00:00Z`),
      closedAt: new Date(`${DAY}T15:00:00Z`),
      qty: '1',
      costUsd: '600',
      proceedsUsd: '660',
      pnlUsd: '60',
      heldMs: 8 * 1440 * MINUTE,
      reasons: ['target'],
      isAdjusted: false,
    },
    {
      agent: 'day',
      symbol: 'AAA',
      openedAt: new Date(`${DAY}T14:35:00.123Z`),
      lastSaleAt: new Date(`${DAY}T16:00:00.123Z`),
      closedAt: new Date(`${DAY}T16:00:00.123Z`),
      qty: '15',
      costUsd: '1510',
      proceedsUsd: '1539',
      pnlUsd: '29',
      heldMs: (((10 * 60) + (2 * 55) + (3 * 80)) / 15) * MINUTE,
      reasons: ['target', 'deadline'],
      isAdjusted: false,
    },
    {
      agent: 'day',
      symbol: 'BBB',
      openedAt: new Date(`${DAY}T17:00:00Z`),
      lastSaleAt: new Date(`${DAY}T17:30:00Z`),
      closedAt: new Date(`${DAY}T17:30:00Z`),
      qty: '0.123456789',
      costUsd: '1.23456789',
      proceedsUsd: '1.111111101',
      pnlUsd: '-0.123456789',
      heldMs: 30 * MINUTE,
      reasons: ['stop'],
      isAdjusted: false,
    },
  ]);
  assert.deepEqual(adjustments, [{agent: 'day', symbol: 'CCC', side: 'sell', qty: '1', price: '0', at: new Date(`${DAY}T18:00:00Z`), reason: 'written off by the owner'}]);
});

test('trades by agent, symbol and day; the day begins at midnight in New York', async () => {
  const {world, server} = await synced();
  const symbols = async q => (await readTrades(server.connect(), q)).trades.map(t => t.symbol);
  assert.deepEqual(await symbols({agent: 'day'}), ['AAA', 'BBB']);
  assert.deepEqual(await symbols({agent: 'swing', symbol: 'AAA'}), []);
  assert.deepEqual(await symbols({symbol: 'AAA'}), ['AAA']);
  assert.deepEqual(await symbols({since: DAY}), ['SPY', 'AAA', 'BBB']);
  assert.deepEqual(await symbols({since: '2026-11-25'}), []);
  assert.deepEqual((await readTrades(server.connect(), {since: '2026-11-25'})).adjustments, []);
  assert.deepEqual((await readTrades(server.connect(), {agent: 'swing'})).adjustments, []);
  assert.deepEqual((await readTrades(server.connect(), {symbol: 'AAA'})).adjustments, []);
  fs.appendFileSync(path.join(world.day.stateDir, 'ledger.jsonl'), jsonl([
    fill('day', 'x1', 'buy', 'EVE', '1', '1', '2026-11-25T01:00:00Z'), // the 24th, 20:00 in New York
    fill('day', 'x2', 'sell', 'EVE', '1', '2', '2026-11-25T04:59:59Z'),
    fill('day', 'x3', 'buy', 'MID', '1', '1', '2026-11-25T01:00:00Z'),
    fill('day', 'x4', 'sell', 'MID', '1', '2', '2026-11-25T05:00:00Z'),
  ]));
  await sync(world, server);
  assert.deepEqual(await symbols({since: '2026-11-25'}), ['MID']);
});

test('a holding that is partly sold is a trade that is still open, and in no win rate', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'a', 'buy', 'AAA', '2', '10', `${DAY}T15:00:00Z`),
    fill('day', 'b', 'sell', 'AAA', '1', '12', `${DAY}T16:00:00Z`, {exitReason: 'target'}),
  ]));
  await sync(world, server);
  const {trades: [trade]} = await readTrades(server.connect(), {});
  assert.deepEqual([trade.closedAt, trade.qty, trade.pnlUsd], [null, '1', '2']);
  const {agents} = await readSummary(server.connect(), {agent: 'day'});
  assert.deepEqual([agents[0].trades, agents[0].winRate, agents[0].pnlUsd, agents[0].byReason], [
    0, null, '2', [{reason: 'target', trades: 1, pnlUsd: '2'}]]);
});

test('the summary, against hand-computed figures', async () => {
  const {server} = await synced();
  const {agents, unproven} = await readSummary(server.connect(), {});
  assert.deepEqual(unproven, []);
  const [day, swing] = agents;
  assert.deepEqual(day, {
    agent: 'day',
    trades: 2,
    wins: 1,
    losses: 1,
    even: 0,
    winRate: 0.5,
    avgHeldMs: 2800e3, // 63 m 20 s and 30 m
    best: {symbol: 'AAA', pnlUsd: '29'},
    worst: {symbol: 'BBB', pnlUsd: '-0.123456789'},
    pnlUsd: '28.876543211',
    byReason: [
      {reason: 'deadline', trades: 1, pnlUsd: '-3'},
      {reason: 'stop', trades: 1, pnlUsd: '-0.123456789'},
      {reason: 'target', trades: 1, pnlUsd: '32'},
    ],
    calls: 2,
    claudeUsd: '0.5',
    netUsd: '28.376543211',
  });
  assert.deepEqual(swing, {
    agent: 'swing',
    trades: 1,
    wins: 1,
    losses: 0,
    even: 0,
    winRate: 1,
    avgHeldMs: 8 * 1440 * MINUTE,
    best: {symbol: 'SPY', pnlUsd: '60'},
    worst: {symbol: 'SPY', pnlUsd: '60'},
    pnlUsd: '60',
    byReason: [{reason: 'target', trades: 1, pnlUsd: '60'}],
    calls: 2,
    claudeUsd: '0.75',
    netUsd: '59.25',
  });
});

test('the summary of the day agent says what its daily report says', async () => {
  const {world, server} = await synced();
  const {statsOf, tradesOf} = require('../src/day-trades'); // eslint-disable-line global-require
  const {readLedger} = require('../src/lots'); // eslint-disable-line global-require
  const said = statsOf(tradesOf(readLedger(world.day.stateDir)).trades, () => true);
  const {agents: [mine]} = await readSummary(server.connect(), {agent: 'day'});
  assert.deepEqual([mine.trades, mine.wins, mine.losses, mine.even, mine.winRate, mine.avgHeldMs], [
    said.finished.length, said.wins, said.losses, said.even, said.winRate, said.avgHeldMs]);
  assert.ok(Math.abs(Number(mine.pnlUsd) - said.realizedUsd) < 1e-9);
  assert.deepEqual(mine.byReason.map(r => r.reason), said.byReason.map(r => r.reason));
});

test('since and agent limit the summary; costs, too', async () => {
  const {world, server} = await synced();
  journal(world.swing, [{ts: '2026-11-25T15:00:00.000Z', cycleId: 'z', event: 'llm_decision', meta: {costUsd: 0.125}}], '2026-11-25');
  await sync(world, server);
  const {agents} = await readSummary(server.connect(), {agent: 'swing', since: '2026-11-25'});
  assert.equal(agents.length, 1);
  assert.deepEqual([agents[0].trades, agents[0].pnlUsd, agents[0].claudeUsd, agents[0].calls, agents[0].best], [0, '0', '0.125', 1, null]);
});

test('a trade sold out since a day counts whole, but only that day\'s sales are its P&L', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'a', 'buy', 'AAA', '2', '10', '2026-11-23T15:00:00Z'),
    fill('day', 'b', 'sell', 'AAA', '1', '15', '2026-11-23T16:00:00Z', {exitReason: 'target'}),
    fill('day', 'c', 'sell', 'AAA', '1', '9', `${DAY}T16:00:00Z`, {exitReason: 'stop'}),
  ]));
  await sync(world, server);
  const {agents: [day]} = await readSummary(server.connect(), {agent: 'day', since: DAY});
  assert.deepEqual([day.trades, day.wins, day.best, day.pnlUsd], [1, 1, {symbol: 'AAA', pnlUsd: '4'}, '-1']);
  assert.deepEqual(day.byReason, [{reason: 'stop', trades: 1, pnlUsd: '-1'}]);
});

test('a loss of a fraction of a cent is even, as in the report', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  put(world.day, 'stateDir', 'ledger.jsonl', jsonl([
    fill('day', 'a', 'buy', 'AAA', '0.001', '10', `${DAY}T15:00:00Z`),
    fill('day', 'b', 'sell', 'AAA', '0.001', '9.9', `${DAY}T16:00:00Z`),
  ]));
  await sync(world, server);
  const {agents: [day]} = await readSummary(server.connect(), {agent: 'day'});
  assert.deepEqual([day.wins, day.losses, day.even, day.byReason[0].reason], [0, 0, 1, 'not recorded']);
});

test('a ledger with a line that cannot be read is said to be behind, until it is mended', async () => {
  const {world, server} = await synced();
  const file = path.join(world.day.stateDir, 'ledger.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  fs.appendFileSync(file, 'garbage\n');
  await sync(world, server);
  const summary = await readSummary(server.connect(), {});
  assert.deepEqual(summary.unproven, ['day']);
  assert.match(summaryText(summary), /day's ledger.*cannot be read/);
  put(world.day, 'stateDir', 'ledger.jsonl', before);
  await sync(world, server);
  assert.deepEqual((await readSummary(server.connect(), {})).unproven, []);
});

test('reads are in a read-only transaction, with every value as a parameter', async () => {
  const {server} = await synced();
  server.statements = [];
  const evil = '\' OR 1=1; DROP TABLE lots; --';
  let opts = [];
  const db = server.connect();
  const spy = {
    query: () => assert.fail('outside of a transaction'),
    transaction: (fn, o) => {
      opts = [...opts, o];
      return db.transaction(fn, o);
    },
  };
  assert.deepEqual((await readTrades(spy, {agent: evil, since: DAY, symbol: evil})).trades, []);
  assert.deepEqual((await readSummary(spy, {agent: evil, since: DAY})).agents, []);
  assert.deepEqual(opts, [{readOnly: true}, {readOnly: true}]);
  assert.ok(server.statements.length >= 4);
  for(const {sql} of server.statements) {
    assert.match(sql, /^SELECT /);
    assert.doesNotMatch(sql, /DROP|2026/);
  }
  await assert.rejects(server.connect().transaction(tx => tx.query('DELETE FROM lots WHERE agent = $1', ['x']), {readOnly: true}), /read-only/);
});

test('the tables are plain text: aligned, and without control characters from the data', async () => {
  const {world, server} = await synced();
  fs.appendFileSync(path.join(world.day.stateDir, 'ledger.jsonl'), jsonl([{v: 1, type: 'adjustment', id: 'adj2', agent: 'day', symbol: 'CCC', side: 'buy', qty: '1', price: '5', time: `${DAY}T19:00:00Z`, reason: 'evil \u001b[31mred\u001b[0m\nline'}]));
  journal(world.swing, [rec('20:00', 'c', 'halt')]);
  await sync(world, server);
  const trades = tradesText(await readTrades(server.connect(), {}));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(trades, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  const lines = trades.split('\n');
  const [head] = lines;
  assert.match(head, /^agent +symbol +opened \(ET\) +sold \(ET\) +held +quantity +cost +proceeds +P&L +why$/);
  const squeezed = trades.replace(/ +/g, ' ');
  assert.ok(squeezed.includes('\nswing SPY 2026-11-16 10:00 2026-11-24 10:00 8d 0h 1 $600.00 $660.00 +$60.00 target\n'));
  assert.ok(squeezed.includes('\nday AAA 2026-11-24 09:35 2026-11-24 11:00 1h 3m 15 $1,510.00 $1,539.00 +$29.00 target, deadline\n'));
  assert.match(trades, /day +BBB .* 30m +0\.123456789 +\$1\.23 +\$1\.11 +-\$0\.12 +stop/);
  assert.match(trades, /Adjustments of the books \(not trades\)/);
  assert.match(trades, /written off by the owner/);
  assert.match(trades, /evil {2}?\[31mred/);
  const summary = summaryText(await readSummary(server.connect(), {}));
  assert.equal(
    summary.split('\n')[0].replace(/ +/g, ' '),
    'agent trades won lost even win rate average hold best worst P&L Claude P&L less Claude',
  );
  assert.match(summary, /\nday +2 +1 +1 +0 +50% +46m +AAA \+\$29\.00 +BBB -\$0\.12 +\+\$28\.88 +\$0\.50 +\+\$28\.38\n/);
  assert.match(summary, /\nday +deadline +1 +-\$3\.00\n/);
  assert.match(summary, /\nday +target +1 +\+\$32\.00/);
});

test('an empty history says so', async () => {
  const world = makeAgents();
  const server = new MemoryServer();
  await sync(world, server);
  assert.equal(tradesText(await readTrades(server.connect(), {})), 'no trades');
  const text = summaryText(await readSummary(server.connect(), {}));
  assert.match(text, /\nday +0 +0 +0 +0 +- +- +- +- +\$0\.00 +\$0\.00 +\$0\.00/);
});
