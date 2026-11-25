/*
 * Ledger: cost basis, realized P&L, loss alerts, loss-rebuy cooldowns and the equity high-water mark.
 * Fill reconciliation lives here; cycle.js keeps a thin wrapper.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {etDate, etMidnight} = require('./time');
const {alertDaily} = require('./notify');
const {agentOfClientOrderId, getAgent} = require('./agents');
const {assertLimitsOf} = require('./limits');

const QTY_EPSILON = 1e-6;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @description Reads a JSON state file. Missing file => fallback; unreadable/corrupt => throws.
 * @param {string} file
 * @param {*} fallback
 * @returns {*}
 */
function readJsonState(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
  return JSON.parse(text);
}

/**
 * @description Atomically writes a file (temp file in the same directory, then rename).
 * @param {string} filePath
 * @param {string} text
 */
function writeFileAtomic(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, filePath);
  } catch(err) {
    fs.rmSync(tmp, {force: true});
    throw err;
  }
}

/**
 * @description Atomically writes JSON state.
 * @param {string} file
 * @param {*} value
 */
function writeJsonState(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  writeFileAtomic(file, `${JSON.stringify(value)}\n`);
}

/**
 * @description True when the fill has a usable side, symbol, and finite positive qty and price.
 * @param {Object} fill
 * @returns {boolean}
 */
function isValidFill(fill) {
  const num = v => (typeof v === 'string' && v.trim() === '' ? NaN : Number(v));
  const price = fill ? num(fill.price) : NaN;
  return !!fill && !!fill.symbol && (fill.side === 'buy' || fill.side === 'sell')
    && Number.isFinite(num(fill.qty)) && num(fill.qty) > 0
    // Shares written off by an adjustment have no price.
    && Number.isFinite(price) && (price > 0 || (price === 0 && fill.type === 'adjustment'));
}

/**
 * @description Applied-activity set derived from the old fills-seen.json (`act:<id>` keys).
 * @param {Object} legacySeen
 * @returns {Object}
 */
function legacyApplied(legacySeen) {
  const applied = {};
  for(const k of Object.keys(legacySeen)) {
    if(k.startsWith('act:')) {
      applied[k] = true;
    }
  }
  return applied;
}

/**
 * @description Validates a stored sleeve record. Missing (undefined) means not yet started and migrates to null.
 * @param {*} v
 * @returns {(Object|null)} {startDate, startingCapitalUsd, realizedPnlUsd, realizedUnknown}, or null
 * @throws {Error} when the record is malformed
 */
function parseSleeve(v) {
  if(v === undefined) {
    return null;
  }
  const ok = !!v && typeof v === 'object' && !Array.isArray(v)
    && typeof v.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.startDate)
    && typeof v.startingCapitalUsd === 'number' && Number.isFinite(v.startingCapitalUsd)
    && typeof v.realizedPnlUsd === 'number' && Number.isFinite(v.realizedPnlUsd)
    && typeof v.realizedUnknown === 'boolean';
  if(!ok) {
    throw new Error('cost-basis.json is corrupt (malformed sleeve)');
  }
  const {startDate, startingCapitalUsd, realizedPnlUsd, realizedUnknown} = v;
  return {startDate, startingCapitalUsd, realizedPnlUsd, realizedUnknown};
}

/**
 * @description Loads the cost-basis state, migrating the old flat shape ({SYMBOL: {qty, avgCost}}) and a missing
 *   sleeve (null until the first paper reconcile starts it).
 * @param {string} stateDir
 * @param {Object} legacySeen - old fills-seen.json contents (activity ids were stored as `act:<id>`)
 * @returns {{book: Object, applied: Object, invalid: Object, pendingCooldowns: Object, sleeve: (Object|null)}}
 * @throws {Error} when the file is corrupt
 */
