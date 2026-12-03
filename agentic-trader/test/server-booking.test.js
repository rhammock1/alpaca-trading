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
