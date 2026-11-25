/*
 * The ledger commands (`cli.js ledger ...`), for the owner: look at the books, repair them, and create swing's ledger.
 *
 * - check reads everything and writes nothing. The others change an agent's books, never the account: they read Alpaca through
 *   a broker that has nothing but reads, so no command can place or cancel an order.
 * - Every change is shown first and needs a terminal and a typed confirmation. The account lock is held while the books are
 *   read and again while they are written, not while the owner types (exits must not wait for that); what was shown must
 *   still hold then, or nothing is written.
 * - Books that are changed are copied to state/backups first.
 *
 * A --state-dir (check and migrate only) is a copy for a rehearsal: everything is written inside it.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const {checkAccount} = require('./account-check');
const {accountPhase} = require('./account-phase');
const {createAgentView, migrateSwing} = require('./agent-view');
const {getAgent} = require('./agents');
const {createAlertQueue} = require('./alert-queue');
const {PaperBroker} = require('./broker');
const {loadAlpacaPaperCredentials} = require('./credentials');
const {Journal, readJournal, redact, redactClip} = require('./journal');
const {loadSleeve, reconcileFillsAndLedger} = require('./ledger');
const {costBasisDiffs} = require('./ledger-agreement');
const {loadLimits} = require('./limits');
const {LEDGER_FILE, appendLines, fingerprint, formatQty, isSymbol, loadLedger, parsePrice, parseQty, parseTime, summarize} = require('./lots');
const {NO_NOTIFY, sendNotification, titleFor} = require('./notify');
const {AGENT_CONFIG_PATH, AGENT_DIR, RISK_LIMITS_PATH} = require('./paths');
const {CLOSE_FILE, MAX_AGE_DAYS, readCloses, writeSleeveClose} = require('./sleeve-close');
const {etDate, etMidnight} = require('./time');

const OTHER = Object.freeze({swing: 'day', day: 'swing'});
const USAGE = `usage: ledger check [--agent swing|day --state-dir DIR]
       ledger adjust --symbol S --side buy|sell --qty Q --price P [--order-id ID] --reason TEXT [--agent swing|day]
       ledger drop-held-back --key KEY --reason TEXT [--agent swing|day]
       ledger release-order --order-id ID --reason TEXT [--agent swing|day]
       ledger migrate [--apply] [--state-dir DIR]`;
// Per action: options that take a value (true: required), and flags.
const ACTIONS = Object.freeze({
  'check': {values: {'state-dir': false}, flags: []},
  'adjust': {values: {'symbol': true, 'side': true, 'qty': true, 'price': true, 'order-id': false, 'reason': true}, flags: []},
  'drop-held-back': {values: {key: true, reason: true}, flags: []},
  'release-order': {values: {'order-id': true, 'reason': true}, flags: []},
  'migrate': {values: {'state-dir': false}, flags: ['apply']},
});
// View events that belong in the real journal; the rest are notes on what every run journals anyway.
const JOURNALED = new Set(['ledger_line_repaired', 'fill_held_back_dropped', 'ledger_order_released', 'ledger_migrated']);
const MAX_REASON = 300;
const HOUR_MS = 3600e3;
const MINUTE_MS = 60e3;
const REPORT_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ---------------------------------------------------------------- arguments

/**
 * @description Throws when a value is not usable for its option.
 * @param {Object} opts Options.
 */
function checkValues({symbol, side, qty, price, reason}) {
  if(symbol !== undefined && !isSymbol(symbol)) {
    throw new Error(`--symbol: not a symbol: ${JSON.stringify(symbol.slice(0, 20))}`);
  }
  if(side !== undefined && side !== 'buy' && side !== 'sell') {
    throw new Error('--side must be buy or sell');
  }
  if(qty !== undefined && parseQty(qty) === 0n) {
    throw new Error('--qty: malformed quantity: zero');
  }
  if(price !== undefined) {
    parsePrice(price);
  }
  if(reason !== undefined && !reason.trim()) {
    throw new Error('--reason is required');
  }
}

/**
 * @description Parses the arguments after `ledger` (without --agent). Throws on anything that is not documented.
 * @param {string[]} args Arguments.
 * @returns {{action: string, opts: Object}} opts by name in camelCase; apply is a boolean
 */
function parseLedgerArgs(args) {
  const [action, ...rest] = args;
  const spec = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if(!spec) {
    throw new Error(USAGE);
  }
  const found = {};
  for(let i = 0; i < rest.length; i += 1) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : null;
    if(name === null) {
      throw new Error(`unexpected argument ${rest[i]}`);
    }
    if(name in found) {
      throw new Error(`--${name} given more than once`);
    }
    if(spec.flags.includes(name)) {
      found[name] = true;
    } else if(name in spec.values) {
      const value = rest[i + 1];
      if(value === undefined || value.startsWith('--')) {
        throw new Error(`--${name} needs a value`);
      }
      found[name] = value;
      i += 1;
    } else if(name === 'state-dir') {
      throw new Error('--state-dir is only for check and migrate: the others change an agent\'s own books');
    } else {
      throw new Error(`ledger ${action} has no --${name}`);
    }
  }
  const missing = Object.keys(spec.values).filter(name => spec.values[name] && !(name in found));
  if(missing.length) {
    throw new Error(`ledger ${action} needs ${missing.map(name => `--${name}`).join(', ')}`);
  }
  checkValues(found);
  const {'state-dir': stateDir, 'order-id': orderId, symbol, side, qty, price, key, reason} = found;
  return {
    action,
    opts: {
      stateDir,
      orderId,
      symbol,
      side,
      qty,
      price,
      key,
      reason: reason && redactClip(reason.trim(), MAX_REASON),
      apply: found.apply === true,
    },
  };
}

