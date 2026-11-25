/*
 * End-of-day report for the swing trader: positions (losers first, with stop/target/thesis), realized P&L,
 * orders, plan status, check-ins, halts, Claude spend and the SPY benchmark.
 * Read-only against the broker. Under state/cycle.lock it syncs swing's view of the shared account, reconciles fills into
 * the ledger and reads swing's positions; then it writes reports/<date>.md + .json and, once the session has ended, today's
 * sleeve close (sleeve-close.js), and sends a 3-line phone summary: one a day, and one more if that one lacked the close.
 * buildDailyReport() is pure (journal records, plan, positions, cost basis, spend in; text out).
 */

const fs = require('fs');
const path = require('path');
const {PaperBroker} = require('./broker');
const {loadAlpacaPaperCredentials} = require('./credentials');
const {Journal, readJournal, redact, redactClip} = require('./journal');
const {loadPlan} = require('./plan');
const {SpendTracker} = require('./spend');
const {etDate} = require('./time');
const {STATE_DIR, LOG_DIR, REPORT_DIR} = require('./paths');
const {loadAgentConfig} = require('./cycle');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {computeSleeve, num} = require('./sleeve');
const {hasClose, isHoliday, sessionEnded, sleeveDayPnl, writeSleeveClose} = require('./sleeve-close');
const {deadlinesFor} = require('./deadline');
const {openAccountSession} = require('./account-session');
const {getAgent} = require('./agents');
const {etClock, MAX_SCHEDULED_REPORT_ATTEMPTS} = require('./schedule-window');
const {accountPhase} = require('./account-phase');
const {createAlertQueue} = require('./alert-queue');
const {loadLimits, assertLimitsOf} = require('./limits');
const {sendNotification, alertDaily, notifyOnce, titleFor, NO_NOTIFY} = require('./notify');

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
 * @description Pure P&L comparison against SPY buy-and-hold. `equity` is the sleeve's equity and `dayChangeUsd` its change
 *   since the previous close (sleeve-close.js); the day figures are omitted when that isn't finite.
 * @param {Object} p
 * @returns {Object}
 */
function computePerformance({equity, dayChangeUsd, spyLast, spyPrevClose, baseline, budget}) {
  const spyDayRet = (spyLast / spyPrevClose) - 1;
  const out = {spyDayRet, spyDayPnlOnBudget: budget * spyDayRet};
  const dayStart = equity - dayChangeUsd;
  if(Number.isFinite(dayChangeUsd) && dayStart > 0) {
    out.dayPnl = dayChangeUsd;
    out.dayRet = dayChangeUsd / dayStart;
    out.spyDayPnlOnEquity = dayStart * spyDayRet;
  }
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
const MIN_NEWS_OUTAGE_RUNS = 3;
const LAST_TICK = '23:30'; // the schedule ticks every 30 minutes, until 23:59 ET
// Journal events shown under "Halts and alerts". Every name here is emitted by a producer (grep the name in src/).
const HALT_EVENTS = ['halt', 'daily_halt', 'drawdown_halt', 'plan_unreadable', 'abort', 'monitor_error', 'fill_invalid',
  'order_error', 'checkin_error', 'checkin_skipped_no_key', 'anthropic_key_missing', 'review_malformed_output',
  'hwm_unreadable', 'loss_sales_unreadable', 'reconcile_error', 'deadline_exceeded', 'plan_save_failed',
  'plan_mark_failed', 'plan_merge_failed', 'review_error', 'review_no_output', 'position_unprotected',
  'spend_file_unreadable', 'report_error', 'reconcile_skipped_locked', 'notify_failed', 'watchdog_expired',
  'hwm_update_failed', 'review_not_saved', 'review_skipped_busy', 'checkin_skipped_busy', 'checkin_discarded',
  'attribution_sync_failed', 'account_disputed', 'account_unreadable', 'other_agent_unreadable', 'cost_basis_disagrees', 'day_pnl_unknown',
  'sell_withheld_conflict', 'order_cancel_failed', 'fill_held_back', 'fills_missing', 'possible_double_count', 'ledger_oversell', 'ledger_incomplete',
  'adjustment_mismatch', 'realized_restated', 'sleeve_close_failed', 'alert_given_up'];
// plan_event types (executor) shown under "Halts and alerts".
const HALT_PLAN_EVENTS = ['stop_suppressed_open_order', 'suspected_split_or_bad_tick'];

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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * @description Short form of a YYYY-MM-DD date ("Nov 23"); anything else is returned as given.
 * @param {string} day
 * @returns {string}
 */
function shortDate(day) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(day));
  return m && MONTHS[Number(m[1]) - 1] ? `${MONTHS[Number(m[1]) - 1]} ${Number(m[2])}` : String(day);
}

