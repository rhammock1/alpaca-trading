/*
 * The history commands:
 *
 *   history sync                                             the agents' files into the database (launchd: every 15 min)
 *   history trades [--agent swing|day] [--since D] [--symbol S]   trades and adjustments; both agents unless --agent
 *   history summary [--agent swing|day] [--since D]               figures by agent
 *
 * Trading never needs any of it. A sync that finds no database says so in its log and, once a day, on the phone, and
 * the next one catches up. Its own state (when it last told the phone) is in history-state/: it writes nothing of an
 * agent's.
 */

const fs = require('fs');
const path = require('path');
const {getAgent} = require('../src/agents');
const {isSymbol} = require('../src/lots');
const {sendNotification} = require('../src/notify');
const {AGENT_CONFIG_PATH, AGENT_DIR} = require('../src/paths');
const {etDate} = require('../src/time');
const {DATABASE, HOST, PORT, openHistory} = require('./db');
const {readSummary, readTrades, summaryText, tradesText} = require('./queries');
const {hideClip} = require('./redact');
const {historyFiles, isLost, syncHistory} = require('./sync');

const HISTORY_STATE_DIR = path.join(AGENT_DIR, 'history-state');
const ALERT_FILE = 'last-alert.json';
const USAGE = 'history: usage: history sync | history trades [--agent swing|day] [--since YYYY-MM-DD] [--symbol S] '
  + '| history summary [--agent swing|day] [--since YYYY-MM-DD]';
const CREATE_COMMAND = `/Applications/Postgres.app/Contents/Versions/latest/bin/createdb -h ${HOST} -p ${PORT} ${DATABASE}`;
const QUERIES = {
  trades: {options: ['--agent', '--since', '--symbol'], read: readTrades, show: tradesText},
  summary: {options: ['--agent', '--since'], read: readSummary, show: summaryText},
};
// Why a connection is refused: (error's code) -> what the owner can do.
const HINTS = {
  '3D000': `; create it once: ${CREATE_COMMAND}`,
  '28000': '; allow it in Postgres.app\'s permission prompt (README, "Trade history")',
};

/**
 * @description An error on one line, redacted.
 * @param {Error} err Error.
 * @returns {string} text
 */
function lineOf(err) {
  const {code, message} = err;
  const isSaid = code === undefined || code === 'PG_NOT_INSTALLED' || String(message).includes(code);
  return hideClip(`${isSaid ? '' : `${code} `}${message}`, 200).replace(/\s+/g, ' ').trim();
}

/**
 * @description Sends to the phone as the trader does (swing's notify.paths).
 * @param {string} message Message.
 * @param {Object} o See sendNotification.
 * @returns {Object} its result
 */
