/**
 * @file Monitor triggers (code only). Each trigger names the symbol(s) a check-in should look at. Pure: no I/O.
 *
 * Types:
 *   drop_from_entry              held position: latest price vs average entry <= -dropFromEntryPct
 *   drop_on_day                  held position: latest price vs previous close <= -dropOnDayPct
 *   new_filing                   held symbol: an 8-K/10-Q/10-K not seen before (caller passes only new ones)
 *   review_due                   an exitPlan's reviewBy date reached (executor event)
 *   entry_reached_with_news      a buy/add intent this run, plus a news item newer than the plan entry's createdAt
 *   suspected_split_or_bad_tick  executor's split/bad-tick guard fired
 * Earnings-date triggers are deliberately not implemented: there is no reliable free earnings calendar.
 */

const BUY_INTENT_KINDS = new Set(['entry', 'add']);
const EVENT_TRIGGERS = new Set(['review_due', 'suspected_split_or_bad_tick']);

/**
 * @description Parses a possibly-string number; NaN when not numeric.
 * @param {*} v Value.
 * @returns {number} number
 */
function num(v) {
  if(typeof v === 'number') {
    return v;
  }
  return typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
}

/**
 * @description Percent change rounded to 2 decimals.
 * @param {number} last Latest.
 * @param {number} base Base.
 * @returns {number} percent (NaN when not computable)
 */
function pct(last, base) {
  if(!Number.isFinite(last) || !Number.isFinite(base) || base <= 0) {
    return NaN;
  }
  return Number((((last / base) - 1) * 100).toFixed(2));
}

/**
 * @description Detects the triggers for this run. At most one trigger per (type, symbol).
 * @param {Object} args Inputs.
 * @param {Object} args.snapshot Snapshot (positions, quotes, snapshots).
 * @param {Object} args.plan Validated plan.
 * @param {Object[]} args.events Executor events ({type, symbol, detail}).
 * @param {Object<string, Object[]>} [args.edgarNew] Symbol -> NEW filings (already filtered against edgar-seen).
 * @param {Object[]} [args.intents] Executor intents of this run.
 * @param {Object<string, Object[]>} [args.news] Symbol -> news items ({id, createdAt}).
 * @param {Object} args.config Agent config ({triggers: {dropFromEntryPct, dropOnDayPct}}).
 * @param {string} args.today ET date (kept for callers and future date-based triggers).
 * @returns {Array<{type: string, symbols: string[], detail: Object}>} triggers
 */
function detectTriggers({snapshot, plan, events = [], edgarNew = {}, intents = [], news = {}, config}) {
  const out = [];
  const seen = new Set();
  const add = (type, symbol, detail = {}) => {
    const key = `${type}:${symbol}`;
    if(!seen.has(key)) {
      seen.add(key);
      out.push({type, symbols: [symbol], detail});
    }
  };
  const cfg = (config && config.triggers) || {};
  const quotes = snapshot.quotes || {};
  const snaps = snapshot.snapshots || {};

  for(const p of snapshot.positions || []) {
    const quoted = num((quotes[p.symbol] || {}).price);
    const price = Number.isFinite(quoted) ? quoted : num(p.current_price);
    const fromEntry = pct(price, num(p.avg_entry_price));
    if(Number.isFinite(fromEntry) && Number.isFinite(cfg.dropFromEntryPct) && fromEntry <= -cfg.dropFromEntryPct) {
      add('drop_from_entry', p.symbol, {price, avgEntryPrice: num(p.avg_entry_price), changePct: fromEntry});
    }
    const prevClose = num(((snaps[p.symbol] || {}).prevDailyBar || {}).c);
    const onDay = pct(price, prevClose);
    if(Number.isFinite(onDay) && Number.isFinite(cfg.dropOnDayPct) && onDay <= -cfg.dropOnDayPct) {
      add('drop_on_day', p.symbol, {price, prevClose, changePct: onDay});
    }
  }

  for(const [symbol, filings] of Object.entries(edgarNew || {})) {
    if(Array.isArray(filings) && filings.length) {
      add('new_filing', symbol, {filings: filings.map(f => ({id: f.id, form: f.form, filedAt: f.filedAt}))});
    }
  }

  for(const e of events) {
    if(e && EVENT_TRIGGERS.has(e.type)) {
      add(e.type, e.symbol, e.detail || {});
    }
  }

  const entries = new Map(((plan && plan.entries) || []).map(e => [e.id, e]));
  for(const i of intents) {
    const entry = i && BUY_INTENT_KINDS.has(i.kind) ? entries.get(i.plan_entry_id) : null;
    const since = entry ? Date.parse(entry.createdAt) : NaN;
    if(Number.isFinite(since)) {
      const fresh = (news[i.symbol] || []).filter(n => Date.parse(n.createdAt) > since);
      if(fresh.length) {
        add('entry_reached_with_news', i.symbol, {planEntryId: entry.id, newsIds: fresh.map(n => n.id)});
      }
    }
  }
  return out;
}

module.exports = {detectTriggers};
