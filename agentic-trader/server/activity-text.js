/*
 * Journal events -> plain-English Activity items ({kind, title, body}). Pure: no I/O.
 *
 * Every event name the trader writes is either in EVENT_TEXT (shown; a mapper may still return null for a record that
 * another item already covers) or in FILTERED_EVENTS (never shown, with the reason; also listed in server/API.md).
 * Anything else is shown as an `info` item titled with the raw event name, so a new event is never dropped silently.
 * test/server-state.test.js greps the producers and fails when a new event name is in neither table.
 *
 * A record of the day trader's journal (ctx.agent 'day') is looked up in DAY_FILTERED_EVENTS and DAY_EVENT_TEXT first (its own
 * events, and those whose words differ for it), then as swing's. The same test fails when a day agent's event would end up
 * filtered for being "the day agent's own", or when a day_event type has no words.
 */

const {num} = require('../src/sleeve');
const {agentOfClientOrderId} = require('../src/agents');

const KINDS = Object.freeze(['order', 'alert', 'checkin', 'rejected', 'info']);
const MINUS = '−';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * @description "$1,234.56" for a finite number (absolute value), "$?" otherwise.
 * @param {*} v
 * @returns {string}
 */
function usd(v) {
  const n = num(v);
  if(!Number.isFinite(n)) {
    return '$?';
  }
  return `$${Math.abs(n).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
}

/**
 * @description "+$1.00" / "−$1.00".
 * @param {*} v
 * @returns {string}
 */
function signedUsd(v) {
  const n = num(v);
  if(!Number.isFinite(n)) {
    return '$?';
  }
  return `${n < 0 ? MINUS : '+'}${usd(n)}`;
}

/**
 * @description "+1.2%" / "−7.0%" from a value already in percent.
 * @param {*} v
 * @returns {string}
 */
function signedPct(v) {
  const n = num(v);
  if(!Number.isFinite(n)) {
    return '?%';
  }
  return `${n < 0 ? MINUS : '+'}${Math.abs(n).toFixed(1)}%`;
}

/**
 * @description Share quantity with up to 4 decimals, trailing zeros trimmed.
 * @param {*} v
 * @returns {string}
 */
function shares(v) {
  const n = num(v);
  return Number.isFinite(n) ? String(Number(n.toFixed(4))) : '?';
}

/**
 * @description "Jan 2" for YYYY-MM-DD; the input itself otherwise.
 * @param {*} day
 * @returns {string}
 */
function shortDate(day) {
  const m = typeof day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : String(day || '?');
}

/**
 * @description A string field, or a fallback.
 * @param {*} v
 * @param {string} [fallback]
 * @returns {string}
 */
function text(v, fallback = '') {
  if(typeof v === 'string' && v) {
    return v;
  }
  if(typeof v === 'number' && Number.isFinite(v)) {
    return String(v);
  }
  return fallback;
}

/**
 * @description Upper-cases the first letter.
 * @param {string} s
 * @returns {string}
 */
const sentence = s => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * @description The record's symbol, or "unknown symbol".
 * @param {Object} r
 * @returns {string}
 */
const sym = r => text(r && r.symbol, 'unknown symbol');

/**
 * @description Whether a record's symbol is one of swing's (ctx.isOurs; everything is without it). Other symbols in swing's
 *   journal are the day agent's or the owner's and are not named.
 * @param {Object} r Journal record.
 * @param {Object} ctx {isOurs}.
 * @returns {boolean} whether it has one, and it is
 */
const isOurSymbol = (r, ctx) => typeof r.symbol === 'string' && r.symbol !== '' && (!ctx || !ctx.isOurs || ctx.isOurs(r.symbol));

/**
 * @description Whether a record is about a symbol that is not swing's.
 * @param {Object} r Journal record.
 * @param {Object} ctx {isOurs}.
 * @returns {boolean} whether it has a symbol, and it is not
 */
const isForeign = (r, ctx) => !!r.symbol && !isOurSymbol(r, ctx);

// What the account check found (account-check.js), without anybody else's share counts.
const DISPUTES = Object.freeze({
  short: 'Alpaca holds fewer shares than the agents own',
  extra: 'Alpaca holds more shares than the agents own',
});

/**
 * @description Joins a list of reason strings into one sentence-cased line.
 * @param {*} reasons
 * @returns {string}
 */
function reasonsText(reasons) {
  const list = Array.isArray(reasons) ? reasons.map(x => text(x)).filter(Boolean) : [];
  return list.length ? sentence(list.join('; ')) : 'No reason recorded';
}

/**
 * @description Order kind from a client order id (`swg-` or `day-`, then `<cycle>-<kind>-<n>`).
 * @param {*} clientOrderId
 * @returns {string} kind, or ''
 */
function orderKind(clientOrderId) {
  const m = agentOfClientOrderId(clientOrderId) ? /^[a-z]+-.*-([a-z_]+)-\d+$/.exec(clientOrderId) : null;
  return m ? m[1] : '';
}

/**
 * @description "error" or "reason" text of a record.
 * @param {Object} r
 * @param {string} fallback
 * @returns {string}
 */
const detail = (r, fallback) => sentence(text(r.error, text(r.reason, fallback)));

/**
 * @description One-line description of a plan entry accepted by a check-in.
 * @param {Object} e
 * @returns {string}
 */
function entryText(e) {
  const parts = [`${text(e && e.action, 'update').toUpperCase()} ${sym(e)}`];
  const ep = e && e.exitPlan;
  if(ep && typeof ep === 'object') {
    parts.push(`stop ${usd(ep.stopPrice)}`, `target ${usd(ep.targetPrice)}`);
  }
  if(e && Number.isFinite(num(e.targetUsd))) {
    parts.push(`to ${usd(e.targetUsd)}`);
  }
  return parts.join(' · ');
}

/**
 * @description Words for one monitor trigger.
 * @param {Object} t trigger record
 * @returns {string}
 */
function triggerText(t) {
  const d = (t && t.detail) || {};
  switch(t && t.type) {
    case 'new_filing': {
      const filings = Array.isArray(d.filings) ? d.filings : [];
      const forms = [...new Set(filings.map(f => text(f && f.form)).filter(Boolean))];
      return forms.length ? `new ${forms.join('/')}` : 'new filing';
    }
    case 'drop_from_entry':
      return Number.isFinite(num(d.changePct)) ? `down ${Math.abs(num(d.changePct)).toFixed(1)}% from entry` : 'drop from entry';
    case 'drop_on_day':
      return Number.isFinite(num(d.changePct)) ? `down ${Math.abs(num(d.changePct)).toFixed(1)}% today` : 'drop today';
    case 'review_due':
      return 'review date reached';
    case 'entry_reached_with_news':
      return 'entry price reached with fresh news';
    case 'suspected_split_or_bad_tick':
      return 'suspected split or bad tick';
    default:
      return text(t && t.type, 'trigger').replace(/_/g, ' ');
  }
}

/**
 * @description The check-in item built from a check-in llm_decision and its run's trigger and plan records.
 * @param {Object} r llm_decision record (kind check_in)
 * @param {Object} ctx {cycleRecords}
 * @returns {Object} item fields
 */
function checkInItem(r, ctx) {
  const cycle = Array.isArray(ctx.cycleRecords) ? ctx.cycleRecords : [];
  const triggers = cycle.filter(x => x.event === 'trigger' && String(x.ts) <= String(r.ts));
  const accepted = cycle.filter(x => x.event === 'plan_accepted' && x.origin === 'checkin' && x.entry
    && String(x.ts) >= String(r.ts));
  const rejected = cycle.filter(x => x.event === 'plan_rejected' && x.origin === 'checkin' && String(x.ts) >= String(r.ts));
  const symbols = [...new Set([
    ...triggers.flatMap(t => (Array.isArray(t.symbols) ? t.symbols : [])),
    ...accepted.map(a => a.entry.symbol),
  ].filter(s => typeof s === 'string' && s))];
  const parts = [];
  if(triggers.length) {
    parts.push(`Trigger: ${[...new Set(triggers.map(triggerText))].join('; ')}.`);
  }
  if(r.error && !accepted.length) {
    parts.push(`No usable output (${text(r.error, 'unknown error')}).`);
  }
  if(accepted.length) {
    parts.push(`${accepted.map(a => entryText(a.entry)).join('; ')}.`);
  }
  if(rejected.length) {
    parts.push(`${rejected.length} rejected.`);
  }
  const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
  const searches = num(meta.webSearchRequests);
  const cost = [];
  if(Number.isFinite(searches) && searches > 0) {
    cost.push(`${searches} search${searches === 1 ? '' : 'es'}`);
  }
  if(Number.isFinite(num(meta.costUsd))) {
    cost.push(usd(meta.costUsd));
  }
  if(cost.length) {
    parts.push(cost.join(' · '));
  }
  return {
    kind: 'checkin',
    title: symbols.length ? `Check-in · ${symbols.join(', ')}` : 'Check-in',
    body: parts.join(' ') || 'Claude check-in ran',
  };
}

/*
 * Executor plan_event types -> item. Each takes (symbol, detail).
 */
const PLAN_EVENT_TEXT = Object.freeze({
  zero_qty_skipped: s => ({kind: 'info', title: `${s} order skipped`, body: 'The quantity rounded to zero'}),
  no_quote: s => ({kind: 'info', title: `${s}: no price`, body: 'No recent quote, so nothing was done for it'}),
  suspected_split_or_bad_tick: (s, d) => ({
    kind: 'alert',
    title: `${s}: price looks wrong`,
    body: `Price ${usd(d.ref)} is far below the previous close ${usd(d.prevClose)} (split or bad tick?). `
      + 'Auto-sell suppressed',
  }),
  buy_skipped_sell_pending: s => ({kind: 'info', title: `${s} buy skipped`, body: 'A sell for this symbol is pending'}),
  entry_expired: (s, d) => ({
    kind: 'info',
    title: `${s} entry expired`,
    body: `Valid until ${shortDate(d.validUntil)} passed without a fill`,
  }),
  entry_not_reached: (s, d) => ({
    kind: 'info',
    title: `${s} entry not reached`,
    body: `Price ${usd(d.ref)} is above the ${usd(d.limitPriceMax)} limit, so it's not chasing`,
  }),
  below_min_order: (s, d) => ({
    kind: 'info',
    title: `${s} order too small`,
    body: `${usd(d.want)} is below the ${usd(d.min)} minimum order`,
  }),
  older_remainder_too_small: (s, d) => ({
    kind: 'info',
    title: `${s}: too little to sell today`,
    body: `${shares(d.qty)} sh were held since before today, worth less than Alpaca's $1 minimum`,
  }),
  stop_hit: (s, d) => ({kind: 'info', title: `${s} hit its stop`, body: `Price ${usd(d.ref)} at or below the ${usd(d.stopPrice)} stop`}),
  target_hit: (s, d) => ({
    kind: 'info',
    title: `${s} reached its target`,
    body: `Price ${usd(d.ref)} at or above the ${usd(d.targetPrice)} target`,
  }),
  stop_suppressed_open_order: s => ({
    kind: 'alert',
    title: `${s} stop not acted on`,
    body: 'An open order already exists for this symbol, so the stop sell was not placed',
  }),
  review_due: (s, d) => ({kind: 'info', title: `${s} review due`, body: `Review-by date ${shortDate(d.reviewBy)} reached`}),
});