function loadLedgerState(stateDir, legacySeen) {
  const raw = readJsonState(path.join(stateDir, 'cost-basis.json'), null);
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  if(raw === null && !fs.existsSync(path.join(stateDir, 'cost-basis.json'))) {
    return {book: {}, applied: legacyApplied(legacySeen), invalid: {}, pendingCooldowns: {}, sleeve: null};
  }
  if(!isObj(raw)) {
    throw new Error('cost-basis.json is corrupt (not an object)');
  }
  if(['book', 'applied', 'invalid', 'pendingCooldowns', 'sleeve'].some(k => k in raw)) {
    if(!isObj(raw.book) || !isObj(raw.applied) || (raw.invalid !== undefined && !isObj(raw.invalid))
      || (raw.pendingCooldowns !== undefined && !isObj(raw.pendingCooldowns))) {
      throw new Error('cost-basis.json is corrupt (partial or malformed new shape)');
    }
    const {book, applied} = raw;
    const sleeve = parseSleeve(raw.sleeve);
    return {book, applied, invalid: raw.invalid || {}, pendingCooldowns: raw.pendingCooldowns || {}, sleeve};
  }
  // Old flat shape: {SYMBOL: {qty, avgCost}}.
  return {book: raw, applied: legacyApplied(legacySeen), invalid: {}, pendingCooldowns: {}, sleeve: null};
}

/**
 * @description Loads the sleeve and cost-basis book for the sleeve calculator.
 * @param {string} stateDir
 * @returns {({sleeve: (Object|null), book: Object}|null)} null when cost-basis.json is absent; sleeve is null when
 *   the file predates the sleeve (no paper reconcile since)
 * @throws {Error} when the file is corrupt
 */
function loadSleeve(stateDir) {
  if(!fs.existsSync(path.join(stateDir, 'cost-basis.json'))) {
    return null;
  }
  const {sleeve, book} = loadLedgerState(stateDir, {});
  return {sleeve, book};
}

/**
 * @description Adjustments of a ledger that cost-basis.json does not have yet (a crash between the two): the next reconcile
 *   books them.
 * @param {string} stateDir State directory.
 * @param {Object[]} lines Ledger lines.
 * @returns {Object[]} adjustment lines. Throws when cost-basis.json is corrupt.
 */
function unbookedAdjustments(stateDir, lines) {
  const {applied} = loadLedgerState(stateDir, {});
  return lines.filter(l => l.type === 'adjustment' && !applied[`adj:${l.id}`]);
}

/**
 * @description Applies one fill to a cost-basis book. Pure.
 * @param {Object} book - {[symbol]: {qty, avgCost}}
 * @param {{symbol: string, side: string, qty: (number|string), price: (number|string)}} fill
 * @returns {{book: Object, realized: (Object|null)}}
 */
function applyFill(book, fill) {
  const next = {...book};
  const qty = Number(fill.qty);
  const price = Number(fill.price);
  const {symbol} = fill;
  if(fill.side === 'buy') {
    const cur = next[symbol] || {qty: 0, avgCost: 0};
    const total = cur.qty + qty;
    next[symbol] = {qty: total, avgCost: ((cur.qty * cur.avgCost) + (qty * price)) / total};
    return {book: next, realized: null};
  }
  const cur = next[symbol];
  if(!cur) {
    return {book: next, realized: null};
  }
  const sold = Math.min(qty, cur.qty);
  // Round to cents so float noise on a break-even sell is not a loss.
  const pnlUsd = Math.round((price - cur.avgCost) * sold * 100) / 100;
  const pnlPct = ((price - cur.avgCost) / cur.avgCost) * 100;
  const realized = {symbol, qty: sold, pnlUsd, pnlPct, avgCost: cur.avgCost, price};
  const left = cur.qty - qty;
  if(left <= QTY_EPSILON) {
    delete next[symbol];
  } else {
    next[symbol] = {qty: left, avgCost: cur.avgCost};
  }
  return {book: next, realized};
}

/**
 * @description Loads loss-rebuy cooldowns.
 * @param {string} stateDir
 * @returns {(Object|null)} {[symbol]: 'YYYY-MM-DD'}, or null when the file is unreadable or corrupt.
 *   Callers MUST treat null as "cooldown state unknown" (fail closed for buys).
 */
function loadCooldowns(stateDir) {
  try {
    const v = readJsonState(path.join(stateDir, 'loss-sales.json'), {});
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description Returns the later of two YYYY-MM-DD dates (either may be undefined).
 * @param {(string|undefined)} a
 * @param {string} b
 * @returns {string}
 */
function laterDate(a, b) {
  return a && a > b ? a : b;
}

/**
 * @description Adds calendar days to a YYYY-MM-DD date.
 * @param {string} day
 * @param {number} days
 * @returns {string}
 */
function addDays(day, days) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + (days * DAY_MS)).toISOString().slice(0, 10);
}

