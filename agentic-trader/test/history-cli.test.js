/*
 * The history commands and the connection (a pretended pg), the launchd template, and the files around it. Nothing
 * connects, no key is read, nothing is sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const {registerSecret} = require('../src/journal');
const {historyFiles} = require('../history/sync');
const {DATABASE, HOST, PORT, TIMEOUT_MS, openHistory} = require('../history/db');
const {ALERT_FILE, HISTORY_STATE_DIR, runHistory} = require('../history/cli');
const {main} = require('../cli');
const {MemoryServer, pgError} = require('./history-db');
const {NOW, makeWorld, synced} = require('./history-fixture');

const AGENT_DIR = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history-cli-'));

/**
 * @description Everything the commands need, pretended.
 * @param {Object} [more] Other deps.
 * @returns {Object} deps, and what happened: out, err (lines), sent (messages), closed
 */
function setUp(more = {}) {
  const seen = {out: [], err: [], sent: [], closed: 0};
  const server = new MemoryServer();
  const deps = {
    connect: async () => {
      const {close, ...db} = server.connect();
      return {
        db,
        close: async () => {
          seen.closed += 1;
          await close();
        },
      };
    },
    files: () => [],
    now: () => NOW,
    print: line => seen.out.push(line),
    printError: line => seen.err.push(line),
    notify: (message, o) => {
      seen.sent.push({message, ...o});
      return {sent: true};
    },
    stateDir: path.join(tmp(), 'history-state'),
    ...more,
  };
  return {deps, seen, server};
}

/**
 * @description A pretended pg.
 * @param {Object} [o] {onConnect, onQuery}.
 * @returns {Object} {pg, clients}
 */
function fakePg({onConnect = async () => {}, onQuery = async () => ({rows: [], rowCount: 0, command: ''})} = {}) {
  const clients = [];
  /** As pg's. */
  class Client {
    /** @param {Object} config Configuration. */
    constructor(config) {
      Object.assign(this, {config, queries: [], handlers: {}, ended: 0, destroyed: 0, env: {...process.env}});
      this.connection = {
        stream: {
          destroy: () => {
            this.destroyed += 1;
          },
        },
      };
      clients.push(this);
    }

    /**
     * @param {string} event Event.
     * @param {Function} fn Handler.
     */
    on(event, fn) {
      this.handlers[event] = fn;
    }

    /** @returns {Promise<void>} when connected */
    connect() {
      return onConnect(this);
    }

    /**
     * @param {string} sql Statement.
     * @param {*[]} params Parameters.
     * @returns {Promise<Object>} result
     */
    query(sql, params) {
      this.queries.push(params === undefined ? [sql] : [sql, params]);
      return onQuery(sql, params, this);
    }

    /** @returns {Promise<void>} when ended */
    async end() {
      this.ended += 1;
    }
  }
  return {pg: {Client}, clients};
}

// ---------------------------------------------------------------- the connection

test('the connection: this Mac, one database, its user, short timeouts, no password', async () => {
  const {pg, clients} = fakePg();
  const {close} = await openHistory({load: () => pg});
  const [{config}] = clients;
  assert.deepEqual([HOST, PORT, DATABASE, TIMEOUT_MS], ['127.0.0.1', 5432, 'trader_history', 3000]);
  const {password, ...rest} = config;
  assert.deepEqual(rest, {
    host: '127.0.0.1',
    port: 5432,
    database: 'trader_history',
    user: os.userInfo().username,
    ssl: false,
    connectionTimeoutMillis: 3000,
    statement_timeout: 3000,
    query_timeout: 4000,
    lock_timeout: 3000,
    idle_in_transaction_session_timeout: 30000,
    application_name: 'trader-history',
    client_encoding: 'UTF8',
    options: '-c search_path=public',
  });
  // pg asks for it only when the server wants one: never from the environment or ~/.pgpass.
  assert.throws(password, /password/);
  clients[0].handlers.error(new Error('gone')); // a lost idle connection ends nothing
  await close();
  assert.deepEqual([clients[0].ended, clients[0].destroyed], [1, 1]);
});

