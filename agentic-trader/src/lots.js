/*
 * Fill ledger (state/ledger.jsonl) and lot matching for one agent.
 *
 * - Quantities are BigInt counts of 1e-9 shares ("units"); they are parsed from Alpaca's decimal strings without floating
 *   point, so sums are exact. They are exposed as plain decimal strings.
 * - Two cost methods live side by side, on purpose:
 *   - lots (matchLots) are first-in-first-out: every sale names the purchases it closed, its P&L and the time held;
 *   - average cost (summarize) is the moving average of ledger.js applyFill, replayed, so it agrees with cost-basis.json.
 *   The two give different P&L per sale and the same total once everything is sold.
 * - Order is always (time, id), never arrival order, and an id counts once.
 * - ledger.jsonl is append-only, one JSON object per line, fsynced. Text after the last newline is a torn write: readers
 *   ignore it and the next append removes it, unless it is a whole valid line that only lost its newline: that one counts,
 *   and the next append ends it. Any other bad line throws.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {applyFill} = require('./ledger');

const LEDGER_FILE = 'ledger.jsonl';
const QTY_DECIMALS = 9;
const PRICE_DECIMALS = 18;
const VALUE_DECIMALS = QTY_DECIMALS + PRICE_DECIMALS;
const QTY_RE = /^(\d{1,15})(?:\.(\d{1,9}))?$/;
const PRICE_RE = /^(\d{1,12})(?:\.(\d{1,18}))?$/;
const TIME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9./-]{0,31}$/;
const NS_PER_MS = 1000000n;
const NEWLINE = 10;

/**
 * @description Short, safe text of an untrusted value for an error message.
 * @param {*} v Value.
 * @returns {string} text
 */
const show = v => (typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : typeof v);

/**
 * @description Parses a matched decimal into an integer at `decimals` places.
 * @param {RegExpExecArray} m Match (whole part, fraction).
 * @param {number} decimals Places.
 * @returns {bigint} value x 10^decimals
 */
const scaled = (m, decimals) => BigInt(m[1] + (m[2] || '').padEnd(decimals, '0'));

/**
 * @description Formats an integer at `decimals` places as a plain decimal: no exponent, no trailing zeros.
 * @param {bigint} n Integer.
 * @param {number} decimals Places.
 * @returns {string} e.g. 1500000000n at 9 -> "1.5"
 */