/**
 * @description Per-day order facts: orders with a fill record, each order's limit price, and each sell order's
 *   realized P&L record (realized_loss preferred over realized_pnl).
 * @param {Object[]} records One ET date's journal records.
 * @returns {{filled: Set<string>, limits: Map<string, *>, realized: Map<string, Object>}}
 */
function tradeContext(records) {
  const out = {filled: new Set(), limits: new Map(), realized: new Map()};
  for(const r of Array.isArray(records) ? records : []) {
    const id = r && r.orderId !== undefined && r.orderId !== null ? String(r.orderId) : '';
    if(id && r.event === 'fill') {
      out.filled.add(id);
    } else if(id && r.event === 'order_submitted') {
      out.limits.set(id, r.limitPrice);
    } else if(id && (r.event === 'realized_loss' || (r.event === 'realized_pnl' && !out.realized.has(id)))) {
      out.realized.set(id, r);
    }
  }
  return out;
}

const NO_TRADES = Object.freeze({filled: new Set(), limits: new Map(), realized: new Map()});

/**
 * @description The ctx's trade facts, or empty ones.
 * @param {Object} ctx
 * @returns {Object}
 */
const tradesOf = ctx => (ctx && ctx.trades) || NO_TRADES;

/**
 * @description Loss-rebuy cooldown date for a realized loss, when it is not before the loss.
 * @param {Object} r realized record
 * @param {Object} ctx {cooldowns}
 * @returns {(string|null)}
 */
function cooldownUntil(r, ctx) {
  const cooldowns = (ctx && ctx.cooldowns) || {};
  const until = cooldowns[r.symbol];
  return typeof until === 'string' && until >= String(r.ts).slice(0, 10) ? until : null;
}

/*
 * Shown events: name -> (record, ctx) => {kind, title, body} | null.
 */
