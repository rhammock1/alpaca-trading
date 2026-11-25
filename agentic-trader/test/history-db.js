/*
 * A database for the history tests: node's own SQLite, in memory, behind the interface of history/db.js ({query,
 * transaction}). It runs the real schema.sql and the real statements, so primary keys, NOT NULL, upserts and rollbacks
 * are really enforced, and it is as strict as Postgres where SQLite is not:
 * - columns have their Postgres type: numeric is kept as the text it was given (never as a float), and text that
 *   Postgres would refuse (a number that is not one, a bad time, bad JSON, NUL, lone surrogates) is refused;
 * - a number that is no safe integer is refused as a parameter: amounts are passed as text;
 * - after an error in a transaction nothing more is accepted in it; a read-only transaction refuses to write;
 * - advisory locks belong to a connection.
 */

const fs = require('fs');
const path = require('path');
const {DatabaseSync} = require('node:sqlite'); // eslint-disable-line import/no-unresolved

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', 'history', 'schema.sql'), 'utf8');
const NUMERIC_RE = /^-?\d+(\.\d+)?$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const TYPE_RE = /^ {2}([a-z_]+) (text|numeric|jsonb|boolean|bigint|integer|timestamptz)\b/gm;

// What a column's values look like, by name: no two tables give one name two types.
const TYPES = new Map([...SCHEMA.matchAll(TYPE_RE)].map(m => [m[1], m[2]]));
const TABLES = [...SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)].map(m => m[1]);

/**
 * @description An error as Postgres gives it.
 * @param {string} code SQLSTATE.
 * @param {string} message Message.
 * @returns {Error} error
 */
const pgError = (code, message) => Object.assign(new Error(message), {code});

/**
 * @description The statement as SQLite wants it.
 * @param {string} sql Statement(s) for Postgres.
 * @returns {string} statement(s)
 */
function translate(sql) {
  if(!/^\s*(--.*\n|\s)*CREATE TABLE/.test(sql)) {
    return sql.replace(/\$(\d+)/g, '?$1');
  }
  return sql.replace(TYPE_RE, (line, column, type) => {
    const check = {
      numeric: `CHECK (${column} IS NULL OR is_numeric(${column}))`,
      timestamptz: `CHECK (${column} IS NULL OR is_time(${column}))`,
      jsonb: `CHECK (${column} IS NULL OR json_valid(${column}))`,
      boolean: `CHECK (${column} IS NULL OR ${column} IN (0, 1))`,
    }[type] || '';
    const stored = ['text', 'numeric', 'timestamptz', 'jsonb'].includes(type) ? 'text' : 'integer';
    return `  ${column} ${stored} ${check}`;
  });
}

/**
 * @description A parameter as Postgres would take it.
 * @param {*} v Value.
 * @returns {*} value for SQLite
 */
function bind(v) {
  if(v === null) {
    return null;
  }
  if(typeof v === 'boolean') {
    return v ? 1 : 0;
  }
  if(typeof v === 'number') {
    if(!Number.isSafeInteger(v)) {
      throw pgError('22000', `a float as a parameter: ${v}`);
    }
    return v;
  }
  if(typeof v !== 'string') {
    throw pgError('22000', `a parameter that is ${typeof v}`);
  }
  if(v.includes('\u0000') || !v.isWellFormed()) {
    throw pgError('22021', 'invalid byte sequence for encoding "UTF8"');
  }
  return v;
}

/**
 * @description A value as node-postgres gives it back.
 * @param {string} column Column.
 * @param {*} v Value from SQLite.
 * @returns {*} value
 */
function shown(column, v) {
  if(v === null) {
    return null;
  }
  const make = {
    boolean: x => x === 1,
    timestamptz: x => new Date(x),
    jsonb: x => JSON.parse(x),
    bigint: x => String(x),
  }[TYPES.get(column)];
  return make ? make(v) : v;
}

