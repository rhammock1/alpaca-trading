/*
 * One trading cycle: checks -> context -> proposals -> risk gate -> (paper) submission -> journal.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {loadLimits} = require('./limits');
const {evaluate} = require('./risk-gate');
const {PaperBroker} = require('./broker');
const {FixtureBroker} = require('./fixture-broker');
const {enforceAccountConfig, checkAccount, estimateSettledCash} = require('./account-guard');
const {loadAlpacaPaperCredentials, loadAnthropicKeyFromKeychain} = require('./credentials');
const {Journal, readJournal} = require('./journal');
const {SpendTracker} = require('./spend');
const {etDate, etMidnight} = require('./time');
const {KILL_SWITCH_PATH, STATE_DIR, LOG_DIR, AGENT_CONFIG_PATH} = require('./paths');
const {acquireLock} = require('./lock');
const {DecisionEngine, StubDecisionEngine} = require('../decision-engine');
const {fetchPoliticianTrades, analyzePoliticianTrades} = require('../data-sources/politician-trades');

const DAY_MS = 24 * 60 * 60 * 1000;
// A cycle running longer than this submits nothing. Cycles are scheduled 60-90 minutes apart, and a normal
// cycle takes well under a minute, so this only trips on a hung or wedged run.
const CYCLE_DEADLINE_MS = 12 * 60 * 1000;

/**
 * @description Loads the (non-safety) agent config.
 * @returns {Object}
 */
function loadAgentConfig() {
  return JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'));
}

/**
 * @param {string} day
 * @returns {string}
 */
const haltFile = (day, stateDir = STATE_DIR) => path.join(stateDir, `halt-${day}.json`);

/**
 * @description Marks today as halted (daily loss limit). Sticky for the rest of the ET day.
 * @param {string} reason
 */
function writeDailyHalt(reason, stateDir = STATE_DIR) {
  fs.mkdirSync(stateDir, {recursive: true});
  fs.writeFileSync(haltFile(etDate(), stateDir), JSON.stringify({reason, at: new Date().toISOString()}));
}

/**
 * @description Builds the broker snapshot the risk gate evaluates against. Code only, no LLM input.
 * @param {Object} broker
 * @param {Object} limits
 * @param {Object} opts
 * @returns {Promise<Object>}
 */
async function buildSnapshot(broker, limits, {symbols, accountGuard, journal, stateDir = STATE_DIR, logDir = LOG_DIR}) {
  const now = new Date();
  const [clock, account, positions, openOrders, ordersToday, fills] = await Promise.all([
    broker.getClock(),
    broker.getAccount(),
    broker.getPositions(),
    broker.getOpenOrders(),
    broker.getOrdersSince(etMidnight(now)),
    broker.getFillActivitiesSince(new Date(now.getTime() - (limits.unsettledLookbackDays * DAY_MS))),
  ]);

  const acct = checkAccount(account, {blockSameDaySells: limits.blockSameDaySells});
  const guardReasons = [...accountGuard.reasons, ...acct.reasons];
  const {settledCashUsd, detail: cashDetail} = estimateSettledCash(account, fills, openOrders);

  const heldSymbols = positions.map(p => p.symbol);
  const allSymbols = [...new Set([...symbols, ...heldSymbols])];
  const assets = {};
  await Promise.all(allSymbols.map(async (s) => {
    try {
      const a = await broker.getAsset(s);
      assets[s] = {class: a.class, status: a.status, tradable: a.tradable, exchange: a.exchange, fractionable: a.fractionable};
    } catch(err) {
      journal.write('asset_lookup_failed', {symbol: s, error: err.message});
    }
  }));

  const snapshots = await broker.getSnapshots(allSymbols);
  const quotes = {};
  for(const [s, snap] of Object.entries(snapshots || {})) {
    if(snap && snap.latestTrade && Number.isFinite(snap.latestTrade.p)) {
      quotes[s] = {price: snap.latestTrade.p, timestamp: snap.latestTrade.t};
    }
  }

  const journalSubmitted = readJournal(etDate(), logDir).filter(r => r.event === 'order_submitted').length;
  const todayOrders = ordersToday.filter(o => etDate(new Date(o.created_at)) === etDate(now));
  const equity = Number(account.equity);
  const lastEquity = Number(account.last_equity);
  const dayPnlUsd = equity - lastEquity;

  let dailyHaltActive = fs.existsSync(haltFile(etDate(), stateDir));
  if(!dailyHaltActive && Number.isFinite(dayPnlUsd) && dayPnlUsd <= -limits.dailyLossLimitUsd) {
    writeDailyHalt(`day P&L ${dayPnlUsd.toFixed(2)} <= -${limits.dailyLossLimitUsd}`, stateDir);
    journal.write('daily_halt', {dayPnlUsd});
    dailyHaltActive = true;
  }

  return {
    takenAt: new Date().toISOString(),
    killSwitchActive: fs.existsSync(KILL_SWITCH_PATH),
    dailyHaltActive,
    accountGuard: {ok: guardReasons.length === 0, reasons: guardReasons, warnings: acct.warnings},
    clock,
    account,
    positions,
    openOrders,
    ordersSubmittedToday: Math.max(todayOrders.length, journalSubmitted),
    // Union of today's buy FILL activities (authoritative) and today's orders with any filled quantity.
    symbolsBoughtToday: [...new Set([
      ...fills.filter(a => a.side === 'buy' && etDate(new Date(a.transaction_time)) === etDate(now)).map(a => a.symbol),
      ...todayOrders.filter(o => o.side === 'buy' && Number(o.filled_qty) > 0).map(o => o.symbol),
    ])],
    settledCashUsd,
    cashDetail,
    assets,
    quotes,
    snapshots,
    dayPnlUsd,
  };
}