const EVENT_TEXT = Object.freeze({
  // ---- orders and fills
  fill: (r, ctx) => {
    const trades = tradesOf(ctx);
    const kind = orderKind(r.clientOrderId);
    const qty = num(r.filledQty);
    const price = num(r.filledAvgPrice);
    const id = text(r.orderId);
    const limit = id ? trades.limits.get(id) : undefined;
    const limitText = Number.isFinite(num(limit)) ? ` (limit ${usd(limit)})` : '';
    const title = `${r.side === 'sell' ? 'Sold' : 'Bought'} ${sym(r)}${kind ? ` · ${kind}` : ''}`;
    const realized = r.side === 'sell' && id ? trades.realized.get(id) : undefined;
    if(!realized) {
      return {kind: 'order', title, body: `${shares(qty)} sh at ${usd(price)}${limitText} · ${usd(qty * price)}`};
    }
    const pnl = num(realized.pnlUsd);
    const loss = pnl < 0;
    const until = loss ? cooldownUntil(realized, ctx) : null;
    return {
      kind: loss ? 'alert' : 'order',
      title: `${title} · ${pnl === 0 ? 'break-even' : signedUsd(pnl)}`,
      body: `${shares(qty)} sh at ${usd(price)}${limitText} · avg cost ${usd(realized.avgCost)}`
        + ` · ${signedPct(realized.pnlPct)}${until ? ` · no buying back until ${shortDate(until)}` : ''}`,
    };
  },
  order_submitted: (r, ctx) => {
    if(r.orderId && tradesOf(ctx).filled.has(String(r.orderId))) {
      return null; // the fill item shows this order
    }
    const kind = orderKind(r.clientOrderId);
    return {
      kind: 'order',
      title: `Order placed · ${text(r.side, 'order')} ${sym(r)}`,
      body: `${shares(r.qty)} sh, limit ${usd(r.limitPrice)}${kind ? ` · ${kind}` : ''}`,
    };
  },
  order_error: r => ({
    kind: 'alert',
    title: `Order failed · ${text(r.side, 'order')} ${sym(r)}`,
    body: `${r.kind ? `${text(r.kind)}: ` : ''}${detail(r, 'unknown error')}`,
  }),
  dry_run_not_submitted: r => ({
    kind: 'info',
    title: `Dry run · would ${text(r.side, 'trade')} ${sym(r)}`,
    body: `${shares(r.qty)} sh, limit ${usd(r.limitPrice)}${r.kind ? ` · ${text(r.kind)}` : ''}`,
  }),
  // Realized P&L is folded into the sell fill item when that fill is journaled the same day; otherwise it stands alone.
  realized_pnl: (r, ctx) => {
    const pnl = num(r.pnlUsd);
    if(pnl < 0 || (r.orderId && tradesOf(ctx).filled.has(String(r.orderId)))) {
      return null; // realized_loss, or the sell fill item, carries it
    }
    return {
      kind: 'order',
      title: pnl === 0 ? `Closed ${sym(r)} at break-even` : `Gain: ${sym(r)} ${signedUsd(pnl)} (${signedPct(r.pnlPct)})`
        + `${r.kind ? ` · ${text(r.kind)}` : ''}`,
      body: `${shares(r.qty)} sh at ${usd(r.price)} · avg cost ${usd(r.avgCost)}`,
    };
  },
  realized_loss: (r, ctx) => {
    if(r.orderId && tradesOf(ctx).filled.has(String(r.orderId))) {
      return null; // the sell fill item carries it
    }
    const until = cooldownUntil(r, ctx);
    return {
      kind: 'alert',
      title: `Loss: ${sym(r)} ${signedUsd(-Math.abs(num(r.pnlUsd)))} (${signedPct(-Math.abs(num(r.pnlPct)))})`
        + `${r.kind ? ` · ${text(r.kind)}` : ''}`,
      body: `${shares(r.qty)} sh at ${usd(r.price)} · avg cost ${usd(r.avgCost)}`
        + `${until ? ` · no buying back until ${shortDate(until)}` : ''}`,
    };
  },
  // ---- rejections
  gate_rejected: (r) => {
    const i = r.intent && typeof r.intent === 'object' ? r.intent : {};
    return {kind: 'rejected', title: `Gate rejected · ${sym(i)} ${text(i.side, 'order')}`, body: reasonsText(r.reasons)};
  },
  plan_rejected: (r) => {
    const a = r.action && typeof r.action === 'object' ? r.action : null;
    const who = a ? `${sym(a)} ${text(a.action, 'action')}` : '(unreadable action)';
    return {
      kind: 'rejected',
      title: `${r.origin === 'checkin' ? 'Check-in' : 'Plan'} rejected · ${who}`,
      body: reasonsText(r.reasons),
    };
  },
  // ---- Claude runs
  llm_decision: (r, ctx) => (r.kind === 'check_in' ? checkInItem(r, ctx || {}) : null), // reviews: see review_end
  review_end: (r) => {
    const dry = r.mode === 'dry-run' ? ' (dry run)' : '';
    if(r.halted || r.error) {
      return {
        kind: 'alert',
        title: `Weekly review ${r.halted ? 'stopped' : 'failed'}${dry}`,
        body: sentence(text(r.error, text(r.halted, 'unknown problem'))),
      };
    }
    const cost = Number.isFinite(num(r.costUsd)) ? ` · ${usd(r.costUsd)}` : '';
    return {
      kind: 'checkin',
      title: `Weekly review${dry}`,
      body: `${text(r.accepted, '0')} accepted, ${text(r.rejected, '0')} rejected${cost}`,
    };
  },
  checkin_deferred: r => ({
    kind: 'info',
    title: `Check-in deferred${Array.isArray(r.symbols) && r.symbols.length ? ` · ${r.symbols.join(', ')}` : ''}`,
    body: detail(r, 'Check-in limit reached'),
  }),
  checkin_skipped_no_key: r => ({
    kind: 'info',
    title: `Check-in skipped${Array.isArray(r.symbols) && r.symbols.length ? ` · ${r.symbols.join(', ')}` : ''}`,
    body: 'No Anthropic key in Keychain',
  }),
  checkin_no_output: r => ({kind: 'alert', title: 'Check-in returned nothing usable', body: detail(r, 'No model output')}),
  checkin_error: r => ({kind: 'alert', title: 'Check-in failed', body: `${detail(r, 'Unknown error')}. Plan exits still running`}),
  // ---- halts and run problems
  halt: r => ({kind: 'alert', title: 'Trading halted', body: detail(r, 'Halted')}),
  daily_halt: r => ({
    kind: 'alert',
    title: 'Daily loss halt',
    body: `Day P&L ${signedUsd(r.dayPnlUsd)} hit the daily loss limit; no new buys until tomorrow`,
  }),
  drawdown_halt: r => ({
    kind: 'alert',
    title: 'Drawdown halt',
    body: `Equity ${usd(r.equity)} is ${Number.isFinite(num(r.drawdownPct)) ? (num(r.drawdownPct) * 100).toFixed(1) : '?'}% `
      + `below the ${usd(r.hwm)} high; buying stopped until resume`,
  }),
  buying_resumed: r => ({
    kind: 'info',
    title: 'Buying resumed',
    body: r.haltCleared ? 'Drawdown halt cleared; high-water mark reset' : 'High-water mark reset',
  }),
  abort: r => ({kind: 'alert', title: 'Run stopped', body: `${detail(r, 'Stopped')}${r.reason && r.error ? ` (${text(r.error)})` : ''}`}),
  monitor_error: r => ({kind: 'alert', title: 'Monitor failed', body: detail(r, 'Unknown error')}),
  report_error: r => ({kind: 'alert', title: 'Daily report failed', body: detail(r, 'Unknown error')}),
  deadline_exceeded: r => ({
    kind: 'alert',
    title: 'Run hit its deadline',
    body: `${text(r.skipped, 'Some')} approved orders were not submitted`,
  }),
  degrade_to_dry_run: r => ({kind: 'alert', title: 'Review ran as a dry run', body: detail(r, 'No Anthropic key')}),
  anthropic_key_missing: () => ({
    kind: 'alert',
    title: 'Check-ins disabled',
    body: 'No Anthropic key in Keychain; plan exits still running',
  }),
  no_plan: () => ({kind: 'alert', title: 'No plan', body: 'The monitor places no orders until a weekly review saves one'}),
  position_unprotected: r => ({
    kind: 'alert',
    title: `${sym(r)} has no stop or target`,
    body: 'The plan has no exit plan for this held position',
  }),
  plan_unreadable: r => ({kind: 'alert', title: 'Plan unreadable', body: detail(r, 'state/plan.json could not be read')}),
  plan_save_failed: r => ({kind: 'alert', title: 'Plan not saved', body: detail(r, 'Unknown error')}),
  plan_merge_failed: r => ({kind: 'alert', title: 'Check-in plan merge failed', body: detail(r, 'Unknown error')}),
  plan_mark_failed: r => ({kind: 'alert', title: 'Plan update failed', body: detail(r, 'Unknown error')}),
  notify_failed: r => ({kind: 'alert', title: 'Notification failed', body: detail(r, 'Unknown error')}),
  // What it said may be about shares of the day agent's or the owner's.
  alert_given_up: () => ({kind: 'alert', title: 'An alert was not delivered', body: 'It could not be sent for too long; see the journal'}),
  reconcile_error: r => ({kind: 'alert', title: 'Fill reconcile failed', body: detail(r, 'Unknown error')}),
  // These three are older than the ledger, when swing's runs booked every fill of the account.
  cost_basis_unknown: (r, ctx) => (isForeign(r, ctx) ? null : {
    kind: 'alert',
    title: `Cost basis unknown · ${sym(r)}`,
    body: `${shares(r.qty)} sh at ${usd(r.price)} could not be matched to a cost basis`,
  }),
  sell_exceeds_book: (r, ctx) => (isForeign(r, ctx) ? null : {
    kind: 'alert',
    title: `Sell larger than the book · ${sym(r)}`,
    body: `${shares(r.excessQty)} sh more than the cost basis holds; realized P&L is now unknown`,
  }),
  fill_invalid: (r, ctx) => (isForeign(r, ctx) ? null : {
    kind: 'alert',
    title: r.symbol ? `Unusable fill · ${sym(r)}` : 'Unusable fill',
    body: r.symbol ? `Side ${text(r.side, '?')}, qty ${text(r.qty, '?')}, price ${text(r.price, '?')}`
      : 'Its symbol could not be read',
  }),
  // The fill may be the day agent's or the owner's: named only when it is of a symbol of swing's.
  fill_held_back: (r, ctx) => ({
    kind: 'alert',
    title: isOurSymbol(r, ctx) ? `Fill held back · ${sym(r)}` : 'Fill held back',
    body: `${isOurSymbol(r, ctx) ? detail(r, 'Its order could not be read') : 'Its order could not be read'}. `
      + 'Not counted until it can be',
  }),
  fill_held_back_dropped: (r, ctx) => ({
    kind: 'info',
    title: isOurSymbol(r, ctx) ? `Held-back fill dropped · ${sym(r)}` : 'Held-back fill dropped',
    body: isOurSymbol(r, ctx) ? detail(r, 'By the owner') : 'By the owner',
  }),
  ledger_adjusted: r => ({
    kind: 'info',
    title: `Ledger adjusted · ${sym(r)}`,
    body: `${sentence(text(r.side, 'change'))} of ${shares(r.qty)} sh at ${usd(r.price)} by the owner: ${text(r.reason, 'no reason')}`,
  }),
  sleeve_close_seeded: r => ({
    kind: 'info',
    title: 'Sleeve close recorded',
    body: `${usd(r.equityUsd)} from the daily report of ${shortDate(r.date)}`,
  }),
  ledger_order_released: r => ({
    kind: 'info',
    title: `Order released · ${sym(r)}`,
    body: `${detail(r, 'By the owner')}. It reserves no shares any more`,
  }),
  fill_covered_by_adjustment: r => ({
    kind: 'info',
    title: `Late fill already adjusted · ${sym(r)}`,
    body: 'An adjustment stands for it; not counted again',
  }),
  adjustment_mismatch: r => ({
    kind: 'alert',
    title: `Adjustment ignored for its order · ${sym(r)}`,
    body: 'It names an order of another symbol or side',
  }),
  ledger_double_settled: r => ({
    kind: 'info',
    title: `Possible double count settled · ${sym(r)}`,
    body: `${r.verdict === 'same' ? 'The same shares; not booked again' : 'Other shares; booked'}. ${detail(r, 'By the owner')}`,
  }),
  possible_double_count: r => ({
    kind: 'alert',
    title: `Possible double count · ${sym(r)}`,
    body: 'An order filled that an adjustment was said not to be for. Not booked; no buys of it until it is settled',
  }),
  fills_missing: r => ({
    kind: 'alert',
    title: r.symbol ? `Fills missing · ${sym(r)}` : 'Fills missing',
    body: `${shares(r.qty)} sh filled over a day ago have not appeared`,
  }),
  history_unread: r => ({kind: 'info', title: 'Older history could not be read', body: detail(r, 'Tried again next run')}),
  fill_conflict: r => ({
    kind: 'alert',
    title: 'Fill changed after it was counted',
    body: detail(r, 'It differs from the ledger'),
  }),
  ledger_oversell: r => ({
    kind: 'alert',
    title: `Sell larger than the lots · ${sym(r)}`,
    body: `${shares(r.qty)} sh more than the ledger holds`,
  }),
  ledger_truncated_line: () => ({
    kind: 'info',
    title: 'Ledger has an unfinished line',
    body: 'Ignored; its fill is read again',
  }),
  ledger_incomplete: r => ({
    kind: 'alert',
    title: 'Ledger lost lines',
    body: `${text(r.lines, '?')} lines, expected ${text(r.expectedLines, '?')}; every fill is read again`,
  }),
  ledger_line_repaired: r => ({
    kind: 'info',
    title: 'Ledger repaired',
    body: r.droppedBytes === 0 ? 'Its last line was ended' : 'An unfinished last line was removed',
  }),
  ledger_migrated: r => ({kind: 'info', title: 'Ledger created', body: `${text(r.fills, '?')} fills matched the cost basis`}),
  order_agent_cache_unreadable: () => ({
    kind: 'info',
    title: 'Order owner list unreadable',
    body: 'Rebuilt by looking the orders up again',
  }),
  order_malformed: () => ({kind: 'info', title: 'Unusable order from Alpaca', body: 'Left out'}),
  order_refresh_failed: r => ({kind: 'info', title: 'Order could not be re-read', body: detail(r, 'Its shares stay reserved')}),
  position_malformed: (r, ctx) => ({
    kind: 'info',
    title: 'Unusable position from Alpaca',
    body: isOurSymbol(r, ctx) ? `${sym(r)}: ${detail(r, 'left out')}` : 'Left out',
  }),
  attribution_sync_failed: r => ({
    kind: 'alert',
    title: 'Fills could not be attributed',
    body: `${detail(r, 'Unknown error')}. No buys; sells: ${text(r.sells, 'unknown')}`,
  }),
  account_disputed: (r, ctx) => (isForeign(r, ctx) ? null : {
    kind: 'alert',
    title: `Disputed shares · ${sym(r)}`,
    body: `${DISPUTES[r.status] || 'The account check could not be made'}; swing has ${text(r.swing, '?')}. `
      + `${r.status === 'short' ? 'Neither bought nor sold' : 'Not bought'} until it adds up`,
  }),
  account_unreadable: r => ({kind: 'alert', title: 'Account check incomplete', body: `${detail(r, 'Unknown')}. No buys`}),
  other_agent_unreadable: () => ({
    kind: 'alert',
    title: 'The other agent\'s ledger is unreadable',
    body: 'No buys until it can be read',
  }),
  cost_basis_disagrees: r => ({
    kind: 'alert',
    title: 'Cost basis and ledger disagree',
    body: `${detail(r, 'They differ')}. No buys`,
  }),
  sale_waits_for_purchase: r => ({
    kind: 'alert',
    title: `Sale not booked yet · ${sym(r)}`,
    body: 'Its purchase has not been published. No buys until both are booked',
  }),
  day_pnl_unknown: r => ({kind: 'alert', title: 'Day P&L unknown', body: `${detail(r, 'No earlier close')}. No buys`}),
  sleeve_close_failed: r => ({kind: 'alert', title: 'Sleeve close not saved', body: detail(r, 'Unknown error')}),
  realized_restated: r => ({
    kind: 'alert',
    title: `Realized P&L restated · ${sym(r)}`,
    body: `${signedUsd(r.wasUsd)} is now ${signedUsd(r.pnlUsd)}: a late fill changed its cost`,
  }),
  // Swing's own buys: records about another's order are left out (routes/activity.js).
  order_cancelled: r => ({
    kind: 'order',
    title: `Buy cancelled · ${sym(r)}`,
    body: 'An open buy stood in the way of a sell',
  }),
  order_cancel_failed: r => ({
    kind: 'alert',
    title: `Buy not cancelled · ${sym(r)}`,
    body: text(r.error) || `Status ${text(r.status, 'unknown')} after the cancel`,
  }),
  conflict_cancel_dry_run: r => ({
    kind: 'info',
    title: `Dry run · would cancel a buy of ${sym(r)}`,
    body: 'An open buy stands in the way of a sell',
  }),
  sell_withheld_conflict: r => ({
    kind: 'alert',
    title: `Sell held back · ${sym(r)}`,
    body: `${detail(r, 'An open buy could not be cancelled')}. The next run tries again`,
  }),
  skipped_other_agent_sell: r => ({
    kind: 'info',
    title: `Buy skipped · ${sym(r)}`,
    body: 'An open sell of it is in the way',
  }),
  conflict_cancel_capped: r => ({
    kind: 'alert',
    title: `Sell sent beside a buy · ${sym(r)}`,
    body: 'Its sells were refused after the buys in the way were cancelled; no more are cancelled today',
  }),
  conflict_log_unreadable: r => ({kind: 'info', title: 'Conflict record unreadable', body: detail(r, 'Started again')}),
  conflict_log_write_failed: r => ({kind: 'info', title: 'Conflict record not saved', body: detail(r, 'Unknown error')}),
  settled_cash_unknown: r => ({kind: 'alert', title: 'Settled cash unknown', body: `${detail(r, 'Unknown error')}. No buys`}),
  order_plan_unreadable: r => ({kind: 'info', title: 'Order notes unreadable', body: detail(r, 'Started again')}),
  order_plan_write_failed: r => ({kind: 'info', title: 'Order note not saved', body: detail(r, 'Unknown error')}),
  exit_facts_unusable: r => ({kind: 'info', title: 'Buy not sent', body: detail(r, 'It has no usable exit plan')}),
  position_price_missing: r => ({kind: 'info', title: `No Alpaca price · ${sym(r)}`, body: 'Its market value is unknown'}),
  hwm_unreadable: () => ({
    kind: 'alert',
    title: 'High-water mark unreadable',
    body: 'Buys halted; run resume after checking',
  }),
  spend_file_unreadable: r => ({
    kind: 'alert',
    title: 'Claude spend file unreadable',
    body: `${detail(r, 'Unreadable')}; treated as monthly cap reached`,
  }),
  loss_sales_unreadable: () => ({
    kind: 'alert',
    title: 'Loss cooldowns unreadable',
    body: 'Buys of recently sold losers may be blocked until it is fixed',
  }),
  limits_changed: r => ({
    kind: 'alert',
    title: 'Risk limits changed',
    body: r.changed === false ? `Preset ${text(r.preset, '?')} already matched; no change` : `Now using the ${text(r.preset, '?')} preset`,
  }),
  // ---- informational
  report: (r) => {
    const p = r.perf && typeof r.perf === 'object' ? r.perf : null;
    const known = p && Number.isFinite(num(p.sinceBaselineRet)) && Number.isFinite(num(p.spySinceBaselineRet));
    return {
      kind: 'info',
      title: 'Daily report',
      body: known
        ? `Sleeve ${signedPct(num(p.sinceBaselineRet) * 100)} since ${shortDate(p.baselineDate)} vs SPY `
        + `${signedPct(num(p.spySinceBaselineRet) * 100)}`
        : 'Report written',
    };
  },
  baseline_replaced_for_sleeve: () => ({
    kind: 'info',
    title: 'Performance start reset',
    body: 'The since-start baseline now tracks the sleeve',
  }),
  hwm_skipped_sleeve_unknown: r => ({kind: 'info', title: 'Drawdown check skipped', body: `Sleeve unknown: ${reasonsText(r.reasons)}`}),
  hwm_unknown_equity: () => ({kind: 'info', title: 'Drawdown check skipped', body: 'Equity was unknown'}),
  second_quote_failed: r => ({
    kind: 'info',
    title: 'Second price check unavailable',
    body: `Sold on the first price${Array.isArray(r.symbols) ? `: ${r.symbols.map(x => text(x)).join(', ')}` : ''}`,
  }),
  second_look_same_trade: r => ({
    kind: 'info',
    title: `Second price check saw the same trade · ${sym(r)}`,
    body: `Decided by: ${text(r.path, 'unknown').replace(/_/g, ' ')}`,
  }),
  buy_held_no_news: r => ({kind: 'info', title: `Buy held back · ${sym(r)}`, body: 'Its news could not be read'}),
  hwm_update_failed: r => ({kind: 'alert', title: 'High-water mark not saved', body: detail(r, 'Buys halted for that run')}),
  watchdog_expired: r => ({
    kind: 'alert',
    title: 'Hung run stopped',
    body: `${text(r.label, 'A run')} held the account lock too long and was stopped`,
  }),
  review_skipped_busy: () => ({kind: 'info', title: 'Weekly review skipped', body: 'Another planning call was running'}),
  checkin_skipped_busy: r => ({
    kind: 'info',
    title: 'Check-in skipped',
    body: sentence(text(r.reason, 'Another planning call was running')),
  }),
  checkin_discarded: r => ({
    kind: 'info',
    title: `Check-in result dropped${r.symbol ? ` · ${sym(r)}` : ''}`,
    body: sentence(text(r.reason, 'It was out of date')),
  }),
  order_skipped_recent: r => ({
    kind: 'info',
    title: `Order held back · ${sym(r)}`,
    body: sentence(text(r.reason, 'Another run had just placed an order for it')),
  }),
  account_guard_warning: r => ({kind: 'info', title: 'Account warning', body: sentence(text(r.warning, 'Unknown warning'))}),
  skip_locked: () => ({kind: 'info', title: 'Run skipped', body: 'Another run held the lock'}),
  exits_blocked_by_lock: () => ({kind: 'info', title: 'Exits blocked', body: 'A process has held the lock for over 5 minutes'}),
  reconcile_skipped_locked: () => ({kind: 'info', title: 'Fill reconcile skipped', body: 'Another run held the lock'}),
  stale_lock_removed: () => ({kind: 'info', title: 'Stale lock removed', body: 'A lock left by a crashed run was cleared'}),
  offline_fallback: r => ({kind: 'info', title: 'Ran offline', body: detail(r, 'Fixture data used')}),
  alert_state_unreadable: r => ({kind: 'info', title: 'Alert state unreadable', body: detail(r, 'Unreadable')}),
  alert_state_write_failed: r => ({kind: 'info', title: 'Alert state not saved', body: detail(r, 'Write failed')}),
  triggers_seen_unreadable: r => ({kind: 'info', title: 'Trigger state unreadable', body: detail(r, 'Unreadable')}),
  edgar_seen_unreadable: r => ({kind: 'info', title: 'Filing state unreadable', body: detail(r, 'Unreadable')}),
  edgar_error: r => ({kind: 'info', title: `SEC data unavailable${r.symbol ? ` · ${sym(r)}` : ''}`, body: detail(r, 'Unknown error')}),
  fred_series_failed: r => ({
    kind: 'info',
    title: `FRED data unavailable${r.series ? ` · ${text(r.series)}` : ''}`,
    body: detail(r, 'Unknown error'),
  }),
  screener_failed: r => ({
    kind: 'info',
    title: `Stock screener unavailable${r.source ? ` · ${text(r.source).replace(/_/g, ' ')}` : ''}`,
    body: detail(r, 'Unknown error'),
  }),
  screener_empty: r => ({
    kind: 'info',
    title: `Stock screener returned nothing${r.source ? ` · ${text(r.source).replace(/_/g, ' ')}` : ''}`,
    body: 'Candidates may be incomplete',
  }),
  pinned_ineligible: r => ({
    kind: 'info',
    title: `Pinned symbol not eligible${r.symbol ? ` · ${text(r.symbol)}` : ''}`,
    body: Array.isArray(r.reasons) && r.reasons.length ? r.reasons.map(x => text(x)).join('; ') : 'Not offered to Claude',
  }),
  news_error: r => ({kind: 'info', title: 'News unavailable', body: detail(r, 'Unknown error')}),
  context_error: r => ({
    kind: 'info',
    title: `Data unavailable${r.source ? ` · ${text(r.source)}` : ''}`,
    body: detail(r, 'Unknown error'),
  }),
  owner_guidance_invalid: () => ({
    kind: 'info',
    title: 'Owner guidance ignored',
    body: 'llm.ownerGuidance is not a string of at most 1000 characters',
  }),
  asset_lookup_failed: r => ({kind: 'info', title: `Asset lookup failed · ${sym(r)}`, body: detail(r, 'Unknown error')}),
  order_not_sent_near_close: r => ({
    kind: 'alert',
    title: `Not sent, too near the close · ${r.side === 'sell' ? 'sell' : 'buy'} ${sym(r)}`,
    body: text(r.reason, 'Too little of the session was left'),
  }),
  sell_without_asset_data: r => ({
    kind: 'info',
    title: `Sold without asset data · ${sym(r)}`,
    body: 'Alpaca did not say what it knows of the stock; sells do not need it',
  }),
  unparseable_line: () => ({kind: 'info', title: 'Unreadable journal line', body: 'A journal line could not be parsed'}),
  plan_event: (r) => {
    const fn = PLAN_EVENT_TEXT[r.type];
    const d = r.detail && typeof r.detail === 'object' ? r.detail : {};
    return fn ? fn(sym(r), d) : {kind: 'info', title: `Plan event · ${sym(r)}`, body: text(r.type, 'unknown').replace(/_/g, ' ')};
  },
});