/**
 * @description ET date of a fill's transaction_time, or '' when it is unparseable (never counts as pre-start).
 * @param {Object} fill
 * @returns {string}
 */
function fillEtDate(fill) {
  const t = new Date(fill.transaction_time);
  return Number.isNaN(t.getTime()) ? '' : etDate(t);
}

/**
 * @description Extracts the order kind from a client order id (`swg-` or `day-`, then `<cycle>-<kind>-<n>`). Never throws.
 * @param {Object} broker
 * @param {string} orderId
 * @returns {Promise<string>}
 */
async function orderKind(broker, orderId) {
  try {
    const o = await broker.getOrder(orderId);
    const id = String((o && o.client_order_id) || '');
    const m = agentOfClientOrderId(id) && id.match(/^[a-z]+-.+-([a-z_]+)-\d+$/);
    return m ? m[1] : 'unknown';
  } catch(err) {
    return 'unknown';
  }
}

/**
 * @description Journals order-level fills not yet recorded (legacy behavior).
 * @param {Object} broker
 * @param {Object} journal
 * @param {Object} seen - mutated
 * @returns {Promise<number>}
 */
async function journalOrderFills(broker, journal, seen) {
  if(typeof broker.getOrdersSince !== 'function') {
    return 0;
  }
  let count = 0;
  for(const o of await broker.getOrdersSince(etMidnight())) {
    if(Number(o.filled_qty) > 0 && seen[o.id] !== o.filled_qty) {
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
  return count;
}

/**
 * @description Journals order-level fills not yet recorded, apart from the reconcile (orderFills false).
 * @param {Object} p {broker (a synced AgentView), journal, stateDir}.
 * @returns {Promise<number>} how many
 */
async function recordOrderFills({broker, journal, stateDir}) {
  const seenFile = path.join(stateDir, 'fills-seen.json');
  const seen = readJsonState(seenFile, {});
  const count = await journalOrderFills(broker, journal, seen);
  writeJsonState(seenFile, seen);
  return count;
}

/**
 * @description A ledger line's key among the applied ones.
 * @param {Object} f Ledger line (see agent-view.js ledgerFills).
 * @returns {string} key
 */
const appliedKey = f => `${f.type === 'adjustment' ? 'adj' : 'act'}:${f.id}`;

/**
 * @description Applies one symbol's lines to an empty book, in order.
 * @param {Object[]} lines Ledger lines of one symbol, all valid.
 * @returns {{entry: (Object|undefined), steps: Map<string, Object>, realizedUsd: number}} the book entry left, what each
 *   line did ({realized, known: the entry before it}) by applied key, and the total realized P&L
 */
function replaySymbol(lines) {
  let book = {};
  let realizedUsd = 0;
  const steps = new Map();
  for(const f of lines) {
    const known = book[f.symbol];
    const res = applyFill(book, f);
    ({book} = res);
    steps.set(appliedKey(f), {realized: res.realized, known});
    realizedUsd += res.realized ? res.realized.pnlUsd : 0;
  }
  const entry = lines.length ? book[lines[0].symbol] : undefined;
  return {entry, steps, realizedUsd: Math.round(realizedUsd * 100) / 100};
}

/**
 * @description When each symbol was last sold at a loss: below its moving average cost, however little (nothing is rounded), or at
 *   a cost that is not known, for any of it (shares bought for nothing have none, until all of the symbol is sold). Throws when a
 *   line's time cannot be read.
 * @param {Object[]} lines Every ledger line of one agent, in order (see agent-view.js ledgerFills).
 * @returns {Object} {[symbol]: time of the fill, as the ledger has it}
 */
function lossFillTimes(lines) {
  const out = {};
  let book = {};
  const costless = new Set(); // symbols with shares that cost nothing
  for(const f of lines) {
    if(Number.isNaN(Date.parse(f.transaction_time))) {
      throw new Error('a ledger line has no readable time');
    }
    const known = book[f.symbol];
    ({book} = applyFill(book, f));
    if(f.side === 'buy' && !(Number(f.price) > 0)) {
      costless.add(f.symbol);
    }
    // Float noise of an average is not a loss.
    const isBelowCost = () => !(Number(f.price) >= known.avgCost * (1 - 1e-9));
    const isUnknown = () => !known || costless.has(f.symbol) || Number(f.qty) - known.qty > QTY_EPSILON;
    if(f.side !== 'buy' && (isUnknown() || isBelowCost())) {
      out[f.symbol] = f.transaction_time;
    }
    if(!book[f.symbol]) {
      costless.delete(f.symbol);
    }
  }
  return out;
}

/**
 * @description Symbols with a new line that belongs before one already applied (an activity Alpaca published late), and
 *   whose book entry is what the applied lines give. Their moving average has to be worked out again from the start, or
 *   the book would never agree with the ledger.
 * @param {Object[]} lines Every ledger line, in order.
 * @param {Object} applied Applied keys.
 * @param {Object} book Cost-basis book.
 * @returns {Set<string>} symbols
 */
function lateSymbols(lines, applied, book) {
  const pending = new Set();
  const late = new Set();
  for(const f of lines) {
    if(!applied[appliedKey(f)]) {
      pending.add(f.symbol);
    } else if(pending.has(f.symbol)) {
      late.add(f.symbol);
    }
  }
  return new Set([...late].filter((symbol) => {
    const {entry} = replaySymbol(lines.filter(f => f.symbol === symbol && applied[appliedKey(f)]));
    const [was, is] = [entry, book[symbol]].map(e => (e ? e.qty : 0));
    return Math.abs(was - is) <= QTY_EPSILON;
  }));
}

/**
 * @description Records new fills, updates cost basis, journals realized P&L, alerts on losses, writes cooldowns, and
 *   keeps the sleeve's realized P&L. Paper (non-dry) runs only: the first call starts the sleeve, and on that call fills
 *   dated before the start date are marked applied and journaled (fill_pre_sleeve_ignored) but otherwise ignored.
 *   The fills are the agent's whole ledger (a synced AgentView's): every line not applied yet is applied exactly once, in
 *   (time, id) order, however old it is. A line that belongs before applied ones of its symbol makes that symbol's average
 *   cost be worked out again; sales whose P&L that changes are journaled (realized_restated).
 *   A sale can be published before its purchase. One of more than is booked, in a symbol that the view calls inconsistent,
 *   waits with what follows it in that symbol: booked now, its P&L would be unknown for good.
 * @param {Object} p
 * @param {Object} p.broker A synced AgentView.
 * @param {Object} p.journal
 * @param {string} p.stateDir
 * @param {Function} p.notify - (message, {title}, meta). A loss's meta has loss: {symbol, pnlUsd, kind, isRestated}.
 * @param {Object} p.limits
 * @param {Function} [p.now]
 * @param {boolean} [p.orderFills] Journal order-level fills too, which takes a read of the orders. False: the caller does it
 *   later (recordOrderFills), and this reads nothing from Alpaca (but the order of a sale whose kind is not on record).
 * @returns {Promise<{newFills: number, losses: Object[], waiting: string[]}>} waiting: symbols with sales that are not booked
 *   until their purchases are
 */
async function reconcileFillsAndLedger(p) {
  const {broker, journal, stateDir, notify, limits, now = () => new Date(), orderFills = true} = p;
  if(typeof broker.ledgerFills !== 'function') {
    throw new Error('reconcile needs an agent view');
  }
  assertLimitsOf(getAgent(broker.agentId), limits);
  const seenFile = path.join(stateDir, 'fills-seen.json');
  const seen = readJsonState(seenFile, {});
  // cost-basis.json holds the book AND the applied activity ids as one atomic unit, so a crash can never
  // leave fills applied-but-unmarked (double apply) or marked-but-unapplied. fills-seen.json now only tracks the
  // legacy order-level `fill` journal records.
  const state = loadLedgerState(stateDir, seen);
  let {book} = state;
  const {applied, invalid, pendingCooldowns} = state;
  // The sleeve starts on the first paper reconcile and rides in the same atomic write as `applied`, so a replayed
  // fill can never add its P&L twice.
  if(!state.sleeve && !(Number.isFinite(limits.sleeveStartingCapitalUsd) && limits.sleeveStartingCapitalUsd > 0)) {
    throw new Error('limits.sleeveStartingCapitalUsd is missing; cannot start the sleeve');
  }
  const sleeveStartsNow = !state.sleeve;
  const sleeve = state.sleeve || {
    startDate: etDate(now()),
    startingCapitalUsd: limits.sleeveStartingCapitalUsd,
    realizedPnlUsd: 0,
    realizedUnknown: false,
  };
  const cooldowns = loadCooldowns(stateDir);
  let newFills = orderFills ? await journalOrderFills(broker, journal, seen) : 0;
  const losses = [];
  const ledger = broker.ledgerFills().filter(f => f && f.id !== undefined);
  const valid = ledger.filter(isValidFill);
  const late = sleeveStartsNow ? new Set() : lateSymbols(valid, applied, book);
  const inconsistent = new Set(typeof broker.inconsistentSymbols === 'function' ? broker.inconsistentSymbols() : []);
  const waiting = new Set();

  /**
   * @description Adds to the sleeve's realized P&L.
   * @param {number} usd Amount.
   */
  const addRealized = (usd) => {
    sleeve.realizedPnlUsd = Math.round((sleeve.realizedPnlUsd + usd) * 100) / 100;
  };

  /**
   * @description Journals and alerts on one realized loss, and starts its cooldown.
   * @param {Object} f Ledger line.
   * @param {Object} r Realized P&L (see applyFill).
   * @param {string} kind Order kind.
   * @param {string} alertId Alert id.
   */
  const recordLoss = (f, r, kind, alertId) => {
    const loss = {symbol: r.symbol, pnlUsd: r.pnlUsd, kind, isRestated: /:restated$/.test(alertId)};
    journal.write('realized_loss', {...r, kind, orderId: f.order_id});
    const until = addDays(etDate(new Date(f.transaction_time)), limits.lossRebuyCooldownDays);
    pendingCooldowns[f.symbol] = laterDate(pendingCooldowns[f.symbol], until);
    losses.push({...r, kind, cooldownUntil: until});
    // Notifications are at-least-once: a crash before the state write below replays the fill and re-alerts.
    notify(
      `Loss: ${r.symbol} −$${Math.abs(r.pnlUsd).toFixed(2)} (−${Math.abs(r.pnlPct).toFixed(1)}%) — ${kind}`,
      {title: 'Trader loss', thread: 'loss', priority: 'high'},
      {id: alertId, durable: true, loss},
    );
  };

  /**
   * @description Whether a line is a sale that cannot be booked until its purchase has been published.
   * @param {Object} f Ledger line.
   * @param {Object|undefined} known The symbol's book entry before it.
   * @returns {boolean} whether it is
   */
  const isAhead = (f, known) => f.side === 'sell' && inconsistent.has(f.symbol)
    && (!known || Number(f.qty) - known.qty > QTY_EPSILON);

  /**
   * @description Records what a newly applied line did. Adds nothing to the sleeve.
   * @param {Object} f Ledger line.
   * @param {Object|null} realized From applyFill.
   * @param {Object|undefined} known The symbol's book entry before it.
   */
  const recordNew = async (f, realized, known) => {
    if(f.side === 'sell' && !known) {
      journal.write('cost_basis_unknown', {symbol: f.symbol, qty: f.qty, price: f.price, orderId: f.order_id});
      // The realized amount is unknown, so sleeve cash can't be trusted until the owner repairs the ledger.
      sleeve.realizedUnknown = true;
      // Once per fill: the fill joins `applied` above and is never reprocessed (at-least-once across a crash, like
      // loss alerts). A sale with no known cost could be a loss that would otherwise go unreported.
      notify(
        `Trader: sold ${f.symbol} with unknown cost basis — check the dashboard for P&L`,
        {title: 'Trader', thread: 'loss', priority: 'high'},
        {id: `unknown_cost:${f.id}`, durable: true},
      );
    }
    if(f.side === 'sell' && known && Number(f.qty) - known.qty > QTY_EPSILON) {
      // The excess had no known cost, so its P&L is missing from the sleeve. The book update stays clamped.
      journal.write('sell_exceeds_book', {symbol: f.symbol, excessQty: Number(f.qty) - known.qty, orderId: f.order_id});
      sleeve.realizedUnknown = true;
    }
    if(realized) {
      const kind = f.kind || await orderKind(broker, f.order_id);
      journal.write('realized_pnl', {...realized, kind, orderId: f.order_id});
      if(realized.pnlUsd < 0) {
        recordLoss(f, realized, kind, `loss:${f.id}`);
      }
    }
  };

  /**
   * @description Works one symbol out again from the start of its ledger, with its late lines in their places.
   * @param {string} symbol Symbol.
   * @param {Object[]} fresh Its lines just applied.
   */
  const restate = async (symbol, fresh) => {
    const lines = valid.filter(f => f.symbol === symbol && applied[appliedKey(f)]);
    const isFresh = new Set(fresh.map(appliedKey));
    const before = replaySymbol(lines.filter(f => !isFresh.has(appliedKey(f))));
    const after = replaySymbol(lines);
    book = {...book};
    delete book[symbol];
    if(after.entry) {
      book[symbol] = after.entry;
    }
    addRealized(after.realizedUsd - before.realizedUsd);
    for(const f of lines) {
      const {realized, known} = after.steps.get(appliedKey(f));
      if(isFresh.has(appliedKey(f))) {
        // eslint-disable-next-line no-await-in-loop
        await recordNew(f, realized, known);
      } else {
        const was = before.steps.get(appliedKey(f)).realized;
        const wasUsd = was ? was.pnlUsd : 0;
        if(realized && realized.pnlUsd !== wasUsd) {
          journal.write('realized_restated', {symbol, orderId: f.order_id, qty: f.qty, wasUsd, pnlUsd: realized.pnlUsd});
          if(realized.pnlUsd < 0 && realized.pnlUsd < wasUsd) {
            recordLoss(f, realized, f.kind || 'unknown', `loss:${f.id}:restated`);
          }
        }
      }
    }
  };

  for(const symbol of [...late].filter(x => inconsistent.has(x))) {
    const lines = valid.filter(f => f.symbol === symbol);
    const {steps} = replaySymbol(lines);
    if(lines.some(f => !applied[appliedKey(f)] && isAhead(f, steps.get(appliedKey(f)).known))) {
      waiting.add(symbol);
    }
  }
  const postponed = new Map(); // late symbol -> its lines applied now
  for(const f of ledger.filter(x => !applied[appliedKey(x)])) {
    const key = appliedKey(f);
    if(!isValidFill(f)) {
      journal.write('fill_invalid', {symbol: f.symbol, side: f.side, qty: f.qty, price: f.price, id: f.id});
      if(!invalid[key]) {
        invalid[key] = true;
        notify(`Trader: unreadable fill for ${f.symbol}, check the dashboard`, {title: 'Trader', thread: 'ops'});
      }
      continue; // eslint-disable-line no-continue
    }
    if(!late.has(f.symbol) && isAhead(f, book[f.symbol])) {
      waiting.add(f.symbol);
    }
    if(waiting.has(f.symbol)) {
      continue; // eslint-disable-line no-continue
    }
    applied[key] = true;
    newFills += 1;
    // On the run that starts the sleeve, fills from before its start date belong to the old account, not the sleeve:
    // they are marked applied but never touch the book, the sleeve's P&L or the cooldowns.
    const day = fillEtDate(f);
    if(sleeveStartsNow && day && day < sleeve.startDate) {
      journal.write('fill_pre_sleeve_ignored', {symbol: f.symbol, side: f.side, qty: f.qty, time: f.transaction_time});
    } else if(late.has(f.symbol)) {
      postponed.set(f.symbol, [...postponed.get(f.symbol) || [], f]);
    } else {
      const known = book[f.symbol];
      const res = applyFill(book, f);
      ({book} = res);
      if(res.realized) {
        addRealized(res.realized.pnlUsd);
      }
      // eslint-disable-next-line no-await-in-loop
      await recordNew(f, res.realized, known);
    }
  }
  for(const [symbol, fresh] of postponed) {
    // eslint-disable-next-line no-await-in-loop
    await restate(symbol, fresh);
  }

  // Cooldowns ride inside the atomic cost-basis write as pendingCooldowns, then are merged into loss-sales.json
  // whenever that file is readable (idempotent: same dates, later wins). If it is corrupt they stay pending, so a
  // repaired file picks them up on the next reconcile.
  let pending = pendingCooldowns;
  if(Object.keys(pending).length && cooldowns === null) {
    if(losses.length) {
      journal.write('loss_sales_unreadable', {pending});
      notify(
        'Trader: loss-sales.json is unreadable, cooldowns pending. Buys stay blocked until fixed.',
        {title: 'Trader', thread: 'ops'},
      );
    }
  } else if(Object.keys(pending).length) {
    for(const [sym, day] of Object.entries(pending)) {
      cooldowns[sym] = laterDate(cooldowns[sym], day);
    }
    // Write loss-sales first; a crash before the cost-basis write below just re-merges the same dates.
    writeJsonState(path.join(stateDir, 'loss-sales.json'), cooldowns);
    pending = {};
  }
  writeJsonState(path.join(stateDir, 'cost-basis.json'), {book, applied, invalid, pendingCooldowns: pending, sleeve});
  if(orderFills) {
    writeJsonState(seenFile, seen);
  }
  return {newFills, losses, waiting: [...waiting].sort()};
}

/**
 * @description Updates the equity high-water mark and trips the sticky drawdown halt. Paper runs only (never dry runs).
 *   An unreadable high-water mark halts buys and alerts once per ET day. The monitor passes SLEEVE equity (see
 *   sleeve.js) and never calls this while the sleeve is unknown.
 * @param {Object} p
 * @param {(string|number)} p.equity - sleeve equity
 * @param {string} p.stateDir
 * @param {Object} p.limits
 * @param {Object} p.journal
 * @param {Function} p.notify
 * @returns {{hwm: (number|null), drawdownPct: (number|null), drawdownHaltActive: boolean}}
 */
function updateHighWaterMark({equity, stateDir, limits, journal, notify}) {
  const hwmFile = path.join(stateDir, 'equity-hwm.json');
  const haltFile = path.join(stateDir, 'drawdown-halt.json');
  const haltExists = fs.existsSync(haltFile);
  let hwm;
  try {
    const stored = readJsonState(hwmFile, {hwm: null}).hwm;
    hwm = Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch(err) {
    journal.write('hwm_unreadable', {error: err.message});
    alertDaily(
      {stateDir, journal, isDry: false, notify},
      'hwm_unreadable',
      'Trader: equity high-water mark unreadable \u2014 buys halted; run resume after checking',
      {thread: 'halt', priority: 'high'},
    );
    return {hwm: null, drawdownPct: null, drawdownHaltActive: true};
  }
  const eq = typeof equity === 'string' && equity.trim() === '' ? NaN : Number(equity);
  if(!Number.isFinite(eq)) {
    journal.write('hwm_unknown_equity', {equity});
    return {hwm, drawdownPct: null, drawdownHaltActive: haltExists};
  }
  if(hwm === null || eq > hwm) {
    hwm = eq;
    writeJsonState(hwmFile, {hwm});
  }
  const drawdownPct = hwm > 0 ? (hwm - eq) / hwm : 0;
  let active = haltExists;
  if(!active && eq <= hwm * (1 - limits.drawdownHaltPct)) {
    // Before the state change, so a crash in between repeats the alert instead of losing it.
    notify(
      `Drawdown halt: equity $${eq.toFixed(2)} is ${(drawdownPct * 100).toFixed(1)}% below high-water $${hwm.toFixed(2)}. `
      + 'Buying stopped until resume.',
      {title: 'Trader halt', thread: 'halt', priority: 'high'},
      {id: `drawdown_halt:${hwm}`, durable: true},
    );
    writeJsonState(haltFile, {at: new Date().toISOString(), hwm, equity: eq, drawdownPct});
    journal.write('drawdown_halt', {hwm, equity: eq, drawdownPct});
    active = true;
  }
  return {hwm, drawdownPct, drawdownHaltActive: active};
}

module.exports = {
  applyFill,
  reconcileFillsAndLedger,
  recordOrderFills,
  lossFillTimes,
  updateHighWaterMark,
  loadCooldowns,
  loadSleeve,
  unbookedAdjustments,
  QTY_EPSILON,
  writeFileAtomic,
};