function formatScaled(n, decimals) {
  const digits = (n < 0n ? -n : n).toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${digits.slice(0, -decimals)}${fraction ? `.${fraction}` : ''}`;
}

/**
 * @description Parses an Alpaca quantity string exactly. Throws on anything but a plain unsigned decimal with at most 9
 *   places (so: no sign, exponent, spaces, separators, or numbers).
 * @param {string} text Quantity.
 * @returns {bigint} units of 1e-9 shares
 */
function parseQty(text) {
  const m = typeof text === 'string' ? QTY_RE.exec(text) : null;
  if(!m) {
    throw new Error(`malformed quantity ${show(text)}`);
  }
  return scaled(m, QTY_DECIMALS);
}

/**
 * @description Parses a net quantity (an Alpaca position's, or a net of fills), which may start with one minus sign.
 * @param {string} text Quantity.
 * @returns {bigint} units of 1e-9 shares
 */
function parseSignedQty(text) {
  return typeof text === 'string' && text.startsWith('-') ? -parseQty(text.slice(1)) : parseQty(text);
}

/**
 * @description Formats units as Alpaca does: a plain decimal.
 * @param {bigint} units Units of 1e-9 shares.
 * @returns {string} e.g. "0.333333333"
 */
const formatQty = units => formatScaled(units, QTY_DECIMALS);

/**
 * @description Parses a price string exactly. Throws on anything but a plain unsigned decimal.
 * @param {string} text Price.
 * @returns {bigint} price x 10^18
 */
function parsePrice(text) {
  const m = typeof text === 'string' ? PRICE_RE.exec(text) : null;
  if(!m) {
    throw new Error(`malformed price ${show(text)}`);
  }
  return scaled(m, PRICE_DECIMALS);
}

/**
 * @description Value of a quantity at a price, exactly.
 * @param {bigint} units Units of 1e-9 shares.
 * @param {string} price Price.
 * @returns {string} plain decimal
 */
const valueOf = (units, price) => formatScaled(units * parsePrice(price), VALUE_DECIMALS);

/**
 * @description Parses an RFC 3339 timestamp (with a zone) to an instant, keeping every fractional digit.
 * @param {string} text Timestamp.
 * @returns {bigint} nanoseconds since 1970
 */
function parseTime(text) {
  const m = typeof text === 'string' ? TIME_RE.exec(text) : null;
  const ms = m ? Date.parse(`${m[1]}${m[3]}`) : NaN;
  if(Number.isNaN(ms)) {
    throw new Error(`malformed time ${show(text)}`);
  }
  return (BigInt(ms) * NS_PER_MS) + BigInt((m[2] || '').padEnd(9, '0'));
}

/**
 * @description True for a symbol as Alpaca writes it.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is usable
 */
const isSymbol = v => typeof v === 'string' && SYMBOL_RE.test(v);

/**
 * @description Throws unless v is a non-empty string.
 * @param {*} v Value.
 * @param {string} name Field name.
 * @returns {string} v
 */
function requireText(v, name) {
  if(typeof v !== 'string' || v === '') {
    throw new Error(`malformed ${name} ${show(v)}`);
  }
  return v;
}

/**
 * @description Throws unless v is null or a non-empty string.
 * @param {*} v Value.
 * @param {string} name Field name.
 * @returns {string|null} v
 */
const textOrNull = (v, name) => (v === null ? null : requireText(v, name));

/**
 * @description Validates one ledger line. Throws when any field is missing or malformed.
 * @param {*} line Candidate.
 * @returns {Object} the line with exactly the documented keys:
 *   fill: {v, type: 'fill', fillId, orderId, clientOrderId, agent, symbol, side, qty, price, time, planEntryId, kind};
 *   adjustment: {v, type: 'adjustment', id, agent, symbol, side, qty, price, time, reason}, plus orderId when it settles
 *   shares that order filled whose activity never appeared
 */
function validateLine(line) {
  if(!line || typeof line !== 'object' || Array.isArray(line) || line.v !== 1) {
    throw new Error('not a version 1 ledger line');
  }
  const {v, type, agent, symbol, side, qty, price, time} = line;
  if(type !== 'fill' && type !== 'adjustment') {
    throw new Error(`malformed type ${show(type)}`);
  }
  if(agent !== 'swing' && agent !== 'day') {
    throw new Error(`malformed agent ${show(agent)}`);
  }
  if(!isSymbol(symbol)) {
    throw new Error(`malformed symbol ${show(symbol)}`);
  }
  if(side !== 'buy' && side !== 'sell') {
    throw new Error(`malformed side ${show(side)}`);
  }
  if(parseQty(qty) === 0n) {
    throw new Error('malformed quantity: zero');
  }
  // An adjustment may carry a zero price (shares written off).
  if(parsePrice(price) === 0n && type === 'fill') {
    throw new Error('malformed price: zero');
  }
  parseTime(time);
  const common = {agent, symbol, side, qty, price, time};
  if(type === 'adjustment') {
    const out = {v, type, id: requireText(line.id, 'id'), ...common, reason: requireText(line.reason, 'reason')};
    return line.orderId === undefined ? out : {...out, orderId: requireText(line.orderId, 'orderId')};
  }
  return {
    v,
    type,
    fillId: requireText(line.fillId, 'fillId'),
    orderId: requireText(line.orderId, 'orderId'),
    clientOrderId: textOrNull(line.clientOrderId, 'clientOrderId'),
    ...common,
    planEntryId: textOrNull(line.planEntryId, 'planEntryId'),
    kind: textOrNull(line.kind, 'kind'),
  };
}

/**
 * @description The id of a ledger line (a fill's fillId, an adjustment's id).
 * @param {Object} line Ledger line.
 * @returns {string} id
 */
const idOf = line => (line.type === 'adjustment' ? line.id : line.fillId);

/**
 * @description Keeps the first line of each id. Fill ids and adjustment ids are separate.
 * @param {Object[]} lines Ledger lines.
 * @returns {Object[]} unique lines
 */
function uniqueLines(lines) {
  const seen = new Set();
  return lines.filter((line) => {
    const key = `${line.type === 'adjustment' ? 'adjustment' : 'fill'} ${idOf(line)}`;
    const isNew = !seen.has(key);
    seen.add(key);
    return isNew;
  });
}

/**
 * @description Unique lines in (time, id) order. Never mutates its input.
 * @param {Object[]} lines Ledger lines, in any order.
 * @returns {Object[]} ordered lines
 */
function orderedLines(lines) {
  const compare = (a, b) => {
    if(a.at !== b.at) {
      return a.at < b.at ? -1 : 1;
    }
    if(a.id === b.id) {
      return 0;
    }
    return a.id < b.id ? -1 : 1;
  };
  const keyed = uniqueLines(lines).map(line => ({line, at: parseTime(line.time), id: idOf(line)}));
  return keyed.sort(compare).map(k => k.line);
}

/**
 * @description Matches sells to buys first-in-first-out, per symbol, in (time, id) order. Adjustments count like fills.
 *   A sell bigger than the open lots closes what there is; the rest is reported in `excess` and no quantity ever goes
 *   negative. P&L here is FIFO: it differs per sale from the moving-average P&L of cost-basis.json (see summarize).
 * @param {Object[]} fills Ledger lines, in any order.
 * @returns {{open: Object[], closed: Object[], excess: Object[]}} open: {symbol, fillId, orderId, planEntryId, kind, time,
 *   qty, price}, qty being what is left; closed: {symbol, qty, buyFillId, sellFillId, buyOrderId, sellOrderId, buyPrice,
 *   sellPrice, openedAt, closedAt, heldMs, pnlUsd, planEntryId (the buy's), kind (the sell's)}, pnlUsd unrounded;
 *   excess: {symbol, fillId, qty}
 */
function matchLots(fills) {
  const queues = new Map();
  const closed = [];
  const excess = [];
  for(const line of orderedLines(fills)) {
    const queue = queues.get(line.symbol) || [];
    queues.set(line.symbol, queue);
    let left = parseQty(line.qty);
    if(line.side === 'buy') {
      queue.push({line, left});
    } else {
      while(left > 0n && queue.length) {
        const [lot] = queue;
        const take = lot.left < left ? lot.left : left;
        const gain = take * (parsePrice(line.price) - parsePrice(lot.line.price));
        closed.push({
          symbol: line.symbol,
          qty: formatQty(take),
          buyFillId: idOf(lot.line),
          sellFillId: idOf(line),
          buyOrderId: lot.line.orderId || null,
          sellOrderId: line.orderId || null,
          buyPrice: lot.line.price,
          sellPrice: line.price,
          openedAt: lot.line.time,
          closedAt: line.time,
          heldMs: Number((parseTime(line.time) - parseTime(lot.line.time)) / NS_PER_MS),
          pnlUsd: Number(formatScaled(gain, VALUE_DECIMALS)),
          planEntryId: lot.line.planEntryId || null,
          kind: line.kind || null,
        });
        left -= take;
        lot.left -= take;
        if(lot.left === 0n) {
          queue.shift();
        }
      }
      if(left > 0n) {
        excess.push({symbol: line.symbol, fillId: idOf(line), qty: formatQty(left)});
      }
    }
  }
  const open = [...queues.keys()].sort().flatMap(symbol => queues.get(symbol).map(({line, left}) => ({
    symbol,
    fillId: idOf(line),
    orderId: line.orderId || null,
    planEntryId: line.planEntryId || null,
    kind: line.kind || null,
    time: line.time,
    qty: formatQty(left),
    price: line.price,
  })));
  return {open, closed, excess};
}

/**
 * @description Everything a view needs from a ledger. Quantities are the exact sums of the open FIFO lots. Average cost
 *   and realized P&L are the moving average of ledger.js applyFill (P&L rounded to cents per sale, as the reconciler
 *   does), so they agree with cost-basis.json. Where applyFill has dropped a remainder of 1e-6 shares or less, its last
 *   known average is kept.
 * @param {Object[]} lines Ledger lines, in any order.
 * @returns {{units: Map<string, bigint>, avgCost: Map<string, number>, realizedPnlUsd: number, open: Object[],
 *   closed: Object[], excess: Object[]}} units and avgCost hold only symbols with an open quantity
 */
function summarize(lines) {
  const {open, closed, excess} = matchLots(lines);
  const units = new Map();
  for(const lot of open) {
    units.set(lot.symbol, (units.get(lot.symbol) || 0n) + parseQty(lot.qty));
  }
  let book = {};
  let realizedPnlUsd = 0;
  const lastAvg = new Map();
  for(const line of orderedLines(lines)) {
    const res = applyFill(book, line);
    ({book} = res);
    if(book[line.symbol]) {
      lastAvg.set(line.symbol, book[line.symbol].avgCost);
    }
    if(res.realized) {
      realizedPnlUsd = Math.round((realizedPnlUsd + res.realized.pnlUsd) * 100) / 100;
    }
  }
  const avgCost = new Map([...units.keys()].map(symbol => [symbol, lastAvg.get(symbol)]));
  return {units, avgCost, realizedPnlUsd, open, closed, excess};
}

/**
 * @description fsyncs a directory, so a file just created in it survives a crash.
 * @param {string} dir Directory.
 */
function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @description Whether text is one whole, valid ledger line.
 * @param {string} text Text.
 * @returns {boolean} whether it is
 */
function isWholeLine(text) {
  try {
    validateLine(JSON.parse(text));
    return true;
  } catch(err) {
    return false;
  }
}

/**
 * @description Reads an agent's ledger. Never writes. Text after the last newline that is not a whole valid line is ignored
 *   and journaled; any other malformed line throws. Duplicate ids are read once (the first line wins).
 * @param {string} stateDir State directory.
 * @param {{journal?: Object}} [opts] Journal.
 * @returns {{exists: boolean, rows: string[], lines: Object[]}} whether there is a file, its whole lines as text (for
 *   fingerprint), and its unique entries, both in file order
 */
function loadLedger(stateDir, {journal = null} = {}) {
  let content;
  try {
    content = fs.readFileSync(path.join(stateDir, LEDGER_FILE), 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return {exists: false, rows: [], lines: []};
    }
    throw err;
  }
  const rows = content.split('\n');
  const torn = rows.pop();
  if(torn && isWholeLine(torn)) {
    rows.push(torn);
  } else if(torn && journal) {
    journal.write('ledger_truncated_line', {line: rows.length + 1, length: torn.length});
  }
  const lines = uniqueLines(rows.map((row, i) => {
    try {
      return validateLine(JSON.parse(row));
    } catch(err) {
      throw new Error(`${LEDGER_FILE} line ${i + 1} is malformed: ${err.message}`);
    }
  }));
  return {exists: true, rows, lines};
}

/**
 * @description The entries of an agent's ledger. See loadLedger.
 * @param {string} stateDir State directory.
 * @param {{journal?: Object}} [opts] Journal.
 * @returns {Object[]} lines in file order ([] when there is no file)
 */
const readLedger = (stateDir, opts = {}) => loadLedger(stateDir, opts).lines;

/**
 * @description Identifies the first `count` lines of a ledger. A file that has only grown keeps the print of its start; a
 *   line lost, changed or moved among those breaks it.
 * @param {string[]} rows Whole lines as text.
 * @param {number} [count] How many.
 * @returns {{lines: number, sha256: string}} fingerprint; fewer lines than count when there are fewer rows
 */
function fingerprint(rows, count = rows.length) {
  const some = rows.slice(0, count);
  const sha256 = crypto.createHash('sha256').update(some.map(row => `${row}\n`).join('')).digest('hex');
  return {lines: some.length, sha256};
}

/**
 * @description Cuts a torn last line off an open ledger file, or ends a whole valid one that lacks its newline.
 * @param {number} fd Descriptor open for reading and writing.
 * @param {Object|null} journal Journal.
 */
function repairTail(fd, journal) {
  const {size} = fs.fstatSync(fd);
  if(size === 0) {
    return;
  }
  const last = Buffer.alloc(1);
  fs.readSync(fd, last, 0, 1, size - 1);
  if(last[0] === NEWLINE) {
    return;
  }
  const all = Buffer.alloc(size);
  let got = 0;
  while(got < size) {
    const n = fs.readSync(fd, all, got, size - got, got);
    if(n === 0) {
      throw new Error(`${LEDGER_FILE} changed while it was being repaired`);
    }
    got += n;
  }
  const keep = all.lastIndexOf(NEWLINE) + 1;
  if(isWholeLine(all.subarray(keep).toString('utf8'))) {
    fs.writeSync(fd, '\n');
    if(journal) {
      journal.write('ledger_line_repaired', {droppedBytes: 0});
    }
    return;
  }
  fs.ftruncateSync(fd, keep);
  if(journal) {
    journal.write('ledger_line_repaired', {droppedBytes: size - keep});
  }
}

/**
 * @description Appends lines to an agent's ledger in one write and fsyncs it, after removing a torn last line. Validates
 *   every line first, so a bad one writes nothing.
 * @param {string} stateDir State directory (created if missing).
 * @param {Object[]} lines Ledger lines.
 * @param {{journal?: Object}} [opts] Journal.
 */
function appendLines(stateDir, lines, {journal = null} = {}) {
  const content = lines.map(line => `${JSON.stringify(validateLine(line))}\n`).join('');
  if(!content) {
    return;
  }
  fs.mkdirSync(stateDir, {recursive: true});
  const file = path.join(stateDir, LEDGER_FILE);
  const isNew = !fs.existsSync(file);
  const fd = fs.openSync(file, 'a+');
  try {
    repairTail(fd, journal);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if(isNew) {
    fsyncDir(stateDir);
  }
}

/**
 * @description Appends one line (a fill or an adjustment) to an agent's ledger. See appendLines.
 * @param {string} stateDir State directory.
 * @param {Object} fill Ledger line.
 * @param {{journal?: Object}} [opts] Journal.
 */
function appendFill(stateDir, fill, opts = {}) {
  appendLines(stateDir, [fill], opts);
}

/**
 * @description Creates a ledger with the given lines, atomically, and never replaces one: throws if it exists.
 * @param {string} stateDir State directory.
 * @param {Object[]} lines Ledger lines (may be empty).
 */
function createLedger(stateDir, lines) {
  const content = lines.map(line => `${JSON.stringify(validateLine(line))}\n`).join('');
  const file = path.join(stateDir, LEDGER_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(stateDir, {recursive: true});
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A hard link, unlike a rename, fails when the name is taken.
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
  fsyncDir(stateDir);
}

module.exports = {
  LEDGER_FILE,
  parseQty,
  parseSignedQty,
  formatQty,
  parsePrice,
  parseTime,
  isSymbol,
  valueOf,
  validateLine,
  orderedLines,
  matchLots,
  summarize,
  loadLedger,
  readLedger,
  fingerprint,
  appendFill,
  appendLines,
  createLedger,
};