function notifyOwner(message, o) {
  let paths;
  try {
    ({paths} = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8')).notify);
  } catch(err) {
    // the default ones
  }
  return sendNotification(message, {...o, paths});
}

const DEFAULTS = {
  connect: openHistory,
  files: historyFiles,
  now: () => new Date(),
  print: line => console.log(line),
  printError: line => console.error(line),
  notify: notifyOwner,
  stateDir: HISTORY_STATE_DIR,
};

/**
 * @description Tells the owner, at most once a day whatever it is about. Never throws.
 * @param {Object} deps Dependencies.
 * @param {string} message Message.
 */
function alertOnceADay({now, notify, stateDir}, message) {
  const file = path.join(stateDir, ALERT_FILE);
  const date = etDate(now());
  try {
    const last = JSON.parse(fs.readFileSync(file, 'utf8'));
    if(last && last.date === date) {
      return;
    }
  } catch(err) {
    // never, or not known: at worst it is said twice
  }
  try {
    const res = notify(message, {title: 'Trader history', thread: 'ops'});
    // One that timed out may have arrived.
    if(res && res.sent === false && !res.timedOut) {
      return;
    }
    fs.mkdirSync(stateDir, {recursive: true});
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({date})}\n`);
    fs.renameSync(temp, file);
  } catch(err) {
    // The log has it.
  }
}

/**
 * @description Why the database is no good, and what can be done.
 * @param {Error} err Error.
 * @returns {string} text
 */
const reasonOf = err => `the database cannot be reached (${lineOf(err)}${HINTS[err.code] || ''})`;

/**
 * @description A sync without a database: no failure, the next one catches up.
 * @param {Object} deps Dependencies.
 * @param {Error} err What the connection said.
 * @returns {number} exit code
 */
function unreachable(deps, err) {
  const reason = reasonOf(err);
  deps.print(`${deps.now().toISOString()} history: ${reason}; the next run catches up`);
  alertOnceADay(deps, `Trade history: ${reason}. Trading is not affected; the history catches up once it can.`);
  return 0;
}

/**
 * @description A sync that failed for a reason that will not mend by itself.
 * @param {Object} deps Dependencies.
 * @param {Error} err Why.
 * @returns {number} exit code
 */
function failed(deps, err) {
  deps.printError(`history: ${lineOf(err)}`);
  alertOnceADay(deps, `Trade history: ${lineOf(err)}. Trading is not affected.`);
  return 1;
}

/**
 * @description Whether a refused connection only says that the database is not there, or not allowed, yet.
 * @param {Error} err What the connection said.
 * @returns {boolean} whether it does
 */
const isAway = err => isLost(err) || Object.hasOwn(HINTS, String(err.code));

/**
 * @description Syncs on an open connection.
 * @param {Object} deps Dependencies.
 * @param {Object} db Database.
 * @returns {Promise<number>} exit code
 */
async function syncOn(deps, db) {
  const {print, printError, now} = deps;
  const result = await syncHistory({files: deps.files(), db, now: now()});
  if(result.status === 'locked') {
    print(`${now().toISOString()} history: another sync is under way`);
    return 0;
  }
  if(result.error !== undefined) {
    const err = Object.assign(new Error(result.error), {code: result.code});
    return result.status === 'unreachable' ? unreachable(deps, err) : failed(deps, err);
  }
  const {changed, rows, malformed, errors} = result;
  print(`${now().toISOString()} history: ${changed} files changed, ${rows} rows, ${malformed} lines that cannot be read`);
  const said = errors.map(({agent, file, error: message, code}) => `${agent} ${file}: ${lineOf({code, message})}`);
  said.forEach(line => printError(`history: ${line}`));
  if(errors.length) {
    const what = `${errors.length} ${errors.length === 1 ? 'file' : 'files'}`;
    alertOnceADay(deps, `Trade history: ${what} could not be stored (${said[0]}). Trading is not affected.`);
  }
  return errors.length ? 1 : 0;
}

/**
 * @description history sync.
 * @param {Object} deps Dependencies.
 * @returns {Promise<number>} exit code
 */
async function sync(deps) {
  let connection;
  try {
    connection = await deps.connect();
  } catch(err) {
    return isAway(err) ? unreachable(deps, err) : failed(deps, err);
  }
  try {
    return await syncOn(deps, connection.db);
  } catch(err) {
    // Before any file: the connection, or the tables.
    return isLost(err) ? unreachable(deps, err) : failed(deps, err);
  } finally {
    await connection.close();
  }
}

/**
 * @description Prints what a query finds.
 * @param {string} name trades or summary.
 * @param {Object} q Its options.
 * @param {Object} deps Dependencies.
 * @returns {Promise<number>} exit code
 */
async function query(name, q, deps) {
  const {read, show} = QUERIES[name];
  let connection;
  try {
    connection = await deps.connect();
  } catch(err) {
    deps.printError(`history: ${isAway(err) ? reasonOf(err) : lineOf(err)}`);
    return 1;
  }
  try {
    deps.print(show(await read(connection.db, q)));
    return 0;
  } catch(err) {
    deps.printError(`history: ${err.code === '42P01' ? 'there is nothing in it yet: run history sync' : lineOf(err)}`);
    return 1;
  } finally {
    await connection.close();
  }
}

/**
 * @description True for a date that exists.
 * @param {string} v Candidate.
 * @returns {boolean} whether it is one
 */
function isDate(v) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : new Date(NaN);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(v);
}

/**
 * @description Reads a query's options. Throws on anything else.
 * @param {string} name Command.
 * @param {string[]} args Its arguments.
 * @returns {{agent?: string, since?: string, symbol?: string}} options
 */
function optionsOf(name, args) {
  const {options} = QUERIES[name];
  const q = {};
  for(let i = 0; i < args.length; i += 2) {
    const [option, value] = [args[i], args[i + 1]];
    const key = option.slice(2);
    if(!options.includes(option) || value === undefined || Object.hasOwn(q, key)) {
      throw new Error(USAGE);
    }
    q[key] = key === 'symbol' ? value.toUpperCase() : value;
  }
  if(q.agent !== undefined && !['swing', 'day'].map(id => getAgent(id).id).includes(q.agent)) {
    throw new Error('history: --agent needs swing or day');
  }
  if(q.since !== undefined && !isDate(q.since)) {
    throw new Error('history: --since needs a date (YYYY-MM-DD)');
  }
  if(q.symbol !== undefined && !isSymbol(q.symbol)) {
    throw new Error('history: --symbol needs a symbol');
  }
  return q;
}

/**
 * @description Runs a history command. Throws on bad arguments.
 * @param {Object} p
 * @param {string[]} p.args Arguments after "history".
 * @param {Object} [p.deps] For tests: see DEFAULTS.
 * @returns {Promise<number>} exit code
 */
async function runHistory({args, deps = {}}) {
  const [name, ...rest] = args;
  const all = {...DEFAULTS, ...deps};
  if(name === 'sync' && !rest.length) {
    return sync(all);
  }
  if(!Object.hasOwn(QUERIES, String(name))) {
    throw new Error(USAGE);
  }
  return query(name, optionsOf(name, rest), all);
}

module.exports = {ALERT_FILE, HISTORY_STATE_DIR, runHistory};