/*
 * Events never shown in Activity, with the reason (mirrored in server/API.md).
 */
const FILTERED_EVENTS = Object.freeze({
  account_lock_reacquired: 'run bookkeeping (account lock taken again after a Claude call)',
  account_config: 'account configuration check; a failing check surfaces as `abort`',
  account_snapshot: 'per-run raw account snapshot (raw account figures are never shown)',
  attribution: 'per-run note: counts by agent, held back, lagging and disputed',
  alert_dry_run: 'dry-run alert that was not sent',
  candidates: 'weekly review research bookkeeping',
  candidate_skipped: 'weekly review research bookkeeping',
  candidate_cap_exceeded_by_held: 'weekly review research bookkeeping',
  context: 'weekly review research bookkeeping',
  alpaca_clock_contradicted: 'which clock a run went by; nothing traded or halted',
  clock_offset: 'which clock a run went by; nothing traded or halted',
  at_risk_unknown: 'the day agent\'s own runs; Activity shows swing only',
  day_assets_not_kept: 'the day agent\'s own runs; Activity shows swing only',
  exits_at_risk: 'the day agent\'s own runs; Activity shows swing only',
  denylists_differ: 'the day agent\'s own runs; Activity shows swing only',
  denylists_unread: 'the day agent\'s own runs; Activity shows swing only',
  held_past_deadline: 'the day agent\'s own runs; Activity shows swing only',
  exits_failed: 'the day agent\'s own runs; Activity shows swing only',
  sells_left_for_next_run: 'the day agent\'s own runs; Activity shows swing only',
  buys_left_for_next_run: 'the day agent\'s own runs; Activity shows swing only',
  cancel_refused: 'the day agent\'s own runs; Activity shows swing only',
  day_calendar_unread: 'the day agent\'s own runs; Activity shows swing only',
  day_cancel_dry_run: 'the day agent\'s own runs; Activity shows swing only',
  day_config_unreadable: 'the day agent\'s own runs; Activity shows swing only',
  day_event: 'the day agent\'s own runs; Activity shows swing only',
  day_run_end: 'the day agent\'s own runs; Activity shows swing only',
  day_run_error: 'the day agent\'s own runs; Activity shows swing only',
  day_run_expired: 'the day agent\'s own runs; Activity shows swing only',
  day_run_skipped: 'the day agent\'s own runs; Activity shows swing only',
  day_run_start: 'the day agent\'s own runs; Activity shows swing only',
  day_run_unreadable: 'the day agent\'s own runs; Activity shows swing only',
  day_run_write_failed: 'the day agent\'s own runs; Activity shows swing only',
  day_session_end: 'the day agent\'s own runs; Activity shows swing only',
  day_session_spawn_failed: 'the day agent\'s own runs; Activity shows swing only',
  day_session_started: 'the day agent\'s own runs; Activity shows swing only',
  exit_needs_no_replacement: 'the day agent\'s own runs; Activity shows swing only',
  exit_not_replaced: 'the day agent\'s own runs; Activity shows swing only',
  loss_alert_failed: 'the day agent\'s own runs; Activity shows swing only',
  loss_alert_sent: 'the day agent\'s own runs; Activity shows swing only',
  reprice_skipped: 'the day agent\'s own runs; Activity shows swing only',
  resell_failed: 'the day agent\'s own runs; Activity shows swing only',
  tighten_failed: 'the day agent\'s own runs; Activity shows swing only',
  day_session_skipped: 'the day agent\'s planning sessions; Activity shows swing only',
  day_session_failed: 'the day agent\'s planning sessions; Activity shows swing only',
  day_marks_unreadable: 'the day agent\'s planning sessions; Activity shows swing only',
  edgar_seeded: 'data-source bookkeeping',
  edgar_skipped: 'data-source bookkeeping (offline or no SEC user agent)',
  fred_skipped: 'data-source bookkeeping (offline or no FRED key)',
  fill_pre_sleeve_ignored: 'fill from before the sleeve started; not the trader\'s activity',
  gate_approved: 'always followed by `order_submitted` (or `dry_run_not_submitted`)',
  monitor_start: 'run bookkeeping',
  monitor_skipped_outside_window: 'scheduled monitor tick outside the 9:40-15:40 ET weekday window; nothing ran',
  report_skipped_schedule: 'scheduled report outside Mon-Fri 16:20-23:59 ET, no session, close on record or 4 attempts made',
  review_skipped_schedule: 'scheduled review tick outside Sunday 18:00-23:59 ET, or plan already saved today; nothing ran',
  report_scheduled_attempt: 'marker written before each scheduled report; counts toward the 4-per-day cap',
  review_scheduled_attempt: 'marker written before each scheduled review run; counts toward the 2-per-day cap',
  monitor_end: 'run bookkeeping; the latest one feeds the Overview status pill',
  review_start: 'run bookkeeping',
  review_error: 'the `review_end` item carries the same error',
  review_no_output: 'the `review_end` item carries the same error',
  review_not_saved: 'the `review_end` item carries the same error',
  review_malformed_output: 'the `review_end` item carries the same error',
  notify: 'push delivery record for an item already in the feed',
  notify_flags_unsupported: 'notify CLI capability note',
  plan_accepted: 'accepted entries are on the Plan tab and in the weekly review / check-in item',
  plan_dry_run: 'dry-run bookkeeping',
  plan_merge_dry_run: 'dry-run bookkeeping',
  plan_entry_marked: 'plan bookkeeping; the Plan tab shows the entry as it is',
  plan_merged: 'summarised by the check-in item',
  plan_saved: 'summarised by the weekly review item',
  plan_recomputed: 'internal re-run after a check-in',
  reconcile_skipped: 'dry runs write no ledger state',
  trigger: 'shown inside the check-in item for the same run',
  trigger_suppressed: 'the symbol was already checked in today',
});