/**
 * @description Builds the compact context passed to the LLM.
 * @param {Object} snapshot
 * @param {Object} limits
 * @param {Object} extras - {bars, news, politicianSignals, watchlist}
 * @returns {Object}
 */
function buildLlmContext(snapshot, limits, {bars, news, politicianSignals, watchlist}) {
  const positions = snapshot.positions.map(p => ({
    symbol: p.symbol,
    qty: Number(p.qty),
    avgEntryPrice: Number(p.avg_entry_price),
    currentPrice: Number(p.current_price),
    marketValue: Number(p.market_value),
    unrealizedPlPct: Number((Number(p.unrealized_plpc) * 100).toFixed(2)),
    boughtToday: snapshot.symbolsBoughtToday.includes(p.symbol),
  }));
  const deployed = positions.reduce((a, p) => a + Math.max(p.marketValue, 0), 0);
  return {
    now: new Date().toISOString(),
    marketOpen: !!(snapshot.clock && snapshot.clock.is_open),
    limits: {
      maxNotionalPerOrderUsd: limits.maxNotionalPerOrderUsd,
      maxDeployedCapitalUsd: limits.maxDeployedCapitalUsd,
      maxPositionUsd: limits.maxPositionPctOfBudget * limits.maxDeployedCapitalUsd,
      maxOpenPositions: limits.maxOpenPositions,
      maxProposalsPerCycle: limits.maxProposalsPerCycle,
      maxLimitDeviationPct: limits.maxLimitDeviationPct,
    },
    account: {
      equity: Number(snapshot.account.equity),
      settledCashAvailable: Number(snapshot.settledCashUsd.toFixed(2)),
      deployedUsd: Number(deployed.toFixed(2)),
      budgetRemainingUsd: Number(Math.max(limits.maxDeployedCapitalUsd - deployed, 0).toFixed(2)),
      dayPnlUsd: Number(snapshot.dayPnlUsd.toFixed(2)),
      ordersSubmittedToday: snapshot.ordersSubmittedToday,
    },
    positions,
    openOrders: snapshot.openOrders.map(o => ({symbol: o.symbol, side: o.side, qty: o.qty, limitPrice: o.limit_price})),
    watchlist: watchlist.map((s) => {
      const snap = snapshot.snapshots[s] || {};
      const closes = (bars[s] || []).slice(-20).map(b => b.c);
      const last = snap.latestTrade ? snap.latestTrade.p : null;
      const prev = snap.prevDailyBar ? snap.prevDailyBar.c : null;
      return {
        symbol: s,
        lastPrice: last,
        lastTradeTime: snap.latestTrade ? snap.latestTrade.t : null,
        prevClose: prev,
        dayChangePct: last && prev ? Number((((last / prev) - 1) * 100).toFixed(2)) : null,
        dailyCloses20: closes,
      };
    }),
    news,
    politicianSignals,
  };
}

