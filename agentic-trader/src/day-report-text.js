/*
 * The text of the day agent's daily report, and its JSON. Pure: facts in (day-report.js), text out. What is not known is said to be
 * unknown, never written as 0. Everything that comes from a journal, a file or Alpaca is redacted and put on one line.
 */

const {clip, usd} = require('./report');
const {toCents} = require('./day-trades');
const {ET_TZ} = require('./time');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November',
  'December'];
const STAMP_FORMAT = {timeZone: ET_TZ, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};
const STAMP = new Intl.DateTimeFormat('en-US', STAMP_FORMAT);
const MINUTE_MS = 60e3;
const MAX_ALERT_LINES = 40;
const DISPUTES = new Map([
  ['short', 'Alpaca holds fewer shares than the books: not bought and not sold, until `ledger adjust`'],
  ['extra', 'Alpaca holds more shares than the books: not bought; sells go on'],
]);

/**
 * @description Dollars with their sign; none for nothing.
 * @param {*} x Amount.
 * @returns {string} e.g. "+$1.20"; "unknown" when it is not a number
 */
function signed(x) {
  if(typeof x !== 'number' || !Number.isFinite(x)) {
    return 'unknown';
  }
  const rounded = toCents(x);
  const sign = rounded < 0 ? '-' : '+';
  return `${rounded === 0 ? '' : sign}${usd(Math.abs(rounded))}`;
}

/**
 * @description A share of something, with its sign.
 * @param {number} part Part.
 * @param {number} whole Whole.
 * @returns {string} e.g. " (+1.2%)", '' when there is none
 */
function share(part, whole) {
  const pct = (part / whole) * 100;
  return Number.isFinite(pct) ? ` (${pct < 0 ? '-' : '+'}${Math.abs(pct).toFixed(1)}%)` : '';
}

/**
 * @description A time as the owner reads it.
 * @param {string} time Instant.
 * @returns {string} e.g. "Nov 23 09:50 ET"
 */
function stamp(time) {
  const at = new Date(typeof time === 'string' ? time : NaN);
  return Number.isNaN(at.getTime()) ? 'unknown' : `${STAMP.format(at).replace(',', '')} ET`;
}

/**
 * @description How long something took.
 * @param {number|null} ms Milliseconds.
 * @returns {string} e.g. "2 h 05 min"
 */
function duration(ms) {
  const minutes = Math.round(ms / MINUTE_MS);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = `${minutes % 60} min`;
  if(days > 0) {
    return `${days} d ${hours} h`;
  }
  return hours > 0 ? `${hours} h ${rest}` : rest;
}

const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/**
 * @description The positions, losers first; those without a known price last.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function positionLines({positions, problem}) {
  if(problem) {
    return [`- unknown: ${clip(problem, 200)}`];
  }
  const late = 'its latest fills are not in the ledger yet';
  const rank = p => (p.plUsd === null ? Infinity : p.plUsd);
  const rows = [...positions].sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
  return rows.length ? rows.map((p) => {
    if(p.isLagging) {
      return `- ${p.symbol}: ${p.qty === null ? late : `${p.qty} sh in the books, ${late}`}`;
    }
    if(p.isDust) {
      return `- ${p.symbol}: ${p.qty} sh, worth ${usd(p.qty * p.price)}: dust, less than Alpaca's smallest order. It stays`;
    }
    const isPriced = p.price !== null;
    const due = p.lateness ? ` (${p.lateness})` : '';
    const assumed = p.isAssumed ? ' (at the earliest: the calendar could not be read)' : '';
    return `- ${[
      `${p.symbol}: ${p.qty} sh`,
      `bought ${stamp(p.boughtAt)} at ${usd(p.avg)}`,
      isPriced ? `price ${usd(p.price)}` : 'price unknown',
      isPriced && p.plUsd !== null ? `unrealized ${signed(p.plUsd)}${share(p.plUsd, p.costUsd)}` : 'unrealized unknown',
      `${p.note ? `${p.note}: ` : ''}${p.horizon}`,
      `sell from ${stamp(p.sellBy)}${due}${assumed}`,
      p.stop === null ? 'no stop' : `stop ${toCents(p.stop)}`,
      p.target === null ? 'no target' : `target ${toCents(p.target)}`,
    ].join(', ')}`;
  }) : ['- none'];
}

/**
 * @description One line about a trade of which something was sold today.
 * @param {Object} trade From day-trades.js.
 * @param {Function} isToday Called with a time.
 * @returns {string} line
 */