/**
 * @description "NVDA, KO" from a list of symbols (other strings are left out), or a fallback.
 * @param {*} list Symbols.
 * @param {string} fallback Fallback.
 * @returns {string} text
 */
function symbolsText(list, fallback) {
  const names = (Array.isArray(list) ? list : []).filter(x => typeof x === 'string' && /^[A-Z][A-Z0-9.]{0,9}$/.test(x));
  return names.length ? names.join(', ') : fallback;
}

// Why a planning session of the day trader was skipped (day-session.js skip reasons).
const SKIP_REASONS = Object.freeze({
  no_time: 'Too little time left before the next session',
  nothing_to_decide: 'Nothing to decide: no candidates and nothing held',
  monthly_cap: 'The monthly Claude budget is used up',
  pacing: 'Ahead of the month\'s pace for Claude spend',
  kill_switch: 'A kill switch is on',
  busy: 'Another planning call was running',
  missed: 'Its time passed without a run',
  call_limit: 'The day\'s calls are used up',
  no_calendar: 'The trading calendar is not known',
  no_key: 'No Anthropic key in Keychain',
});

/**
 * @description The day trader's planning-session item, from its llm_decision and the plan records of its run.
 * @param {Object} r llm_decision record (kind day).
 * @param {Object} ctx {cycleRecords}.
 * @returns {Object} item fields
 */