/**
 * @description TEMPORARY (Task 12 replaces this cycle with the monitor): wraps a legacy LLM proposal into a risk-gate
 *   intent. Non-objects and unknown fields pass through unchanged so the gate still rejects them.
 * @param {*} p Raw proposal.
 * @returns {*} Intent (or the raw value when it is not a plain object).
 */
function legacyProposalToIntent(p) {
  if(!p || typeof p !== 'object' || Array.isArray(p)) {
    return p;
  }
  return {kind: p.side === 'sell' ? 'exit' : 'entry', plan_entry_id: 'legacy-cycle', rationale: '', ...p};
}

/**
 * @description Records fills for today's orders that have not been journaled yet.
 * @param {Object} broker
 * @param {Journal} journal
 */
async function reconcileFills(broker, journal, stateDir = STATE_DIR) {
  const seenFile = path.join(stateDir, 'fills-seen.json');
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  } catch(err) {
    seen = {};
  }
  const orders = await broker.getOrdersSince(etMidnight());
  let count = 0;
  for(const o of orders) {
    const filled = Number(o.filled_qty);
    if(filled > 0 && seen[o.id] !== o.filled_qty) {
      journal.write('fill', {
        orderId: o.id,
        clientOrderId: o.client_order_id,
        symbol: o.symbol,
        side: o.side,
        filledQty: o.filled_qty,
        filledAvgPrice: o.filled_avg_price,
        status: o.status,
        filledAt: o.filled_at,
      });
      seen[o.id] = o.filled_qty;
      count += 1;
    }
  }
  fs.mkdirSync(stateDir, {recursive: true});
  fs.writeFileSync(seenFile, JSON.stringify(seen));
  return count;
}

/**
 * @description Submits gate-approved orders, one at a time. Stops (submitting nothing further) when the
 *   kill switch appears or the cycle has run longer than the deadline. The deadline stops a cycle that
 *   stalled (e.g. on a slow network call) from submitting stale decisions when it resumes. It does NOT free
 *   a lock held by a hung or pid-reused holder: such a lock blocks later cycles (journaled as skip_locked and
 *   surfaced in the end-of-day report) until a person deletes state/cycle.lock.
 * @param {Object} p
 * @param {Object[]} p.approved
 * @param {Object} p.broker
 * @param {Object} p.journal
 * @param {number} p.cycleStartedAt - ms epoch
 * @param {string[]} [p.errors]
 * @param {number} [p.deadlineMs]
 * @param {Function} [p.now]
 * @param {string} [p.killSwitchPath]
 * @returns {Promise<Object[]>} submitted orders
 */
async function submitApproved({
  approved, broker, journal, cycleStartedAt, errors = [], deadlineMs = CYCLE_DEADLINE_MS, now = Date.now,
  killSwitchPath = KILL_SWITCH_PATH,
}) {
  const submitted = [];
  for(const a of approved) {
    const elapsed = now() - cycleStartedAt;
    if(!Number.isFinite(elapsed) || elapsed > deadlineMs) {
      journal.write('deadline_exceeded', {elapsedMs: elapsed, deadlineMs, skipped: approved.length - submitted.length});
      break;
    }
    if(fs.existsSync(killSwitchPath)) {
      journal.write('halt', {reason: 'kill switch appeared mid-cycle; remaining orders not submitted'});
      break;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const order = await broker.submitOrder(a);
      submitted.push(order);
      journal.write('order_submitted', {
        orderId: order.id,
        clientOrderId: order.client_order_id,
        symbol: order.symbol,
        side: order.side,
        qty: order.qty,
        limitPrice: order.limit_price,
        type: order.type,
        status: order.status,
      });
    } catch(err) {
      errors.push(err.message);
      journal.write('order_error', {clientOrderId: a.clientOrderId, symbol: a.symbol, error: err.message});
    }
  }
  return submitted;
}

