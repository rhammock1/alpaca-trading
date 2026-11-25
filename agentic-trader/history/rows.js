/*
 * The agents' files as rows of the trade history. Pure: no files, no database.
 *
 * Whatever is stored goes through clean() (objects) or text() (one value): redact.js, journal's redaction included. Nothing about the
 * Alpaca account is kept: account snapshots are left out, and so is every field that is named like one (ACCOUNT_KEYS).
 *
 * A row is {table, row}, a change of rows that are there already {change, params} (the statements are in sync.js).
 */

const crypto = require('crypto');
const {agentOfClientOrderId} = require('../src/agents');
const {tradesOf} = require('../src/day-trades');
const {redact} = require('../src/journal');
const {EXIT_REASONS, matchLots, orderedLines, parseQty, parseTime, validateLine, valueOf} = require('../src/lots');
const {etMidnight} = require('../src/time');
const decimal = require('./decimal');
const {hideClip, maskAll, maskClip, storable} = require('./redact');

const MAX_PAYLOAD_BYTES = 20000;
const MAX_LIST_ITEM = 1000;
const MAX_DEPTH = 14;
const MAX_TEXT = 4000;
const MAX_ID = 300;
const MAX_NUMBER = 1e15;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_RE = /^-?\d{1,20}(?:\.\d{1,30})?$/;
const FRACTION_DIGITS = 20;
const NS_PER_US = 1000n;
const US_PER_MS = 1000n;
// Fields that hold the account's own figures wherever they are: the history is about sleeves.
const ACCOUNT_KEY_RE = new RegExp('^(account|(last_?|old_?)?equity|cash|settled_?cash(_?usd)?|hwm|portfolio_?value'
  + '|pending_?transfer_?out|(short|long)_?market_?value|\\w*buying_?power)$', 'i');

// What every run says. The journals keep it; here it would bury the rest.
const ROUTINE = new Set(['account_config', 'account_lock_reacquired', 'account_snapshot', 'attribution', 'candidate_skipped',
  'candidates', 'clock_offset', 'context', 'day_event', 'day_run_end', 'day_run_skipped', 'day_run_start', 'day_session_started',
  'edgar_seeded', 'edgar_skipped', 'fred_skipped', 'gate_approved', 'llm_decision', 'monitor_end', 'monitor_skipped_outside_window',
  'monitor_start', 'notify', 'order_submitted', 'fill', 'plan_accepted', 'plan_event', 'plan_recomputed', 'plan_rejected',
  'report_scheduled_attempt', 'report_skipped_schedule', 'review_scheduled_attempt', 'review_skipped_schedule', 'review_start',
  'second_look_same_trade', 'trigger_suppressed']);
// plan_event and day_event types that a person has to know of.
const ALERT_TYPES = new Set(['stop_suppressed_open_order', 'suspected_split_or_bad_tick']);
// The first that fits.
const CATEGORIES = [
  ['halt', /^(halt|daily_halt|drawdown_halt|abort|degrade_to_dry_run|watchdog_expired|deadline_exceeded|skip_locked|buying_resumed)$/],
  ['checkin', /^(checkin_|trigger$)/],
  ['rejection', /^(gate_rejected|cancel_refused|order_skipped_recent|skipped_other_agent_sell|buy_held_no_news)$/],
  ['pnl', /^(realized_|loss_alert_)/],
  ['error', /(error|failed|unreadable|unread|malformed|invalid|no_output|not_saved|expired)/],
  ['ledger', /^(ledger_|fill_|fills_|adjustment_|possible_double_count)/],
  ['alert', /(^alert_|unprotected|exits_|unknown|missing|dispute|at_risk|conflict|not_sent|withheld|stop_suppressed)/],
  ['order', /^(order_|dry_run_not_submitted|exit_|sell|buys_|reprice_|position_)/],
  ['plan', /^(plan_|no_plan)/],
  ['run', /^(review_|report|day_session_|day_run_|limits_)/],
];

