/*
 * End-of-day report: P&L vs SPY buy-and-hold, decision/rejection/fill counts, LLM spend.
 * Read-only against the broker. Writes reports/<date>.md + .json and sends a 3-line phone summary.
 */

const fs = require('fs');
const path = require('path');
const {PaperBroker} = require('./broker');
const {loadAlpacaPaperCredentials} = require('./credentials');
const {Journal, readJournal} = require('./journal');
const {SpendTracker} = require('./spend');
const {etDate, etMidnight} = require('./time');
const {STATE_DIR, REPORT_DIR} = require('./paths');
const {reconcileFills, loadAgentConfig} = require('./cycle');
const {loadLimits} = require('./limits');
const {sendNotification} = require('./notify');

/**
 * @description Current cycle-lock status, for the report.
 * @param {string} [stateDir]
 * @returns {{present: boolean, ageMin?: number, pid?: number}}
 */
function lockStatus(stateDir = STATE_DIR) {
  const p = path.join(stateDir, 'cycle.lock');
  let st;
  try {
    st = fs.statSync(p);
  } catch(err) {
    return {present: false};
  }
  let pid;
  try {
    ({pid} = JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch(err) {
    pid = undefined;
  }
  return {present: true, ageMin: Math.round((Date.now() - st.mtimeMs) / 60000), pid};
}

/**
 * @description Report and phone-summary text for lock problems ('' / [] when healthy).
 * @param {number} lockedSkips - skip_locked events today
 * @param {Object} lock - from lockStatus()
 * @returns {{problem: boolean, mdLines: string[], phone: string}}
 */
function lockReport(lockedSkips, lock) {
  const problem = lockedSkips > 0 || (lock.present && lock.ageMin > 15);
  if(!problem) {
    return {problem, mdLines: [], phone: ''};
  }
  const where = lock.present ? `lock present, ${lock.ageMin} min old, pid ${lock.pid}` : 'lock not present now';
  return {
    problem,
    mdLines: [
      `- **Cycle lock**: ${lockedSkips} cycle(s) skipped today because the lock was held; ${where}.`,
      '  Fix (only if no cycle is running): delete agentic-trader/state/cycle.lock',
    ],
    phone: `; LOCK ${lockedSkips} skipped${lock.present ? `, ${lock.ageMin}m old` : ''}: delete state/cycle.lock`,
  };
}

const fmt = x => (Number.isFinite(x) ? `${x >= 0 ? '+' : '-'}$${Math.abs(x).toFixed(2)}` : 'n/a');
const pct = x => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%` : 'n/a');

/**
 * @description Pure P&L comparison against SPY buy-and-hold.
 * @param {Object} p
 * @returns {Object}
 */
function computePerformance({equity, lastEquity, spyLast, spyPrevClose, baseline, budget}) {
  const dayPnl = equity - lastEquity;
  const spyDayRet = (spyLast / spyPrevClose) - 1;
  const out = {
    dayPnl,
    dayRet: dayPnl / lastEquity,
    spyDayRet,
    spyDayPnlOnEquity: lastEquity * spyDayRet,
    spyDayPnlOnBudget: budget * spyDayRet,
  };
  if(baseline) {
    out.sinceBaselinePnl = equity - baseline.equity;
    out.sinceBaselineRet = (equity / baseline.equity) - 1;
    out.spySinceBaselineRet = (spyLast / baseline.spyPrice) - 1;
    out.spySinceBaselinePnlOnEquity = baseline.equity * out.spySinceBaselineRet;
    out.spySinceBaselinePnlOnBudget = budget * out.spySinceBaselineRet;
    out.baselineDate = baseline.date;
  }
  return out;
}

/**
 * @description Summarises today's journal.
 * @param {Object[]} records
 * @returns {Object}
 */
function summariseJournal(records) {
  const count = e => records.filter(r => r.event === e).length;
  const reasons = {};
  for(const r of records.filter(x => x.event === 'gate_rejected')) {
    for(const why of r.reasons || []) {
      const key = String(why).replace(/[\d.]+/g, '#').slice(0, 80);
      reasons[key] = (reasons[key] || 0) + 1;
    }
  }
  const llmCost = records.filter(r => r.event === 'llm_decision').reduce((a, r) => a + ((r.meta && r.meta.costUsd) || 0), 0);
  return {
    cycles: count('cycle_start'),
    llmCalls: records.filter(r => r.event === 'llm_decision' && r.engine === 'claude').length,
    approved: count('gate_approved'),
    rejected: count('gate_rejected'),
    submitted: count('order_submitted'),
    orderErrors: count('order_error'),
    fills: records.filter(r => r.event === 'fill'),
    lockedSkips: count('skip_locked'),
    halts: records.filter(r => ['halt', 'daily_halt', 'skip_llm', 'abort'].includes(r.event)).map(r => r.reason || r.event),
    topRejections: Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 5),
    llmCostUsd: llmCost,
  };
}

/**
 * @description Generates the end-of-day report.
 * @param {Object} [opts]
 * @param {boolean} [opts.notify]
 * @returns {Promise<Object>}
 */
async function runReport({notify = true} = {}) {
  const day = etDate();
  const journal = new Journal({cycleId: `report-${day}`, echo: false});
  const creds = loadAlpacaPaperCredentials();
  if(!creds) {
    throw new Error('Alpaca paper credentials not found; cannot build report');
  }
  const {limits} = loadLimits();
  const config = loadAgentConfig();
  const broker = new PaperBroker(creds);

  await reconcileFills(broker, journal).catch(err => journal.write('reconcile_error', {error: err.message}));

  const [account, positions, orders, snaps] = await Promise.all([
    broker.getAccount(), broker.getPositions(), broker.getOrdersSince(etMidnight()), broker.getSnapshots(['SPY']),
  ]);
  const spy = snaps.SPY || {};
  // Latest session's close (or the live price while that session is open) vs the prior session's close.
  const spyLast = spy.latestTrade && spy.dailyBar && etDate(new Date(spy.latestTrade.t)) === etDate(new Date(spy.dailyBar.t))
    ? spy.latestTrade.p : (spy.dailyBar || {}).c;
  const spySession = spy.dailyBar ? etDate(new Date(spy.dailyBar.t)) : null;
  const spyPrevClose = (spy.prevDailyBar || {}).c;

  fs.mkdirSync(STATE_DIR, {recursive: true});
  const baselineFile = path.join(STATE_DIR, 'baseline.json');
  let baseline = null;
  if(fs.existsSync(baselineFile)) {
    baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  } else if(Number.isFinite(Number(account.equity)) && Number.isFinite(spyLast)) {
    baseline = {date: day, equity: Number(account.equity), spyPrice: spyLast};
    fs.writeFileSync(baselineFile, JSON.stringify(baseline, null, 2));
  }

  const perf = computePerformance({
    equity: Number(account.equity),
    lastEquity: Number(account.last_equity),
    spyLast,
    spyPrevClose,
    baseline,
    budget: limits.maxDeployedCapitalUsd,
  });
  const j = summariseJournal(readJournal(day));
  const spend = new SpendTracker({monthlyCapUsd: config.llm.monthlySpendCapUsd}).read();
  const todaysOrders = orders.filter(o => etDate(new Date(o.created_at)) === day);
  const lockInfo = lockReport(j.lockedSkips, lockStatus());

  const md = [
    `# Agentic trader report ${day} (PAPER)`,
    '',
    '## Performance',
    `- Account day P&L: ${fmt(perf.dayPnl)} (${pct(perf.dayRet)}); equity $${Number(account.equity).toFixed(2)}`,
    `- SPY buy-and-hold, session ${spySession}: ${pct(perf.spyDayRet)} = ${fmt(perf.spyDayPnlOnEquity)} on the same equity, ${fmt(perf.spyDayPnlOnBudget)} on the $${limits.maxDeployedCapitalUsd} budget`,
    baseline ? `- Since ${perf.baselineDate}: account ${fmt(perf.sinceBaselinePnl)} (${pct(perf.sinceBaselineRet)}) vs SPY ${pct(perf.spySinceBaselineRet)} (${fmt(perf.spySinceBaselinePnlOnEquity)} on same equity)` : '- Baseline: not yet recorded',
    '',
    '## Activity',
    `- Cycles: ${j.cycles}, Claude calls: ${j.llmCalls}, proposals approved: ${j.approved}, rejected: ${j.rejected}`,
    `- Orders submitted (journal): ${j.submitted}, order errors: ${j.orderErrors}, Alpaca orders today: ${todaysOrders.length}`,
    `- Fills recorded today: ${j.fills.length}`,
    ...j.fills.map(f => `  - ${f.side} ${f.filledQty} ${f.symbol} @ ${f.filledAvgPrice} (${f.status})`),
    ...lockInfo.mdLines,
    `- Halts/skips: ${j.halts.length ? [...new Set(j.halts.map(String))].join('; ') : 'none'}`,
    '',
    '## Top rejection reasons',
    ...j.topRejections.length ? j.topRejections.map(([r, n]) => `- ${n}x ${r}`) : ['- none'],
    '',
    '## Positions',
    ...positions.length ? positions.map(p => `- ${p.symbol}: ${p.qty} sh, $${Number(p.market_value).toFixed(2)}, unrealized ${fmt(Number(p.unrealized_pl))}`) : ['- none'],
    '',
    '## LLM spend',
    `- Today: $${j.llmCostUsd.toFixed(4)}; month to date: $${Number(spend.totalUsd).toFixed(4)} of $${config.llm.monthlySpendCapUsd} cap (${spend.calls} calls)`,
    '',
  ].join('\n');

  fs.mkdirSync(REPORT_DIR, {recursive: true});
  fs.writeFileSync(path.join(REPORT_DIR, `${day}.md`), md);
  fs.writeFileSync(path.join(REPORT_DIR, `${day}.json`), JSON.stringify({day, perf, journal: {...j, fills: j.fills.length}, spend}, null, 2));

  const lines = [
    `Paper ${day}: P&L ${fmt(perf.dayPnl)} (${pct(perf.dayRet)}) vs SPY ${pct(perf.spyDayRet)}`,
    `Orders ${j.submitted} sent, ${j.fills.length} fills, ${j.rejected} rejected`,
    `LLM $${Number(spend.totalUsd).toFixed(2)}/$${config.llm.monthlySpendCapUsd} mo${j.halts.length ? '; halts today' : ''}${lockInfo.phone}`,
  ];
  let notified = null;
  if(notify) {
    notified = sendNotification(lines.join('\n'), {title: 'Agentic trader', paths: config.notify && config.notify.paths});
    journal.write('notify', notified);
  }
  journal.write('report', {day, perf, approved: j.approved, rejected: j.rejected, submitted: j.submitted});
  return {md, lines, notified};
}

module.exports = {runReport, computePerformance, summariseJournal, lockStatus, lockReport};