/**
 * @description Runs one full cycle.
 * @param {Object} opts
 * @param {boolean} opts.dryRun
 * @param {boolean} [opts.simulateOpen] - dry-run only: pretend the market is open with fresh quotes
 * @param {boolean} [opts.offline] - dry-run only: use the fixture broker instead of Alpaca paper
 * @param {boolean} [opts.useLlm] - dry-run only: call Claude (if the Keychain key exists) instead of the stub
 * @param {Object} [opts.dirs] - {stateDir, logDir}; overridable for tests only
 * @returns {Promise<Object>} summary
 */
async function runCycle(opts) {
  const {stateDir = STATE_DIR, logDir = LOG_DIR} = opts.dirs || {};
  const lock = acquireLock(path.join(stateDir, 'cycle.lock'));
  if(!lock.acquired) {
    const journal = new Journal({cycleId: 'locked', dir: logDir});
    journal.write('skip_locked', {reason: 'another cycle holds the lock', holder: lock.holder});
    return {mode: opts.dryRun ? 'dry-run' : 'paper', halted: 'locked', holder: lock.holder};
  }
  try {
    if(lock.staleRemoved) {
      new Journal({cycleId: 'lock', dir: logDir}).write('stale_lock_removed', {holder: lock.staleRemoved});
    }
    return await runCycleUnlocked(opts, {stateDir, logDir});
  } finally {
    lock.release();
  }
}

/**
 * @description The cycle body; only called while holding the cycle lock.
 * @param {Object} opts - see runCycle
 * @param {Object} dirs - {stateDir, logDir}
 * @returns {Promise<Object>} summary
 */