/**
 * @description SHA-256 of some text or bytes.
 * @param {string|Buffer} data Data.
 * @returns {string} hex
 */
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/**
 * @description True for an object that is no list.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * @description A copy of a value without the account's figures, in which every string (keys, too) can be stored.
 * @param {*} value JSON value.
 * @param {number} [depth] How deep it is.
 * @returns {*} copy
 */
function prepare(value, depth = 0) {
  if(typeof value === 'string') {
    return storable(value);
  }
  if(!value || typeof value !== 'object') {
    return value;
  }
  if(depth > MAX_DEPTH) {
    return '[TRUNCATED]';
  }
  if(Array.isArray(value)) {
    return value.map(v => prepare(v, depth + 1));
  }
  const entries = Object.entries(value).filter(([k]) => !ACCOUNT_KEY_RE.test(k));
  return Object.fromEntries(entries.map(([k, v]) => [storable(k), prepare(v, depth + 1)]));
}

/**
 * @description A value as it may be stored: prepared, redacted as the journal does (values, and by the names of the keys), and
 *   without what looks like a secret, or an amount of the account's, in a value or a key (redact.js).
 * @param {*} value JSON value.
 * @returns {*} copy
 */
const clean = value => maskAll(redact(prepare(value)));

/**
 * @description A value as text: redacted, then cut.
 * @param {*} v Value.
 * @param {number} max Longest.
 * @param {Function} clip hideClip or maskClip.
 * @returns {string|null} text; null for nothing
 */
function textOf(v, max, clip) {
  if(v === null || v === undefined || v === '') {
    return null;
  }
  return clip(typeof v === 'object' ? JSON.stringify(clean(v)) : String(v), max);
}

/**
 * @description Text, without secrets and amounts of the account's.
 * @param {*} v Value.
 * @returns {string|null} text
 */
const text = v => textOf(v, MAX_TEXT, maskClip);

/**
 * @description A word or a date that somebody wrote: as text, shorter.
 * @param {*} v Value.
 * @returns {string|null} text
 */
const word = v => textOf(v, MAX_ID, maskClip);

/**
 * @description An id or a symbol: without secrets, but nothing in it is an amount.
 * @param {*} v Value.
 * @returns {string|null} text
 */
const name = v => textOf(v, MAX_ID, hideClip);

/**
 * @description A number from JSON as a plain decimal, from its shortest notation.
 * @param {number} v Number.
 * @returns {string|null} decimal; null when it is none, or beyond any amount
 */
function plain(v) {
  if(!Number.isFinite(v) || Math.abs(v) >= MAX_NUMBER) {
    return null;
  }
  const s = String(v);
  return s.includes('e') ? decimal.format(decimal.parse(v.toFixed(FRACTION_DIGITS))) : s;
}

/**
 * @description An amount.
 * @param {*} v Number, or a plain decimal as text.
 * @returns {string|null} decimal; null when it is none
 */
function amount(v) {
  if(typeof v === 'number') {
    return plain(v);
  }
  return typeof v === 'string' && AMOUNT_RE.test(v) ? v : null;
}

/**
 * @description A time in UTC, to the microsecond.
 * @param {*} v RFC 3339 time.
 * @returns {string|null} time; null when it is none
 */
function time(v) {
  let us;
  try {
    us = parseTime(v) / NS_PER_US;
  } catch(err) {
    return null;
  }
  if(us < 0n) {
    return null;
  }
  const at = new Date(Number(us / US_PER_MS));
  const iso = at.toISOString();
  return iso.length === 24 ? `${iso.slice(0, 23)}${String(us % US_PER_MS).padStart(3, '0')}Z` : null;
}

/**
 * @description JSON of something that is clean already, at most 20 kB of it.
 * @param {*} value Value.
 * @returns {string} JSON; when it is too long, of {isClipped, bytes, head (the start of its JSON)}
 */