function tradeLine(trade, isToday) {
  const sales = trade.sales.filter(s => isToday(s.closedAt));
  const sum = of => sales.reduce((total, s) => total + of(s), 0);
  const shares = sum(s => Number(s.qty));
  const cost = sum(s => Number(s.qty) * Number(s.buyPrice));
  const proceeds = sum(s => Number(s.qty) * Number(s.sellPrice));
  const pnl = sum(s => s.pnlUsd);
  const reasons = [...new Set(sales.map(s => s.exitReason || 'reason not recorded'))].join(', ');
  const held = sum(s => Number(s.qty) * s.heldMs) / shares;
  const rest = trade.isClosed ? '' : ', the rest is held';
  const adjusted = trade.isAdjusted ? ', without its adjustments' : '';
  return `- ${trade.symbol}: ${Number(shares.toFixed(9))} sh, ${usd(cost / shares)} -> ${usd(proceeds / shares)}, `
    + `${signed(pnl)}${share(pnl, cost)}, held ${duration(held)}, ${reasons}${rest}${adjusted}`;
}

/**
 * @description What a figure of books that lack fills is.
 * @param {string} gap What is missing.
 * @returns {string} line
 */
const caveat = gap => `- As of the last sync; ${clip(gap, 200)}`;

/**
 * @description The trades, if the books have all of them.
 * @param {Object} f Facts.
 * @returns {Object|null} trades
 */
const wholeTrades = ({trades, gap}) => (gap === null ? trades : null);

/**
 * @description The trades of the day.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function tradeLines({trades, gap, isToday}) {
  if(!trades) {
    return ['- unknown: the ledger could not be read'];
  }
  if(gap !== null) {
    return [caveat(gap), `- By then: ${trades.bought.length} bought, ${trades.today.finished.length} sold out; the rest is unknown`];
  }
  const {bought, today, sold, adjustments, excess} = trades;
  const {finished, wins, losses, even, winRate, best, worst, avgHeldMs, realizedUsd} = today;
  const results = [`${wins} won`, `${losses} lost`, ...even ? [`${even} even`] : []].join(', ');
  const whole = t => `${t.symbol} ${signed(t.pnlUsd)}${share(t.pnlUsd, t.costUsd)}`;
  return [
    `- Bought: ${bought.length}${bought.length ? ` (${bought.join(', ')})` : ''}`,
    `- Sold out: ${finished.length}${finished.length ? ` (${results}), win rate ${Math.round(winRate * 100)}%` : ''}`,
    ...finished.length ? [`- Average hold: ${duration(avgHeldMs)}`, `- Best: ${whole(best)}`, `- Worst: ${whole(worst)}`] : [],
    `- Realized (FIFO): ${signed(realizedUsd)}`,
    ...sold.map(t => tradeLine(t, isToday)),
    ...adjustments.length ? [`- Adjustments of the books, in no figure above: ${adjustments
      .map(a => `${a.symbol} ${a.qty} (${signed(a.pnlUsd)})`).join(', ')}`] : [],
    ...excess.length ? [`- Sold without a purchase in the ledger, in no figure above: ${excess
      .map(e => `${e.symbol} ${e.qty}`).join(', ')}`] : [],
  ];
}

/**
 * @description The day's P&L by why it was sold.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function reasonLines({trades, gap}) {
  if(!trades || gap !== null) {
    return trades ? [caveat(gap), '- unknown'] : ['- unknown'];
  }
  const {byReason} = trades.today;
  return byReason.length ? byReason.map(r => `- ${r.reason}: ${signed(r.pnlUsd)} (${count(r.trades, 'trade')})`) : ['- none'];
}

/**
 * @description The planning sessions.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function sessionLines({sessions}) {
  const {calls, maxCalls, rehearsals, isUnread, accepted, rejected, rows, topRejections} = sessions;
  const ofBuys = r => (r.accepted || r.rejected ? `, buys ${r.accepted} accepted, ${r.rejected} rejected` : '');
  return [
    `- Claude calls: ${calls} of ${maxCalls}${isUnread ? ' (by the journal: session marks unreadable)' : ''}`
      + `${rehearsals.calls ? ` (${rehearsals.calls} of them rehearsals)` : ''}`,
    `- Buys: ${accepted} accepted, ${rejected} rejected`,
    ...topRejections.map(([why, n]) => `  - ${n}x ${clip(why, 100)}`),
    ...rows.map(r => `- ${r.id}: ${clip(r.outcome, 120)}${ofBuys(r)}`),
  ];
}

/**
 * @description Claude's cost against the P&L.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function costLines({claude, day, ...f}) {
  const trades = wholeTrades(f);
  const least = claude.todayIsLeast;
  const against = (cost, pnl, most = '') => {
    const after = cost === null || pnl === null ? '' : `, after Claude ${most}${signed(toCents(pnl) - cost)}`;
    return `realized ${pnl === null ? 'unknown' : signed(pnl)}${after}`;
  };
  const month = claude.monthUsd === null ? 'unknown (usage file unreadable)' : `${usd(claude.monthUsd)} of $${claude.capUsd}`;
  const unanswered = claude.unanswered ? `- ${count(claude.unanswered, 'call')} without an answer: in the month's figure only` : null;
  return [
    `- Today: Claude ${least ? 'at least ' : ''}${usd(claude.todayUsd)}, `
      + `${against(claude.todayUsd, trades ? trades.today.realizedUsd : null, least ? 'at most ' : '')}`,
    `- ${MONTHS[Number(day.slice(5, 7)) - 1]}: Claude ${month}, ${against(claude.monthUsd, trades ? trades.month.realizedUsd : null)}`,
    ...trades ? [] : ['- All trades so far: unknown'],
    ...trades && trades.ever.finished.length ? [`- All trades so far: ${trades.ever.finished.length}, win rate `
      + `${Math.round(trades.ever.winRate * 100)}%, realized ${signed(trades.ever.realizedUsd)}`] : [],
    ...unanswered ? [unanswered] : [],
  ];
}

/**
 * @description The account check.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function checkLines({check, problem, gap}) {
  if(problem || !check) {
    return [`- not made: ${clip(problem || 'unknown', 200)}`];
  }
  const {disputed, buyBlocks, buyHalts, hasOther} = check;
  const said = [
    ...Object.entries(disputed).map(([s, status]) => `- ${s}: ${status} (${DISPUTES.get(status) || 'cannot be compared: not bought'})`),
    ...Object.entries(buyBlocks).filter(([s]) => !(s in disputed)).map(([s, why]) => `- ${s} is not bought: ${clip(why, 140)}`),
    ...buyHalts.map(why => `- No buys: ${clip(why, 140)}`),
    ...gap === null ? [] : [`- Incomplete: ${clip(gap, 200)}`],
  ];
  return [
    ...said.length ? said : ['- Everything adds up: the books and what Alpaca holds'],
    ...hasOther ? [] : ['- Swing has no state directory: only the day trader\'s books were compared'],
  ];
}

/**
 * @description Both sleeves.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function sleeveLines({sleeve, dayPnlUsd, dayPnlReason, record, swing}) {
  const started = r => `started ${r.startDate} with ${usd(r.startingCapitalUsd)}`;
  const since = r => `${started(r)},${share(sleeve.equityUsd - r.startingCapitalUsd, r.startingCapitalUsd).replace(/[()]/g, '')}`;
  const why = Number.isFinite(dayPnlUsd) ? '' : ` (${clip(dayPnlReason, 100)})`;
  const day = sleeve.known
    ? `${usd(sleeve.equityUsd)}, cash ${usd(sleeve.cashUsd)}, day P&L ${signed(dayPnlUsd)}${why}${record ? ` (${since(record)})` : ''}`
    : `unknown (${clip(sleeve.reasons.join('; ') || 'no reason given', 200)}): no buys`;
  const other = swing.close ? `${usd(swing.close.equityUsd)} at the close of ${swing.close.date} (${started(swing.record)})`
    : swing.text;
  const both = sleeve.known && swing.close ? [`- Together: ${usd(sleeve.equityUsd + swing.close.equityUsd)}`] : [];
  return [`- Day: ${day}`, `- Swing: ${other}`, ...both];
}

/**
 * @description What went wrong today, and what is not sent yet.
 * @param {Object} f Facts.
 * @returns {string[]} lines
 */