/**
 * @description The directory of a copy of an agent's state. Throws for this program's own directories (and anything in them or
 *   around them), for a state directory of another checkout, and where a name inside it leads elsewhere.
 * @param {string} dir As given.
 * @returns {string} real path
 */
function copyDir(dir) {
  if(!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`--state-dir: ${dir} does not exist (or is no directory)`);
  }
  const real = fs.realpathSync(dir);
  const isWithin = (a, b) => {
    const rel = path.relative(b, a);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  const home = fs.realpathSync(AGENT_DIR);
  // An agent's state directory, of any checkout, lies beside its limits.
  const isLive = fs.existsSync(path.join(real, '..', path.basename(RISK_LIMITS_PATH)));
  if(isLive || isWithin(real, home) || isWithin(home, real)) {
    throw new Error('--state-dir is for a copy, outside agentic-trader');
  }
  for(const name of ['backups', 'logs', CLOSE_FILE, LEDGER_FILE, 'cycle.lock']) {
    if(fs.lstatSync(path.join(real, name), {throwIfNoEntry: false})?.isSymbolicLink()) {
      throw new Error(`--state-dir: ${name} in it is a symbolic link`);
    }
  }
  return real;
}

// ---------------------------------------------------------------- shared

/**
 * @description A broker with nothing but the reads of another.
 * @param {Object} broker Broker.
 * @returns {Object} its get* methods
 */
function readsOf(broker) {
  const out = {mode: broker.mode};
  for(let o = broker; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    Object.getOwnPropertyNames(o).filter(name => /^get[A-Z]/.test(name) && !(name in out)).forEach((name) => {
      out[name] = (...args) => broker[name](...args);
    });
  }
  return out;
}

/**
 * @description A journal in memory that passes some events on.
 * @param {Object|null} real Journal; null keeps everything in memory.
 * @returns {{write: Function, events: Object[]}} journal
 */
function noteJournal(real = null) {
  const events = [];
  return {
    events,
    write: (event, data = {}) => {
      events.push({event, ...data});
      if(real && JOURNALED.has(event)) {
        real.write(event, data);
      }
    },
  };
}

/**
 * @description The default sender: the notify CLI of config.json.
 * @param {string} message Message.
 * @param {Object} [o] {title, thread, priority}.
 * @returns {Object} notify result
 */
