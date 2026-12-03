/*
 * Fills the ledger does not have yet. Every run of an agent books new fills before it decides anything, so a fill newer than
 * its last finished run, while its runs come, is being booked: the figures that need it stay unknown, but buys are not
 * reported as stopped for it, and `booking` says when the next run books it. A fill older than the last finished run that is
 * still not booked, or one while no run has come for two intervals, is a real gap: buys stop and an alert says so.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {startSample, withFreshFills, withOldFills, alpacaWithMu} = require('./record-server-fixtures');
const {NOW} = require('./server-state-fixture');

/**
 * @description Runs fn against a sample server (both agents) and closes it.
 * @param {Object} opts startSample options.
 * @param {Function} fn Called with the sample.
 * @returns {Promise<*>} fn's result
 */
async function withSample(opts, fn) {
  const s = await startSample({day: true, alpaca: alpacaWithMu(), ...opts});
  try {
    return await fn(s);
  } finally {
    await s.close();
    fs.rmSync(s.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description The day agent's high-water mark, so its drawdown state is judged.
 * @param {Object} dirs Sample dirs.
 */
const dayHwm = dirs => fs.writeFileSync(path.join(dirs.day.stateDir, 'equity-hwm.json'), JSON.stringify({hwm: 1010}));

/**
 * @description withFreshFills, and the day agent's high-water mark.
 * @param {Object} dirs Sample dirs.
 */
function withFreshFillsAndHwm(dirs) {
  withFreshFills(dirs);
  dayHwm(dirs);
}

/**
 * @description withOldFills, and the day agent's high-water mark.
 * @param {Object} dirs Sample dirs.
 */
function withOldFillsAndHwm(dirs) {
  withOldFills(dirs);
  dayHwm(dirs);
}

const DAY_BOOKING = {symbols: ['MU'], since: '2026-12-02T15:46:00.000Z', expectedBy: '2026-12-02T15:51:00.000Z'};
const SWING_BOOKING = {symbols: ['MU'], since: '2026-12-02T15:46:50.000Z', expectedBy: '2026-12-02T16:17:40.000Z'};

test('a fill newer than the last finished run, runs coming: booking, figures honest, buys not stopped for it', async () => {
  await withSample({prepare: dirs => withFreshFillsAndHwm(dirs)}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.deepEqual(o.booking, DAY_BOOKING);
    assert.equal(o.sleeve.state, 'unknown', 'the sleeve without the fill is not the sleeve');
    assert.equal(o.sleeve.equityUsd, null);
    assert.equal(o.today.changeUsd, null);
    assert.match(o.sleeve.unknownReason, /fills not in the ledger yet: MU/);
    assert.deepEqual(o.buys.reasons, [], 'nothing stops buys: the next run books MU before it decides');
    assert.equal(o.buys.allowed, true);
    assert.equal(o.buys.dailyLoss.usedUsd, null, 'the loss today is unknown until the fill is booked');

    const h = (await get('/v1/day/holdings')).body;
    assert.deepEqual(h.booking, DAY_BOOKING);
    const mu = h.positions.find(p => p.symbol === 'MU');
    assert.ok(mu, 'a just-bought symbol is listed');
    assert.deepEqual(
      [mu.price, mu.qty, mu.avgCost, mu.costUsd, mu.valueUsd, mu.unrealizedUsd, mu.unrealizedPct],
      [101.5, null, null, null, null, null, null],
    );
    assert.equal(h.positions.find(p => p.symbol === 'NVDA').qty, 0.55, 'the other rows are as before');

    const t = (await get('/v1/day/trades')).body;
    assert.deepEqual(t.booking, DAY_BOOKING);

    const sw = (await get('/v1/overview')).body;
    assert.deepEqual(sw.booking, SWING_BOOKING);
    assert.equal(sw.sleeve.state, 'unknown');
    assert.equal(sw.status.sleeveStopsBuys, false);
    const swh = (await get('/v1/holdings')).body;
    assert.deepEqual(swh.booking, SWING_BOOKING);
    const swMu = swh.positions.find(p => p.symbol === 'MU');
    assert.deepEqual([swMu.price, swMu.qty, swMu.costUsd, swMu.unrealizedUsd], [101.5, null, null, null]);

    const st = (await get('/v1/status')).body;
    assert.deepEqual(st.alerts.filter(a => a.kind === 'fills_not_booked'), [], 'no alert while it is booked as usual');
  });
});

test('a fill older than the last finished run that is still not booked: a real gap, as before, with an alert', async () => {
  await withSample({prepare: dirs => withOldFillsAndHwm(dirs)}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.booking, null);
    assert.equal(o.buys.allowed, false);
    assert.ok(o.buys.reasons.some(r => /^day P&L unknown \(.*fills not in the ledger yet: MU/.test(r)), o.buys.reasons.join('; '));
    assert.ok(o.buys.reasons.some(r => /^the sleeve is unknown: fills not in the ledger yet: MU/.test(r)));
    assert.ok(o.buys.reasons.includes('drawdown state unknown (the sleeve\'s equity is unknown)'), o.buys.reasons.join('; '));
    assert.ok(!o.buys.reasons.some(r => /drawdown halt active/.test(r)), 'no drawdown halt exists');
    assert.equal((await get('/v1/day/holdings')).body.booking, null);
    assert.equal((await get('/v1/day/holdings')).body.positions.some(p => p.symbol === 'MU'), false);
    const sw = (await get('/v1/overview')).body;
    assert.equal(sw.booking, null);
    assert.equal(sw.status.sleeveStopsBuys, true);

    const st = (await get('/v1/status')).body;
    const alerts = st.alerts.filter(a => a.kind === 'fills_not_booked');
    assert.deepEqual(alerts.map(a => [a.agent, a.severity, a.title]).sort(), [
      ['day', 'warning', 'Day trader: fills not in its books: MU'],
      ['swing', 'warning', 'Swing trader: fills not in its books: MU'],
    ]);
    assert.match(alerts.find(a => a.agent === 'day').detail, /still not in its ledger after its run at 10:45 ET/);
  });
});

test('a fresh fill while no run has come for two intervals: a real gap', async () => {
  const later = new Date(NOW.getTime() + 11 * 60e3); // 10:58 ET: the day runner's last run ended at 10:45
  await withSample({prepare: withFreshFills, now: () => later}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.booking, null);
    assert.equal(o.buys.allowed, false);
    assert.ok(o.buys.reasons.some(r => /^the sleeve is unknown: fills not in the ledger yet: MU/.test(r)));
    const st = (await get('/v1/status')).body;
    const day = st.alerts.find(a => a.kind === 'fills_not_booked' && a.agent === 'day');
    assert.ok(day, 'the day trader\'s gap is an alert');
    assert.match(day.detail, /No run has finished since 10:45 ET/);
    // Swing's last run ended at 10:46:40 and it runs every 30 minutes: its fill is still being booked.
    assert.deepEqual((await get('/v1/overview')).body.booking, {...SWING_BOOKING});
  });
});

