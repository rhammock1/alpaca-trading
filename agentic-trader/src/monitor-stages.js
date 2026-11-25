/*
 * The monitor's two stages under the account lock. What they share with the day runner is in run-account.js and
 * run-orders.js. See monitor.js for the whole flow.
 *
 * Rules both stages keep:
 *  - Reconcile and the account configuration come BEFORE the account check, with which the snapshot begins; after the
 *    snapshot the only network read until the sells are decided is the short second look at the prices of stops and targets.
 *    So slow reads age nothing the gate looks at.
 *  - Sells first: what they wait for is read in parallel where one read does not depend on another, and what only buys and the
 *    journal need (average volumes, order-level fills) is read once the sells are out. The gate still judges the snapshot's age
 *    when it decides the buys.
 *  - What fails along the way (reconcile, high-water mark, a later account configuration read) halts buys, never sells.
 *  - Swing sees only itself: each stage opens one account session (account-session.js) and reads its orders, fills and
 *    positions through it.
 */

const {readJournal, redactClip} = require('./journal');
const {notifyOnce, alertDaily} = require('./notify');
const {updateEntries} = require('./plan');
const {planIntents} = require('./executor');
const {maxPositionUsdFor} = require('./risk-gate');
const {alertUnprotected, loadLimitsAndSources} = require('./review');
const {planText, readPlan, planCheckIn, commitCheckIn, checkInFailed} = require('./check-in');
const {
  abortRun, haltIfKilled, checkAccountConfig, openSession, takeSnapshot, journalSnapshot, recordOrderFills,
  withOrderFills, reconcile, updateDrawdown,
} = require('./run-account');
const {allowedIntents, gateAndSubmit, gateBuys} = require('./run-orders');

// Longer than the watchdog needs to end a hung holder (180 s, plus its hard exit), so a gate never gives up on a lock that
// is about to be freed.
const GATE_LOCK_WAIT_MS = 200000;
const FILLED_FRACTION = 0.95;
// Plan events journaled once a day, not every run.
const DAILY_PLAN_EVENTS = new Set(['older_remainder_too_small']);

/**
 * @description Updates active buy/add entries BEFORE intents are computed (so a just-filled entry cannot buy again):
 *   - filled: the held position's market value is >= 95% of min(targetUsd, maxPositionUsdFor(confidence));
 *   - buy window closed (entry.validUntil < today) and the symbol is held: becomes an active 'hold' (entry and
 *     targetUsd null, same exitPlan), so a partly filled position keeps its stop/target protection;
 *   - buy window closed and not held: expired.
 *   Changes apply in memory always and are persisted (one atomic write) unless dry. A failed write is journaled and
 *   the in-memory plan is still used for this run.
 * @param {Object} plan Plan.
 * @param {Object} snapshot Snapshot.
 * @param {Object} run {stateDir, journal, isDry, limits, today, marked}. `marked` (ids journaled so far) keeps a run that
 *   marks twice (before and after the check-in) from journaling the same mark twice in a dry run.
 * @returns {Object} the updated plan
 */
function markEntries(plan, snapshot, {stateDir, journal, isDry, limits, today, marked}) {
  const positions = new Map((snapshot.positions || []).map(p => [p.symbol, p]));
  const updates = [];
  for(const e of plan.entries) {
    if(e.status !== 'active' || (e.action !== 'buy' && e.action !== 'add') || !e.entry) {
      continue; // eslint-disable-line no-continue
    }
    const pos = positions.get(e.symbol);
    const goal = Math.min(e.targetUsd, maxPositionUsdFor(e.confidence, limits));
    let next = null;
    if(pos && Number(pos.market_value) >= FILLED_FRACTION * goal) {
      next = {...e, status: 'filled'};
    } else if(e.entry.validUntil < today) {
      next = pos ? {...e, action: 'hold', entry: null, targetUsd: null} : {...e, status: 'expired'};
    }
    if(next) {
      updates.push(next);
      const change = next.status === 'active' ? 'converted_to_hold' : next.status;
      if(!marked.has(`${e.id}:${change}`)) {
        marked.add(`${e.id}:${change}`);
        journal.write(isDry ? 'plan_entry_mark_dry_run' : 'plan_entry_marked', {id: e.id, symbol: e.symbol, change});
      }
    }
  }
  if(!updates.length) {
    return plan;
  }
  const byId = new Map(updates.map(u => [u.id, u]));
  const inMemory = {...plan, entries: plan.entries.map(e => byId.get(e.id) || e)};
  if(isDry) {
    return inMemory;
  }
  try {
    return updateEntries(plan, updates, stateDir);
  } catch(err) {
    journal.write('plan_mark_failed', {ids: updates.map(u => u.id), error: err.message});
    return inMemory;
  }
}