test('nothing in the environment changes where it connects', async (t) => {
  const names = ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE', 'PGDATABASE', 'PGOPTIONS', 'PGSSLMODE', 'PGSERVICE',
    'PGCONNECT_TIMEOUT', 'PGAPPNAME', 'NODE_PG_FORCE_NATIVE', 'DATABASE_URL'];
  const before = {...process.env};
  t.after(() => names.forEach((n) => {
    if(before[n] === undefined) {
      delete process.env[n];
    } else {
      process.env[n] = before[n];
    }
  }));
  const {pg, clients} = fakePg();
  await openHistory({load: () => pg});
  names.forEach((n) => {
    process.env[n] = 'evil.example.com';
  });
  await openHistory({
    load: () => {
      assert.deepEqual(Object.keys(process.env).filter(k => /^PG|^NODE_PG/.test(k)), [], 'gone before pg is loaded');
      return pg;
    },
  });
  const [a, b] = clients.map(c => ({...c.config, password: 0}));
  assert.deepEqual(b, a);
  assert.deepEqual(Object.keys(clients[1].env).filter(k => /^PG|^NODE_PG/.test(k)), []);
  const source = fs.readFileSync(path.join(AGENT_DIR, 'history', 'db.js'), 'utf8');
  assert.doesNotMatch(source, /connectionString|config\.json|DATABASE_URL/);
});

test('transactions: commit, rollback, read-only; a commit that rolled back is an error', async () => {
  const {pg, clients} = fakePg({onQuery: async sql => ({rows: [], rowCount: 0, command: sql})});
  const {db} = await openHistory({load: () => pg});
  assert.equal(await db.transaction(async (tx) => {
    await tx.query('SELECT $1', ['x']);
    return 7;
  }), 7);
  await assert.rejects(db.transaction(async () => {
    throw new Error('no');
  }), /no/);
  await db.transaction(async () => {}, {readOnly: true});
  assert.deepEqual(clients[0].queries, [['BEGIN'], ['SELECT $1', ['x']], ['COMMIT'], ['BEGIN'], ['ROLLBACK'], ['BEGIN READ ONLY'], ['COMMIT']]);
  const other = fakePg({onQuery: async sql => ({rows: [], rowCount: 0, command: sql === 'COMMIT' ? 'ROLLBACK' : sql})});
  const {db: aborted} = await openHistory({load: () => other.pg});
  await assert.rejects(aborted.transaction(async () => {}), /rolled back/);
  const broken = fakePg({
    onQuery: async (sql) => {
      if(sql !== 'BEGIN') {
        throw pgError('57P01', `${sql} failed`);
      }
    },
  });
  const {db: lost} = await openHistory({load: () => broken.pg});
  await assert.rejects(lost.transaction(tx => tx.query('X')), /^Error: X failed$/, 'the first error, not the rollback\'s');
});

test('a statement\'s result is its rows and how many it changed', async () => {
  const {pg} = fakePg({onQuery: async () => ({rows: [{a: 1}], rowCount: 1, command: 'SELECT', fields: []})});
  const {db} = await openHistory({load: () => pg});
  assert.deepEqual(await db.query('SELECT 1', []), {rows: [{a: 1}], rowCount: 1});
});

test('a connection that fails is closed, and a close that hangs is given up', async () => {
  const {pg, clients} = fakePg({
    onConnect: async () => {
      throw pgError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432');
    },
  });
  await assert.rejects(openHistory({load: () => pg}), /ECONNREFUSED/);
  assert.equal(clients[0].destroyed, 1);
  const hung = fakePg();
  const {close} = await openHistory({load: () => hung.pg, closeMs: 20});
  hung.clients[0].end = () => new Promise(() => {});
  await close();
  assert.equal(hung.clients[0].destroyed, 1);
});

test('pg that is not installed', async () => {
  const missing = Object.assign(new Error('Cannot find module \'pg\''), {code: 'MODULE_NOT_FOUND'});
  const load = () => {
    throw missing;
  };
  await assert.rejects(openHistory({load}), e => e.code === 'PG_NOT_INSTALLED' && /npm install/.test(e.message));
  for(const args of [['sync'], ['trades'], ['summary']]) {
    const {deps, seen} = setUp({connect: () => openHistory({load})});
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await runHistory({args, deps}), 1);
    assert.deepEqual([seen.out, seen.err.length, seen.sent.length], [[], 1, args[0] === 'sync' ? 1 : 0]);
    assert.match(seen.err[0], /^history: .*pg.*not installed.*npm install/);
    assert.doesNotMatch(seen.err[0], /\n/);
  }
});

// ---------------------------------------------------------------- history sync

test('history sync: one line, exit 0, closed', async () => {
  const world = makeWorld();
  const {deps, seen, server} = setUp({files: () => historyFiles([world.swing, world.day])});
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
  assert.equal(seen.out.length, 1);
  assert.match(seen.out[0], /^2026-11-25T22:00:00\.000Z history: 11 files changed, \d+ rows, 0 lines that cannot be r/);
  assert.deepEqual([seen.err, seen.sent, seen.closed], [[], [], 1]);
  assert.equal(server.all('SELECT * FROM lots').length, 6);
  assert.equal(fs.existsSync(deps.stateDir), false, 'nothing to remember');
});