function alertLines({alerts, unsent}) {
  const shown = alerts.slice(0, MAX_ALERT_LINES).map(({name, detail, n, lastAt}) => {
    const often = n > 1 ? ` (x${n}, last ${stamp(lastAt).replace(/^\w+ \d+ /, '')})` : '';
    return `- ${name}${detail ? `: ${clip(detail, 140)}` : ''}${often}`;
  });
  const more = alerts.length - shown.length;
  const left = [...unsent.alerts ? [count(unsent.alerts, 'alert')] : [], ...unsent.losses ? [count(unsent.losses, 'loss')
    .replace('losss', 'losses')] : []];
  const all = [...shown, ...more > 0 ? [`- and ${more} more`] : [], ...left.length ? [`- Not sent yet: ${left.join(', ')}`] : []];
  return all.length ? all : ['- none'];
}

/**
 * @description The phone's one line.
 * @param {Object} f Facts.
 * @returns {string} text, without the agent's name
 */
function phoneLine({sleeve, dayPnlUsd, positions, claude, killSwitch, overdue, ...f}) {
  const trades = wholeTrades(f);
  const open = positions && f.gap === null ? positions.filter(p => !p.isDust).length : null;
  const cost = claude.monthUsd === null ? 'month unknown' : `${usd(claude.monthUsd)} of $${claude.capUsd} this month`;
  const sold = trades && trades.today.finished.length;
  // Unknown only when the positions are, which is said.
  const late = overdue && overdue.length ? [`${overdue.length} overdue (${overdue.join(', ')})`] : [];
  return [
    ...killSwitch ? [`${killSwitch} is on`] : [],
    ...late,
    sleeve.known ? `sleeve ${usd(sleeve.equityUsd)}` : `sleeve unknown (${clip(sleeve.reasons[0] || 'no reason given', 60)})`,
    `day ${signed(dayPnlUsd)}`,
    ...trades ? [`${trades.bought.length} bought`, `${sold} sold${sold ? ` (${trades.today.wins} won)` : ''}`] : ['trades unknown'],
    open === null ? 'positions unknown' : `${open} open`,
    `Claude ${claude.todayIsLeast ? 'at least ' : ''}${usd(claude.todayUsd)} today (${cost})`,
  ].join(', ');
}