test('with nothing unbooked, booking is null and nothing else changes', async () => {
  await withSample({alpaca: undefined}, async ({get}) => {
    for(const p of ['/v1/day/overview', '/v1/day/holdings', '/v1/day/trades', '/v1/overview', '/v1/holdings']) {
      // eslint-disable-next-line no-await-in-loop
      const b = (await get(p)).body;
      assert.equal(b.booking, null, p);
    }
    assert.equal((await get('/v1/overview')).body.status.sleeveStopsBuys, false);
  });
});

/**
 * @description alpacaWithMu, with more open orders.
 * @param {Object[]} orders Orders to add.
 * @returns {Object} client
 */
function alpacaWithOpen(orders) {
  const client = alpacaWithMu();
  return {...client, getOpenOrders: async () => [...await client.getOpenOrders(), ...orders.map(o => ({...o}))]};
}

const MU_ORDER = {symbol: 'MU', side: 'buy', qty: '1', limit_price: '101.3', status: 'new', filled_qty: '0'};
const RESTING = [
  {...MU_ORDER, id: 'od-mu', client_order_id: 'day-dp20261202154500-entry-1', submitted_at: '2026-12-02T15:46:00Z'},
  {...MU_ORDER, id: 'o-mu', client_order_id: 'swg-mon20261202154650-entry-1', submitted_at: '2026-12-02T15:46:50Z'},
];