function clipJson(value) {
  const full = JSON.stringify(value);
  const bytes = Buffer.byteLength(full);
  if(bytes <= MAX_PAYLOAD_BYTES) {
    return full;
  }
  const of = n => JSON.stringify({isClipped: true, bytes, head: full.slice(0, n).toWellFormed()});
  let [low, high] = [0, MAX_PAYLOAD_BYTES];
  while(low < high) {
    const middle = Math.ceil((low + high) / 2);
    [low, high] = Buffer.byteLength(of(middle)) <= MAX_PAYLOAD_BYTES ? [middle, high] : [low, middle - 1];
  }
  return of(low);
}

/**
 * @description A value as a JSON column.
 * @param {*} value Value.
 * @returns {string} JSON
 */
const json = value => clipJson(clean(value === undefined ? null : value));

/**
 * @description A list as a JSON column; [] when it is none.
 * @param {*} value Value.
 * @returns {string} JSON
 */
const list = value => json(Array.isArray(value)
  ? value.map(v => (typeof v === 'string' ? maskClip(v, MAX_LIST_ITEM) : v)) : []);

/**
 * @description What an event is about, broadly.
 * @param {string} event Event.
 * @returns {string} category
 */
function categoryOf(event) {
  const found = CATEGORIES.find(([, re]) => re.test(event));
  return found ? found[0] : 'other';
}

/**
 * @description Where a row comes from.
 * @param {{agent: string, file: string, generation: number}} src File.
 * @param {{offset: number, hash: string}} line Line.
 * @returns {Object} {id, agent, file, line_offset, line_hash, generation}
 */
const origin = ({agent, file, generation}, {offset, hash}) => (
  {id: `${agent}:${file}:${offset}`, agent, file, line_offset: offset, line_hash: hash, generation});

/**
 * @description An event for what could not be read in a file.
 * @param {Object} src File.
 * @param {Object} line {offset, hash, length}. The text is not kept: nobody can tell what is in it.
 * @param {string} why What is wrong.
 * @returns {Object} {table, row}
 */
const malformed = (src, line, why) => ({
  table: 'events',
  row: {
    ...origin(src, line),
    ts: null,
    event: 'sync_malformed_line',
    category: 'error',
    symbol: null,
    cycle_id: null,
    is_dry: false,
    payload: JSON.stringify({why, length: line.length}),
  },
});

/**
 * @description Parses a line.
 * @param {string} line Line.
 * @returns {Object|null} object, or null when it is none
 */