function phone(message, o = {}) {
  let paths;
  try {
    ({paths} = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8')).notify || {});
  } catch(err) {
    paths = undefined;
  }
  return sendNotification(message, {...o, ...paths ? {paths} : {}});
}

/**
 * @description Asks for a typed line.
 * @param {string} text What is shown.
 * @returns {Promise<string>} what was typed
 */
function ask(text) {
  const rl = readline.createInterface({input: process.stdin, output: process.stdout});
  return new Promise((resolve) => {
    rl.question(`${text} `, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

/**
 * @description Shows a change and has it confirmed. Throws unless exactly the expected words were typed.
 * @param {Object} run Run.
 * @param {string[]} lines What is shown.
 * @param {string} words What to type.
 */
async function confirmed(run, lines, words) {
  const typed = await run.confirm([...lines, '', `Type "${words}" to go on (anything else stops):`].join('\n'));
  if(String(typed).trim() !== words) {
    throw new Error('confirmation failed: nothing was changed');
  }
}

/**
 * @description Text of a time for a file name.
 * @param {Date} t Instant.
 * @returns {string} e.g. 20261124T210000123Z
 */
const stamp = t => t.toISOString().replace(/[-:.]/g, '');

/**
 * @description Copies files of a state directory into its backups directory. Never replaces a backup.
 * @param {string} stateDir State directory.
 * @param {string[]} names Files; missing ones are left out.
 * @param {string} to Directory in backups, '' for backups itself.
 * @param {string} suffix Suffix of each copy.
 * @returns {string[]} paths written
 */
function backUp(stateDir, names, to, suffix) {
  const dir = path.join(stateDir, 'backups', to);
  fs.mkdirSync(dir, {recursive: true});
  return names.filter(name => fs.existsSync(path.join(stateDir, name))).map((name) => {
    const copy = path.join(dir, `${name}${suffix}`);
    fs.copyFileSync(path.join(stateDir, name), copy, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(copy, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return copy;
  });
}

/**
 * @description Runs fn under the account lock, with the watchdog.
 * @param {Object} run Run.
 * @param {Object|null} journal Real journal; null when nothing may be written.
 * @param {Function} fn Called with {notify}: alerts wait until the lock is free.
 * @returns {Promise<*>} fn's result
 */
function locked(run, journal, fn) {
  const isDry = journal === null;
  const notes = journal || noteJournal();
  const send = (message, o = {}) => run.notify(redact(String(message)), {...o, title: titleFor(run.agent.id, o.title)});
  const alerts = createAlertQueue(isDry ? () => NO_NOTIFY : send, notes, {stateDir: run.stateDir, isDry});
  const label = `${run.agent.id} ledger ${run.action}`;
  return accountPhase({label, stateDir: run.stateDir, journal: notes, alerts, isDry, opts: run.lock}, () => fn(alerts));
}

/**
 * @description A synced view of the run's agent.
 * @param {Object} run Run.
 * @param {Object} journal Journal.
 * @param {boolean} persist Save the sync.
 * @returns {Promise<Object>} view
 */
async function syncedView(run, journal, persist) {
  const {broker, agent, stateDir, now} = run;
  const view = createAgentView({broker, agent, stateDir, journal, now});
  await view.sync({persist});
  return view;
}

/**
 * @description The journal of a run that changes something: the agent's, or (a rehearsal) one inside the copy.
 * @param {Object} run Run.
 * @returns {Journal} journal
 */
const realJournal = ({action, logDir}) => new Journal({cycleId: `cli-ledger-${action}`, dir: logDir, echo: false});

/**
 * @description An order of the ledger's that is not settled, in words.
 * @param {Object} o From view.laggingOrders().
 * @returns {string} text
 */
function orderText(o) {
  const missing = o.missingQty === null ? 'an unknown quantity not in the ledger' : `${o.missingQty} not in the ledger`;
  const what = `${o.symbol || 'unreadable symbol'} ${o.side} ${o.qty === null ? '?' : o.qty}`;
  return `order ${o.orderId} (${o.clientOrderId}): ${what}, ${o.isOpen ? 'open' : `last seen ${o.status}`}, ${missing}`;
}

/**
 * @description A held-back row, in words.
 * @param {Object} f From view.heldBackFills().
 * @returns {string} text
 */
function rowText(f) {
  const what = `${f.symbol || 'unreadable symbol'} ${f.side || '?'} ${f.qty === null ? '?' : f.qty}`;
  return `fill held back: ${what}, ${f.time || 'no time'}, order ${f.orderId || 'unknown'} (${f.reason}); key "${f.key}"`;
}

// ---------------------------------------------------------------- check

/**
 * @description One agent's books, read and compared.
 * @param {Object} run Run, for this agent.
 * @returns {Promise<Object>} {id, view (null: no state, or unreadable), lines (what to print), problems (how many)}
 */
async function readAgent(run) {
  const {agent: {id}, stateDir} = run;
  if(!stateDir || !fs.existsSync(stateDir)) {
    return {id, view: null, hasState: false, lines: [`${id}: no state`], problems: 0};
  }
  const lines = [];
  let problems = 0;
  const wrong = (text) => {
    problems += 1;
    lines.push(`${id}: ${text}`);
  };
  let view = null;
  try {
    view = createAgentView({broker: run.broker, agent: run.agent, stateDir, journal: noteJournal(), now: run.now});
    const {newFills} = await view.sync({persist: false});
    if(newFills) {
      lines.push(`${id}: ${newFills} new fill${newFills === 1 ? '' : 's'} that the next run books`);
    }
    view.heldBackFills().forEach(f => wrong(rowText(f)));
    view.laggingOrders().forEach(o => wrong(orderText(o)));
    view.inconsistentSymbols().forEach(s => wrong(`${s} is inconsistent: it sold more than it bought, or Alpaca changed a fill`));
  } catch(err) {
    view = null;
    wrong(`cannot be read: ${err.message}`);
  }
  try {
    const saved = loadLedger(stateDir);
    const summary = summarize(saved.lines);
    const diffs = costBasisDiffs(stateDir, summary);
    const {sleeve} = loadSleeve(stateDir) || {sleeve: null};
    if(saved.exists && sleeve && sleeve.realizedUnknown) {
      // Which costBasisDiffs leaves out.
      const both = `it has ${sleeve.realizedPnlUsd}, the ledger ${summary.realizedPnlUsd}`;
      wrong(`cost-basis.json does not know its realized P&L (realizedUnknown; ${both})`);
    }
    if(!saved.exists) {
      wrong(`there is no ${LEDGER_FILE} (see ledger migrate)`);
    } else if(diffs.length) {
      wrong(`cost-basis.json and ${LEDGER_FILE} disagree: ${diffs.join('; ')}`);
    } else {
      lines.push(`${id}: cost-basis.json and ${LEDGER_FILE} agree`);
    }
  } catch(err) {
    wrong(`cost-basis.json and ${LEDGER_FILE} could not be compared: ${err.message}`);
  }
  return {id, view, hasState: true, lines, problems};
}

/**
 * @description A table, padded.
 * @param {string[][]} rows Rows.
 * @returns {string[]} lines
 */
function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  return rows.map(r => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
}

/**
 * @description Reads both agents' books and the account once.
 * @param {Object} run Run.
 * @returns {Promise<{lines: string[], problems: number}>} what to print, and how many things are wrong
 */
async function lookAtBooks(run) {
  const other = {...run, agent: getAgent(OTHER[run.agent.id]), stateDir: run.otherStateDir};
  const agents = [];
  for(const one of [run, other]) {
    // eslint-disable-next-line no-await-in-loop
    agents.push(await readAgent(one));
  }
  agents.sort((a, b) => (a.id < b.id ? 1 : -1)); // swing first
  const positions = await run.broker.getPositions();
  const lines = agents.flatMap(a => a.lines);
  let problems = agents.reduce((sum, a) => sum + a.problems, 0);
  if(agents.some(a => a.hasState && !a.view)) {
    return {lines: [...lines, 'not compared with Alpaca: an agent\'s books cannot be read'], problems};
  }
  const side = (a, name) => (a.view ? a.view[name]() : {});
  const pair = name => Object.fromEntries(agents.map(a => [a.id, side(a, name)]));
  const result = checkAccount({alpacaPositions: positions, books: pair('book'), lagging: pair('lagging')});
  const cells = result.symbols.map(s => [s.symbol, s.swing, s.day, s.lagging, s.alpaca, s.status].map(v => (v === null ? '?' : v)));
  problems += result.symbols.filter(s => s.status !== 'ok').length;
  if(result.unreadable) {
    problems += 1;
    lines.push('a position of Alpaca\'s, or what an agent has filled, cannot be read');
  }
  return {lines: [...lines, ...table([['symbol', 'swing', 'day', 'lagging', 'alpaca', 'status'], ...cells])], problems};
}

/**
 * @description ledger check. Writes nothing.
 * @param {Object} run Run.
 * @returns {Promise<number>} exit code: 1 when something is wrong
 */
async function check(run) {
  const {lines, problems} = await locked(run, null, async () => {
    const first = await lookAtBooks(run);
    // A fill between two reads looks just like a dispute.
    return first.problems ? lookAtBooks(run) : first;
  });
  lines.forEach(run.print);
  run.print(problems ? `${problems} problem${problems === 1 ? '' : 's'}` : 'all adds up');
  return problems ? 1 : 0;
}

// ---------------------------------------------------------------- adjust

/**
 * @description What is not settled in a symbol: an adjustment there must say which of these it stands for.
 * @param {Object} view Synced view.
 * @param {Object} agent Profile.
 * @param {string} symbol Symbol.
 * @param {Object[]} lines Ledger lines.
 * @returns {Object[]} {id (order id, or null), side (or null), text, order (of laggingOrders, or null), time}
 */
function outstanding(view, agent, symbol, lines) {
  const concerns = s => s === symbol || s === null;
  const mayBeOurs = owner => owner === null || owner === agent.id;
  const orders = view.laggingOrders().filter(o => concerns(o.symbol))
    .map(o => ({id: o.orderId, side: o.side, text: orderText(o), order: o, time: o.submittedAt}));
  const rows = view.heldBackFills().filter(f => concerns(f.symbol) && mayBeOurs(f.owner))
    .map(f => ({id: f.orderId, side: f.side, text: rowText(f), order: null, time: f.time}));
  const settled = new Set(lines.map(l => l.orderId));
  const dropped = view.droppedFills()
    .filter(d => d.orderId && concerns(d.symbol) && mayBeOurs(d.owner) && !settled.has(d.orderId))
    .map(d => ({id: d.orderId, side: d.side, text: `fill dropped: order ${d.orderId}; key "${d.key}"`, order: null, time: null}));
  return [...orders, ...rows, ...dropped];
}

/**
 * @description Checks --order-id against what is not settled. Throws, listing it, when the id is missing or does not fit.
 * @param {Object} p {list (from outstanding), opts, agentId}.
 * @returns {Object|null} the entry of the list the adjustment stands for
 */
function namedOrder({list, opts, agentId}) {
  const {orderId, symbol, side, qty} = opts;
  const texts = list.map(x => `\n  ${x.text}`).join('');
  if(orderId === undefined) {
    if(list.length) {
      throw new Error(`${agentId}: ${symbol} has unsettled orders or fills: say with --order-id which of them this stands for `
        + `(a row that is nobody's: drop-held-back first)${texts}`);
    }
    return null;
  }
  const named = list.find(x => x.id === orderId);
  if(!named) {
    const none = texts || ' (there are none)';
    throw new Error(`${agentId}: --order-id ${redactClip(orderId, 60)} is not one of the unsettled ones in ${symbol}${none}`);
  }
  if(named.side !== null && named.side !== side) {
    throw new Error(`${agentId}: order ${orderId} is a ${named.side}, not a ${side}${texts}`);
  }
  const {order} = named;
  if(order && order.isOpen) {
    throw new Error(`${agentId}: order ${orderId} is still open: its fills will come, or it can be cancelled in the dashboard`);
  }
  // What a finished order filled is known; one that vanished while it was open may have filled all it was for.
  const most = order && (order.isFinal ? order.missingQty : order.qty);
  if(most && parseQty(qty) > parseQty(most)) {
    throw new Error(`${agentId}: only ${most} of order ${orderId} can be missing${texts}`);
  }
  return named;
}

/**
 * @description When an adjustment happened: when its order filled (or was sent), so that lots and averages come out as they
 *   would have.
 * @param {Object} run Run.
 * @param {Object|null} named From namedOrder.
 * @returns {Promise<string|null>} timestamp; null when unknown
 */
async function adjustmentTime(run, named) {
  if(!named) {
    return null;
  }
  const nowMs = run.now().getTime();
  const candidates = [named.time];
  if(named.order) {
    try {
      const o = await run.broker.getOrder(named.id);
      candidates.unshift(o && o.id === named.id ? o.filled_at : null);
    } catch(err) {
      // what is known of it has to do
    }
  }
  const isUsable = (t) => {
    try {
      return parseTime(t) <= BigInt(nowMs) * 1000000n;
    } catch(err) {
      return false;
    }
  };
  return candidates.find(isUsable) || null;
}

/**
 * @description Figures of one symbol, in words.
 * @param {Object} summary From summarize, or a view's.
 * @param {string} symbol Symbol.
 * @returns {{qty: string, text: string}} quantity, and the line shown
 */
function figures(summary, symbol) {
  const qty = formatQty(summary.units.get(symbol) || 0n);
  const avg = summary.avgCost.get(symbol);
  const cost = avg === undefined ? 'none' : `$${Number(avg.toFixed(6))}`;
  return {qty, text: `${qty} shares, average cost ${cost}, realized P&L of all symbols $${summary.realizedPnlUsd.toFixed(2)}`};
}

/**
 * @description Fingerprint of values.
 * @param {Array} values JSON values.
 * @returns {string} sha256
 */
const printOf = values => fingerprint(values.map(v => JSON.stringify(v))).sha256;

/**
 * @description Works out an adjustment without writing anything. Throws when it must not be made.
 * @param {Object} run Run.
 * @returns {Promise<Object>} {line, time (when it happened; null: now), before, after, diffs, named, books, token}: books is the
 *   fingerprint of the ledger it was based on, token of everything
 */
async function planAdjustment(run) {
  const {agent, stateDir, opts} = run;
  const loaded = loadSleeve(stateDir);
  if(!loaded || !loaded.sleeve) {
    throw new Error(`${agent.id}: the sleeve has not started (no cost-basis.json)`);
  }
  if(!loadLedger(stateDir).exists) {
    throw new Error(`${agent.id}: there is no ${LEDGER_FILE}: run ledger migrate first`);
  }
  const view = await syncedView(run, noteJournal(), false);
  const lines = view.ledgerLines();
  const {symbol, side, qty, price, reason} = opts;
  const named = namedOrder({list: outstanding(view, agent, symbol, lines), opts, agentId: agent.id});
  const time = await adjustmentTime(run, named);
  const line = {
    v: 1,
    type: 'adjustment',
    id: `adj-${stamp(run.now())}-${crypto.randomBytes(3).toString('hex')}`,
    agent: agent.id,
    symbol,
    side,
    qty: formatQty(parseQty(qty)),
    price,
    time: time || run.now().toISOString(),
    reason,
    ...named ? {orderId: named.id} : {},
  };
  const [before, after] = [lines, [...lines, line]].map(summarize);
  const excess = ({excess: list}) => list.filter(e => e.symbol === symbol)
    .reduce((sum, e) => sum + parseQty(e.qty), 0n);
  if(excess(after) > excess(before)) {
    throw new Error(`${agent.id}: that would make the quantity of ${symbol} negative (it has ${figures(before, symbol).qty})`);
  }
  const books = printOf(lines);
  const token = printOf([books, time, named ? named.text : '']);
  const diffs = costBasisDiffs(stateDir, summarize(loadLedger(stateDir).lines));
  return {line, time, before: figures(before, symbol), after: figures(after, symbol), diffs, named, books, token};
}

/**
 * @description ledger adjust.
 * @param {Object} run Run.
 * @returns {Promise<number>} exit code
 */
async function adjust(run) {
  const {agent, stateDir, logDir, opts, onStep} = run;
  const {limits} = run.loadLimits();
  const shown = await locked(run, null, () => planAdjustment(run));
  const {symbol, side, price, reason} = opts;
  const {line, time, before, after, diffs, named} = shown;
  await confirmed(run, [
    `Adjustment of the ${agent.id} agent's books (${stateDir})`,
    `  ${side} ${line.qty} ${symbol} at $${price}, dated ${time || 'now'}`,
    ...named ? [`  for ${named.text}`] : [],
    `  reason: ${reason}`,
    `  before -> ${symbol}: ${before.text}`,
    `  after  -> ${symbol}: ${after.text}`,
    ...diffs.length ? [`  NOTE: cost-basis.json and ${LEDGER_FILE} disagree already: ${diffs.join('; ')}`] : [],
    '  No order is placed or cancelled.',
  ], `${symbol} ${line.qty}`);
  const journal = realJournal(run);
  return locked(run, journal, async (alerts) => {
    const changed = new Error('the books changed while you were typing: nothing was adjusted. Run the command again');
    const again = await planAdjustment(run);
    if(again.token !== shown.token) {
      throw changed;
    }
    backUp(stateDir, [LEDGER_FILE, 'cost-basis.json'], '', `.${stamp(run.now())}`)
      .forEach(file => run.print(`backup: ${file}`));
    onStep('backup');
    const notes = noteJournal(journal);
    // What Alpaca has filled meanwhile goes in first, as in any run.
    const saved = await syncedView(run, notes, true);
    if(printOf(saved.ledgerLines()) !== again.books) {
      throw changed;
    }
    run.append(stateDir, [again.line], {journal: notes});
    let left;
    try {
      journal.write('ledger_adjusted', {
        id: again.line.id,
        symbol,
        side,
        qty: line.qty,
        price,
        orderId: line.orderId || null,
        time: again.line.time,
        reason,
        beforeQty: before.qty,
        afterQty: after.qty,
      });
      onStep('append');
      const view = await syncedView(run, notes, true);
      await reconcileFillsAndLedger({broker: view, journal, stateDir, notify: alerts.notify, limits, now: run.now});
      left = costBasisDiffs(stateDir, view.ledgerSummary());
    } catch(err) {
      throw new Error(`the adjustment is in the ledger, but cost-basis.json was not updated (${err.message}): the next run `
        + 'does it. Do not repeat the command');
    }
    run.print(`${agent.id}: adjusted (journal: ${logDir})`);
    if(left.length) {
      run.print(`${agent.id}: cost-basis.json and ${LEDGER_FILE} still disagree: ${left.join('; ')}`);
    }
    return left.length ? 1 : 0;
  });
}

// ---------------------------------------------------------------- drop-held-back and release-order

/**
 * @description The held-back row with a key (or a fill id). Throws, listing the rows, when there is none.
 * @param {Object} view Synced view.
 * @param {Object} run Run.
 * @returns {Object} row of heldBackFills()
 */
function heldBackRow(view, {agent, opts: {key}}) {
  const rows = view.heldBackFills();
  const row = rows.find(f => f.key === key) || rows.find(f => f.key === `id ${key}`);
  if(!row) {
    const texts = rows.map(f => `\n  ${rowText(f)}`).join('');
    throw new Error(`${agent.id}: no fill with key "${redactClip(key, 200)}" is held back${texts || ' (none is)'}`);
  }
  return row;
}

/**
 * @description ledger drop-held-back.
 * @param {Object} run Run.
 * @returns {Promise<number>} exit code
 */
async function dropHeldBack(run) {
  const {agent, opts: {reason}} = run;
  const shown = await locked(run, null, async () => heldBackRow(await syncedView(run, noteJournal(), false), run));
  await confirmed(run, [
    `Drop a held-back fill of the ${agent.id} agent's, for good`,
    `  ${rowText(shown)}`,
    '  It is never counted, and blocks nothing any more. If it was this agent\'s after all, its order shows as unsettled until',
    '  ledger adjust --order-id settles it.',
    `  reason: ${reason}`,
  ], `drop ${shown.symbol || 'row'}`);
  const journal = realJournal(run);
  return locked(run, journal, async () => {
    const notes = noteJournal(journal);
    const view = await syncedView(run, notes, true);
    const row = heldBackRow(view, run);
    view.dropHeldBack({key: row.key, reason});
    await syncedView(run, notes, true);
    run.print(`${agent.id}: dropped`);
    return 0;
  });
}

/**
 * @description ledger release-order.
 * @param {Object} run Run.
 * @returns {Promise<number>} exit code
 */
async function releaseOrder(run) {
  const {agent, opts: {orderId, reason}} = run;
  const shown = await locked(run, null, async () => {
    const view = await syncedView(run, noteJournal(), false);
    const checked = await view.checkRelease(orderId);
    return {...checked, text: orderText(view.laggingOrders().find(o => o.orderId === orderId))};
  });
  const missing = shown.missingQty === '0' ? null : shown.missingQty;
  await confirmed(run, [
    `Release an order of the ${agent.id} agent's: it no longer reserves shares`,
    `  ${shown.text}`,
    `  ${shown.why}`,
    ...missing ? [`  NOTE: ${missing} share${missing === '1' ? '' : 's'} of it filled and ${missing === '1' ? 'is' : 'are'} not in the ledger. `
      + `To count them, stop here and use ledger adjust --order-id ${orderId}`] : [],
    `  reason: ${reason}`,
  ], `release ${shown.symbol || 'order'}`);
  const journal = realJournal(run);
  return locked(run, journal, async () => {
    const notes = noteJournal(journal);
    const view = await syncedView(run, notes, true);
    await view.releaseOrder({orderId, reason});
    await syncedView(run, notes, true);
    run.print(`${agent.id}: released`);
    return 0;
  });
}

// ---------------------------------------------------------------- migrate

/**
 * @description The newest daily report's recorded sleeve equity.
 * @param {string} reportDir Reports directory.
 * @param {string} today ET date.
 * @returns {{day: string, file: string, equityUsd: (number|null)}|null} null when there is no report
 */
function newestReport(reportDir, today) {
  let names = [];
  try {
    names = fs.readdirSync(reportDir);
  } catch(err) {
    return null;
  }
  const days = names.map(n => REPORT_FILE_RE.exec(n)).filter(Boolean).map(m => m[1]).filter(d => d <= today)
    .sort();
  if(!days.length) {
    return null;
  }
  const day = days.pop();
  const file = path.join(reportDir, `${day}.json`);
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch(err) {
    // it says nothing then
  }
  const equity = report && report.day === day ? report.sleeveEquityUsd : null;
  return {day, file, equityUsd: typeof equity === 'number' && Number.isFinite(equity) && equity > 0 ? equity : null};
}

/**
 * @description When a report was made: its file's time, but not after the last report its day's journal has (the file may have
 *   been copied since).
 * @param {{day: string, file: string}} report Report.
 * @param {string} logDir Journal directory.
 * @returns {number} ms
 */
function reportMadeAt({day, file}, logDir) {
  const journaled = readJournal(day, logDir).filter(r => r.event === 'report').map(r => Date.parse(r.ts)).filter(Number.isFinite);
  return Math.min(fs.statSync(file).mtimeMs, ...journaled.length ? [Math.max(...journaled)] : []);
}

/**
 * @description When a day's session closes, from Alpaca's calendar.
 * @param {Object} broker Broker.
 * @param {string} day ET date.
 * @returns {Promise<number|null>} ms; null without a session, or when it cannot be known
 */
async function closeTime(broker, day) {
  try {
    const row = (await broker.getCalendar(day, day)).find(r => r && r.date === day);
    const m = CLOCK_RE.exec(row.close);
    return etMidnight(new Date(`${day}T12:00:00Z`)).getTime() + (Number(m[1]) * HOUR_MS) + (Number(m[2]) * MINUTE_MS);
  } catch(err) {
    return null;
  }
}

/**
 * @description What sleeve-close.json would be seeded with, so that buys need not wait for the first daily report.
 * @param {Object} run Run.
 * @returns {Promise<{close: (Object|null), text: string}>} {date, equityUsd} or null, and what to say about it
 */
async function closeSeed(run) {
  const {stateDir, reportDir, reportLogDir, broker} = run;
  const now = run.now();
  const today = etDate(now);
  const wait = why => ({close: null, text: `${CLOSE_FILE}: not seeded: ${why}; buys will wait for the next daily report`});
  let closes;
  try {
    closes = readCloses(stateDir);
  } catch(err) {
    return wait(`the one that is there cannot be read (${err.message})`);
  }
  if(closes.length) {
    return {close: null, text: `${CLOSE_FILE}: left as it is (${closes[0].date}, $${closes[0].equityUsd})`};
  }
  const report = newestReport(reportDir, today);
  if(!report) {
    return wait(`there is no daily report in ${reportDir}`);
  }
  const name = `the newest daily report (${report.day})`;
  if(report.equityUsd === null) {
    return wait(`${name} has no sleeve equity`);
  }
  if(report.day < loadSleeve(stateDir).sleeve.startDate) {
    return wait(`${name} is from before the sleeve started`);
  }
  if(report.day === today) {
    const closesAt = await closeTime(broker, today);
    if(closesAt === null) {
      return wait(`${name} is from today, and today's close cannot be told`);
    }
    if(now.getTime() < closesAt || reportMadeAt(report, reportLogDir) < closesAt) {
      return wait(`${name} was made before today's close`);
    }
  }
  const close = {date: report.day, equityUsd: report.equityUsd};
  const oldest = etDate(new Date(Date.parse(`${today}T12:00:00Z`) - (MAX_AGE_DAYS * 24 * HOUR_MS)));
  const note = report.day < oldest ? `, but that is more than ${MAX_AGE_DAYS} days ago: buys will wait for the next daily report` : '';
  return {close, text: `${CLOSE_FILE}: seeded with $${close.equityUsd}, the sleeve's equity in ${name}${note}`};
}

/**
 * @description The proof of a migration, in words.
 * @param {Object} result From migrateSwing.
 * @returns {string[]} lines
 */
function proofLines({fills, proof}) {
  const {symbols, realizedPnlUsd: ours, costBasisRealizedPnlUsd: theirs, isRealizedCompared} = proof;
  return [
    `${LEDGER_FILE}: ${fills} fill${fills === 1 ? '' : 's'}; fills = cost-basis.json:`,
    ...symbols.map(s => `  ${s.symbol}: quantity ${s.qty} = ${s.costBasisQty}; average cost ${s.avgCost} = ${s.costBasisAvgCost}`),
    ...symbols.length ? [] : ['  no positions on either side'],
    isRealizedCompared ? `  realized P&L: ${ours} = ${theirs}`
      : `  realized P&L: ${ours}; cost-basis.json does not know its own (realizedUnknown), so it is not compared`,
  ];
}

/**
 * @description ledger migrate.
 * @param {Object} run Run.
 * @returns {Promise<number>} exit code
 */
async function migrate(run) {
  const {stateDir, opts: {apply}, broker, now, onStep} = run;
  const dry = () => migrateSwing({broker, stateDir, now, isDry: true});
  const shown = await locked(run, null, async () => ({...await dry(), seed: await closeSeed(run)}));
  const lines = [`Migration of the swing agent's books (${stateDir})`, ...proofLines(shown), shown.seed.text];
  if(!apply) {
    lines.forEach(run.print);
    run.print('dry run: nothing was written (--apply writes it)');
    return 0;
  }
  await confirmed(run, [...lines, 'A backup of the state directory\'s files is made first.'], 'migrate swing');
  const journal = realJournal(run);
  return locked(run, journal, async () => {
    const again = {...await dry(), seed: await closeSeed(run)};
    const isSame = again.sha256 === shown.sha256 && JSON.stringify(again.seed) === JSON.stringify(shown.seed);
    if(!isSame) {
      throw new Error('ledger migration refused: something has changed since it was shown. Run the command again');
    }
    const files = fs.readdirSync(stateDir, {withFileTypes: true}).filter(e => e.isFile()).map(e => e.name)
      .filter(name => name !== 'cycle.lock');
    const saved = backUp(stateDir, files, `migrate.${stamp(now())}`, '');
    run.print(`backup: ${path.dirname(saved[0])}`);
    onStep('backup');
    // First: without a ledger it means nothing yet, and a migration that stops here can be made again.
    if(shown.seed.close) {
      writeSleeveClose(stateDir, shown.seed.close);
      journal.write('sleeve_close_seeded', shown.seed.close);
    }
    onStep('close');
    await migrateSwing({broker, stateDir, now, journal: noteJournal(journal), expect: shown.sha256});
    lines.slice(1).forEach(run.print);
    run.print('swing: migrated');
    return 0;
  });
}

// ---------------------------------------------------------------- entry

const COMMANDS = Object.freeze({check, adjust, 'drop-held-back': dropHeldBack, 'release-order': releaseOrder, migrate});

/**
 * @description Runs one ledger command.
 * @param {Object} p
 * @param {Object} p.agent Profile from getAgent.
 * @param {string[]} p.args Arguments after `ledger`, without --agent.
 * @param {boolean} p.isTTY Whether there is a terminal to ask at.
 * @param {Object} [p.deps] For tests: broker, dirs ({stateDir, otherStateDir, logDir, reportDir}), print, confirm, notify,
 *   loadLimits, now, lock (see accountPhase), append, onStep.
 * @returns {Promise<number>} exit code
 */
async function runLedger({agent, args, isTTY, deps = {}}) {
  const {action, opts} = parseLedgerArgs(args);
  const isWriting = action !== 'check' && (action !== 'migrate' || opts.apply);
  if(isWriting && !isTTY) {
    throw new Error(`ledger ${action}${action === 'migrate' ? ' --apply' : ''} requires an interactive terminal (no TTY detected)`);
  }
  if(action === 'migrate' && agent !== getAgent('swing')) {
    throw new Error('only swing has books to migrate');
  }
  const home = {
    stateDir: agent.stateDir,
    otherStateDir: getAgent(OTHER[agent.id]).stateDir,
    logDir: agent.logDir,
    reportDir: agent.reportDir,
    ...deps.dirs,
  };
  const copy = opts.stateDir === undefined ? null : copyDir(opts.stateDir);
  let {broker} = deps;
  if(!broker) {
    const creds = loadAlpacaPaperCredentials();
    if(!creds) {
      throw new Error('Alpaca paper credentials not found');
    }
    broker = new PaperBroker(creds);
  }
  const run = {
    agent,
    action,
    opts,
    ...home,
    // Where the reports' own journal is: read only.
    reportLogDir: home.logDir,
    ...copy ? {stateDir: copy, logDir: path.join(copy, 'logs')} : {},
    broker: readsOf(broker),
    print: deps.print || (line => console.log(line)),
    confirm: deps.confirm || ask,
    notify: deps.notify || phone,
    loadLimits: deps.loadLimits || (() => loadLimits({agent})),
    now: deps.now || (() => new Date()),
    lock: deps.lock || {},
    append: deps.append || appendLines,
    onStep: deps.onStep || (() => {}),
  };
  return COMMANDS[action](run);
}

module.exports = {runLedger, parseLedgerArgs, USAGE};