/**
 * @description Money with sign, tolerant of non-numbers.
 * @param {*} x
 * @returns {string}
 */
function usd(x) {
  const n = Number(x);
  return Number.isFinite(n) ? `$${n.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}` : 'n/a';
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
 * @description One alert for buys held because their news could not be read, when that went on for at least
 *   MIN_NEWS_OUTAGE_RUNS finished (not dry) monitor runs in a row. Only runs in which a buy was wanted count.
 * @param {Object[]} records Journal records.
 * @returns {Object[]} [] or one alert record (the longest stretch; every symbol held in a long enough one)
 */
function newsOutage(records) {
  const heldBy = new Map();
  for(const r of records.filter(x => x.event === 'buy_held_no_news')) {
    heldBy.set(r.cycleId, [...heldBy.get(r.cycleId) || [], r.symbol]);
  }
  const sideOf = r => (r.order || r.intent || {}).side;
  const gated = records.filter(x => /^gate_(approved|rejected)$/.test(x.event) && sideOf(x) === 'buy');
  const wanted = new Set([...heldBy.keys(), ...gated.map(r => r.cycleId)]);
  const symbols = new Set();
  let longest = 0;
  let streak = [];
  const ends = records.filter(x => x.event === 'monitor_end' && x.mode !== 'dry-run');
  for(const run of ends.filter(x => wanted.has(x.cycleId))) {
    streak = heldBy.has(run.cycleId) ? [...streak, heldBy.get(run.cycleId)] : [];
    if(streak.length >= MIN_NEWS_OUTAGE_RUNS) {
      streak.flat().forEach(s => symbols.add(s));
      longest = Math.max(longest, streak.length);
    }
  }
  const reason = `news could not be read, ${longest} runs in a row (${[...symbols].sort().join(', ')})`;
  return longest ? [{event: 'buy_held_no_news', reason}] : [];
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
    alerts: [...records.filter(r => HALT_EVENTS.includes(r.event)
      || (r.event === 'plan_event' && HALT_PLAN_EVENTS.includes(r.type))), ...newsOutage(records)],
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
  const name = r.event === 'plan_event' ? r.type : r.event;
  return `- ${name}${detail ? `: ${clip(detail, 140)}` : ''}`;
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
 * @description Whose latest fills are not booked yet.
 * @param {string[]|null} lagging Symbols; null: not known.
 * @returns {string|null} symbols; null when every fill is booked
 */
function laggingText(lagging) {
  if(lagging === null) {
    return 'unknown symbols';
  }
  return lagging.length ? [...lagging].sort().join(', ') : null;
}

/**
 * @description Positions section lines, losers first.
 * @param {Object} p
 * @returns {string[]}
 */
function positionLines({positions, plan, costBasis, unknownBasis, lagging}) {
  const book = costBasis && costBasis.book;
  const pnlOf = p => (p.unrealized_pl === null ? NaN : Number(p.unrealized_pl));
  const rows = [...positions].sort((a, b) => (pnlOf(a) || 0) - (pnlOf(b) || 0));
  return rows.map((p) => {
    const bookRow = book && book[p.symbol];
    const unknown = unknownBasis.includes(p.symbol) || (!!book && !bookRow);
    const avg = bookRow ? bookRow.avgCost : p.avg_entry_price;
    const pl = pnlOf(p);
    const isPriced = p.current_price !== null;
    const e = planEntryFor(plan, p.symbol);
    const ep = e && e.exitPlan;
    const parts = [
      `${p.symbol}: ${p.qty} sh`,
      `avg ${unknown ? 'unknown' : usd(avg)}`,
      isPriced ? `price ${usd(p.current_price)}` : 'price unknown',
      isPriced ? `unrealized ${pl >= 0 ? '+' : '-'}${usd(Math.abs(pl))} (${pctUnits(Number(p.unrealized_plpc) * 100)})`
        : 'unrealized unknown',
      ep ? `stop ${ep.stopPrice}, target ${ep.targetPrice}, review by ${ep.reviewBy}` : 'no stop/target in plan',
    ];
    const thesis = e ? ` | ${clip(e.thesis, MAX_THESIS_CHARS)}` : '';
    const isLate = lagging === null || lagging.includes(p.symbol);
    const late = isLate ? ' | **its latest fills are not booked yet**' : '';
    return `- ${parts.join(', ')}${thesis}${unknown ? ' | **UNKNOWN COST BASIS**' : ''}${late}`;
  });
}

/**
 * @description The Performance section lines: the sleeve first (the trader's money), then the paper account.
 * @param {Object} p {perf, sleeve, equity}
 * @returns {string[]} markdown lines
 */
function performanceLines({perf, sleeve, equity}) {
  if(!sleeve) {
    return ['- n/a'];
  }
  const lines = [];
  if(!sleeve.known) {
    lines.push(`- Sleeve: unknown (${clip((sleeve.reasons || []).join('; ') || 'no reason given', 200)})`);
  } else if(perf && perf.baselineDate) {
    lines.push(`- Sleeve: ${usd(sleeve.equityUsd)} (${pct(perf.sinceBaselineRet)} since ${perf.baselineDate}) `
      + `vs SPY ${pct(perf.spySinceBaselineRet)}`);
  } else {
    lines.push(`- Sleeve: ${usd(sleeve.equityUsd)} (baseline not yet recorded)`);
  }
  if(sleeve.known && perf && perf.baselineDate) {
    lines.push(`- Since ${perf.baselineDate}: sleeve ${fmt(perf.sinceBaselinePnl)} vs SPY on the same capital `
      + `${fmt(perf.spySinceBaselinePnlOnEquity)}`);
  }
  if(perf && Number.isFinite(perf.dayPnl)) {
    lines.push(`- Sleeve day P&L: ${fmt(perf.dayPnl)} (${pct(perf.dayRet)}) vs SPY ${pct(perf.spyDayRet)} today`);
  } else if(perf) {
    lines.push(`- SPY buy-and-hold today: ${pct(perf.spyDayRet)}`);
  }
  if(Number.isFinite(equity)) {
    lines.push(`- Paper account: ${usd(equity)} (not the trader's money)`);
  }
  return lines;
}

/**
 * @description Builds the daily report text and the 3-line phone summary. Pure.
 * @param {Object} input
 * @param {Object[]} input.records - today's journal records
 * @param {Object|null} input.plan - state/plan.json contents
 * @param {Object[]} input.positions - the trader's own position rows (Alpaca's shape)
 * @param {Object|null} input.costBasis - state/cost-basis.json contents ({book, ...})
 * @param {Object|null} input.spend - month spend ({totalUsd, calls})
 * @param {string} input.date - ET date
 * @param {Object} [input.perf] - computePerformance() result (adds the benchmark and account day P&L)
 * @param {number} [input.equity] - paper account equity (shown as not the trader's money)
 * @param {Object} [input.sleeve] - {known, reasons, equityUsd} from computeSleeve (null: not computed)
 * @param {number} [input.spendCapUsd] - monthly cap
 * @param {string[]|null} [input.lagging] - symbols with own fills that are not in the books yet (null: unknown symbols)
 * @param {string[]} [input.lockLines] - extra lines for "Halts and alerts"
 * @param {string} [input.lockPhone] - short lock note for the phone summary
 * @param {string|null} [input.reviewFile] - this week's review report file name, if one exists
 * @returns {{md: string, phoneSummary: string}}
 */
function buildDailyReport({
  records, plan, positions, costBasis, spend, date, perf = null, equity = null, sleeve = null,
  spendCapUsd = SPEND_CAP_DEFAULT_USD,
  lockLines = [], lockPhone = '', reviewFile = null, lagging = [],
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

  const late = laggingText(lagging);
  const notBooked = `latest fills of ${late} are not booked yet`;
  const held = new Set((positions || []).map(p => p.symbol));
  const unheld = (lagging || []).filter(s => !held.has(s)).sort().map(s => `- ${s}: its latest fills are not booked yet`);
  const noPositions = unheld.length ? [] : ['- none'];
  const noSales = late ? [] : ['- none'];

  const sleeveAlert = sleeve && sleeve.known === false
    ? [`- Sleeve unknown: ${clip((sleeve.reasons || []).join('; ') || 'no reason given', 200)} (buys are blocked)`] : [];

  const md = [
    `# Swing trader report ${date} (PAPER)`,
    '',
    '## Positions (losers first)',
    ...positions && positions.length ? positionLines({positions, plan, costBasis, unknownBasis, lagging}) : noPositions,
    ...unheld,
    unknownBasis.length ? `- Unknown cost basis: ${unknownBasis.join(', ')} (sells of these realize no P&L)` : null,
    '',
    '## Realized today',
    ...j.realized.length ? j.realized.map(r => `- ${Number(r.pnlUsd) < 0 ? 'LOSS ' : ''}${r.symbol}: sold ${r.qty} @ ${usd(r.price)}, `
      + `avg cost ${usd(r.avgCost)}, ${Number(r.pnlUsd) >= 0 ? '+' : '-'}${usd(Math.abs(r.pnlUsd))} (${pctUnits(r.pnlPct)})`
      + `${r.kind ? `, ${r.kind}` : ''}`) : noSales,
    late ? `- The ${notBooked}: what they realized is missing` : null,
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
    ...j.alerts.length || lockLines.length || sleeveAlert.length
      ? [...j.alerts.map(alertLine), ...sleeveAlert, ...lockLines] : ['- none'],
    '',
    '## Spend',
    `- Today: $${j.llmCostUsd.toFixed(4)}; month to date: $${spendMonth.toFixed(4)} of $${spendCapUsd}`
      + `${spend && spend.calls !== undefined ? ` (${spend.calls} calls)` : ''}`,
    '',
    '## Performance',
    ...performanceLines({perf, sleeve, equity}),
    '',
  ].filter(l => l !== null).join('\n');

  const dayPnl = perf && Number.isFinite(perf.dayPnl) ? perf.dayPnl : realizedTotal;
  let line1 = `Paper ${date}: day P&L ${fmt(dayPnl)}${perf && Number.isFinite(perf.dayRet)
    ? ` (${pct(perf.dayRet)}) vs SPY ${pct(perf.spyDayRet)}` : ' (realized)'}`;
  if(sleeve && sleeve.known === false) {
    line1 = `Sleeve ${date}: unknown (${(sleeve.reasons || [])[0] || 'no reason'}); ${late ? `the ${notBooked}`
      : `realized ${fmt(realizedTotal)}`}`;
  } else if(sleeve && sleeve.known) {
    const parts = [
      perf && Number.isFinite(perf.dayPnl) ? `day ${fmt(perf.dayPnl)} (${pct(perf.dayRet)})` : null,
      perf && perf.baselineDate
        ? `since ${shortDate(perf.baselineDate)} ${pct(perf.sinceBaselineRet)} vs SPY ${pct(perf.spySinceBaselineRet)}`
        : null,
    ].filter(Boolean);
    line1 = `Sleeve ${usd(sleeve.equityUsd)}${parts.length ? `: ${parts.join(', ')}` : ''}`;
  }
  const shown = losses.slice(0, 3).map(r => `${r.symbol} ${fmt(r.pnlUsd)} ${pctUnits(r.pnlPct)}${r.kind ? ` ${r.kind}` : ''}`);
  const more = losses.length > shown.length ? ` +${losses.length - shown.length} more` : '';
  const line2 = losses.length ? `Losses: ${shown.join('; ')}${more}${late ? `; the ${notBooked}` : ''}`
    : (late && `Losses unknown: the ${notBooked}`) || 'No realized losses';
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
 * @description What the report needs of an agent's side of the account. Under the account lock (waited for): attribution sync,
 *   ledger reconcile, then the agent's positions and open orders. If another run still holds the lock, nothing is synced to
 *   disk or reconciled (journaled), and the report is rendered from a sync in memory. Throws when the sync fails (code
 *   SYNC_FAILED; journaled and alerted once per ET day): a report of swing's without positions must never take the place of one
 *   that has them, which the migration may seed the sleeve's close from.
 * @param {Object} p {broker, journal, stateDir, logDir, otherStateDir, limits, alertCtx, lockOpts, deadlines, agent (default
 *   swing), alerts (alert queue; default: one around alertCtx.notify) and notify (default: the queue's)}.
 * @returns {Promise<{session: Object, positions: Object[], openOrders: (Object[]|null), disputed: (Object|null),
 *   lagging: (string[]|null)}>} the agent's side of the account
 */
async function readAccount({agent = getAgent('swing'), ...o}) {
  const {broker, journal, stateDir, logDir, otherStateDir, limits, alertCtx, lockOpts, deadlines} = o;
  const {isDry} = alertCtx;
  // --no-notify (isDry): durable alerts are stored for a later run.
  const {alerts = createAlertQueue(isDry ? () => NO_NOTIFY : alertCtx.notify, journal, {stateDir})} = o;
  const {notify = alerts.notify} = o;
  const where = {broker, agent, stateDir, otherStateDir, logDir, journal};

  /**
   * @description Opens a session and reads through it.
   * @param {boolean} isLocked Whether the lock is held: sync to disk and reconcile.
   * @returns {Promise<Object>} see readAccount
   */
  const read = async (isLocked) => {
    const session = await openAccountSession({...where, alertCtx: {...alertCtx, notify}, persist: isLocked, deadlines});
    if(session.failed) {
      throw Object.assign(new Error(`fills could not be attributed (${session.syncError.message})`), {code: 'SYNC_FAILED'});
    }
    if(isLocked && session.saved) {
      try {
        await session.reconcile({notify, limits});
      } catch(err) {
        journal.write('reconcile_error', {error: redactClip(err.message, 300)});
        alertDaily(alertCtx, 'reconcile_error', `Trader: fill reconcile failed (${redactClip(err.message, 100)}); `
          + 'P&L, losses and cooldowns may be missing. Check the dashboard.');
      }
    }
    await session.check();
    const positions = await session.view.getPositions();
    let openOrders = null;
    try {
      openOrders = await session.view.getOpenOrders();
    } catch(err) {
      // the sleeve says so
    }
    const {disputed, lagging} = session.status();
    return {session, positions, openOrders, disputed, lagging};
  };
  if(!o.alerts) {
    alerts.drain({isLast: true}); // a queue that was given has been
  }
  try {
    return await accountPhase({label: `${agent.id} report`, stateDir, journal, alerts, isDry, opts: lockOpts}, () => read(true));
  } catch(err) {
    if(err.code !== 'LOCK_TIMEOUT') {
      throw err;
    }
    journal.write('reconcile_skipped_locked', {reason: err.message, holder: err.holder});
    return read(false);
  }
}

/**
 * @description The sleeve's figures for the report, from the ledger plus the positions and open orders. A corrupt or
 *   missing ledger makes the sleeve unknown.
 * @param {Object} p {stateDir, account} (account from readAccount)
 * @returns {{sleeve: Object, sleeveState: (Object|null)}} sleeve ({known, reasons, equityUsd, cashUsd}) and
 *   the ledger's sleeve record (startDate, startingCapitalUsd, ...) or null
 */
function sleeveFigures({stateDir, account}) {
  const unknown = reason => ({known: false, reasons: [reason], cashUsd: null, equityUsd: null});
  let loaded = null;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    return {sleeve: unknown('sleeve state unreadable'), sleeveState: null};
  }
  const sleeveState = loaded && loaded.sleeve;
  if(!account.openOrders) {
    return {sleeve: unknown('open orders unreadable'), sleeveState};
  }
  if(account.lagging === null || account.lagging.length) {
    const what = account.lagging ? account.lagging.join(', ') : 'unknown symbols';
    return {sleeve: unknown(`fills not in the ledger yet: ${what}`), sleeveState};
  }
  const {known, reasons, cashUsd, equityUsd} = computeSleeve({
    sleeve: sleeveState || null,
    book: loaded ? loaded.book : {},
    positions: account.positions,
    openOrders: account.openOrders,
    disputed: account.disputed,
  });
  return {sleeve: {known, reasons, cashUsd, equityUsd}, sleeveState};
}

/**
 * @description SPY's last daily close on or before `date` (ET), so a weekend or holiday start uses the prior session's
 *   close. Null when none is available (no data in the week before, or the start day not yet closed with no prior bar).
 * @param {Object} broker
 * @param {string} date ET date
 * @returns {Promise<(number|null)>} close
 */
async function spyCloseOn(broker, date) {
  try {
    const start = new Date(new Date(`${date}T12:00:00Z`).getTime() - (7 * 86400e3));
    const res = await broker.getDailyBars(['SPY'], start);
    const bars = (res || {}).SPY || [];
    let best = null;
    for(const b of bars) {
      const t = new Date(b && b.t);
      const day = Number.isNaN(t.getTime()) ? '' : etDate(t);
      const c = num(b && b.c);
      if(day && day <= date && Number.isFinite(c) && (!best || day >= best.day)) {
        best = {day, c};
      }
    }
    return best ? best.c : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description Makes state/baseline.json the sleeve's: {date: startDate, equity: startingCapitalUsd, spyPrice}. Written
 *   when the sleeve has started and the baseline is absent; an older baseline (the whole account's) is kept as
 *   baseline.account-<date>.json and replaced (journaled baseline_replaced_for_sleeve). An approximate SPY price
 *   (latest price, spyPriceApprox: true) is refined once the start date's close is available.
 * @param {Object} p {broker, stateDir, sleeveState, spyLast, journal, day}
 * @returns {Promise<(Object|null)>} the baseline in force, or null
 */
async function ensureSleeveBaseline({broker, stateDir, sleeveState, spyLast, journal, day}) {
  const file = path.join(stateDir, 'baseline.json');
  const present = fs.existsSync(file);
  const existing = present ? readJsonOrNull(file) : null;
  if(!sleeveState) {
    return existing;
  }
  const mine = !!existing && existing.equity === sleeveState.startingCapitalUsd
    && existing.date === sleeveState.startDate;
  if(mine && !existing.spyPriceApprox) {
    return existing;
  }
  const close = await spyCloseOn(broker, sleeveState.startDate);
  if(mine) {
    if(close === null) {
      return existing;
    }
    const refined = {date: existing.date, equity: existing.equity, spyPrice: close};
    writeFileAtomic(file, `${JSON.stringify(refined, null, 2)}\n`);
    return refined;
  }
  if(close === null && !Number.isFinite(spyLast)) {
    return null;
  }
  if(present) {
    const keep = path.join(stateDir, `baseline.account-${(existing && existing.date) || day}.json`);
    writeFileAtomic(keep, fs.readFileSync(file, 'utf8'));
    journal.write('baseline_replaced_for_sleeve', {
      kept: path.basename(keep),
      oldEquity: existing ? existing.equity : null,
      sleeveStartingCapitalUsd: sleeveState.startingCapitalUsd,
    });
  }
  const baseline = {
    date: sleeveState.startDate,
    equity: sleeveState.startingCapitalUsd,
    spyPrice: close === null ? spyLast : close,
    ...close === null ? {spyPriceApprox: true} : {},
  };
  writeFileAtomic(file, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

/**
 * @description What says whether today had a session and whether it is over. Only SPY's snapshot must be readable.
 * @param {Object} broker Broker.
 * @param {string} day ET date.
 * @param {Object} journal Journal.
 * @returns {Promise<{clock: (Object|null), calendar: (Object[]|null), spy: Object}>} null: unreadable
 */
async function readMarket(broker, day, journal) {
  const orNull = async (source, read) => {
    try {
      return await read();
    } catch(err) {
      journal.write('context_error', {source, error: redactClip(err.message, 200)});
      return null;
    }
  };
  const clock = await orNull('clock', () => broker.getClock());
  const calendar = await orNull('calendar', () => broker.getCalendar(day, day));
  const snaps = await broker.getSnapshots(['SPY']);
  return {clock, calendar: Array.isArray(calendar) ? calendar : null, spy: (snaps || {}).SPY || {}};
}

/**
 * @description Whether no further scheduled attempt comes today: they are used up, or the next tick is after the window.
 * @param {number} attempt This one's number.
 * @param {Date} now Clock reading.
 * @returns {boolean} whether this is the last
 */
const isLastAttempt = (attempt, now) => attempt >= MAX_SCHEDULED_REPORT_ATTEMPTS || etClock(now).time >= LAST_TICK;

/**
 * @description Alerts, after the last scheduled attempt of a day with a session, that its close was not recorded.
 * @param {Object} p {ctx, outcome ({isHoliday, closeRecorded, isDone, why}), attempt, now}.
 * @returns {void}
 */
function alertNoClose({ctx, outcome, attempt, now}) {
  if(outcome.isHoliday || outcome.closeRecorded || !isLastAttempt(attempt, now)) {
    return;
  }
  const why = outcome.isDone ? outcome.why || 'Alpaca did not show that the session has ended' : 'the report failed';
  alertDaily(ctx, 'no_close', `Trader: no close was recorded today (${redactClip(why, 120)}). `
    + 'Buys stop once the last one is 5 days old.', {thread: 'ops', priority: 'high'});
}

/**
 * @description Records today's close, once, when the session has ended and the sleeve is known.
 * @param {Object} p {market, sleeve, stateDir, day, journal}.
 * @returns {boolean} whether today's close is on record
 */
function recordClose({market, sleeve, stateDir, day, journal}) {
  if(!hasClose(stateDir, day) && sleeve.known && sessionEnded(market, day)) {
    try {
      writeSleeveClose(stateDir, {date: day, equityUsd: sleeve.equityUsd});
    } catch(err) {
      // Tried again by the next scheduled report.
      journal.write('sleeve_close_failed', {error: redactClip(err.message, 200)});
    }
  }
  return hasClose(stateDir, day);
}

/**
 * @description Whether today's phone summary is still to be sent: none got out yet, or the ones that did lacked the close
 *   that is on record now.
 * @param {Object[]} records Today's journal records.
 * @param {boolean} closeRecorded Whether the close is on record.
 * @returns {boolean} whether to send it
 */
function isPhoneDue(records, closeRecorded) {
  const sent = records.filter(r => r.event === 'report' && r.notified === true);
  return !sent.length || (closeRecorded && !sent.some(r => r.closeRecorded === true));
}

/**
 * @description Builds and writes the report (see runReport).
 * @param {Object} r {day, journal, stateDir, logDir, reportDir, deps, notify, send, scheduled, outcome} (outcome receives what
 *   alertNoClose needs).
 * @returns {Promise<Object>} {md, lines, notified}, or {skipped, notified: null}
 */
async function reportBody({day, journal, stateDir, logDir, reportDir, deps, notify, send, scheduled, outcome}) {
  let {broker} = deps;
  if(!broker) {
    const creds = loadAlpacaPaperCredentials();
    if(!creds) {
      throw new Error('Alpaca paper credentials not found; cannot build report');
    }
    broker = new PaperBroker(creds);
  }
  const {limits} = deps.limits || loadLimits();
  assertLimitsOf(getAgent('swing'), limits);
  const config = deps.config || loadAgentConfig();
  const alertCtx = {stateDir, journal, isDry: !notify, notify: send, today: day};

  const market = await readMarket(broker, day, journal);
  const {spy} = market;
  if(scheduled && isHoliday(market, day)) {
    Object.assign(outcome, {isHoliday: true});
    journal.write('report_skipped_schedule', {reason: 'no_session'});
    return {skipped: 'no_session', notified: null};
  }
  const {otherStateDir, accountLock: lockOpts} = deps;
  const deadlines = deadlinesFor(deps.deadlines);
  const where = {broker, journal, stateDir, logDir, otherStateDir, limits};
  const own = await readAccount({...where, alertCtx, lockOpts, deadlines});
  const {positions} = own;
  const account = await broker.getAccount();
  // Latest session's close (or the live price while that session is open) vs the prior session's close.
  const sameSession = spy.latestTrade && spy.dailyBar
    && etDate(new Date(spy.latestTrade.t)) === etDate(new Date(spy.dailyBar.t));
  const spyLast = sameSession ? spy.latestTrade.p : (spy.dailyBar || {}).c;
  const spyPrevClose = (spy.prevDailyBar || {}).c;

  fs.mkdirSync(stateDir, {recursive: true});
  const {sleeve, sleeveState} = sleeveFigures({stateDir, account: own});
  const dayPnl = sleeveDayPnl(stateDir, sleeve, day);
  const closeRecorded = recordClose({market, sleeve, stateDir, day, journal});
  Object.assign(outcome, {isDone: true, closeRecorded, why: sleeve.known ? null : `the sleeve is unknown: ${sleeve.reasons[0]}`});
  const baseline = await ensureSleeveBaseline({broker, stateDir, sleeveState, spyLast, journal, day});
  const perf = sleeve.known && Number.isFinite(spyLast) && Number.isFinite(spyPrevClose) ? computePerformance({
    equity: sleeve.equityUsd,
    dayChangeUsd: dayPnl.pnlUsd,
    spyLast,
    spyPrevClose,
    baseline,
    budget: limits.maxDeployedCapitalUsd,
  }) : null;
  const records = readJournal(day, logDir);
  let plan = null;
  try {
    plan = loadPlan(stateDir);
  } catch(err) {
    journal.write('plan_unreadable', {error: err.message});
  }
  const cap = config.llm.monthlySpendCapUsd;
  const lock = lockReport(records.filter(r => r.event === 'skip_locked').length, lockStatus(stateDir));
  const {md, phoneSummary} = buildDailyReport({
    records,
    plan,
    positions,
    costBasis: readJsonOrNull(path.join(stateDir, 'cost-basis.json')),
    spend: new SpendTracker({monthlyCapUsd: cap, dir: stateDir, journal}).read(),
    date: day,
    perf,
    equity: Number(account.equity),
    sleeve,
    spendCapUsd: cap,
    lockLines: lock.mdLines,
    lockPhone: lock.phone,
    reviewFile: latestReviewFile(day, reportDir),
    lagging: own.lagging,
  });

  fs.mkdirSync(reportDir, {recursive: true});
  fs.writeFileSync(path.join(reportDir, `${day}.md`), md);
  const j = summariseJournal(records);
  const summary = {
    day,
    perf,
    sleeveEquityUsd: sleeve.known ? sleeve.equityUsd : null,
    realizedUsd: j.realized.reduce((a, r) => a + (Number(r.pnlUsd) || 0), 0),
    submitted: j.submitted.length,
    fills: j.fills.length,
    rejected: j.rejected,
    ...own.lagging === null || own.lagging.length ? {laggingFills: own.lagging && [...own.lagging].sort()} : {},
  };
  fs.writeFileSync(path.join(reportDir, `${day}.json`), JSON.stringify(summary, null, 2));

  let notified = null;
  if(notify && isPhoneDue(records, closeRecorded)) {
    const phoneOpts = {title: 'Swing trader', thread: 'report'};
    notified = deps.notify ? deps.notify(redact(phoneSummary), phoneOpts)
      : sendNotification(phoneSummary, {...phoneOpts, paths: config.notify && config.notify.paths});
    journal.write('notify', notified || {});
  }
  // A send that timed out may have arrived: a second copy of a report is worse than none.
  const isSent = notified !== null && !(notified && notified.sent === false && !notified.timedOut);
  const counts = {approved: j.approved, rejected: j.rejected, submitted: j.submitted.length};
  journal.write('report', {day, perf, ...counts, closeRecorded, notified: isSent});
  return {md, lines: phoneSummary.split('\n'), notified};
}

/**
 * @description Generates the end-of-day report. Takes the account lock only while reconciling fills (skipped with a
 *   journal note when another run holds it for too long). Any failure is journaled (report_error), alerted
 *   ("Daily report failed: ...", unless notify is false) and rethrown.
 * @param {Object} [opts]
 * @param {boolean} [opts.notify] Send the phone summary and alerts (false: --no-notify).
 * @param {boolean} [opts.scheduled] A launchd run: does nothing on a weekday without a session.
 * @param {number} [opts.attempt] Which of the day's scheduled attempts this is.
 * @param {Object} [opts.dirs] {stateDir, logDir, reportDir}; tests only.
 * @param {Object} [opts.deps] Injection for tests: broker, limits ({limits}), config, notify, accountLock, otherStateDir, deadlines,
 *   now (only decides whether a scheduled attempt is the day's last).
 * @returns {Promise<Object>} {md, lines, notified}, or {skipped, notified: null}
 */
async function runReport({notify = true, scheduled = false, attempt = 1, dirs = {}, deps = {}} = {}) {
  const {stateDir = STATE_DIR, logDir = LOG_DIR, reportDir = REPORT_DIR} = dirs;
  const day = etDate();
  const journal = new Journal({cycleId: `report-${day}`, dir: logDir, echo: false});
  /**
   * @description Alert sender: injected notify, else the notify CLI at config.json's paths. Redacted.
   * @param {string} msg Message.
   * @param {Object} [o] {title}.
   * @returns {*} notify result
   */
  const send = (msg, o) => {
    if(deps.notify) {
      return deps.notify(redact(String(msg)), o);
    }
    let paths;
    try {
      ({paths} = (deps.config || loadAgentConfig()).notify || {});
    } catch(err) {
      paths = undefined;
    }
    return sendNotification(msg, {...o, title: titleFor('swing', o && o.title), ...paths ? {paths} : {}});
  };
  const outcome = {isHoliday: false, isDone: false, closeRecorded: false, why: null};
  try {
    return await reportBody({day, journal, stateDir, logDir, reportDir, deps, notify, send, scheduled, outcome});
  } catch(err) {
    const message = redactClip(err && err.message ? err.message : err, 150);
    journal.write('report_error', {error: message});
    if(notify) {
      try {
        const ctx = {stateDir, journal, isDry: false, notify: send};
        const text = `Daily report failed: ${message}`;
        notifyOnce(ctx, `alerts-${day}.json`, 'report_failed', text, 'Trader', {thread: 'ops'});
      } catch(e) {
        journal.write('notify_failed', {error: redactClip(e.message, 200)});
      }
    }
    throw err;
  } finally {
    if(scheduled) {
      const ctx = {stateDir, journal, isDry: !notify, notify: send, today: day};
      alertNoClose({ctx, outcome, attempt, now: deps.now ? deps.now() : new Date()});
    }
  }
}

module.exports = {
  runReport,
  buildDailyReport,
  computePerformance,
  summariseJournal,
  lockStatus,
  lockReport,
  // Shared with the day agent's report (day-report.js).
  HALT_EVENTS,
  alertNoClose,
  clip,
  isPhoneDue,
  readAccount,
  readMarket,
  recordClose,
  sleeveFigures,
  topReasons,
  uniq,
  usd,
};