function parseObject(line) {
  try {
    const v = JSON.parse(line);
    return isObject(v) ? v : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description Order kind from a client order id, as the ledger takes it.
 * @param {*} clientOrderId Client order id.
 * @returns {string|null} kind
 */
function kindOf(clientOrderId) {
  const m = agentOfClientOrderId(clientOrderId) ? /^[a-z]+-.+-([a-z_]+)-\d+$/.exec(clientOrderId) : null;
  return m ? m[1] : null;
}

/**
 * @description What the order plan says of an order.
 * @param {*} r Its record.
 * @returns {Object} columns of orders; null where it says nothing
 */
function planColumns(r) {
  const of = isObject(r) ? r : {};
  return {
    plan_entry_id: name(of.planEntryId),
    kind: word(of.kind),
    exit_reason: EXIT_REASONS.includes(of.exitReason) ? of.exitReason : null,
    horizon: word(of.horizon),
    stop_price: amount(of.stop),
    target_price: amount(of.target),
  };
}

/**
 * @description An order, as a journal line or the ledger tells of it.
 * @param {string} agent Whose file it is in.
 * @param {Object} o {orderId, clientOrderId, symbol, side}.
 * @param {Object} more Other columns.
 * @returns {Object} {table, row}
 */
const orderRow = (agent, o, more) => ({
  table: 'orders',
  row: {
    order_id: name(o.orderId),
    // Either agent may cancel an order of the other's.
    agent: agentOfClientOrderId(o.clientOrderId) || agent,
    client_order_id: name(o.clientOrderId),
    symbol: name(o.symbol),
    side: o.side === 'buy' || o.side === 'sell' ? o.side : null,
    ...more,
  },
});

/**
 * @description What a journal line says of an order.
 * @param {Object} src File.
 * @param {Object} r Record.
 * @param {Object} orderPlan Order plan, by client order id.
 * @returns {Object|null} {table, row}
 */
function orderOf(src, r, orderPlan) {
  if(!['order_submitted', 'fill', 'order_cancelled', 'order_cancel_failed'].includes(r.event) || !name(r.orderId)) {
    return null;
  }
  const at = time(r.ts);
  const status = word(r.status);
  const record = typeof r.clientOrderId === 'string' && Object.hasOwn(orderPlan, r.clientOrderId) ? orderPlan[r.clientOrderId] : null;
  const planned = planColumns(record);
  return orderRow(src.agent, r, {
    ...planned,
    kind: planned.kind || kindOf(r.clientOrderId),
    ...r.event === 'order_submitted'
      ? {qty: amount(r.qty), limit_price: amount(r.limitPrice), order_type: word(r.type), submitted_at: at} : {},
    status,
    status_at: status ? at : null,
    filled_qty: amount(r.filledQty),
    filled_avg_price: amount(r.filledAvgPrice),
  });
}

/**
 * @description A call of Claude.
 * @param {Object} src File.
 * @param {Object} line Line.
 * @param {Object} r Record.
 * @param {Object} cycle What its run said before.
 * @returns {Object} {table, row}
 */
function reviewOf(src, line, r, cycle) {
  const meta = isObject(r.meta) ? r.meta : {};
  const kind = r.kind === undefined ? 'review' : word(r.kind) || 'unknown';
  const reviewId = kind === 'review' ? r.cycleId : r.reviewId;
  return {
    table: 'reviews',
    row: {
      ...origin(src, line),
      ts: time(r.ts),
      kind,
      review_id: name(reviewId),
      cycle_id: name(r.cycleId),
      session: word(r.session),
      engine: word(r.engine),
      model: word(meta.model),
      cost_usd: amount(meta.costUsd),
      candidates: cycle.candidates,
      offered: cycle.offered,
      error: text(r.error),
      skipped: text(r.skipped),
      is_dry: cycle.isDry,
      payload: json(r),
    },
  };
}

/**
 * @description What Claude proposed, as it was accepted.
 * @param {Object} e Plan entry.
 * @returns {Object} columns
 */
function entryColumns(e) {
  const entry = isObject(e.entry) ? e.entry : {};
  const exit = isObject(e.exitPlan) ? e.exitPlan : {};
  const m = typeof e.id === 'string' ? /^(.+)-\d+$/.exec(e.id) : null;
  return {
    review_id: m ? name(m[1]) : null,
    entry_id: name(e.id),
    symbol: name(e.symbol),
    action: word(e.action),
    target_usd: amount(e.targetUsd),
    limit_price_max: amount(entry.limitPriceMax),
    valid_until: word(entry.validUntil),
    stop_price: amount(exit.stopPrice),
    target_price: amount(exit.targetPrice),
    review_by: word(exit.reviewBy),
    horizon: word(e.horizon),
    confidence: amount(e.confidence),
    thesis: text(e.thesis),
    sources: list(e.sources),
    is_accepted: true,
    reasons: '[]',
  };
}

/**
 * @description What Claude proposed, as it was rejected: its own words.
 * @param {Object} r Record.
 * @returns {Object} columns
 */
function rejectedColumns(r) {
  const a = isObject(r.action) ? r.action : {};
  const entry = isObject(a.entry) ? a.entry : {};
  const exit = isObject(a.exit_plan) ? a.exit_plan : {};
  return {
    review_id: null,
    entry_id: null,
    symbol: name(a.symbol),
    action: word(a.action),
    target_usd: amount(a.target_usd),
    limit_price_max: amount(entry.limit_price_max),
    valid_until: word(entry.valid_until),
    stop_price: amount(exit.stop_price),
    target_price: amount(exit.target_price),
    review_by: word(exit.review_by),
    horizon: word(a.horizon),
    confidence: amount(a.confidence),
    thesis: text(a.thesis),
    sources: list(a.sources),
    is_accepted: false,
    reasons: list(r.reasons),
  };
}

/**
 * @description A recommendation.
 * @param {Object} src File.
 * @param {Object} line Line.
 * @param {Object} r Record.
 * @param {Object} cycle What its run said before.
 * @returns {Object} {table, row}
 */
function recommendationOf(src, line, r, cycle) {
  const entry = isObject(r.entry) ? r.entry : {};
  const columns = r.event === 'plan_accepted' ? entryColumns(entry) : rejectedColumns(r);
  return {
    table: 'recommendations',
    row: {
      ...origin(src, line),
      ts: time(r.ts),
      review: cycle.review,
      cycle_id: name(r.cycleId),
      origin: word(r.origin || entry.origin),
      ...columns,
      review_id: columns.review_id || cycle.reviewId,
      is_dry: cycle.isDry,
      payload: json(r),
    },
  };
}

/**
 * @description An event.
 * @param {Object} src File.
 * @param {Object} line Line.
 * @param {Object} r Record.
 * @param {boolean} isDry Whether its run was a dry one.
 * @returns {Object|null} {table, row}; null when it is one of those every run says
 */
function eventOf(src, line, r, isDry) {
  const isAlert = (r.event === 'plan_event' || r.event === 'day_event') && ALERT_TYPES.has(r.type);
  if(ROUTINE.has(r.event) && !isAlert) {
    return null;
  }
  return {
    table: 'events',
    row: {
      ...origin(src, line),
      ts: time(r.ts),
      event: word(r.event),
      category: isAlert ? 'alert' : categoryOf(r.event),
      symbol: name(r.symbol),
      cycle_id: name(r.cycleId),
      is_dry: isDry,
      payload: json(r),
    },
  };
}

// What is known of a run that has said nothing yet.
const NEW_CYCLE = Object.freeze({isDry: false, candidates: null, offered: null, review: null, reviewId: null});

/**
 * @description Notes what a line says about its run, for the lines after it.
 * @param {Object} cycle The run, changed here.
 * @param {Object} r Record.
 */
function noteCycle(cycle, r) {
  if(r.event === 'review_start' || r.event === 'monitor_start') {
    cycle.isDry = r.mode === 'dry-run';
  } else if(r.event === 'candidates' && Number.isSafeInteger(r.count)) {
    cycle.candidates = r.count;
  } else if(r.event === 'context' && Array.isArray(r.candidates)) {
    cycle.candidates = r.candidates.length;
    cycle.offered = list(r.candidates);
  }
}

/**
 * @description The rows of a journal. All of its lines are read, for what they say about each other, but only those
 *   from an offset on make rows.
 * @param {Object} src {agent, file, generation}.
 * @param {Object[]} lines Lines {offset, text, hash, length}.
 * @param {{from: number, orderPlan: Object, earlier?: Map}} o From which offset, the order plan, and the runs of the journal
 *   before this one (its cycles): a run may go on after midnight.
 * @returns {{ops: Object[], malformed: number, cycles: Map}} rows and changes, in order; what is known of each run in it
 */
function journalOps(src, lines, {from, orderPlan, earlier = new Map()}) {
  const ops = [];
  let bad = 0;
  const cycles = new Map();
  for(const line of lines) {
    const r = parseObject(line.text);
    const isNew = line.offset >= from;
    if(!r || typeof r.event !== 'string' || r.event === '') {
      if(isNew) {
        bad += 1;
        ops.push(malformed(src, line, 'not a journal record'));
      }
    } else {
      const cycleId = typeof r.cycleId === 'string' ? r.cycleId : '';
      if(!cycles.has(cycleId)) {
        cycles.set(cycleId, {...NEW_CYCLE, ...earlier.get(cycleId)});
      }
      const cycle = cycles.get(cycleId);
      noteCycle(cycle, r);
      const made = [];
      if(r.event === 'llm_decision') {
        const review = reviewOf(src, line, r, cycle);
        Object.assign(cycle, {review: review.row.id, reviewId: review.row.review_id});
        made.push(review);
      } else if(r.event === 'plan_accepted' || r.event === 'plan_rejected') {
        made.push(recommendationOf(src, line, r, cycle));
      } else if(r.event === 'plan_saved' && name(r.reviewId)) {
        // A day session has its review's id only once its plan is saved.
        const params = [src.agent, name(r.cycleId), name(r.reviewId)];
        made.push({change: 'reviewIdOfReviews', params}, {change: 'reviewIdOfRecommendations', params});
      }
      made.push(orderOf(src, r, orderPlan), eventOf(src, line, r, cycle.isDry));
      if(isNew) {
        ops.push(...made.filter(Boolean));
      }
    }
  }
  return {ops, malformed: bad, cycles};
}

/**
 * @description The rows of a file of the owner's decisions (ledger-drops.jsonl): events.
 * @param {Object} src File.
 * @param {Object[]} lines Lines.
 * @param {{from: number}} o From which offset.
 * @returns {{ops: Object[], malformed: number}} rows
 */
function decisionOps(src, lines, {from}) {
  const ops = lines.filter(l => l.offset >= from).map((line) => {
    const r = parseObject(line.text);
    return r && typeof r.type === 'string' ? {
      table: 'events',
      row: {
        ...origin(src, line),
        ts: time(r.at),
        event: word(`ledger_${r.type}`),
        category: 'ledger',
        symbol: name(r.symbol),
        cycle_id: null,
        is_dry: false,
        payload: json(r),
      },
    } : malformed(src, line, 'not a decision');
  });
  return {ops, malformed: ops.filter(o => o.row.event === 'sync_malformed_line').length};
}

/**
 * @description A ledger line of an agent.
 * @param {string} agent Agent id.
 * @param {string} line Line.
 * @returns {Object|null} the line (lots.js); null when it is none of this agent's
 */
function ledgerLine(agent, line) {
  try {
    const l = validateLine(JSON.parse(line));
    return l.agent === agent && time(l.time) ? l : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description A fill or an adjustment, and its order.
 * @param {Object} l Ledger line.
 * @returns {Object[]} rows
 */
function fillRows(l) {
  const isFill = l.type === 'fill';
  const row = {
    agent: l.agent,
    fill_id: name(isFill ? l.fillId : l.id),
    line_type: l.type,
    order_id: name(l.orderId),
    client_order_id: name(l.clientOrderId),
    symbol: name(l.symbol),
    side: l.side,
    qty: l.qty,
    price: l.price,
    filled_at: time(l.time),
    plan_entry_id: name(l.planEntryId),
    kind: name(l.kind),
    exit_reason: l.exitReason || null,
    reason: text(l.reason),
    payload: json(l),
  };
  // An adjustment only says which order it settles: it is not that order.
  const order = orderRow(l.agent, l, {plan_entry_id: row.plan_entry_id, kind: row.kind, exit_reason: row.exit_reason});
  return [{table: 'fills', row}, ...isFill ? [order] : []];
}

/**
 * @description The lots of a ledger: what its sales closed, first in, first out.
 * @param {string} agent Agent id.
 * @param {Object[]} lines Valid ledger lines.
 * @returns {Object[]} rows
 */
function lotRows(agent, lines) {
  const {trades} = tradesOf(lines);
  const keyOf = r => JSON.stringify([r.buyFillId, r.sellFillId]);
  const tradeOf = new Map(trades.flatMap(t => t.sales.map(s => [keyOf(s), t])));
  const adjusting = new Set(lines.filter(l => l.type === 'adjustment').map(l => l.id));
  return matchLots(lines).closed.map((r) => {
    const units = parseQty(r.qty);
    const [cost, proceeds] = [valueOf(units, r.buyPrice), valueOf(units, r.sellPrice)];
    const trade = tradeOf.get(keyOf(r));
    return {
      table: 'lots',
      row: {
        agent,
        buy_fill_id: name(r.buyFillId),
        sell_fill_id: name(r.sellFillId),
        symbol: name(r.symbol),
        qty: r.qty,
        buy_price: r.buyPrice,
        sell_price: r.sellPrice,
        cost_usd: cost,
        proceeds_usd: proceeds,
        pnl_usd: decimal.subtract(proceeds, cost),
        opened_at: time(r.openedAt),
        closed_at: time(r.closedAt),
        held_ms: r.heldMs,
        buy_order_id: name(r.buyOrderId),
        sell_order_id: name(r.sellOrderId),
        plan_entry_id: name(r.planEntryId),
        kind: name(r.kind),
        exit_reason: r.exitReason || null,
        is_adjustment: adjusting.has(r.buyFillId) || adjusting.has(r.sellFillId),
        trade_id: trade ? name(`${agent}:${trade.symbol}:${time(trade.firstBuyAt)}`) : null,
        trade_opened_at: trade ? time(trade.firstBuyAt) : null,
        trade_closed_at: trade && trade.closedAt ? time(trade.closedAt) : null,
        trade_is_adjusted: !!trade && trade.isAdjusted,
      },
    };
  });
}

/**
 * @description The rows of a ledger.
 * @param {Object} src File.
 * @param {Object[]} lines All of its lines.
 * @param {{from: number}} o From which offset fills are written.
 * @returns {{ops: Object[], malformed: number, lots: (Object[]|null), fillIds: Set<string>}} lots: all of them (null
 *   while a line of the ledger cannot be read: what they would say cannot be proven); fillIds: the ids of all its lines
 */
function ledgerOps(src, lines, {from}) {
  const read = lines.map(line => ({line, l: ledgerLine(src.agent, line.text)}));
  const valid = read.map(r => r.l).filter(Boolean);
  const isNew = r => r.line.offset >= from;
  // The first line of an id counts, as in the lots.
  const firsts = new Map();
  valid.forEach((l) => {
    const key = `${l.type} ${l.type === 'fill' ? l.fillId : l.id}`;
    if(!firsts.has(key)) {
      firsts.set(key, l);
    }
  });
  const counted = new Set(firsts.values());
  const ops = read.filter(isNew).flatMap(({line, l}) => {
    if(!l) {
      return [malformed(src, line, 'not a ledger line of this agent')];
    }
    return counted.has(l) ? fillRows(l) : [];
  });
  const bad = read.filter(r => !r.l);
  return {
    ops,
    malformed: bad.filter(isNew).length,
    lots: bad.length ? null : lotRows(src.agent, valid),
    fillIds: new Set(orderedLines(valid).map(l => name(l.type === 'fill' ? l.fillId : l.id))),
  };
}

/**
 * @description A file that is one JSON object.
 * @param {Object} src File.
 * @param {string} content Its text.
 * @param {Function} make Called with the object: its rows, or null when it is not what it should be.
 * @returns {{ops: Object[], malformed: number}} rows
 */
function wholeOps(src, content, make) {
  const v = parseObject(content);
  const ops = v && make(v);
  const line = {offset: 0, hash: sha256(content), length: content.length};
  return ops ? {ops, malformed: 0} : {ops: [malformed(src, line, 'not what this file should hold')], malformed: 1};
}

/**
 * @description The sleeve's start (cost-basis.json).
 * @param {Object} src File.
 * @param {string} content Text.
 * @returns {{ops: Object[], malformed: number}} changes
 */
const sleeveOps = (src, content) => wholeOps(src, content, ({sleeve = null}) => {
  if(sleeve !== null && !isObject(sleeve)) {
    return null;
  }
  const {startDate, startingCapitalUsd} = sleeve || {};
  return sleeve ? [{change: 'sleeveStart', params: [src.agent, name(startDate), amount(startingCapitalUsd)]}] : [];
});

/**
 * @description The day agent's rehearsals of a day.
 * @param {Object} src File.
 * @param {string} content Text.
 * @returns {{ops: Object[], malformed: number}} rows
 */
const rehearsalOps = (src, content) => wholeOps(src, content, (v) => {
  const isDate = typeof v.date === 'string' && DATE_RE.test(v.date) && !Number.isNaN(Date.parse(`${v.date}T12:00:00Z`));
  if(!isDate || amount(v.costUsd) === null) {
    return null;
  }
  return [{
    table: 'reviews',
    row: {
      ...origin(src, {offset: 0, hash: sha256(v.date)}),
      id: `${src.agent}:${src.file}:${v.date}`,
      ts: time(etMidnight(new Date(`${v.date}T12:00:00Z`)).toISOString()),
      kind: 'rehearsal',
      cost_usd: amount(v.costUsd),
      is_dry: false,
      payload: json(v),
    },
  }];
});

/**
 * @description What the order plan says of orders.
 * @param {Object} src File.
 * @param {string} content Text.
 * @returns {{ops: Object[], malformed: number}} changes
 */
const orderPlanOps = (src, content) => wholeOps(src, content, (v) => {
  const records = Object.entries(v).filter(([, r]) => isObject(r));
  return records.map(([id, r]) => {
    const c = planColumns(r);
    const told = [c.plan_entry_id, c.kind, c.exit_reason, c.horizon, c.stop_price, c.target_price];
    return {change: 'orderPlan', params: [src.agent, name(id), ...told]};
  });
});

/**
 * @description A daily report. A figure that it does not have is null.
 * @param {Object} src File.
 * @param {string} content Text.
 * @param {string} day The date it is named for.
 * @returns {{ops: Object[], malformed: number}} rows
 */
const reportOps = (src, content, day) => wholeOps(src, content, (v) => {
  if(v.day !== day) {
    return null;
  }
  const perf = isObject(v.perf) ? v.perf : {};
  return [{
    table: 'sleeve_daily',
    row: {
      agent: src.agent,
      day,
      sleeve_equity_usd: amount(v.sleeveEquityUsd),
      sleeve_cash_usd: amount(v.sleeveCashUsd),
      realized_usd: amount(v.realizedUsd),
      unrealized_usd: amount(v.unrealizedUsd),
      day_pnl_usd: amount(v.dayPnlUsd === undefined ? perf.dayPnl : v.dayPnlUsd),
      spy_day_return: amount(perf.spyDayRet),
      spy_return_since_start: amount(perf.spySinceBaselineRet),
      claude_usd: amount(isObject(v.claude) ? v.claude.todayUsd : null),
      payload: json(v),
    },
  }];
});

/**
 * @description A plan: its market view, and what has become of its entries.
 * @param {Object} src File.
 * @param {string} content Text.
 * @returns {{ops: Object[], malformed: number, reviewId: (string|null), marketView: (string|null), entries: Object[]}}
 *   entries: {id, status, row (for an entry that the journal says nothing of)}
 */
function planOps(src, content) {
  const v = parseObject(content);
  if(!v || !Array.isArray(v.entries)) {
    return {...wholeOps(src, content, () => null), reviewId: null, marketView: null, entries: []};
  }
  const entries = v.entries.filter(e => isObject(e) && name(e.id)).map(e => ({
    id: name(e.id),
    status: word(e.status),
    row: {
      ...origin(src, {offset: 0, hash: sha256(JSON.stringify(clean(e)))}),
      id: `${src.agent}:${src.file}:${name(e.id)}`,
      ts: time(e.createdAt) || time(v.createdAt),
      origin: word(e.origin),
      ...entryColumns(e),
      is_dry: false,
      payload: json(e),
    },
  }));
  return {ops: [], malformed: 0, reviewId: name(v.reviewId), marketView: text(v.marketView), entries};
}

module.exports = {
  MAX_PAYLOAD_BYTES,
  decisionOps,
  journalOps,
  ledgerOps,
  orderPlanOps,
  parseObject,
  planOps,
  rehearsalOps,
  reportOps,
  sha256,
  sleeveOps,
};