function planningItem(r, ctx) {
  const cost = Number.isFinite(num(r.meta && r.meta.costUsd)) ? ` · ${usd(r.meta.costUsd)}` : '';
  if(r.session === 'rehearsal') {
    return {kind: 'info', title: `Rehearsal planning call${cost}`, body: 'A practice call; nothing was planned or traded'};
  }
  const cycle = Array.isArray(ctx.cycleRecords) ? ctx.cycleRecords : [];
  const after = cycle.filter(x => String(x.ts) >= String(r.ts));
  const accepted = after.filter(x => x.event === 'plan_accepted').length;
  const rejected = after.filter(x => x.event === 'plan_rejected');
  const session = text(r.session);
  const title = `Planning session${session ? ` ${session}` : ''}${cost}`;
  if(r.error && !accepted) {
    return {kind: 'alert', title, body: `No usable output (${text(r.error, 'unknown error')})`};
  }
  const why = rejected.slice(0, 3).map((x) => {
    const a = x.action && typeof x.action === 'object' ? x.action : {};
    const reasons = Array.isArray(x.reasons) ? x.reasons.map(y => text(y)).filter(Boolean) : [];
    return `${sym(a)}${reasons.length ? ` (${reasons[0]})` : ''}`;
  });
  return {
    kind: 'checkin',
    title,
    body: `${accepted} accepted${rejected.length ? `, ${rejected.length} rejected: ${why.join('; ')}` : ''}`,
  };
}