/**
 * @description Sets the day agent's laggingOrders (what its last sync knew of its orders still open then).
 * @param {Object} dirs Sample dirs.
 * @param {Object[]} orders Orders.
 */
function dayLagging(dirs, orders) {
  const file = path.join(dirs.day.stateDir, 'order-agent.json');
  const sync = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...sync, laggingOrders: orders}));
}

const LAGGING_MU = {id: 'od-mu', client_order_id: 'day-dr20261202154000-entry-3', symbol: 'MU', side: 'buy', qty: '2'};
LAGGING_MU.submitted_at = '2026-12-02T15:40:01Z';

test('a resting buy that has filled nothing is never booking, on any endpoint', async () => {
  await withSample({prepare: withFreshFills, alpaca: alpacaWithOpen(RESTING)}, async ({get}) => {
    for(const p of ['/v1/holdings', '/v1/overview', '/v1/day/holdings', '/v1/day/overview', '/v1/day/trades']) {
      // eslint-disable-next-line no-await-in-loop
      const b = (await get(p)).body;
      assert.equal(b.booking, null, p);
      if(b.positions && Array.isArray(b.positions)) {
        assert.equal(b.positions.some(x => x.symbol === 'MU'), false, `${p}: no phantom MU`);
      }
    }
    const h = (await get('/v1/holdings')).body;
    assert.ok(h.positions.every(x => x.unrealizedUsd !== null), 'every swing holding keeps its P&L');
    assert.equal((await get('/v1/day/trades')).body.unknownReason, null);
  });
});

test('an order the last sync already saw filled beyond the ledger is a gap, though the sync was after the last run began', async () => {
  // Open at the sync (15:45:02, in the 10:45 run) with 1 share filled, gone now: the fill is older than that run.
  const prepare = dirs => dayLagging(dirs, [{...LAGGING_MU, filled_qty: '1', status: 'partially_filled'}]);
  await withSample({prepare}, async ({get}) => {
    const o = (await get('/v1/day/overview')).body;
    assert.equal(o.booking, null);
    assert.equal(o.buys.allowed, false);
    const st = (await get('/v1/status')).body;
    assert.ok(st.alerts.some(a => a.kind === 'fills_not_booked' && a.agent === 'day'), 'the gap is an alert');
  });
  // Nothing filled at the sync, gone now: it filled after the sync, and the next run books it.
  const later = dirs => dayLagging(dirs, [{...LAGGING_MU, filled_qty: '0', status: 'new'}]);
  await withSample({prepare: later}, async ({get}) => {
    assert.deepEqual((await get('/v1/day/overview')).body.booking.symbols, ['MU']);
  });
});

test('a partial fill the last sync saw stays a gap when the open order is updated later', async () => {
  const prepare = dirs => dayLagging(dirs, [{...LAGGING_MU, filled_qty: '1', status: 'partially_filled'}]);
  const open = [{...LAGGING_MU, filled_qty: '1.5', status: 'partially_filled', updated_at: '2026-12-02T15:46:30Z'}];
  await withSample({prepare, alpaca: alpacaWithOpen(open)}, async ({get}) => {
    assert.equal((await get('/v1/day/overview')).body.booking, null);
  });
});

test('at the start of a window, a gap left from the last session stays a gap', async () => {
  // 09:30 ET the next day: the day runner's window opened at 09:28; it last ran at 10:45 the day before.
  const morning = new Date('2026-12-03T14:30:00.000Z');
  await withSample({prepare: withFreshFills, now: () => morning}, async ({get}) => {
    assert.equal((await get('/v1/day/overview')).body.booking, null);
  });
});

test('expectedBy is the run after the fill, so it can pass', async () => {
  const at = new Date('2026-12-02T15:52:00.000Z'); // the 10:50 run has not finished
  await withSample({prepare: withFreshFills, now: () => at}, async ({get}) => {
    assert.equal((await get('/v1/day/overview')).body.booking.expectedBy, '2026-12-02T15:51:00.000Z');
  });
});
