/*
 * End-of-day report for the swing trader: positions (losers first, with stop/target/thesis), realized P&L,
 * orders, plan status, check-ins, halts, Claude spend and the SPY benchmark.
 * Read-only against the broker. Writes reports/<date>.md + .json and sends a 3-line phone summary.
 * buildDailyReport() is pure (journal records, plan, positions, cost basis, spend in; text out).
 */

const fs = require('fs');
const path = require('path');
const {PaperBroker} = require('./broker');
const {loadAlpacaPaperCredentials} = require('./credentials');
const {Journal, readJournal, redact} = require('./journal');
const {loadPlan} = require('./plan');
const {SpendTracker} = require('./spend');
const {etDate} = require('./time');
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

const MAX_THESIS_CHARS = 200;
const SPEND_CAP_DEFAULT_USD = 50;
const HALT_EVENTS = ['halt', 'daily_halt', 'drawdown_halt', 'plan_unreadable', 'abort', 'monitor_error', 'fill_invalid',
  'order_error', 'checkin_error', 'checkin_skipped_no_key', 'anthropic_key_missing', 'review_malformed_output'];

/**
 * @description Short single-line text with a trailing ellipsis when cut.
 * @param {*} text
 * @param {number} max
 * @returns {string}
 */
function clip(text, max) {
  const s = redact(String(text === undefined || text === null ? '' : text)).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/**
 * @description Money with sign, tolerant of non-numbers.
 * @param {*} x
 * @returns {string}
 */
function usd(x) {
  const n = Number(x);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : 'n/a';
}

/**
 * @description Percent given in percent units (the ledger's pnlPct), with sign.
 * @param {*} x
 * @returns {string}
 */
function pctUnits(x) {
  const n = Number(x);
  return Number.isFinite(n) ? `${n >= 0 ? '+' : '-'}${Math.abs(n).toFixed(1)}%` : 'n/a';
}

/**
 * @description Counts strings, numbers collapsed to '#', most common first.
 * @param {string[]} reasons
 * @param {number} [limit]
 * @returns {Array<[string, number]>}
 */
function topReasons(reasons, limit = 5) {
  const counts = {};
  for(const why of reasons) {
    const key = String(why).replace(/[\d.]+/g, '#').slice(0, 80);
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, limit);
}

/**
 * @description Unique values in first-seen order.
 * @param {string[]} list
 * @returns {string[]}
 */
function uniq(list) {
  return [...new Set(list)];
}

/**
 * @description Summarises a day's journal records into the facts the report prints.
 * @param {Object[]} records
 * @returns {Object}
 */
function summariseJournal(records) {
  const of = e => records.filter(r => r.event === e);
  const rejectionReasons = [];
  for(const r of of('gate_rejected')) {
    rejectionReasons.push(...r.reasons || []);
  }
  for(const r of of('order_error')) {
    rejectionReasons.push(r.error || 'order error');
  }
  const fillsById = new Map();
  of('fill').forEach((f, i) => fillsById.set(f.orderId || `n${i}`, f));
  const checkInRuns = of('llm_decision').filter(r => r.kind === 'check_in' && !r.error && !r.skipped);
  const planEvents = of('plan_event');
  const unknownBasis = of('cost_basis_unknown').map(r => r.symbol);
  return {
    realized: of('realized_pnl'),
    submitted: of('order_submitted'),
    fills: [...fillsById.values()],
    approved: of('gate_approved').length,
    rejected: of('gate_rejected').length,
    orderErrors: of('order_error').length,
    topRejections: topReasons(rejectionReasons),
    notReached: uniq(planEvents.filter(e => e.type === 'entry_not_reached').map(e => e.symbol)),
    expiredToday: uniq(planEvents.filter(e => e.type === 'entry_expired').map(e => e.symbol)),
    checkInsRun: checkInRuns.length,
    checkInsDeferred: of('checkin_deferred').length,
    checkInsFailed: of('checkin_error').length + of('checkin_no_output').length,
    triggersSuppressed: of('trigger_suppressed').length,
    alerts: records.filter(r => HALT_EVENTS.includes(r.event)),
    unknownBasis: uniq(unknownBasis),
    lockedSkips: of('skip_locked').length,
    llmCostUsd: of('llm_decision').reduce((a, r) => a + ((r.meta && r.meta.costUsd) || 0), 0),
  };
}

/**
 * @description One-line description of an alert/halt journal record.
 * @param {Object} r
 * @returns {string}
 */
function alertLine(r) {
  let detail = r.reason || r.error || r.symbol || '';
  if(r.dayPnlUsd !== undefined) {
    detail = `day P&L ${usd(r.dayPnlUsd)}`;
  } else if(r.drawdownPct !== undefined) {
    detail = `equity ${usd(r.equity)}, ${(r.drawdownPct * 100).toFixed(1)}% below ${usd(r.hwm)}`;
  }
  return `- ${r.event}${detail ? `: ${clip(detail, 140)}` : ''}`;
}

/**
 * @description The plan entry that protects a held symbol (active, else filled, with an exit plan).
 * @param {Object|null} plan
 * @param {string} symbol
 * @returns {Object|null}
 */
function planEntryFor(plan, symbol) {
  const mine = ((plan && plan.entries) || []).filter(e => e.symbol === symbol);
  return mine.find(e => e.status === 'active' && e.exitPlan) || mine.find(e => e.status === 'filled' && e.exitPlan)
    || mine.find(e => e.status === 'active') || null;
}

/**
 * @description Positions section lines, losers first.
 * @param {Object} p
 * @returns {string[]}
 */
function positionLines({positions, plan, costBasis, unknownBasis}) {
  const book = costBasis && costBasis.book;
  const rows = [...positions].sort((a, b) => Number(a.unrealized_pl) - Number(b.unrealized_pl));
  return rows.map((p) => {
    const bookRow = book && book[p.symbol];
    const unknown = unknownBasis.includes(p.symbol) || (!!book && !bookRow);
    const avg = bookRow ? bookRow.avgCost : p.avg_entry_price;
    const pl = Number(p.unrealized_pl);
    const e = planEntryFor(plan, p.symbol);
    const ep = e && e.exitPlan;
    const parts = [
      `${p.symbol}: ${p.qty} sh`,
      `avg ${unknown ? 'unknown' : usd(avg)}`,
      `price ${usd(p.current_price)}`,
      `unrealized ${pl >= 0 ? '+' : '-'}${usd(Math.abs(pl))} (${pctUnits(Number(p.unrealized_plpc) * 100)})`,
      ep ? `stop ${ep.stopPrice}, target ${ep.targetPrice}, review by ${ep.reviewBy}` : 'no stop/target in plan',
    ];
    const thesis = e ? ` | ${clip(e.thesis, MAX_THESIS_CHARS)}` : '';
    return `- ${parts.join(', ')}${thesis}${unknown ? ' | **UNKNOWN COST BASIS**' : ''}`;
  });
}

/**
 * @description Builds the daily report text and the 3-line phone summary. Pure.
 * @param {Object} input
 * @param {Object[]} input.records - today's journal records
 * @param {Object|null} input.plan - state/plan.json contents
 * @param {Object[]} input.positions - Alpaca position rows
 * @param {Object|null} input.costBasis - state/cost-basis.json contents ({book, ...})
 * @param {Object|null} input.spend - month spend ({totalUsd, calls})
 * @param {string} input.date - ET date
 * @param {Object} [input.perf] - computePerformance() result (adds the benchmark and account day P&L)
 * @param {number} [input.equity] - account equity
 * @param {number} [input.spendCapUsd] - monthly cap
 * @param {string[]} [input.lockLines] - extra lines for "Halts and alerts"
 * @param {string} [input.lockPhone] - short lock note for the phone summary
 * @param {string|null} [input.reviewFile] - this week's review report file name, if one exists
 * @returns {{md: string, phoneSummary: string}}
 */
function buildDailyReport({
  records, plan, positions, costBasis, spend, date, perf = null, equity = null, spendCapUsd = SPEND_CAP_DEFAULT_USD,
  lockLines = [], lockPhone = '', reviewFile = null,
}) {
  const j = summariseJournal(records || []);
  const book = costBasis && costBasis.book;
  const heldUnknown = (positions || []).map(p => p.symbol).filter(s => !!book && !book[s]);
  const unknownBasis = uniq([...j.unknownBasis, ...heldUnknown]);
  const realizedTotal = j.realized.reduce((a, r) => a + (Number(r.pnlUsd) || 0), 0);
  const losses = j.realized.filter(r => Number(r.pnlUsd) < 0);
  const entries = (plan && plan.entries) || [];
  const active = entries.filter(e => e.status === 'active');
  const expired = uniq([...entries.filter(e => e.status === 'expired').map(e => e.symbol), ...j.expiredToday]);
  const spendMonth = spend ? Number(spend.totalUsd) || 0 : 0;

  const md = [
    `# Swing trader report ${date} (PAPER)`,
    '',
    '## Positions (losers first)',
    ...positions && positions.length ? positionLines({positions, plan, costBasis, unknownBasis}) : ['- none'],
    unknownBasis.length ? `- Unknown cost basis: ${unknownBasis.join(', ')} (sells of these realize no P&L)` : null,
    '',
    '## Realized today',
    ...j.realized.length ? j.realized.map(r => `- ${Number(r.pnlUsd) < 0 ? 'LOSS ' : ''}${r.symbol}: sold ${r.qty} @ ${usd(r.price)}, `
      + `avg cost ${usd(r.avgCost)}, ${Number(r.pnlUsd) >= 0 ? '+' : '-'}${usd(Math.abs(r.pnlUsd))} (${pctUnits(r.pnlPct)})`
      + `${r.kind ? `, ${r.kind}` : ''}`) : ['- none'],
    j.realized.length ? `- Total realized: ${realizedTotal >= 0 ? '+' : '-'}${usd(Math.abs(realizedTotal))}` : null,
    '',
    '## Orders',
    `- Submitted: ${j.submitted.length}, Filled: ${j.fills.length}, Rejected: ${j.rejected} by the gate, ${j.orderErrors} broker errors`,
    ...j.submitted.map(o => `  - sent ${o.side} ${o.qty} ${o.symbol} @ ${o.limitPrice}`),
    ...j.fills.map(f => `  - filled ${f.side} ${f.filledQty} ${f.symbol} @ ${f.filledAvgPrice} (${f.status})`),
    ...j.topRejections.length ? ['- Top reasons:', ...j.topRejections.map(([r, n]) => `  - ${n}x ${r}`)] : [],
    '',
    '## Plan status',
    `- Active entries: ${active.length ? active.map(e => `${e.symbol} (${e.action})`).join(', ') : 'none'}`,
    `- Not reached today: ${j.notReached.length ? j.notReached.join(', ') : 'none'}`,
    `- Expired: ${expired.length ? expired.join(', ') : 'none'}`,
    reviewFile ? `- Latest weekly review: reports/${reviewFile}` : null,
    '',
    '## Check-ins',
    `- Check-ins run: ${j.checkInsRun}, deferred: ${j.checkInsDeferred}`
      + `${j.checkInsFailed ? `, failed: ${j.checkInsFailed}` : ''}`
      + `${j.triggersSuppressed ? `, triggers suppressed: ${j.triggersSuppressed}` : ''}`,
    '',
    '## Halts and alerts',
    ...j.alerts.length || lockLines.length ? [...j.alerts.map(alertLine), ...lockLines] : ['- none'],
    '',
    '## Spend',
    `- Today: $${j.llmCostUsd.toFixed(4)}; month to date: $${spendMonth.toFixed(4)} of $${spendCapUsd}`
      + `${spend && spend.calls !== undefined ? ` (${spend.calls} calls)` : ''}`,
    '',
    '## Benchmark',
    ...perf ? [
      `- Account day P&L: ${fmt(perf.dayPnl)} (${pct(perf.dayRet)})${Number.isFinite(equity) ? `; equity ${usd(equity)}` : ''}`,
      `- SPY buy-and-hold today: ${pct(perf.spyDayRet)} = ${fmt(perf.spyDayPnlOnEquity)} on the same equity`,
      perf.baselineDate ? `- Since ${perf.baselineDate}: account ${fmt(perf.sinceBaselinePnl)} (${pct(perf.sinceBaselineRet)}) `
        + `vs SPY ${pct(perf.spySinceBaselineRet)} (${fmt(perf.spySinceBaselinePnlOnEquity)} on same equity)` : '- Baseline: not yet recorded',
    ] : ['- n/a'],
    '',
  ].filter(l => l !== null).join('\n');

  const dayPnl = perf && Number.isFinite(perf.dayPnl) ? perf.dayPnl : realizedTotal;
  const line1 = `Paper ${date}: day P&L ${fmt(dayPnl)}${perf ? ` (${pct(perf.dayRet)}) vs SPY ${pct(perf.spyDayRet)}` : ' (realized)'}`;
  const shown = losses.slice(0, 3).map(r => `${r.symbol} ${fmt(r.pnlUsd)} ${pctUnits(r.pnlPct)}${r.kind ? ` ${r.kind}` : ''}`);
  const more = losses.length > shown.length ? ` +${losses.length - shown.length} more` : '';
  const line2 = losses.length ? `Losses: ${shown.join('; ')}${more}` : 'No realized losses';
  const flags = [
    j.alerts.some(a => ['daily_halt', 'drawdown_halt', 'halt'].includes(a.event)) ? 'HALT' : null,
    unknownBasis.length ? `unknown basis ${unknownBasis.length}` : null,
  ].filter(Boolean);
  const line3 = `Orders ${j.submitted.length} sent, ${j.fills.length} filled, ${j.rejected} rejected; `
    + `Claude $${spendMonth.toFixed(2)}/$${spendCapUsd} mo${flags.length ? `; ${flags.join(', ')}` : ''}${lockPhone}`;
  return {md, phoneSummary: [line1, line2, line3].map(l => clip(l, 160)).join('\n')};
}

/**
 * @description Name of the newest weekly review report written in the 7 days up to `day`, if any.
 * @param {string} day - ET date
 * @param {string} [dir]
 * @returns {string|null}
 */
function latestReviewFile(day, dir = REPORT_DIR) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch(err) {
    return null;
  }
  const floor = new Date(`${day}T00:00:00Z`).getTime() - (7 * 86400e3);
  const hits = names.filter(n => /^review-\d{4}-\d{2}-\d{2}\.md$/.test(n))
    .filter(n => new Date(`${n.slice(7, 17)}T00:00:00Z`).getTime() >= floor && n.slice(7, 17) <= day).sort();
  return hits.length ? hits[hits.length - 1] : null;
}