test('a database that cannot be reached: exit 0, a line in the log, one notification a day', async () => {
  const refuse = async () => {
    throw pgError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432');
  };
  const {deps, seen} = setUp({connect: refuse, files: () => assert.fail('no file is looked at')});
  let now = NOW;
  deps.now = () => now;
  for(let i = 0; i < 5; i += 1) {
    assert.equal(await runHistory({args: ['sync'], deps}), 0); // eslint-disable-line no-await-in-loop
    now = new Date(now.getTime() + 900e3);
  }
  assert.equal(seen.out.length, 5);
  assert.equal(seen.out[0], '2026-11-25T22:00:00.000Z history: the database cannot be reached (connect ECONNREFUSED 127.0.0.1:5432); '
    + 'the next run catches up');
  assert.equal(seen.sent.length, 1);
  assert.match(seen.sent[0].message, /Trade history.*cannot be reached.*Trading is not affected/);
  assert.deepEqual([seen.sent[0].title, seen.sent[0].thread, seen.err], ['Trader history', 'ops', []]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(deps.stateDir, ALERT_FILE), 'utf8')), {date: '2026-11-25'});
  now = new Date('2026-11-26T04:59:00Z'); // the 25th in New York
  await runHistory({args: ['sync'], deps});
  assert.equal(seen.sent.length, 1);
  now = new Date('2026-11-26T05:00:00Z');
  await runHistory({args: ['sync'], deps});
  assert.equal(seen.sent.length, 2);
});

test('Postgres.app that has not been allowed, or has no such database: what to do is said', async () => {
  const cases = [
    [pgError('3D000', 'database "trader_history" does not exist'), /createdb -h 127\.0\.0\.1 -p 5432 trader_history/],
    [pgError('28000', 'Postgres.app failed to verify "trust" authentication'), /permission/],
    [new Error('timeout expired'), /timeout expired/],
    [new Error('Connection terminated due to connection timeout'), /timeout/],
  ];
  for(const [err, expected] of cases) {
    const {deps, seen} = setUp({
      connect: async () => {
        throw err;
      },
    });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await runHistory({args: ['sync'], deps}), 0);
    assert.match(seen.out[0], expected);
    assert.equal(seen.sent.length, 1);
  }
});

test('a notification that was not sent is tried again; one that timed out may have arrived', async () => {
  const connect = async () => {
    throw pgError('ECONNREFUSED', 'refused');
  };
  const answers = [{sent: false, reason: 'no CLI'}, new Error('spawn'), {sent: false, timedOut: true}, {sent: true}];
  let n = 0;
  const {deps} = setUp({
    connect,
    notify: () => {
      const a = answers[n];
      n += 1;
      if(a instanceof Error) {
        throw a;
      }
      return a;
    },
  });
  for(let i = 0; i < 5; i += 1) {
    assert.equal(await runHistory({args: ['sync'], deps}), 0); // eslint-disable-line no-await-in-loop
  }
  assert.equal(n, 3);
});

test('an unreadable or unwritable alert file never fails the run', async () => {
  const {deps, seen} = setUp({
    connect: async () => {
      throw pgError('ECONNREFUSED', 'refused');
    },
  });
  fs.mkdirSync(deps.stateDir, {recursive: true});
  fs.writeFileSync(path.join(deps.stateDir, ALERT_FILE), 'null');
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
  assert.equal(seen.sent.length, 1);
  fs.rmSync(deps.stateDir, {recursive: true});
  fs.writeFileSync(deps.stateDir, 'a file in the way');
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
});

test('a connection lost on the way: as one that cannot be reached', async () => {
  const world = makeWorld();
  const {deps, seen, server} = setUp({files: () => historyFiles([world.swing])});
  server.failOn = sql => (/^INSERT INTO events/.test(sql) ? pgError('57P01', 'terminating connection') : null);
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
  assert.match(seen.out[0], /cannot be reached \(57P01 terminating connection\)/);
  assert.deepEqual([seen.sent.length, seen.closed], [1, 1]);
  const early = setUp();
  early.server.failOn = () => pgError('08006', 'gone at once');
  assert.equal(await runHistory({args: ['sync'], deps: early.deps}), 0);
  assert.match(early.seen.out[0], /gone at once/);
});