/*
 * The day trader's executor events (day_event types, day-executor.js) -> item. Each takes (symbol, detail).
 */
const DAY_EVENT_TYPE_TEXT = Object.freeze({
  add_ignored: s => ({kind: 'info', title: `${s}: add ignored`, body: 'The day trader does not add to a holding'}),
  below_min_order: (s, d) => ({
    kind: 'info',
    title: `${s} order too small`,
    body: `${usd(d.want)} is below the ${usd(d.min)} minimum order`,
  }),
  calendar_unreadable: () => ({
    kind: 'alert',
    title: 'Trading calendar unreadable',
    body: 'No buys; holdings are sold by the earliest time they could be due',
  }),
  dust: (s, d) => ({
    kind: 'info',
    title: `${s}: too little left to sell`,
    body: `${shares(d.qty)} sh are worth less than Alpaca's smallest order. It stays`,
  }),
  entry_blocked: (s, d) => ({kind: 'rejected', title: `${s} buy blocked`, body: sentence(text(d.reason, 'No reason recorded'))}),
  entry_expired: s => ({kind: 'info', title: `${s} entry expired`, body: 'Its time passed without a buy'}),
  entry_invalid: s => ({kind: 'info', title: `${s}: unusable plan entry`, body: 'Left out'}),
  entry_not_reached: (s, d) => ({
    kind: 'info',
    title: `${s} entry not reached`,
    body: `Price ${usd(d.ref)} is above the ${usd(d.limitPriceMax)} limit, so it's not chasing`,
  }),
  entry_order_expired: s => ({kind: 'info', title: `${s} buy order expired`, body: 'Its time passed unfilled; it is cancelled'}),
  entry_past_exit: (s, d) => ({
    kind: 'info',
    title: `${s} buy skipped`,
    body: `Price ${usd(d.ref)} is already past its stop ${usd(d.stop)} or target ${usd(d.target)}`,
  }),
  exit_blocked: (s, d) => ({kind: 'alert', title: `Can't sell ${s} yet`, body: sentence(text(d.reason, 'Refused'))}),
  exit_records_unread: () => ({
    kind: 'alert',
    title: 'Exit records unreadable',
    body: 'Until they can be read, what was bought today is sold today, and the rest keeps a stop 5% under its cost',
  }),
  exit_repriced: (s, d) => ({kind: 'order', title: `${s} sell repriced`, body: `Limit ${usd(d.from)} → ${usd(d.to)}`}),
  exit_resting: s => ({kind: 'info', title: `${s} sell still open`, body: 'Its sell order has not filled yet'}),
  exit_stale: s => ({kind: 'info', title: `${s}: old exit ignored`, body: 'It was planned before this holding was bought'}),
  exit_waiting: s => ({kind: 'info', title: `${s} sell waits`, body: 'No shares are free to sell yet'}),
  holding_tightened: (s, d) => ({
    kind: 'info',
    title: `${s} exit tightened`,
    body: Array.isArray(d.changes) && d.changes.length
      ? d.changes.map(c => `${text(c && c.field, 'exit')} → ${text(c && c.to, '?')}`).join('; ') : 'By a later plan',
  }),
  looser_ignored: s => ({kind: 'info', title: `${s}: looser exit ignored`, body: 'Exits are only ever tightened'}),
  market_closed: () => ({kind: 'info', title: 'Market closed', body: 'Nothing was bought or sold'}),
  no_exit_record: s => ({
    kind: 'alert',
    title: `${s} has no exit record`,
    body: 'It is sold the day it was bought, with a stop 5% under its cost',
  }),
  no_quote: s => ({kind: 'info', title: `${s}: no price`, body: 'No recent quote, so nothing was done for it'}),
  suspected_split_or_bad_tick: (s, d) => ({
    kind: 'alert',
    title: `${s}: price looks wrong`,
    body: `Price ${usd(d.ref)} is far below the previous close ${usd(d.prevClose)}. Its stop and target are suspended`,
  }),
  trim_ignored: s => ({kind: 'info', title: `${s}: trim ignored`, body: 'The day trader sells a holding whole'}),
  holding_overdue: s => ({kind: 'alert', title: `${s} past its deadline`, body: 'Being sold now'}),
  deadline_reached: s => ({kind: 'info', title: `${s} reached its deadline`, body: 'Being sold now'}),
  horizon_shortened: s => ({kind: 'info', title: `${s} to be sold sooner`, body: 'A later plan shortened its horizon'}),
  stop_hit: (s, d) => ({kind: 'info', title: `${s} fell to its stop (${usd(d.stopPrice)})`, body: `Price ${usd(d.ref)}; selling it`}),
  target_hit: (s, d) => ({kind: 'info', title: `${s} reached its target (${usd(d.targetPrice)})`, body: `Price ${usd(d.ref)}; selling it`}),
});

/*
 * The day trader's events, shown: name -> (record, ctx) => {kind, title, body} | null. They come before swing's table for a
 * record of the day agent's journal; anything not here is shown or filtered as swing's (EVENT_TEXT, FILTERED_EVENTS).
 */