/**
 * @description Reads a JSON state file, null when missing or unreadable.
 * @param {string} file
 * @returns {Object|null}
 */
function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch(err) {
    return null;
  }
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

  const [account, positions, snaps] = await Promise.all([
    broker.getAccount(), broker.getPositions(), broker.getSnapshots(['SPY']),
  ]);
  const spy = snaps.SPY || {};
  // Latest session's close (or the live price while that session is open) vs the prior session's close.
  const sameSession = spy.latestTrade && spy.dailyBar
    && etDate(new Date(spy.latestTrade.t)) === etDate(new Date(spy.dailyBar.t));
  const spyLast = sameSession ? spy.latestTrade.p : (spy.dailyBar || {}).c;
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
  const records = readJournal(day);
  let plan = null;
  try {
    plan = loadPlan(STATE_DIR);
  } catch(err) {
    journal.write('plan_unreadable', {error: err.message});
  }
  const cap = config.llm.monthlySpendCapUsd;
  const lock = lockReport(records.filter(r => r.event === 'skip_locked').length, lockStatus());
  const {md, phoneSummary} = buildDailyReport({
    records,
    plan,
    positions,
    costBasis: readJsonOrNull(path.join(STATE_DIR, 'cost-basis.json')),
    spend: new SpendTracker({monthlyCapUsd: cap}).read(),
    date: day,
    perf,
    equity: Number(account.equity),
    spendCapUsd: cap,
    lockLines: lock.mdLines,
    lockPhone: lock.phone,
    reviewFile: latestReviewFile(day),
  });

  fs.mkdirSync(REPORT_DIR, {recursive: true});
  fs.writeFileSync(path.join(REPORT_DIR, `${day}.md`), md);
  const j = summariseJournal(records);
  const summary = {
    day,
    perf,
    realizedUsd: j.realized.reduce((a, r) => a + (Number(r.pnlUsd) || 0), 0),
    submitted: j.submitted.length,
    fills: j.fills.length,
    rejected: j.rejected,
  };
  fs.writeFileSync(path.join(REPORT_DIR, `${day}.json`), JSON.stringify(summary, null, 2));

  let notified = null;
  if(notify) {
    notified = sendNotification(phoneSummary, {title: 'Swing trader', paths: config.notify && config.notify.paths});
    journal.write('notify', notified);
  }
  journal.write('report', {day, perf, approved: j.approved, rejected: j.rejected, submitted: j.submitted.length});
  return {md, lines: phoneSummary.split('\n'), notified};
}

module.exports = {runReport, buildDailyReport, computePerformance, summariseJournal, lockStatus, lockReport};
