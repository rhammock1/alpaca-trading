/*
 * What the trade history answers: trades, and a summary by agent. Read-only transactions; every value is a parameter.
 * Sums are exact (decimal.js), and by the same rules as the day agent's report (src/day-trades.js): a trade is a
 * holding, from its first fill until nothing is left; adjustments are no trades and in no figure.
 */

const {NO_REASON} = require('../src/day-trades');
const {ET_TZ, etMidnight} = require('../src/time');
const decimal = require('./decimal');

// Agents whose orders' kind is why they sell (stop, target, trim, ...). The day agent's says only that it is an exit.
const KIND_IS_REASON = new Set(['swing']);
const MINUTE_MS = 60e3;
const STAMP = new Intl.DateTimeFormat('en-CA', {timeZone: ET_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const LOTS = 'SELECT agent, symbol, qty, cost_usd, proceeds_usd, pnl_usd, closed_at, held_ms, kind, exit_reason, trade_id, '
  + 'trade_opened_at, trade_closed_at, trade_is_adjusted FROM lots WHERE is_adjustment = false AND trade_id IS NOT NULL';
const LOTS_ORDER = ' ORDER BY closed_at, agent, sell_fill_id, buy_fill_id';
const ADJUSTMENTS = 'SELECT agent, symbol, side, qty, price, filled_at, reason FROM fills WHERE line_type <> $1';
const COSTS = 'SELECT agent, cost_usd FROM reviews WHERE cost_usd IS NOT NULL';
// Ledgers of which a line cannot be read, as they are now: no lots are made of them.
const UNPROVEN = 'SELECT DISTINCT e.agent AS agent FROM events e JOIN sync_state s ON s.agent = e.agent AND s.file = e.file '
  + 'AND s.generation = e.generation WHERE e.event = $1 AND e.file = $2 ORDER BY 1';

/**
 * @description The first moment of a day in New York, for a parameter.
 * @param {string} day YYYY-MM-DD.
 * @returns {string} time
 */
const startOf = day => etMidnight(new Date(`${day}T12:00:00Z`)).toISOString().replace('Z', '000Z');

/**
 * @description A statement with the conditions that are asked for.
 * @param {string} sql Statement with its first conditions.
 * @param {Array} asked [condition with ?, value] pairs; those whose value is undefined are left out.
 * @param {{first?: Array, tail?: string}} [o] Parameters that sql has already, and what ends the statement.
 * @returns {Array} [statement, parameters]
 */
function where(sql, asked, {first = [], tail = ''} = {}) {
  const params = [...first];
  let out = sql;
  for(const [condition, value] of asked.filter(a => a[1] !== undefined)) {
    params.push(value);
    out += ` AND ${condition.replace('?', `$${params.length}`)}`;
  }
  return [out + tail, params];
}

/**
 * @description Why a lot was sold.
 * @param {Object} lot Row.
 * @returns {string} reason
 */
const reasonOf = lot => lot.exit_reason || (KIND_IS_REASON.has(lot.agent) && lot.kind) || NO_REASON;

/**
 * @description The sum of a column.
 * @param {Object[]} lots Rows.
 * @param {string} column Column.
 * @returns {string} decimal
 */
const total = (lots, column) => decimal.sum(lots.map(l => l[column]));

/**
 * @description Lots, by the holding they are of.
 * @param {Object[]} lots Rows, by when they were sold.
 * @returns {Object[]} trades, by their last sale
 */
function tradesOf(lots) {
  const groups = new Map();
  lots.forEach(l => groups.set(l.trade_id, [...groups.get(l.trade_id) || [], l]));
  return [...groups.values()].map((own) => {
    const [first] = own;
    const shares = own.reduce((sum, l) => sum + Number(l.qty), 0);
    return {
      agent: first.agent,
      symbol: first.symbol,
      openedAt: first.trade_opened_at,
      lastSaleAt: own[own.length - 1].closed_at,
      closedAt: first.trade_closed_at,
      qty: total(own, 'qty'),
      costUsd: total(own, 'cost_usd'),
      proceedsUsd: total(own, 'proceeds_usd'),
      pnlUsd: total(own, 'pnl_usd'),
      heldMs: own.reduce((sum, l) => sum + (Number(l.qty) * Number(l.held_ms)), 0) / shares,
      reasons: [...new Set(own.map(reasonOf))],
      isAdjusted: first.trade_is_adjusted,
    };
  }).sort((a, b) => a.lastSaleAt - b.lastSaleAt);
}

/**
 * @description The trades of which something was sold, and the adjustments of the books.
 * @param {Object} db Database.
 * @param {{agent?: string, since?: string, symbol?: string}} q Whose, from which ET day's sales on, of what.
 * @returns {Promise<{trades: Object[], adjustments: Object[]}>} amounts are decimals
 */
const readTrades = (db, {agent, since, symbol}) => db.transaction(async (tx) => {
  const from = since === undefined ? undefined : startOf(since);
  const asked = [['agent = ?', agent], ['symbol = ?', symbol]];
  const {rows: lots} = await tx.query(...where(
    LOTS,
    [...asked, ['trade_id IN (SELECT trade_id FROM lots WHERE is_adjustment = false AND closed_at >= ?)', from]],
    {tail: LOTS_ORDER},
  ));
  const {rows: adjusted} = await tx.query(...where(
    ADJUSTMENTS,
    [...asked, ['filled_at >= ?', from]],
    {first: ['fill'], tail: ' ORDER BY filled_at, agent, fill_id'},
  ));
  const adjustments = adjusted.map(({filled_at: at, ...rest}) => ({...rest, at}));
  return {trades: tradesOf(lots), adjustments};
}, {readOnly: true});

/**
 * @description P&L by why it was sold.
 * @param {Object[]} lots Rows.
 * @returns {Object[]} {reason, trades, pnlUsd}, the worst first
 */
function byReason(lots) {
  const groups = new Map();
  lots.forEach(l => groups.set(reasonOf(l), [...groups.get(reasonOf(l)) || [], l]));
  return [...groups].map(([reason, own]) => ({reason, trades: new Set(own.map(l => l.trade_id)).size, pnlUsd: total(own, 'pnl_usd')}))
    .sort((a, b) => decimal.compare(a.pnlUsd, b.pnlUsd));
}

/**
 * @description An agent's figures.
 * @param {string} agent Agent id.
 * @param {Object[]} lots Its lots.
 * @param {string[]} costs What its calls cost.
 * @param {Function} isThen Called with a time: whether it is to be counted.
 * @returns {Object} figures; winRate, avgHeldMs, best and worst are null when nothing was sold out
 */
function figuresOf(agent, lots, costs, isThen) {
  const finished = tradesOf(lots).filter(t => t.closedAt !== null && isThen(t.closedAt));
  const sales = lots.filter(l => isThen(l.closed_at));
  const won = finished.filter(t => decimal.cents(t.pnlUsd) > 0n).length;
  const lost = finished.filter(t => decimal.cents(t.pnlUsd) < 0n).length;
  const byPnl = [...finished].sort((a, b) => decimal.compare(b.pnlUsd, a.pnlUsd));
  const brief = t => (t ? {symbol: t.symbol, pnlUsd: t.pnlUsd} : null);
  const pnlUsd = total(sales, 'pnl_usd');
  const claudeUsd = decimal.sum(costs);
  return {
    agent,
    trades: finished.length,
    wins: won,
    losses: lost,
    even: finished.length - won - lost,
    winRate: finished.length ? won / finished.length : null,
    avgHeldMs: finished.length ? finished.reduce((sum, t) => sum + t.heldMs, 0) / finished.length : null,
    best: brief(byPnl[0]),
    worst: brief(byPnl[byPnl.length - 1]),
    pnlUsd,
    byReason: byReason(sales),
    calls: costs.length,
    claudeUsd,
    netUsd: decimal.subtract(pnlUsd, claudeUsd),
  };
}

/**
 * @description Figures by agent: of what was sold out since a day (how many won, how long they were held, the best and
 *   the worst), of what was sold since then (P&L), and what Claude's calls cost since then.
 * @param {Object} db Database.
 * @param {{agent?: string, since?: string}} q Whose, from which ET day on.
 * @returns {Promise<{agents: Object[], unproven: string[]}>} unproven: agents whose ledger has a line that cannot be
 *   read
 */
const readSummary = (db, {agent, since}) => db.transaction(async (tx) => {
  const from = since === undefined ? undefined : startOf(since);
  const {rows: agents} = await tx.query(...where('SELECT id FROM agents WHERE id IS NOT NULL', [['id = ?', agent]], {tail: ' ORDER BY id'}));
  // Whole trades: some of one that was sold out since then may have been sold before.
  const {rows: lots} = await tx.query(...where(
    LOTS,
    [['agent = ?', agent], ['trade_id IN (SELECT trade_id FROM lots WHERE is_adjustment = false AND closed_at >= ?)', from]],
    {tail: LOTS_ORDER},
  ));
  const {rows: costs} = await tx.query(...where(COSTS, [['agent = ?', agent], ['ts >= ?', from]]));
  const {rows: unproven} = await tx.query(UNPROVEN, ['sync_malformed_line', 'ledger.jsonl']);
  const isThen = at => from === undefined || at >= new Date(from);
  return {
    agents: agents.map(({id}) => figuresOf(
      id,
      lots.filter(l => l.agent === id),
      costs.filter(c => c.agent === id).map(c => c.cost_usd),
      isThen,
    )),
    unproven: unproven.map(u => u.agent).filter(id => agent === undefined || id === agent),
  };
}, {readOnly: true});

// ---------------------------------------------------------------- text

/**
 * @description Text for a terminal: on one line, without control characters.
 * @param {*} v Value.
 * @returns {string} text
 */
const safe = v => String(v === null || v === undefined ? '' : v).replace(CONTROL_RE, ' ');

/**
 * @description Dollars.
 * @param {string} amount Decimal.
 * @returns {string} e.g. "$1,510.00", "-$0.12"
 */
function usd(amount) {
  const cents = decimal.cents(amount);
  const digits = String(cents < 0n ? -cents : cents).padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ',');
  return `${cents < 0n ? '-' : ''}$${whole}.${digits.slice(-2)}`;
}

/**
 * @description Dollars with their sign; none for nothing.
 * @param {string} amount Decimal.
 * @returns {string} e.g. "+$29.00"
 */
const signed = amount => `${decimal.cents(amount) > 0n ? '+' : ''}${usd(amount)}`;

/**
 * @description How long something was held.
 * @param {number|null} ms Time.
 * @returns {string} e.g. "8d 0h", "1h 3m", "30m"; "-" for none
 */
function duration(ms) {
  if(ms === null) {
    return '-';
  }
  const minutes = Math.floor(ms / MINUTE_MS);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24];
  if(days) {
    return `${days}d ${hours}h`;
  }
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/**
 * @description A time in New York.
 * @param {Date} at Time.
 * @returns {string} e.g. "2026-11-24 09:35"
 */
const stamp = at => STAMP.format(at).replace(',', '');

/**
 * @description A table.
 * @param {string[]} head Column names.
 * @param {Array[]} rows Cells.
 * @returns {string} lines, without trailing spaces
 */
function table(head, rows) {
  const all = [head, ...rows].map(r => r.map(safe));
  const widths = head.map((h, i) => Math.max(...all.map(r => r[i].length)));
  return all.map(r => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/**
 * @description Trades as text.
 * @param {{trades: Object[], adjustments: Object[]}} found From readTrades.
 * @returns {string} tables
 */
function tradesText({trades, adjustments}) {
  const rows = trades.map(t => [
    t.agent,
    t.symbol,
    stamp(t.openedAt),
    t.closedAt === null ? `${stamp(t.lastSaleAt)} (part)` : stamp(t.lastSaleAt),
    duration(t.heldMs),
    t.qty,
    usd(t.costUsd),
    usd(t.proceedsUsd),
    signed(t.pnlUsd),
    `${t.reasons.join(', ')}${t.isAdjusted ? ' (part of it was adjusted)' : ''}`,
  ]);
  const head = ['agent', 'symbol', 'opened (ET)', 'sold (ET)', 'held', 'quantity', 'cost', 'proceeds', 'P&L', 'why'];
  const parts = [rows.length ? table(head, rows) : 'no trades'];
  if(adjustments.length) {
    parts.push('', 'Adjustments of the books (not trades)', table(
      ['agent', 'symbol', 'when (ET)', 'side', 'quantity', 'price', 'why'],
      adjustments.map(a => [a.agent, a.symbol, stamp(a.at), a.side, a.qty, a.price, a.reason]),
    ));
  }
  return parts.join('\n');
}

/**
 * @description The summary as text.
 * @param {{agents: Object[], unproven: string[]}} summary From readSummary.
 * @returns {string} tables
 */
function summaryText({agents, unproven}) {
  const brief = t => (t ? `${t.symbol} ${signed(t.pnlUsd)}` : '-');
  const head = ['agent', 'trades', 'won', 'lost', 'even', 'win rate', 'average hold', 'best', 'worst', 'P&L', 'Claude', 'P&L less Claude'];
  const parts = [table(head, agents.map(a => [
    a.agent,
    a.trades,
    a.wins,
    a.losses,
    a.even,
    a.winRate === null ? '-' : `${Math.round(a.winRate * 100)}%`,
    duration(a.avgHeldMs),
    brief(a.best),
    brief(a.worst),
    signed(a.pnlUsd),
    usd(a.claudeUsd),
    signed(a.netUsd),
  ]))];
  const reasons = agents.flatMap(a => a.byReason.map(r => [a.agent, r.reason, r.trades, signed(r.pnlUsd)]));
  if(reasons.length) {
    parts.push('', 'P&L by why it was sold', table(['agent', 'why', 'trades', 'P&L'], reasons));
  }
  for(const agent of unproven) {
    parts.push('', `${safe(agent)}'s ledger has a line that cannot be read: what was sold since is missing here.`);
  }
  return parts.join('\n');
}

module.exports = {readSummary, readTrades, summaryText, tradesText};
