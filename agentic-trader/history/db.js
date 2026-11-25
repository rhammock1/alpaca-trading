/*
 * The connection to the trade history, and nothing else: the only file of the trader that names pg (the npm client of
 * Postgres), and it loads it only when a connection is asked for.
 *
 * Where it connects is fixed here: this Mac's own Postgres, one database, as the user of this process, without a
 * password. Nothing in the environment, ~/.pgpass or a config file changes that: pg would read PG* variables for
 * whatever it is not told, so they are taken out of this process's environment first.
 */

const os = require('os');

const HOST = '127.0.0.1';
const PORT = 5432;
const DATABASE = 'trader_history';
const TIMEOUT_MS = 3000;
// The server's timeout comes first; this one is for a server that no longer answers.
const QUERY_TIMEOUT_MS = 4000;
const IDLE_TIMEOUT_MS = 30000;
const CLOSE_MS = 1000;
const ENV_RE = /^(PG|NODE_PG)/;

/**
 * @description Loads pg.
 * @returns {Object} pg
 */
// eslint-disable-next-line global-require, import/no-unresolved
const loadPg = () => require('pg');

/**
 * @description The settings of a connection. Each is set, so pg looks for none elsewhere.
 * @returns {Object} settings
 */
const settings = () => ({
  host: HOST,
  port: PORT,
  database: DATABASE,
  user: os.userInfo().username,
  // Called only when the server asks for one. (pg would look in ~/.pgpass.)
  password: () => {
    throw new Error('the history database asks for a password: it must trust this user on this Mac');
  },
  ssl: false,
  connectionTimeoutMillis: TIMEOUT_MS,
  statement_timeout: TIMEOUT_MS,
  query_timeout: QUERY_TIMEOUT_MS,
  lock_timeout: TIMEOUT_MS,
  idle_in_transaction_session_timeout: IDLE_TIMEOUT_MS,
  application_name: 'trader-history',
  client_encoding: 'UTF8',
  options: '-c search_path=public',
});

/**
 * @description A database on one connection.
 * @param {Object} client Connected pg client.
 * @returns {{query: Function, transaction: Function}} query(text, params) gives {rows, rowCount}; transaction(fn,
 *   {readOnly}) calls fn with {query}, commits what it did and returns what it returned, or rolls back and throws what
 *   it threw
 */
function databaseOf(client) {
  const query = async (text, params) => {
    const {rows, rowCount} = await client.query(text, params);
    return {rows, rowCount};
  };
  const transaction = async (fn, {readOnly = false} = {}) => {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    let out;
    try {
      out = await fn({query});
    } catch(err) {
      try {
        await client.query('ROLLBACK');
      } catch(e) {
        // The first error says more.
      }
      throw err;
    }
    // Postgres answers COMMIT with ROLLBACK when a statement in it failed.
    const {command} = await client.query('COMMIT');
    if(command !== 'COMMIT') {
      throw new Error('the transaction was rolled back');
    }
    return out;
  };
  return {query, transaction};
}

/**
 * @description Ends a connection, also one that no longer answers.
 * @param {Object} client pg client.
 * @param {number} waitMs Longest wait for a proper end.
 */
async function closeClient(client, waitMs) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  try {
    await Promise.race([client.end(), late]);
  } catch(err) {
    // It is gone either way.
  } finally {
    clearTimeout(timer);
    if(client.connection && client.connection.stream) {
      client.connection.stream.destroy();
    }
  }
}

/**
 * @description Connects. Throws PG_NOT_INSTALLED (code) without pg, else what the connection says.
 * @param {Object} [o] For tests.
 * @param {Function} [o.load] Loads pg.
 * @param {number} [o.closeMs] Longest wait for a proper end.
 * @returns {Promise<{db: Object, close: Function}>} see databaseOf; close() never throws
 */
async function openHistory({load = loadPg, closeMs = CLOSE_MS} = {}) {
  Object.keys(process.env).filter(k => ENV_RE.test(k)).forEach((k) => {
    delete process.env[k];
  });
  let pg;
  try {
    pg = load();
  } catch(err) {
    if(err.code !== 'MODULE_NOT_FOUND') {
      throw err;
    }
    throw Object.assign(new Error('the npm package pg is not installed: run npm install'), {code: 'PG_NOT_INSTALLED'});
  }
  const client = new pg.Client(settings());
  // A connection lost between statements: the next statement fails.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch(err) {
    await closeClient(client, closeMs);
    throw err;
  }
  return {db: databaseOf(client), close: () => closeClient(client, closeMs)};
}

module.exports = {DATABASE, HOST, PORT, TIMEOUT_MS, openHistory};