/**
 * @description The report.
 * @param {Object} f Facts (day-report.js gatherFacts).
 * @returns {{md: string, phone: string}} text, and the phone's one line
 */
function buildDayReport(f) {
  const {orders} = f;
  const part = (title, lines) => [`## ${title}`, ...lines, ''];
  const md = [
    `# Day trader report ${f.day} (PAPER)`,
    '',
    ...part('Positions (losers first)', positionLines(f)),
    ...part('Trades today', tradeLines(f)),
    ...part('P&L by exit reason', reasonLines(f)),
    ...part('Planning sessions', sessionLines(f)),
    ...part('Claude cost against P&L', costLines(f)),
    ...part('Account check', checkLines(f)),
    ...part('Both sleeves', sleeveLines(f)),
    ...part('Halts', f.halts.length ? f.halts.map(h => `- ${h}`) : ['- none']),
    ...part('Alerts', alertLines(f)),
    ...part('Orders', [`- Submitted: ${orders.submitted}, filled: ${orders.fills}, rejected: ${orders.rejected} by the gate, `
      + `${orders.errors} broker errors`, ...orders.topRejections.map(([why, n]) => `  - ${n}x ${clip(why, 100)}`)]),
  ].join('\n');
  return {md, phone: phoneLine(f)};
}

const orNull = x => (typeof x === 'number' && Number.isFinite(x) ? toCents(x) : null);

/**
 * @description The report's figures, for programs.
 * @param {Object} f Facts.
 * @param {{sessionEnded: boolean}} o Whether the day's session is over.
 * @returns {Object} JSON; what is not known, or only as of the last sync, is null
 */
function reportJson(f, {sessionEnded}) {
  const {day, gap, sleeve, dayPnlUsd, claude, sessions, check, orders} = f;
  const trades = wholeTrades(f);
  const positions = gap === null ? f.positions : null;
  const brief = t => t && {symbol: t.symbol, pnlUsd: orNull(t.pnlUsd)};
  const isDisputed = check && Object.keys(check.disputed).length > 0;
  const isWhole = check && !check.buyHalts.length && gap === null;
  const verdict = isDisputed ? 'disputed' : (isWhole && 'ok') || 'incomplete';
  return {
    day,
    agent: 'day',
    complete: gap === null,
    incomplete: gap && clip(gap, 200),
    sessionEnded,
    sleeveEquityUsd: sleeve.known ? sleeve.equityUsd : null,
    dayPnlUsd: orNull(dayPnlUsd),
    realizedUsd: trades ? orNull(trades.today.realizedUsd) : null,
    openPositions: positions ? positions.filter(p => !p.isDust).length : null,
    dust: positions ? positions.filter(p => p.isDust).length : null,
    bought: trades ? trades.bought.length : null,
    trades: trades && {
      soldOut: trades.today.finished.length,
      wins: trades.today.wins,
      losses: trades.today.losses,
      even: trades.today.even,
      winRate: trades.today.winRate,
      avgHoldMinutes: trades.today.avgHeldMs === null ? null : Math.round(trades.today.avgHeldMs / MINUTE_MS),
      best: brief(trades.today.best),
      worst: brief(trades.today.worst),
      monthRealizedUsd: orNull(trades.month.realizedUsd),
    },
    pnlByExitReason: trades && Object.fromEntries(trades.today.byReason.map(r => [r.reason, orNull(r.pnlUsd)])),
    sessions: {calls: sessions.calls, buysAccepted: sessions.accepted, buysRejected: sessions.rejected},
    claude: {
      todayUsd: orNull(claude.todayUsd),
      todayIsLeast: claude.todayIsLeast,
      monthUsd: orNull(claude.monthUsd),
      capUsd: claude.capUsd,
    },
    accountCheck: verdict,
    submitted: orders.submitted,
    fills: orders.fills,
    rejected: orders.rejected,
  };
}

module.exports = {buildDayReport, reportJson};