async function runCycleUnlocked({dryRun, simulateOpen = false, offline = false, useLlm = false}, {stateDir, logDir}) {
  const cycleStartedAt = Date.now();
  const cycleId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
  const journal = new Journal({cycleId, dir: logDir});
  let mode = dryRun ? 'dry-run' : 'paper';
  const summary = {cycleId, mode, approved: 0, rejected: 0, submitted: 0, errors: []};

  if((simulateOpen || offline) && !dryRun) {
    throw new Error('--simulate-open and --offline are only allowed with --dry-run');
  }

  // 1. Limits (read-only file, validated, frozen).
  const {limits, sha256} = loadLimits();
  journal.write('cycle_start', {mode, limitsSha256: sha256, simulateOpen, offline, useLlm});

  // 2. Kill switch halts everything, before any network call.
  if(fs.existsSync(KILL_SWITCH_PATH)) {
    journal.write('halt', {reason: 'kill switch file present', path: KILL_SWITCH_PATH});
    return {...summary, halted: 'kill switch'};
  }

  const config = loadAgentConfig();

  // 3. Credentials.
  const anthropicKey = loadAnthropicKeyFromKeychain();
  if(!anthropicKey && !dryRun) {
    journal.write('degrade_to_dry_run', {reason: 'Anthropic key not found in Keychain (service anthropic-api-key)'});
    mode = 'dry-run';
    summary.mode = mode;
  }
  const isDry = mode === 'dry-run';

  let broker;
  if(offline) {
    broker = new FixtureBroker();
  } else {
    const creds = loadAlpacaPaperCredentials();
    if(!creds) {
      if(!isDry) {
        journal.write('abort', {reason: 'Alpaca paper credentials not found'});
        return {...summary, halted: 'no alpaca credentials'};
      }
      journal.write('offline_fallback', {reason: 'Alpaca paper credentials not found; using fixture broker'});
      broker = new FixtureBroker();
    } else {
      broker = new PaperBroker(creds);
    }
  }

  // 4. Account configuration: verify, and enforce (tighten) when not a dry run.
  let accountGuard;
  try {
    const res = await enforceAccountConfig(broker, {readOnly: isDry});
    accountGuard = {reasons: res.reasons};
    journal.write('account_config', {
      ok: res.ok,
      reasons: res.reasons,
      changed: res.changed,
      max_margin_multiplier: res.config.max_margin_multiplier,
      no_shorting: res.config.no_shorting,
    });
  } catch(err) {
    journal.write('abort', {reason: 'account configuration check failed', error: err.message});
    return {...summary, halted: 'account config check failed'};
  }

  // 5. Snapshot.
  // symbolAllowlist was removed in limits v2; buys are restricted by the gate's eligibility rules instead.
  const watchlist = [...config.watchlist];
  const takeSnapshot = async () => {
    const snap = await buildSnapshot(broker, limits, {symbols: watchlist, accountGuard, journal, stateDir, logDir});
    if(simulateOpen) {
      const nowIso = new Date().toISOString();
      snap.clock = {...snap.clock, is_open: true, next_close: new Date(Date.now() + (3 * 60 * 60 * 1000)).toISOString(), simulated: true};
      for(const q of Object.values(snap.quotes)) {
        q.timestamp = nowIso;
      }
    }
    return snap;
  };
  let snapshot;
  try {
    snapshot = await takeSnapshot();
  } catch(err) {
    journal.write('abort', {reason: 'snapshot failed', error: err.message});
    return {...summary, halted: 'snapshot failed'};
  }
  journal.write('account_snapshot', {
    accountOk: snapshot.accountGuard.ok,
    accountReasons: snapshot.accountGuard.reasons,
    accountWarnings: snapshot.accountGuard.warnings,
    marketOpen: snapshot.clock.is_open,
    simulatedClock: !!snapshot.clock.simulated,
    equity: snapshot.account.equity,
    lastEquity: snapshot.account.last_equity,
    cash: snapshot.account.cash,
    multiplier: snapshot.account.multiplier,
    shortingEnabled: snapshot.account.shorting_enabled,
    patternDayTrader: snapshot.account.pattern_day_trader,
    settledCashUsd: snapshot.settledCashUsd,
    cashDetail: snapshot.cashDetail,
    positions: snapshot.positions.map(p => ({symbol: p.symbol, qty: p.qty, marketValue: p.market_value})),
    openOrders: snapshot.openOrders.length,
    ordersSubmittedToday: snapshot.ordersSubmittedToday,
    dayPnlUsd: snapshot.dayPnlUsd,
    killSwitchActive: snapshot.killSwitchActive,
    dailyHaltActive: snapshot.dailyHaltActive,
  });

  // Don't pay for an LLM call when nothing could be approved anyway.
  const preHalt = evaluate({intents: []}, snapshot, limits, {cycleId}).haltReasons;
  if(preHalt.length && !isDry) {
    journal.write('skip_llm', {reason: 'batch would be halted', haltReasons: preHalt});
    await reconcileFills(broker, journal, stateDir).catch(err => journal.write('reconcile_error', {error: err.message}));
    journal.write('cycle_end', {...summary, halted: preHalt});
    return {...summary, halted: preHalt};
  }

  // 6. Context.
  let bars = {};
  let news = [];
  let politicianSignals = [];
  try {
    bars = await broker.getDailyBars(watchlist, new Date(Date.now() - ((config.barsLookbackDays || 30) * DAY_MS)));
  } catch(err) {
    journal.write('context_error', {source: 'bars', error: err.message});
  }
  if(config.dataSources?.news?.enabled) {
    try {
      const res = await broker.getNews([...new Set([...watchlist, ...snapshot.positions.map(p => p.symbol)])], config.dataSources.news.limit || 20);
      news = (res.news || []).map(n => ({symbols: n.symbols, headline: String(n.headline).slice(0, 200), createdAt: n.created_at, source: n.source}));
    } catch(err) {
      journal.write('context_error', {source: 'news', error: err.message});
    }
  }
  if(config.dataSources?.politicianTrades?.enabled) {
    try {
      politicianSignals = analyzePoliticianTrades(await fetchPoliticianTrades())
        .map(s => ({ticker: s.ticker, purchaseCount: s.purchaseCount}));
    } catch(err) {
      journal.write('context_error', {source: 'politician-trades', error: err.message});
    }
  }
  const context = buildLlmContext(snapshot, limits, {bars, news, politicianSignals, watchlist});
  journal.write('context', {
    watchlist: watchlist.length,
    newsItems: news.length,
    politicianSignals: politicianSignals.length,
    positions: context.positions.length,
    settledCashAvailable: context.account.settledCashAvailable,
  });

  // 7. Proposals.
  const spend = new SpendTracker({monthlyCapUsd: config.llm.monthlySpendCapUsd, dir: stateDir});
  const engine = anthropicKey && (!isDry || useLlm)
    ? new DecisionEngine({apiKey: anthropicKey, llmConfig: config.llm, spend})
    : new StubDecisionEngine();
  const decision = await engine.propose(context);
  journal.write('llm_decision', {
    engine: engine.kind,
    meta: decision.meta,
    error: decision.error,
    skipped: decision.skipped,
    marketView: decision.output && typeof decision.output.market_view === 'string' ? decision.output.market_view.slice(0, 1000) : null,
    rawProposals: decision.output ? decision.output.proposals : null,
  });

  // 8. Risk gate, against a FRESH snapshot (the LLM call can take minutes; prices, cash, clock and the kill
  // switch are re-read so the gate never approves against stale state).
  const llmOutput = decision.output || {proposals: []};
  let gateSnapshot;
  try {
    gateSnapshot = await takeSnapshot();
  } catch(err) {
    journal.write('abort', {reason: 'pre-gate snapshot failed', error: err.message});
    return {...summary, halted: 'pre-gate snapshot failed'};
  }
  const intents = Array.isArray(llmOutput.proposals) ? llmOutput.proposals.map(legacyProposalToIntent) : llmOutput.proposals;
  const result = evaluate({intents}, gateSnapshot, limits, {cycleId});
  for(const r of result.rejected) {
    journal.write('gate_rejected', {intent: r.intent, reasons: r.reasons});
  }
  for(const a of result.approved) {
    journal.write('gate_approved', {order: a});
  }
  summary.approved = result.approved.length;
  summary.rejected = result.rejected.length;

  // 9. Submission (paper only, never in dry-run).
  if(isDry) {
    for(const a of result.approved) {
      journal.write('dry_run_not_submitted', {symbol: a.symbol, side: a.side, qty: a.qty, limitPrice: a.limitPrice});
    }
  } else {
    const submitted = await submitApproved({approved: result.approved, broker, journal, cycleStartedAt, errors: summary.errors});
    summary.submitted = submitted.length;
    if(submitted.length) {
      const waitMs = (config.fillPollSeconds || 20) * 1000;
      await new Promise((r) => {
        setTimeout(r, waitMs); 
      });
      for(const o of submitted) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const latest = await broker.getOrder(o.id);
          journal.write('order_status', {
            orderId: o.id,
            symbol: o.symbol,
            status: latest.status,
            filledQty: latest.filled_qty,
            filledAvgPrice: latest.filled_avg_price,
          });
        } catch(err) {
          journal.write('order_status_error', {orderId: o.id, error: err.message});
        }
      }
    }
  }

  if(!(broker instanceof FixtureBroker)) {
    await reconcileFills(broker, journal, stateDir).catch(err => journal.write('reconcile_error', {error: err.message}));
  }
  journal.write('cycle_end', {...summary, haltReasons: result.haltReasons, buyHaltReasons: result.buyHaltReasons});
  return {...summary, haltReasons: result.haltReasons, buyHaltReasons: result.buyHaltReasons};
}

module.exports = {
  runCycle, buildSnapshot, buildLlmContext, reconcileFills, loadAgentConfig, submitApproved, CYCLE_DEADLINE_MS,
};