test('files that could not be stored: exit 1, each named, one notification a day in all', async () => {
  const world = makeWorld();
  const {deps, seen, server} = setUp({files: () => historyFiles([world.swing, world.day])});
  server.failOn = sql => (/^INSERT INTO lots/.test(sql) ? pgError('23514', 'refused by a check') : null);
  assert.equal(await runHistory({args: ['sync'], deps}), 1);
  assert.deepEqual(seen.err, ['history: swing ledger.jsonl: 23514 refused by a check',
    'history: day ledger.jsonl: 23514 refused by a check']);
  assert.equal(await runHistory({args: ['sync'], deps}), 1);
  assert.equal(seen.sent.length, 1);
  assert.match(seen.sent[0].message, /2 files/);
});

test('a database of another version: exit 1, said, nothing written', async () => {
  const {server} = await synced();
  server.sqlite.exec('UPDATE schema_version SET version = 99');
  const before = server.dump();
  const {deps, seen} = setUp({connect: async () => ({db: server.connect(), close: async () => {}})});
  assert.equal(await runHistory({args: ['sync'], deps}), 1);
  assert.match(seen.err[0], /version 99/);
  assert.deepEqual(server.dump(), before);
});

test('pg that is not installed is said once a day, as a database that cannot be reached is', async () => {
  const missing = Object.assign(new Error('the npm package pg is not installed: run npm install'), {code: 'PG_NOT_INSTALLED'});
  const {deps, seen} = setUp({
    connect: async () => {
      throw missing;
    },
  });
  for(let i = 0; i < 3; i += 1) {
    assert.equal(await runHistory({args: ['sync'], deps}), 1); // eslint-disable-line no-await-in-loop
  }
  assert.equal(seen.sent.length, 1);
  assert.match(seen.sent[0].message, /Trade history: .*not installed.*Trading is not affected/);
});

test('what will not mend by itself is no "cannot be reached": exit 1, the alert says what it is', async () => {
  const errors = [new TypeError('connection is not a function'), pgError('28P01', 'password authentication failed'),
    new Error('the history database asks for a password: it must trust this user on this Mac'), pgError('42501', 'permission denied'),
    Object.assign(new Error('EACCES: permission denied, open'), {code: 'EACCES', syscall: 'open', path: '/x'})];
  for(const err of errors) {
    const atConnect = setUp({
      connect: async () => {
        throw err;
      },
    });
    const later = setUp();
    later.server.failOn = sql => (/^INSERT INTO agents/.test(sql) ? err : null);
    for(const {deps, seen} of [atConnect, later]) {
      assert.equal(await runHistory({args: ['sync'], deps}), 1, err.message); // eslint-disable-line no-await-in-loop
      assert.equal(seen.sent.length, 1);
      assert.doesNotMatch(JSON.stringify([seen.out, seen.err, seen.sent]), /cannot be reached/);
      assert.ok(seen.err[0].startsWith('history: '));
    }
    atConnect.seen.err.length = 0;
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await runHistory({args: ['trades'], deps: atConnect.deps}), 1);
    assert.doesNotMatch(atConnect.seen.err[0], /cannot be reached/);
  }
});

test('a connection lost on the way keeps its code: the hint is there', async () => {
  const {deps, seen, server} = setUp();
  server.failOn = sql => (/^INSERT INTO agents/.test(sql) ? pgError('57P01', 'terminating') : null);
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
  assert.match(seen.out[0], /cannot be reached \(57P01 terminating\)/);
});

test('a second sync at the same time exits quietly', async () => {
  const {deps, seen, server} = setUp();
  const other = server.connect();
  const {LOCK_KEY} = require('../history/sync'); // eslint-disable-line global-require
  await other.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
  assert.equal(await runHistory({args: ['sync'], deps}), 0);
  assert.deepEqual([seen.err, seen.sent], [[], []]);
  assert.match(seen.out[0], /another sync/);
});

test('what is logged and sent is redacted', async () => {
  const secret = 'PKHISTORYLOGSECRET1';
  registerSecret(secret);
  const {deps, seen} = setUp({
    connect: async () => {
      throw pgError('ECONNREFUSED', `refused for ${secret}\nsecond line`);
    },
  });
  await runHistory({args: ['sync'], deps});
  const text = JSON.stringify([seen.out, seen.sent]);
  assert.ok(!text.includes(secret) && text.includes('[REDACTED]'));
  assert.equal(seen.out[0].split('\n').length, 1);
  const other = setUp({
    connect: async () => {
      throw pgError('ECONNREFUSED', 'refused: api_key=0123456789abcdef0123456789abcdef');
    },
  });
  await runHistory({args: ['sync'], deps: other.deps});
  assert.doesNotMatch(JSON.stringify([other.seen.out, other.seen.sent]), /0123456789/, 'one that nobody registered');
});

// ---------------------------------------------------------------- history trades, history summary