/**
 * @description Ends the run when there is no usable plan.
 * @param {Object} run Run state.
 * @param {{plan: Object, error: string}} read From readPlan.
 * @returns {Promise<Object|null>} summary, or null when the plan is usable
 */
async function endWithoutPlan(run, {plan, error}) {
  const {journal, summary, today} = run;
  if(error !== null || !plan) {
    await recordOrderFills(run);
  }
  if(error !== null) {
    journal.write('plan_unreadable', {error});
    notifyOnce(
      run,
      `alerts-${today}.json`,
      'plan_unreadable',
      'Trader: plan.json unreadable; no buys or plan exits until the next weekly review',
      'Trader',
      {thread: 'ops'},
    );
    journal.write('monitor_end', {...summary, plan: 'unreadable'});
    return {...summary, plan: 'unreadable'};
  }
  if(!plan) {
    journal.write('no_plan', {reason: 'no state/plan.json; exits need a plan, so nothing is submitted'});
    alertDaily(run, 'no_plan', 'Trader: no plan (state/plan.json missing); the monitor places no orders until a weekly '
      + 'review saves one');
    journal.write('monitor_end', {...summary, plan: 'none'});
    return {...summary, plan: 'none'};
  }
  return null;
}

/**
 * @description Symbols of a plan that still matter.
 * @param {Object|null} plan Plan.
 * @returns {string[]} symbols
 */
const planSymbols = plan => (plan ? plan.entries.filter(e => e.status !== 'superseded').map(e => e.symbol) : []);

/**
 * @description Journals plan events not journaled yet this run (some: not yet today), and alerts on suspected splits.
 * @param {Object} run Run state.
 * @param {Object[]} events From planIntents.
 * @returns {void}
 */
function journalPlanEvents(run, events) {
  const {journal, today, logDir, seenEvents} = run;
  const key = e => `${e.type}:${e.symbol}`;
  if(events.some(e => DAILY_PLAN_EVENTS.has(e.type))) {
    readJournal(today, logDir).filter(r => r.event === 'plan_event' && DAILY_PLAN_EVENTS.has(r.type))
      .forEach(r => seenEvents.add(key(r)));
  }
  for(const e of events.filter(x => !seenEvents.has(key(x)))) {
    journal.write('plan_event', e);
  }
  events.forEach(e => seenEvents.add(key(e)));
  for(const e of events.filter(x => x.type === 'suspected_split_or_bad_tick')) {
    notifyOnce(
      run,
      `alerts-${today}.json`,
      `split:${e.symbol}`,
      `Trader: ${e.symbol} price ${e.detail.ref} is far below previous close ${e.detail.prevClose} `
      + '(split or bad tick?). Auto-sell suppressed.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
    );
  }
}

/**
 * @description This agent's resting sells whose submit got no usable answer earlier today (journal order_error, maybeSent).
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @returns {Map<string, string>} symbol -> kind of the sell
 */
function foundAfterAll({today, logDir}, {openOrders}) {
  const open = new Set(openOrders.filter(o => o.side === 'sell').map(o => o.client_order_id));
  return new Map(readJournal(today, logDir)
    .filter(r => r.event === 'order_error' && r.maybeSent === true && r.side === 'sell' && open.has(r.clientOrderId))
    .map(r => [r.symbol, r.kind]));
}

/**
 * @description Alerts (once a day each) for held symbols without a stop and for exits blocked by a resting order.
 * @param {Object} run Run state.
 * @param {Object} plan Plan.
 * @param {Object} snapshot Snapshot.
 * @param {Object[]} events Plan events.
 * @returns {void}
 */
