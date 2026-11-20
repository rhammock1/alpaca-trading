/*
 * Ledger: cost basis, realized P&L, loss alerts, loss-rebuy cooldowns and the equity high-water mark.
 * Fill reconciliation lives here; cycle.js keeps a thin wrapper.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {etDate, etMidnight} = require('./time');

const QTY_EPSILON = 1e-6;
const DAY_MS = 24 * 60 * 60 * 1000;
const FILL_LOOKBACK_DAYS = 5;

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
  const pnlUsd = (price - cur.avgCost) * sold;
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
 * @returns {Object} {[symbol]: 'YYYY-MM-DD'}
 */
function loadCooldowns(stateDir) {
  try {
    return readJsonState(path.join(stateDir, 'loss-sales.json'), {});
  } catch(err) {
    return {};
  }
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
 * @description Extracts the order kind from a client order id (`swg-<cycle>-<kind>-<n>`). Never throws.
 * @param {Object} broker
 * @param {string} orderId
 * @returns {Promise<string>}
 */
async function orderKind(broker, orderId) {
  try {
    const o = await broker.getOrder(orderId);
    const id = String((o && o.client_order_id) || '');
    return id.startsWith('swg-') && id.split('-')[2] ? id.split('-')[2] : 'unknown';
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
 * @description Records new fills, updates cost basis, journals realized P&L, alerts on losses, writes cooldowns.
 * @param {Object} p
 * @param {Object} p.broker
 * @param {Object} p.journal
 * @param {string} p.stateDir
 * @param {Function} p.notify - (message, {title})
 * @param {Object} p.limits
 * @param {Function} [p.now]
 * @returns {Promise<{newFills: number, losses: Object[]}>}
 */
async function reconcileFillsAndLedger({broker, journal, stateDir, notify, limits, now = () => new Date()}) {
  const seenFile = path.join(stateDir, 'fills-seen.json');
  const seen = readJsonState(seenFile, {});
  let book = readJsonState(path.join(stateDir, 'cost-basis.json'), {});
  const cooldowns = loadCooldowns(stateDir);
  let newFills = await journalOrderFills(broker, journal, seen);
  const losses = [];

  const since = new Date(now().getTime() - (FILL_LOOKBACK_DAYS * DAY_MS));
  const fills = (await broker.getFillActivitiesSince(since))
    .filter(f => f && f.id !== undefined && !seen[`act:${f.id}`])
    .sort((a, b) => String(a.transaction_time).localeCompare(String(b.transaction_time)));

  for(const f of fills) {
    seen[`act:${f.id}`] = true;
    newFills += 1;
    const known = book[f.symbol];
    const res = applyFill(book, f);
    ({book} = res);
    if(f.side === 'sell' && !known) {
      journal.write('cost_basis_unknown', {symbol: f.symbol, qty: f.qty, price: f.price, orderId: f.order_id});
    }
    if(res.realized) {
      const r = res.realized;
      // eslint-disable-next-line no-await-in-loop
      const kind = await orderKind(broker, f.order_id);
      journal.write('realized_pnl', {...r, kind, orderId: f.order_id});
      if(r.pnlUsd < 0) {
        journal.write('realized_loss', {...r, kind, orderId: f.order_id});
        const until = addDays(etDate(new Date(f.transaction_time)), limits.lossRebuyCooldownDays);
        if(!cooldowns[f.symbol] || cooldowns[f.symbol] < until) {
          cooldowns[f.symbol] = until;
        }
        losses.push({...r, kind, cooldownUntil: until});
        notify(
          `Loss: ${r.symbol} −$${Math.abs(r.pnlUsd).toFixed(2)} (−${Math.abs(r.pnlPct).toFixed(1)}%) — ${kind}`,
          {title: 'Trader loss'},
        );
      }
    }
  }

  // Persist basis and cooldowns before marking fills seen, so a crash re-processes instead of dropping.
  writeJsonState(path.join(stateDir, 'cost-basis.json'), book);
  if(losses.length) {
    writeJsonState(path.join(stateDir, 'loss-sales.json'), cooldowns);
  }
  writeJsonState(seenFile, seen);
  return {newFills, losses};
}

/**
 * @description Updates the equity high-water mark and trips the sticky drawdown halt.
 * @param {Object} p
 * @param {(string|number)} p.equity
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
    writeJsonState(haltFile, {at: new Date().toISOString(), hwm, equity: eq, drawdownPct});
    journal.write('drawdown_halt', {hwm, equity: eq, drawdownPct});
    notify(
      `Drawdown halt: equity $${eq.toFixed(2)} is ${(drawdownPct * 100).toFixed(1)}% below high-water $${hwm.toFixed(2)}. `
      + 'Buying stopped until resume.',
      {title: 'Trader halt'},
    );
    active = true;
  }
  return {hwm, drawdownPct, drawdownHaltActive: active};
}

module.exports = {applyFill, reconcileFillsAndLedger, updateHighWaterMark, loadCooldowns, QTY_EPSILON};