/** One server: its tables and its advisory locks. connect() gives connections to it. */
class MemoryServer {
  /** Makes an empty database. */
  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.function('is_numeric', {deterministic: true}, v => (typeof v === 'string' && NUMERIC_RE.test(v) ? 1 : 0));
    this.sqlite.function('is_time', {deterministic: true}, v => (
      typeof v === 'string' && TIME_RE.test(v) && !Number.isNaN(Date.parse(v)) ? 1 : 0));
    this.locks = new Map(); // key -> connection
    this.statements = [];
    this.writes = 0;
    this.failOn = () => null; // (sql, params) => Error to throw instead
    this.before = async () => {}; // (sql, params): runs first
  }

  /**
   * @description Every row of every table, as stored, in a stable order.
   * @param {string[]} [but] Tables to leave out.
   * @returns {Object} table -> rows
   */
  dump(but = []) {
    return Object.fromEntries(TABLES.filter(t => !but.includes(t)).map((t) => {
      const rows = this.sqlite.prepare(`SELECT * FROM ${t}`).all().map(r => JSON.stringify(r)).sort();
      return [t, rows.map(r => JSON.parse(r))];
    }));
  }

  /**
   * @description Rows of a table, as stored.
   * @param {string} sql A SELECT.
   * @returns {Object[]} rows
   */
  all(sql) {
    return this.sqlite.prepare(sql).all().map(r => ({...r}));
  }

  /**
   * @description A connection.
   * @returns {{query: Function, transaction: Function, close: Function}} as history/db.js gives
   */
  connect() {
    const me = {state: 'idle', isReadOnly: false};
    const query = async (sql, params = []) => {
      await this.before(sql, params);
      this.statements.push({sql, params});
      const injected = this.failOn(sql, params);
      if(me.state === 'aborted') {
        throw pgError('25P02', 'current transaction is aborted');
      }
      try {
        if(injected) {
          throw injected;
        }
        return this.run(me, sql, params);
      } catch(err) {
        if(me.state === 'open') {
          me.state = 'aborted';
        }
        throw err;
      }
    };
    const transaction = async (fn, {readOnly = false} = {}) => {
      if(this.inTransaction) {
        throw new Error('the memory database has one transaction at a time');
      }
      this.inTransaction = true;
      this.sqlite.exec('BEGIN');
      Object.assign(me, {state: 'open', isReadOnly: readOnly});
      try {
        const out = await fn({query});
        if(me.state === 'aborted') {
          throw pgError('25P02', 'the transaction was aborted');
        }
        this.sqlite.exec('COMMIT');
        return out;
      } catch(err) {
        this.sqlite.exec('ROLLBACK');
        throw err;
      } finally {
        Object.assign(me, {state: 'idle', isReadOnly: false});
        this.inTransaction = false;
      }
    };
    const close = async () => {
      [...this.locks].filter(([, who]) => who === me).forEach(([key]) => this.locks.delete(key));
    };
    return {query, transaction, close};
  }

  /**
   * @description Runs one statement.
   * @param {Object} me Connection.
   * @param {string} sql Statement.
   * @param {*[]} params Parameters.
   * @returns {{rows: Object[], rowCount: number}} result
   */
  run(me, sql, params) {
    const values = params.map(bind);
    const lock = /^SELECT pg_(try_advisory_lock|advisory_unlock)\(\$1\) AS ([a-z]+)$/.exec(sql);
    if(lock) {
      const key = String(values[0]);
      const holder = this.locks.get(key);
      const isDone = lock[1] === 'advisory_unlock' ? holder === me : holder === undefined || holder === me;
      if(isDone) {
        this.locks[lock[1] === 'advisory_unlock' ? 'delete' : 'set'](key, me);
      }
      return {rows: [{[lock[2]]: isDone}], rowCount: 1};
    }
    const isRead = /^\s*SELECT\b/.test(sql);
    if(!isRead && me.isReadOnly) {
      throw pgError('25006', 'cannot execute in a read-only transaction');
    }
    if(!isRead) {
      this.writes += 1;
    }
    try {
      if(/^\s*(--.*\n|\s)*CREATE TABLE/.test(sql)) {
        this.sqlite.exec(translate(sql));
        return {rows: [], rowCount: 0};
      }
      if(/;\s*\S/.test(sql.replace(/'[^']*'/g, ''))) {
        throw pgError('42601', 'cannot insert multiple commands into a prepared statement');
      }
      const count = new Set(sql.match(/\$\d+/g) || []).size;
      if(count !== values.length) {
        throw pgError('08P01', `${values.length} parameters for a statement with ${count}`);
      }
      const statement = this.sqlite.prepare(translate(sql));
      if(!isRead) {
        return {rows: [], rowCount: Number(statement.run(...values).changes)};
      }
      const rows = statement.all(...values);
      const asShown = r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, shown(k, v)]));
      return {rows: rows.map(asShown), rowCount: rows.length};
    } catch(err) {
      throw err.code && /^[0-9A-Z]{5}$/.test(err.code) ? err : pgError('23514', err.message);
    }
  }
}

module.exports = {MemoryServer, TABLES, TYPES, pgError};