const DAY_EVENT_TEXT = Object.freeze({
  llm_decision: (r, ctx) => (r.kind === 'check_in' ? checkInItem(r, ctx || {}) : planningItem(r, ctx || {})),
  day_event: (r) => {
    const fn = DAY_EVENT_TYPE_TEXT[r.type];
    const d = r.detail && typeof r.detail === 'object' ? r.detail : {};
    const s = text(r.symbol, 'The day trader');
    return fn ? fn(s, d) : {kind: 'info', title: `Day trader · ${s}`, body: text(r.type, 'unknown').replace(/_/g, ' ')};
  },
  exits_failed: (r) => {
    const exits = r.exits && typeof r.exits === 'object' ? r.exits : {};
    const symbols = Object.keys(exits).sort();
    const whys = [...new Set(symbols.map(s => text(exits[s])).filter(Boolean))];
    return {
      kind: 'alert',
      title: `Can't sell ${symbolsText(symbols, 'a holding')} yet`,
      body: `${sentence(whys.join('; ') || 'Its exit failed')}. ${whys.some(w => /kill switch/i.test(w))
        ? 'Nothing is sold while a kill switch is on' : 'The next run tries again in 5 minutes'}`,
    };
  },
  exits_at_risk: r => ({
    kind: 'alert',
    title: `No exits could be sent · ${symbolsText(r.symbols, 'what is held')}`,
    body: `${sentence(text(r.reason, 'The run could not trade'))}. The next run tries again`,
  }),
  at_risk_unknown: r => ({kind: 'alert', title: 'What is due could not be read', body: detail(r, 'The books could not be read')}),
  held_past_deadline: r => ({
    kind: 'alert',
    title: `Held past the deadline · ${symbolsText(r.symbols, 'a holding')}`,
    body: `${r.isSynced === false ? 'As of the last sync. ' : ''}Sold from the next open, unless a kill switch is on`,
  }),
  sells_left_for_next_run: r => ({
    kind: 'alert',
    title: `Sells left for the next run · ${symbolsText(r.symbols, 'some')}`,
    body: 'This run ran out of time',
  }),
  buys_left_for_next_run: r => ({
    kind: 'info',
    title: `Buys left for the next run · ${symbolsText(r.symbols, 'some')}`,
    body: 'This run ran out of time',
  }),
  cancel_refused: r => ({kind: 'alert', title: `Cancel refused · ${sym(r)}`, body: detail(r, reasonsText(r.reasons))}),
  reprice_skipped: r => ({kind: 'info', title: `Sell not repriced · ${sym(r)}`, body: detail(r, 'Not now')}),
  day_cancel_dry_run: r => ({kind: 'info', title: `Dry run · would cancel an order of ${sym(r)}`, body: detail(r, 'Dry run')}),
  exit_needs_no_replacement: r => ({kind: 'info', title: `Sell kept · ${sym(r)}`, body: detail(r, 'No new one is needed')}),
  exit_not_replaced: r => ({kind: 'alert', title: `Sell not replaced · ${sym(r)}`, body: detail(r, 'Unknown reason')}),
  resell_failed: r => ({kind: 'alert', title: 'Sell could not be sent again', body: detail(r, 'Unknown error')}),
  tighten_failed: r => ({kind: 'alert', title: `Exit not tightened · ${sym(r)}`, body: detail(r, 'Unknown error')}),
  loss_alert_failed: r => ({kind: 'alert', title: 'Loss alert not sent', body: detail(r, 'Unknown error')}),
  denylists_differ: r => ({
    kind: 'alert',
    title: 'The denylists differ',
    body: `${sentence(text(r.detail, 'They differ'))}. Nothing either excludes is bought`,
  }),
  denylists_unread: r => ({
    kind: 'alert',
    title: 'Swing\'s denylists unreadable',
    body: `${sentence(text(r.detail, 'Unreadable'))}. No buys`,
  }),
  day_calendar_unread: r => ({kind: 'alert', title: 'Trading calendar not read', body: detail(r, 'Unknown error')}),
  day_assets_not_kept: r => ({kind: 'info', title: 'Asset notes not saved', body: detail(r, 'Unknown error')}),
  day_config_unreadable: r => ({kind: 'alert', title: 'Day config unusable', body: `${detail(r, 'Unreadable')}. No planning sessions`}),
  day_run_error: r => ({kind: 'alert', title: 'Run failed', body: detail(r, 'Unknown error')}),
  day_run_expired: () => ({kind: 'alert', title: 'Run stopped at its time limit', body: 'The next run goes on'}),
  day_run_skipped: () => ({kind: 'info', title: 'Run skipped', body: 'Another run held the lock'}),
  day_run_unreadable: r => ({kind: 'alert', title: 'Run record unreadable', body: detail(r, 'Unreadable')}),
  day_run_write_failed: r => ({kind: 'alert', title: 'Run record not saved', body: detail(r, 'Unknown error')}),
  day_session_skipped: r => ({
    kind: 'info',
    title: `Planning session${r.session && r.session !== 'day' ? ` ${text(r.session)}` : 's'} skipped`,
    body: SKIP_REASONS[r.reason] || sentence(text(r.reason, 'No reason recorded').replace(/_/g, ' ')),
  }),
  day_session_failed: r => ({
    kind: 'alert',
    title: `Planning session${r.session ? ` ${text(r.session)}` : ''} failed`,
    body: `${detail(r, 'Unknown error')}. The plan is unchanged; exits go on`,
  }),
  day_session_spawn_failed: r => ({kind: 'alert', title: 'Planning session not started', body: detail(r, 'Unknown error')}),
  day_marks_unreadable: r => ({kind: 'alert', title: 'Session marks unreadable', body: detail(r, 'Unreadable')}),
  account_disputed: (r, ctx) => (isForeign(r, ctx) ? null : {
    kind: 'alert',
    title: `Disputed shares · ${sym(r)}`,
    body: `${DISPUTES[r.status] || 'The account check could not be made'}; the day trader has ${text(r.day, '?')}. `
      + `${r.status === 'short' ? 'Neither bought nor sold' : 'Not bought'} until it adds up`,
  }),
  report: r => ({
    kind: 'info',
    title: `Daily report${r.day ? ` · ${shortDate(r.day)}` : ''}`,
    body: r.closeRecorded ? 'The sleeve\'s close is on record' : 'Written; the sleeve\'s close is not on record',
  }),
});

/*
 * The day trader's events never shown, with the reason (mirrored in server/API.md).
 */
const DAY_FILTERED_EVENTS = Object.freeze({
  day_run_start: 'run bookkeeping; the status endpoint shows the last and next run',
  day_run_end: 'run bookkeeping; what went wrong in a run has its own item',
  day_session_started: 'the planning-session item covers it',
  day_session_end: 'the planning-session item, or its skip or failure, covers it',
  plan_rejected: 'listed in the planning-session item',
  loss_alert_sent: 'push delivery record for losses already in the feed',
});

/**
 * @description Maps one journal record to an item's {kind, title, body}, or null when it is filtered or covered by
 *   another item.
 * @param {Object} record Journal record ({ts, cycleId, event, ...}).
 * @param {{cycleRecords?: Object[], cooldowns?: Object, trades?: Object, isOurs?: Function, agent?: string}} ctx (trades:
 *   tradeContext(dayRecords); isOurs: whether a symbol is the agent's; agent: 'day' for a record of the day trader's journal,
 *   whose own events come first from DAY_EVENT_TEXT and DAY_FILTERED_EVENTS)
 * @returns {({kind: string, title: string, body: string}|null)}
 */
function describeRecord(record, ctx = {}) {
  const r = record && typeof record === 'object' ? record : {};
  const name = text(r.event, 'unknown_event');
  const has = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
  const isDay = !!ctx && ctx.agent === 'day';
  if(isDay && has(DAY_FILTERED_EVENTS, name)) {
    return null;
  }
  let mapper;
  if(isDay && has(DAY_EVENT_TEXT, name)) {
    mapper = DAY_EVENT_TEXT[name];
  } else if(has(FILTERED_EVENTS, name)) {
    return null;
  } else if(has(EVENT_TEXT, name)) {
    mapper = EVENT_TEXT[name];
  } else {
    return {kind: 'info', title: name, body: `Journal event ${name}`};
  }
  const out = mapper(r, ctx);
  if(!out) {
    return null;
  }
  return {kind: KINDS.includes(out.kind) ? out.kind : 'info', title: String(out.title), body: String(out.body)};
}

/**
 * @description Key under which repeated records collapse to the latest one per ET day (plan events repeat every
 *   monitor run; a fill is re-journaled as it grows; the day trader's failing exits are journaled by every run), or null.
 * @param {Object} r Journal record.
 * @param {string} [agent] Whose journal: swing (the default) or day.
 * @returns {(string|null)}
 */
function collapseKey(r, agent = 'swing') {
  if(agent === 'day' && r && r.event === 'exits_failed' && r.exits && typeof r.exits === 'object') {
    return `exits_failed|${Object.keys(r.exits).sort().join(',')}`;
  }
  if(r && r.event === 'fill' && text(r.orderId)) {
    return `fill|${text(r.orderId)}`; // a partial fill is journaled again as it grows
  }
  return r && r.event === 'plan_event' ? `plan_event|${text(r.type)}|${text(r.symbol)}` : null;
}

module.exports = {
  DAY_EVENT_TEXT,
  DAY_EVENT_TYPE_TEXT,
  DAY_FILTERED_EVENTS,
  EVENT_TEXT,
  FILTERED_EVENTS,
  PLAN_EVENT_TEXT,
  KINDS,
  describeRecord,
  collapseKey,
  tradeContext,
  orderKind,
  shortDate,
};