function alertAboutExits(run, plan, snapshot, events) {
  alertUnprotected(run, plan, snapshot.positions.map(p => p.symbol), run.today);
  const suppressed = events.filter(x => x.type === 'stop_suppressed_open_order');
  const found = suppressed.length ? foundAfterAll(run, snapshot) : new Map();
  for(const {symbol} of suppressed.filter(x => found.has(x.symbol))) {
    // The other half of "its answer was lost; checking next run": not a sell that could not be sent.
    notifyOnce(
      run,
      `alerts-${run.today}.json`,
      `found:${symbol}`,
      `Trader: the ${found.get(symbol)} sell of ${symbol} whose answer was lost did reach Alpaca. It is resting, not filled yet, so it is `
        + 'not sent again. It can be cancelled in the dashboard.',
      'Trader alert',
      {thread: 'ops'},
    );
  }
  for(const e of suppressed.filter(x => !found.has(x.symbol))) {
    notifyOnce(
      run,
      `alerts-${run.today}.json`,
      `suppressed:${e.symbol}`,
      `Trader: ${e.symbol} ${e.detail.kind} not sent: an open sell of it is resting. `
      + 'It can be cancelled in the dashboard.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
}

/**
 * @description Ends a run: journals monitor_end.
 * @param {Object} run Run state.
 * @param {Object} result Gate result.
 * @returns {Object} summary
 */
function endRun({journal, summary, buyHalts}, result) {
  const buyHaltReasons = [...new Set([...buyHalts, ...result.buyHaltReasons])];
  const out = {...summary, haltReasons: result.haltReasons, buyHaltReasons};
  journal.write('monitor_end', out);
  return out;
}

/**
 * @description First stage, under the account lock: books up to date, snapshot, plan. Sells are gated and submitted here,
 *   before Claude is ever asked. With nothing to ask, buys are too and the run is over, all in this one lock hold.
 * @param {Object} run Run state.
 * @param {Object} data Trigger data (gatherTriggerData).
 * @returns {Promise<{done: Object}|Object>} {done: summary} when the run ends here, else {request, unsent}: the check-in
 *   to make, and the symbols whose sells were not approved
 */
async function runFirstStage(run, data) {
  const {stateDir, journal, isDry, anthropicKey, summary} = run;
  const startedAt = Date.now();
  // The wait for the lock can be long enough for the owner to have pulled the switch.
  const killed = haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return {done: killed};
  }
  let configError = null;
  const configRead = checkAccountConfig(run).then(() => {
    if(isDry) {
      journal.write('reconcile_skipped', {reason: 'dry run writes no ledger state'});
    }
  }).catch((err) => {
    configError = err;
    throw err;
  });
  configRead.catch(() => {});
  let unattributed;
  try {
    unattributed = await openSession(run, configRead);
  } catch(err) {
    if(err !== configError) {
      throw err;
    }
    return {done: abortRun(run, 'account configuration check failed', 'account config check failed', err)};
  }
  if(unattributed) {
    return {done: unattributed};
  }
  await reconcile(run);
  const read = readPlan(stateDir);
  let snapshot;
  try {
    snapshot = await takeSnapshot(run, planSymbols(read.plan));
  } catch(err) {
    return {done: abortRun(run, 'snapshot failed', 'snapshot failed', err)};
  }
  journalSnapshot(journal, snapshot);
  run.today = snapshot.todayEtDate;
  updateDrawdown(run, snapshot);
  const noPlan = await endWithoutPlan(run, read);
  if(noPlan) {
    return {done: noPlan};
  }
  if(!anthropicKey && !isDry) {
    journal.write('anthropic_key_missing', {reason: 'Anthropic key not found in Keychain (service anthropic-api-key)'});
    const message = 'Trader: no Anthropic key — check-ins disabled, plan exits still running';
    notifyOnce(run, `alerts-${run.today}.json`, 'no_anthropic_key', message, 'Trader', {thread: 'ops'});
  }
  const plan = markEntries(read.plan, snapshot, run);
  const {intents, events} = planIntents(plan, snapshot, run.limits, {today: run.today, agent: run.session.agent});
  journalPlanEvents(run, events);
  alertAboutExits(run, plan, snapshot, events);
  const opts = {startedAt, cycleId: summary.runId, plan, sentBefore: 0};
  const sells = intents.filter(i => i.side === 'sell');
  await gateAndSubmit(run, allowedIntents(run, sells, snapshot), snapshot, opts);
  let request = null;
  try {
    request = planCheckIn(run, {plan, snapshot, intents, events, data});
  } catch(err) {
    checkInFailed(run, err);
  }
  if(!request) {
    return {done: endRun(run, await gateBuys(run, intents, snapshot, opts))};
  }
  const unsent = sells.map(i => i.symbol).filter(s => !run.ordered.has(s));
  return {request: {...request, planOnDisk: planText(stateDir)}, unsent};
}

/**
 * @description Last stage, only after a check-in was attempted, under the account lock: everything is read again, the
 *   answer (if any) is merged, and the remaining intents go through the gate.
 * @param {Object} run Run state.
 * @param {Object|null} pending Check-in to apply.
 * @param {Object} lockInfo {waitedMs}.
 * @returns {Promise<Object>} summary
 */
async function runLastStage(run, pending, {waitedMs}) {
  const {journal, deps, stateDir, summary} = run;
  const startedAt = Date.now();
  const killed = haltIfKilled(run, 'kill switch appeared before the gate');
  if(killed) {
    return killed;
  }
  let loaded;
  try {
    loaded = loadLimitsAndSources(deps);
  } catch(err) {
    const out = abortRun(run, 'risk limits or sources failed to load', 'limits or sources unreadable', err);
    journal.write('monitor_end', out);
    return out;
  }
  const {limits, limitsSha256, sourcesSha256} = loaded;
  Object.assign(run, loaded, {buyHalts: []});
  journal.write('account_lock_reacquired', {waitedMs, limitsSha256, sourcesSha256});
  const configRead = checkAccountConfig(run).catch((err) => {
    // The last known answer stands: an account found unsafe stays unsafe (sells too); otherwise only buys pay for this.
    run.buyHalts.push('account configuration could not be re-read');
    journal.write('context_error', {source: 'account_config', error: redactClip(err.message, 200)});
  });
  const unattributed = await openSession(run, configRead);
  if(unattributed) {
    return unattributed;
  }
  await reconcile(run);
  const read = readPlan(stateDir);
  let snapshot;
  try {
    snapshot = await takeSnapshot(run, [...planSymbols(read.plan), ...pending ? pending.symbols : []]);
  } catch(err) {
    return abortRun(run, 'pre-gate snapshot failed; nothing more submitted', 'pre-gate snapshot failed', err);
  }
  run.today = snapshot.todayEtDate;
  updateDrawdown(run, snapshot);
  const noPlan = await endWithoutPlan(run, read);
  if(noPlan) {
    return noPlan;
  }

  const before = markEntries(read.plan, snapshot, run);
  let plan = before;
  let planned;
  if(pending) {
    try {
      plan = commitCheckIn(run, pending, before, snapshot);
      planned = planIntents(plan, snapshot, limits, {today: run.today, agent: run.session.agent});
    } catch(err) {
      checkInFailed(run, err);
      plan = before;
    }
  }
  if(!planned) {
    planned = planIntents(plan, snapshot, limits, {today: run.today, agent: run.session.agent});
  }
  const {intents} = planned;
  // A stop this run already sent rests on its own order: not a stop that was held back.
  const events = planned.events.filter(e => !(e.type === 'stop_suppressed_open_order' && run.ordered.has(e.symbol)));
  journalPlanEvents(run, events);
  if(plan !== before) {
    journal.write('plan_recomputed', {intents: intents.length, events: events.length});
  }
  alertAboutExits(run, plan, snapshot, events);
  const opts = {startedAt, cycleId: `${summary.runId}s2`, plan, sentBefore: run.ordered.size - run.unsent.size};
  await gateAndSubmit(run, allowedIntents(run, intents.filter(i => i.side === 'sell'), snapshot), snapshot, opts);
  return endRun(run, await gateBuys(run, intents, snapshot, opts));
}

/**
 * @description The first stage, see runFirstStage.
 * @param {Object} run Run state.
 * @param {Object} data Trigger data.
 * @returns {Promise<Object>} see runFirstStage
 */
const firstStage = (run, data) => withOrderFills(run, () => runFirstStage(run, data));

/**
 * @description The last stage, see runLastStage.
 * @param {Object} run Run state.
 * @param {Object|null} pending Check-in to apply.
 * @param {Object} lockInfo {waitedMs}.
 * @returns {Promise<Object>} summary
 */
const lastStage = (run, pending, lockInfo) => withOrderFills(run, () => runLastStage(run, pending, lockInfo));

module.exports = {firstStage, lastStage, GATE_LOCK_WAIT_MS};