test('history trades and summary print tables, without a terminal, and write nothing', async () => {
  const {server} = await synced();
  const before = server.dump();
  const {deps, seen} = setUp({connect: async () => ({db: server.connect(), close: async () => {}})});
  assert.equal(await runHistory({args: ['trades', '--agent', 'day', '--since', '2026-11-24', '--symbol', 'aaa'], deps}), 0);
  assert.match(seen.out[0], /AAA/);
  assert.doesNotMatch(seen.out[0], /BBB|SPY/);
  assert.equal(await runHistory({args: ['summary', '--agent', 'swing'], deps}), 0);
  assert.match(seen.out[1], /swing +1 +1/);
  assert.equal(await runHistory({args: ['summary'], deps}), 0);
  assert.match(seen.out[2], /day +2/);
  assert.deepEqual(server.dump(), before);
});

test('history trades when there is no database, or nothing in it: one line, exit 1, no notification', async () => {
  const none = setUp({
    connect: async () => {
      throw pgError('ECONNREFUSED', 'refused');
    },
  });
  assert.equal(await runHistory({args: ['trades'], deps: none.deps}), 1);
  assert.match(none.seen.err[0], /cannot be reached/);
  const empty = setUp();
  empty.server.failOn = () => pgError('42P01', 'relation "lots" does not exist');
  assert.equal(await runHistory({args: ['summary'], deps: empty.deps}), 1);
  assert.match(empty.seen.err[0], /history sync/);
  assert.deepEqual([none.seen.sent, empty.seen.sent, empty.seen.closed], [[], [], 1]);
});

test('bad arguments are refused before anything is connected', async () => {
  const bad = [[], ['drop'], ['sync', '--agent', 'day'], ['sync', 'x'], ['trades', '--agent', 'owner'], ['trades', '--agent'], ['trades', '--since', '2026-13-40'],
    ['trades', '--since', '2026-02-30'], ['trades', '--since', 'yesterday'], ['trades', '--symbol', 'A\'; DROP TABLE lots'], ['trades', '--symbol', '--agent'],
    ['trades', '--agent', 'day', '--agent', 'swing'], ['summary', '--symbol', 'AAA'], ['summary', '--host', 'evil'], ['trades', 'AAA']];
  for(const args of bad) {
    const {deps} = setUp({connect: () => assert.fail('connected')});
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runHistory({args, deps}), /history/, args.join(' '));
  }
});

test('cli.js: history takes both agents unless one is named, and loads no trading module', async (t) => {
  const id = require.resolve('../history/cli');
  const real = require.cache[id].exports;
  const calls = [];
  require.cache[id].exports = {
    ...real,
    runHistory: async (o) => {
      calls.push(o);
      return 3;
    },
  };
  t.after(() => {
    require.cache[id].exports = real;
    process.exitCode = undefined;
  });
  await main(['history', 'summary', '--agent', 'day']);
  await main(['history', 'sync']);
  assert.deepEqual(calls, [{args: ['summary', '--agent', 'day']}, {args: ['sync']}]);
  assert.equal(process.exitCode, 3);
});

// ---------------------------------------------------------------- around it

test('the history\'s own state is in no agent\'s directory, and ignored by git', () => {
  assert.equal(HISTORY_STATE_DIR, path.join(AGENT_DIR, 'history-state'));
  const ignored = fs.readFileSync(path.join(AGENT_DIR, '..', '.gitignore'), 'utf8').split('\n');
  assert.ok(ignored.includes('agentic-trader/history-state/'));
});

test('launchd template: every 15 minutes, not at load, its logs in agentic-trader/logs', () => {
  const read = name => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(AGENT_DIR, 'launchd', `${name}.plist`)], {encoding: 'utf8'}));
  const job = read('com.alpaca-trading.history-sync');
  const swing = read('com.alpaca-trading.agentic-trader.monitor');
  const logs = '/Users/smokeybear/side_projects/alpaca-trading/agentic-trader/logs';
  assert.deepEqual(job, {
    Label: 'com.alpaca-trading.history-sync',
    ProgramArguments: [...swing.ProgramArguments.slice(0, 2), 'history', 'sync'],
    StartInterval: 900,
    RunAtLoad: false,
    ProcessType: 'Background',
    EnvironmentVariables: swing.EnvironmentVariables,
    WorkingDirectory: swing.WorkingDirectory,
    StandardOutPath: `${logs}/launchd-history-sync.out.log`,
    StandardErrorPath: `${logs}/launchd-history-sync.err.log`,
  });
});

test('package.json has pg 8', () => {
  const {dependencies} = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, '..', 'package.json'), 'utf8'));
  assert.match(dependencies.pg, /^\^8\.\d+\.\d+$/);
});
