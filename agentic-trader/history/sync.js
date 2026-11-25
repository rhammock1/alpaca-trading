/*
 * The agents' files into the trade history (database trader_history). Reads the files only, takes no lock of theirs,
 * and keeps what it knows of them in the database (sync_state), so whatever happens here, trading does not notice.
 *
 * - Append-only files (journals, ledger.jsonl, ledger-drops.jsonl) are read on from where the last sync stopped. One
 *   that is not the file it was (another inode, shorter, or other bytes before that point) is read again from its
 *   start: every row has a natural key and is upserted. Rows of lines that are no longer in the file stay, unless the
 *   same line is now elsewhere in it. Text after the last newline is left for next time.
 * - The others (plan, order plan, cost basis, rehearsals, reports) are read whole when they changed. The agent's are
 *   read before its journals are: what a plan holds was journaled before it was saved.
 * - One transaction per file, which also writes how far the file was read: an error leaves both as they were.
 * - One sync at a time (an advisory lock); a second one does nothing.
 */

const fs = require('fs');
const path = require('path');
const {getAgent} = require('../src/agents');
const {hideClip} = require('./redact');
const rows = require('./rows');

// Any constant: the one lock of this database's syncs.
const LOCK_KEY = '7305808869231650166';
const SCHEMA_VERSION = 1;
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');
const NEWLINE = 10;
const JOURNAL_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const REPORT_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const STATE_FILES = [['ledger.jsonl', 'ledger'], ['ledger-drops.jsonl', 'decisions'], ['plan.json', 'plan'],
  ['order-plan.json', 'orderPlan'], ['cost-basis.json', 'sleeve'], ['day-rehearsals.json', 'rehearsals']];
const APPENDED = new Set(['journal', 'ledger', 'decisions']);
// The connection is no good: Postgres's own codes (it ends the connection, or takes none now), a socket's, and what pg says without
// a code. Anything else will not mend by waiting.
const LOST_CODE_RE = /^(08[0-9A-Z]{3}|57P0[0-9A-Z]|53300|25P03|25P04)$/;
const LOST_SOCKET = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH',
  'ENETDOWN', 'ENOTCONN', 'EADDRNOTAVAIL']);
const FILE_CALLS = new Set(['access', 'open', 'stat', 'lstat', 'fstat', 'scandir', 'close', 'mkdir', 'rename', 'unlink']);
const LOST_MESSAGE_RE = /connection|not queryable|terminated|timeout/i;

/*
 * Tables: their primary keys, and their columns by what an upsert does with a value that is there already. set:
 * replaced. keep: replaced unless the new one is null (several files tell of one row). newest: replaced together, by
 * the row whose status_at is not older.
 */
const FROM_LINE = ['agent', 'file', 'line_offset', 'line_hash', 'generation', 'ts'];
const TABLES = {
  reviews: {
    key: ['id'],
    set: [...FROM_LINE, 'kind', 'cycle_id', 'session', 'engine', 'model', 'cost_usd', 'error', 'skipped', 'is_dry', 'payload'],
    keep: ['review_id', 'candidates', 'offered'],
  },
  recommendations: {
    key: ['id'],
    set: [...FROM_LINE, 'review', 'cycle_id', 'entry_id', 'origin', 'symbol', 'action', 'target_usd', 'limit_price_max', 'valid_until',
      'stop_price', 'target_price', 'review_by', 'horizon', 'confidence', 'thesis', 'sources', 'is_accepted', 'reasons', 'is_dry',
      'payload'],
    keep: ['review_id'],
  },
  orders: {
    key: ['order_id'],
    set: ['agent'],
    keep: ['client_order_id', 'symbol', 'side', 'qty', 'limit_price', 'order_type', 'kind', 'plan_entry_id', 'exit_reason', 'horizon',
      'stop_price', 'target_price', 'submitted_at'],
    newest: ['status', 'status_at', 'filled_qty', 'filled_avg_price'],
  },
  fills: {
    key: ['agent', 'fill_id', 'line_type'],
    set: ['order_id', 'client_order_id', 'symbol', 'side', 'qty', 'price', 'filled_at', 'plan_entry_id', 'kind', 'exit_reason', 'reason',
      'payload'],
  },
  lots: {
    key: ['agent', 'buy_fill_id', 'sell_fill_id'],
    set: ['symbol', 'qty', 'buy_price', 'sell_price', 'cost_usd', 'proceeds_usd', 'pnl_usd', 'opened_at', 'closed_at', 'held_ms',
      'buy_order_id', 'sell_order_id', 'plan_entry_id', 'kind', 'exit_reason', 'is_adjustment', 'trade_id', 'trade_opened_at',
      'trade_closed_at', 'trade_is_adjusted'],
  },
  sleeve_daily: {
    key: ['agent', 'day'],
    set: ['sleeve_equity_usd', 'sleeve_cash_usd', 'realized_usd', 'unrealized_usd', 'day_pnl_usd', 'spy_day_return',
      'spy_return_since_start', 'claude_usd', 'payload'],
  },
  events: {
    key: ['id'],
    set: [...FROM_LINE, 'event', 'category', 'symbol', 'cycle_id', 'is_dry', 'payload'],
  },
  agents: {key: ['id'], set: ['order_prefix', 'sandbox_only']},
  sync_state: {
    key: ['agent', 'file'],
    set: ['inode', 'size', 'mtime_ns', 'byte_offset', 'content_hash', 'line_hash', 'generation', 'synced_at'],
  },
};

/**
 * @description The upsert of a table.
 * @param {string} table Table.
 * @returns {{sql: string, columns: string[]}} statement, and the columns its parameters are for
 */
function upsertOf(table) {
  const {key, set, keep = [], newest = []} = TABLES[table];
  const columns = [...key, ...set, ...keep, ...newest];
  const isNewer = `EXCLUDED.status_at IS NOT NULL AND (${table}.status_at IS NULL OR EXCLUDED.status_at >= ${table}.status_at)`;
  const changes = [
    ...set.map(c => `${c} = EXCLUDED.${c}`),
    ...keep.map(c => `${c} = COALESCE(EXCLUDED.${c}, ${table}.${c})`),
    ...newest.map(c => `${c} = CASE WHEN ${isNewer} THEN COALESCE(EXCLUDED.${c}, ${table}.${c}) `
      + `ELSE COALESCE(${table}.${c}, EXCLUDED.${c}) END`),
  ];
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c, i) => `$${i + 1}`).join(', ')}) `
    + `ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${changes.join(', ')}`;
  return {sql, columns};
}

const UPSERTS = new Map(Object.keys(TABLES).map(table => [table, upsertOf(table)]));
const CHANGES = new Map(Object.entries({
  reviewIdOfReviews: 'UPDATE reviews SET review_id = $3 WHERE agent = $1 AND cycle_id = $2 AND review_id IS NULL',
  reviewIdOfRecommendations: 'UPDATE recommendations SET review_id = $3 WHERE agent = $1 AND cycle_id = $2 AND review_id IS NULL',
  sleeveStart: 'UPDATE agents SET sleeve_start_date = $2, sleeve_start_usd = $3 WHERE id = $1',
  orderPlan: 'UPDATE orders SET plan_entry_id = $3, kind = COALESCE($4, kind), exit_reason = COALESCE($5, exit_reason), horizon = $6, '
    + 'stop_price = $7, target_price = $8 WHERE agent = $1 AND client_order_id = $2',
  marketView: 'UPDATE reviews SET market_view = $3 WHERE agent = $1 AND review_id = $2',
  planStatus: 'UPDATE recommendations SET plan_status = $3 WHERE agent = $1 AND entry_id = $2',
  dropLot: 'DELETE FROM lots WHERE agent = $1 AND buy_fill_id = $2 AND sell_fill_id = $3',
  dropEvent: 'DELETE FROM events WHERE id = $1',
}));
// Rows of a file's earlier generations whose very line is in the file still, elsewhere.
const DROP_MOVED = ['reviews', 'recommendations', 'events'].map(t => 
  `DELETE FROM ${t} WHERE agent = $1 AND file = $2 AND generation < $3 AND line_hash IN `
  + `(SELECT line_hash FROM ${t} WHERE agent = $1 AND file = $2 AND generation = $3)`);
const SELECT_STATE = 'SELECT agent, file, inode, size, mtime_ns, byte_offset, content_hash, line_hash, generation FROM sync_state';
const SELECT_LOTS = 'SELECT buy_fill_id, sell_fill_id FROM lots WHERE agent = $1';
const SELECT_ENTRY = 'SELECT id FROM recommendations WHERE agent = $1 AND entry_id = $2 LIMIT 1';

/**
 * @description Upserts a row.
 * @param {Object} db Database or transaction.
 * @param {string} table Table.
 * @param {Object} row Columns; those that are missing are null.
 */
async function upsert(db, table, row) {
  const {sql, columns} = UPSERTS.get(table);
  await db.query(sql, columns.map(c => (row[c] === undefined ? null : row[c])));
}

/**
 * @description Makes rows and changes, in order.
 * @param {Object} tx Transaction.
 * @param {Object[]} ops From rows.js.
 */
async function apply(tx, ops) {
  for(const {table, row, change, params} of ops) {
    // eslint-disable-next-line no-await-in-loop
    await (table ? upsert(tx, table, row) : tx.query(CHANGES.get(change), params));
  }
}

// ---------------------------------------------------------------- files

/**
 * @description The names in a directory.
 * @param {string} dir Directory.
 * @returns {string[]} names, sorted; [] when there is no such directory
 */
function namesIn(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch(err) {
    if(err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/**
 * @description The files of the agents that the history is made of.
 * @param {Object[]} [agents] Profiles ({id, logDir, stateDir, reportDir}).
 * @returns {Object[]} {agent, kind, name, path}
 */
function historyFiles(agents = [getAgent('swing'), getAgent('day')]) {
  return agents.flatMap(({id: agent, logDir, stateDir, reportDir}) => [
    ...namesIn(logDir).filter(n => JOURNAL_RE.test(n))
      .map(n => ({agent, kind: 'journal', name: n, path: path.join(logDir, n)})),
    ...STATE_FILES.map(([n, kind]) => ({agent, kind, name: n, path: path.join(stateDir, n)}))
      .filter(f => fs.existsSync(f.path)),
    ...namesIn(reportDir).filter(n => REPORT_RE.test(n))
      .map(n => ({agent, kind: 'report', name: `reports/${n}`, path: path.join(reportDir, n)})),
  ]);
}

/**
 * @description A file's identity.
 * @param {fs.BigIntStats} st Its stat.
 * @returns {Object} {inode, size, mtime_ns}
 */
function identity(st) {
  if(!st.isFile()) {
    throw new Error('not a file');
  }
  return {inode: String(st.ino), size: Number(st.size), mtime_ns: String(st.mtimeNs)};
}

/**
 * @description Runs something that only looks at a file; its errors are marked as a file's (isOfFile).
 * @param {Function} fn What to run.
 * @returns {*} what it returned
 */
function ofFile(fn) {
  try {
    return fn();
  } catch(err) {
    throw Object.assign(err, {isOfFile: true});
  }
}

/**
 * @description The identity of a file that is not open.
 * @param {string} file Path.
 * @returns {Object} see identity
 */
const identityOf = file => ofFile(() => identity(fs.statSync(file, {bigint: true})));

/**
 * @description Reads a file as it is now. What is appended meanwhile is not read.
 * @param {string} file Path.
 * @returns {{data: Buffer, id: Object}} its bytes and identity, of one open file
 */
function readNow(file) {
  identityOf(file); // before it is opened: only files
  return ofFile(() => {
    const fd = fs.openSync(file, 'r');
    try {
      const id = identity(fs.fstatSync(fd, {bigint: true}));
      const data = Buffer.alloc(id.size);
      let got = 0;
      let n;
      do {
        n = fs.readSync(fd, data, got, id.size - got, got);
        got += n;
      } while(n > 0 && got < id.size);
      return {data: data.subarray(0, got), id};
    } finally {
      fs.closeSync(fd);
    }
  });
}

/**
 * @description The whole lines of a file.
 * @param {Buffer} data Bytes.
 * @returns {{lines: Object[], end: number}} lines {offset, text, hash, length} but empty ones; end: after the last
 *   newline
 */
function linesOf(data) {
  const lines = [];
  let start = 0;
  for(let at = data.indexOf(NEWLINE); at !== -1; at = data.indexOf(NEWLINE, start)) {
    const bytes = data.subarray(start, at);
    if(bytes.length) {
      lines.push({offset: start, text: bytes.toString('utf8'), hash: rows.sha256(bytes), length: bytes.length});
    }
    start = at + 1;
  }
  return {lines, end: start};
}

/**
 * @description Whether a file is, as far as can be told without reading it, just as it was.
 * @param {Object} file From historyFiles.
 * @param {Object|undefined} known What is known of it.
 * @returns {boolean} whether it is
 */
function isUnchanged(file, known) {
  if(!known) {
    return false;
  }
  const id = identityOf(file.path);
  return id.inode === known.inode && id.size === Number(known.size) && id.mtime_ns === known.mtime_ns;
}

/**
 * @description From where a file is to be read.
 * @param {Buffer} data Its bytes.
 * @param {Object} id Its identity.
 * @param {Object|undefined} known What is known of it.
 * @returns {{from: number, generation: number}} offset (0: from its start), and the generation of its rows
 */
function resumeAt(data, id, known) {
  if(!known) {
    return {from: 0, generation: 0};
  }
  const offset = Number(known.byte_offset);
  const isSame = id.inode === known.inode && data.length >= offset
    && rows.sha256(data.subarray(0, offset)) === known.content_hash;
  return isSame ? {from: offset, generation: known.generation} : {from: 0, generation: known.generation + 1};
}

// ---------------------------------------------------------------- the sync

/**
 * @description What a run needs.
 * @typedef {Object} Run {db, now, known (Map of sync_state rows), result, orderPlans (Map by agent), journalBefore (Map: a journal's key to the one before), cycles (Map: a journal's key to its runs), replaced (Set of
 *   agents with a journal that was read again), failed (Set of agents with a journal that was not stored)}
 */

/**
 * @description The key of a file in Run.known.
 * @param {Object} file From historyFiles.
 * @returns {string} key
 */
const keyOf = file => JSON.stringify([file.agent, file.name]);

/**
 * @description Stores what a file gave, and how far it was read, in one transaction.
 * @param {Run} run Run.
 * @param {Object} file File.
 * @param {Object} state Its new sync_state columns.
 * @param {Function} work Called with the transaction; false: the file is to be looked at again next time.
 * @returns {Promise<boolean>} whether it was not false
 */
async function store(run, file, state, work) {
  const row = {agent: file.agent, file: file.name, ...state, synced_at: run.now.toISOString().replace('Z', '000Z')};
  return run.db.transaction(async (tx) => {
    const isDone = await work(tx) !== false;
    if(isDone) {
      await upsert(tx, 'sync_state', row);
    }
    return isDone;
  });
}

/**
 * @description Replaces an agent's lots by those of its ledger. Lots of fills that this ledger does not have (an
 *   earlier ledger's) are left alone.
 * @param {Object} tx Transaction.
 * @param {string} agent Agent id.
 * @param {Object[]} lots Rows.
 * @param {Set<string>} fillIds Ids of the ledger's lines.
 * @returns {Promise<number>} how many are new
 */
async function storeLots(tx, agent, lots, fillIds) {
  const of = (buy, sell) => JSON.stringify([buy, sell]);
  const now = new Set(lots.map(l => of(l.row.buy_fill_id, l.row.sell_fill_id)));
  const {rows: stored} = await tx.query(SELECT_LOTS, [agent]);
  const gone = stored.filter(l => !now.has(of(l.buy_fill_id, l.sell_fill_id))
    && (fillIds.has(l.buy_fill_id) || fillIds.has(l.sell_fill_id)));
  await apply(tx, gone.map(l => ({change: 'dropLot', params: [agent, l.buy_fill_id, l.sell_fill_id]})));
  await apply(tx, lots);
  const had = new Set(stored.map(l => of(l.buy_fill_id, l.sell_fill_id)));
  return [...now].filter(key => !had.has(key)).length;
}

/**
 * @description What the journal before a journal says of the runs in it.
 * @param {Run} run Run.
 * @param {Object} file A journal.
 * @returns {Map} runs (journalOps); none when there is no such journal, or it cannot be read
 */
function cyclesBefore(run, file) {
  const before = run.journalBefore.get(keyOf(file));
  if(!before) {
    return new Map();
  }
  if(!run.cycles.has(keyOf(before))) {
    let lines = [];
    try {
      ({lines} = linesOf(readNow(before.path).data));
    } catch(err) {
      // It has an error of its own.
    }
    const src = {agent: before.agent, file: before.name, generation: 0};
    run.cycles.set(keyOf(before), rows.journalOps(src, lines, {from: Infinity, orderPlan: {}}).cycles);
  }
  return run.cycles.get(keyOf(before));
}

/**
 * @description Syncs a file that only grows.
 * @param {Run} run Run.
 * @param {Object} file File.
 */
async function syncAppended(run, file) {
  const known = run.known.get(keyOf(file));
  if(isUnchanged(file, known)) {
    return;
  }
  const {data, id} = readNow(file.path);
  const {from, generation} = resumeAt(data, id, known);
  const {lines, end} = linesOf(data);
  const isAgain = generation > 0 && from === 0 && generation !== known.generation;
  const src = {agent: file.agent, file: file.name, generation};
  const make = {journal: rows.journalOps, ledger: rows.ledgerOps, decisions: rows.decisionOps}[file.kind];
  const earlier = file.kind === 'journal' ? cyclesBefore(run, file) : undefined;
  const made = make(src, lines, {from, orderPlan: run.orderPlans.get(file.agent) || {}, earlier});
  if(made.cycles) {
    run.cycles.set(keyOf(file), made.cycles);
  }
  const last = lines[lines.length - 1];
  const state = {
    ...id,
    byte_offset: end,
    content_hash: rows.sha256(data.subarray(0, end)),
    line_hash: last ? last.hash : '',
    generation,
  };
  let newLots = 0;
  await store(run, file, state, async (tx) => {
    await apply(tx, made.ops);
    if(isAgain) {
      for(const sql of DROP_MOVED) {
        await tx.query(sql, [file.agent, file.name, generation]); // eslint-disable-line no-await-in-loop
      }
    }
    if(made.lots) {
      newLots = await storeLots(tx, file.agent, made.lots, made.fillIds);
    }
  });
  run.result.changed += !known || isAgain || end > from ? 1 : 0;
  run.result.rows += made.ops.filter(o => o.table).length + newLots;
  run.result.malformed += made.malformed;
  if(isAgain && file.kind === 'journal') {
    run.replaced.add(file.agent);
  }
}

/**
 * @description Stores a plan: its market view, and its entries' state. An entry that no journal tells of gets a row.
 * @param {Object} tx Transaction.
 * @param {string} agent Agent id.
 * @param {Object} plan From planOps.
 * @returns {Promise<boolean>} false when the plan's review is not there (yet)
 */
async function storePlan(tx, agent, {reviewId, marketView, entries}) {
  for(const {id, status, row} of entries) {
    /* eslint-disable no-await-in-loop */
    const {rows: found} = await tx.query(SELECT_ENTRY, [agent, id]);
    if(!found.length) {
      await upsert(tx, 'recommendations', row);
    }
    await tx.query(CHANGES.get('planStatus'), [agent, id, status]);
    /* eslint-enable no-await-in-loop */
  }
  if(reviewId === null || marketView === null) {
    return true;
  }
  const {rowCount} = await tx.query(CHANGES.get('marketView'), [agent, reviewId, marketView]);
  return rowCount > 0;
}

/**
 * @description Syncs a file that is read whole.
 * @param {Run} run Run.
 * @param {Object} file File.
 * @param {{data: Buffer, id: Object}} read As it was before the agent's journals were read.
 */
async function syncWhole(run, file, {data, id}) {
  const known = run.known.get(keyOf(file));
  const hash = rows.sha256(data);
  const isPlanAgain = file.kind === 'plan' && run.replaced.has(file.agent);
  const isSame = known && known.content_hash === hash && !isPlanAgain;
  const src = {agent: file.agent, file: file.name, generation: 0};
  const content = data.toString('utf8');
  const make = {
    plan: rows.planOps,
    orderPlan: rows.orderPlanOps,
    sleeve: rows.sleeveOps,
    rehearsals: rows.rehearsalOps,
    report: rows.reportOps,
  }[file.kind];
  const day = file.kind === 'report' ? REPORT_RE.exec(path.basename(file.name))[1] : null;
  const made = isSame ? {ops: [], malformed: 0} : make(src, content, day);
  const state = {...id, byte_offset: data.length, content_hash: hash, line_hash: hash, generation: 0};
  const isDone = await store(run, file, state, async (tx) => {
    if(isSame) {
      return true;
    }
    if(!made.malformed) {
      // What was said about it while it could not be read.
      await tx.query(CHANGES.get('dropEvent'), [`${file.agent}:${file.name}:0`]);
    }
    await apply(tx, made.ops);
    return made.entries ? storePlan(tx, file.agent, made) : true;
  });
  if(!isSame && isDone) {
    run.result.changed += 1;
    run.result.rows += made.ops.filter(o => o.table).length;
    run.result.malformed += made.malformed;
  }
}

/**
 * @description Whether an error of the database says that the connection, or the server, is no good.
 * @param {Error} err Error.
 * @returns {boolean} whether it does
 */
function isLost(err) {
  const {code, message, name, syscall, path: file, isOfFile} = err;
  if(isOfFile || file !== undefined || FILE_CALLS.has(syscall)) {
    return false;
  }
  if(code === undefined) {
    return name === 'Error' && LOST_MESSAGE_RE.test(message);
  }
  return LOST_SOCKET.has(code) || LOST_CODE_RE.test(String(code));
}

/**
 * @description Runs a file's part, and notes an error of it. Throws when the connection is lost.
 * @param {Run} run Run.
 * @param {Object} file File.
 * @param {Function} work Work.
 * @returns {Promise<*>} what work returned; undefined after an error
 */
async function guarded(run, file, work) {
  try {
    return await work();
  } catch(err) {
    if(err.isOfFile && err.code === 'ENOENT') {
      return undefined; // gone since the directory was read
    }
    if(isLost(err)) {
      throw err;
    }
    if(file.kind === 'journal') {
      run.failed.add(file.agent);
    }
    run.result.errors.push({agent: file.agent, file: file.name, error: hideClip(err.message, 200), code: err.code});
    return undefined;
  }
}

/**
 * @description Syncs an agent's files.
 * @param {Run} run Run.
 * @param {string} agent Agent id.
 * @param {Object[]} files Its files.
 */
async function syncAgent(run, agent, files) {
  const snapshots = [];
  for(const file of files.filter(f => !APPENDED.has(f.kind))) {
    // eslint-disable-next-line no-await-in-loop
    await guarded(run, file, async () => {
      const isNeeded = file.kind === 'orderPlan' || file.kind === 'plan' || !isUnchanged(file, run.known.get(keyOf(file)));
      if(isNeeded) {
        const read = readNow(file.path);
        snapshots.push({file, read, wasUnchanged: isUnchanged(file, run.known.get(keyOf(file)))});
        if(file.kind === 'orderPlan') {
          run.orderPlans.set(agent, rows.parseObject(read.data.toString('utf8')) || {});
        }
      }
    });
  }
  for(const file of files.filter(f => APPENDED.has(f.kind))) {
    await guarded(run, file, () => syncAppended(run, file)); // eslint-disable-line no-await-in-loop
  }
  for(const {file, read, wasUnchanged} of snapshots) {
    const isPlan = file.kind === 'plan';
    const isWaiting = isPlan && run.failed.has(agent);
    const isDue = !wasUnchanged || (isPlan && run.replaced.has(agent));
    if(isDue && !isWaiting) {
      await guarded(run, file, () => syncWhole(run, file, read)); // eslint-disable-line no-await-in-loop
    }
  }
}

/**
 * @description Makes the tables that are missing. Throws when the database is of a later version.
 * @param {Object} db Database.
 */
async function applySchema(db) {
  await db.query(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const {rows: [{version}]} = await db.query('SELECT version FROM schema_version WHERE id = $1', [1]);
  if(version !== SCHEMA_VERSION) {
    throw new Error(`the history database has version ${version}, this program knows version ${SCHEMA_VERSION}`);
  }
}

/**
 * @description Syncs the agents' files into the database. Throws what the database says before any file was looked at.
 * @param {Object} p
 * @param {Object[]} p.files From historyFiles.
 * @param {{query: Function, transaction: Function}} p.db Database (one connection: the lock is the connection's).
 * @param {Date} [p.now] Clock reading.
 * @returns {Promise<Object>} {status: 'ok', 'locked' (another sync is under way), 'unreachable' (the connection was lost) or
 *   'failed' (another error that is no file's), changed (files), rows, malformed, errors ([{agent, file, error, code}]), error
 *   and code (why it was lost, or failed)}
 */
async function syncHistory({files, db, now = new Date()}) {
  const result = {status: 'ok', changed: 0, rows: 0, malformed: 0, errors: []};
  const {rows: [{locked}]} = await db.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
  if(!locked) {
    return {...result, status: 'locked'};
  }
  try {
    await applySchema(db);
    const {rows: known} = await db.query(SELECT_STATE);
    const journals = files.filter(f => f.kind === 'journal');
    const before = journals.map((f, i) => [keyOf(f), journals.slice(0, i).reverse().find(b => b.agent === f.agent)]);
    const journalBefore = new Map(before.filter(([, b]) => b));
    const run = {
      db,
      now,
      result,
      known: new Map(known.map(k => [keyOf({agent: k.agent, name: k.file}), k])),
      orderPlans: new Map(),
      journalBefore,
      cycles: new Map(),
      replaced: new Set(),
      failed: new Set(),
    };
    try {
      await db.transaction(async (tx) => {
        for(const {id, prefix, sandboxOnly} of ['swing', 'day'].map(getAgent)) {
          // eslint-disable-next-line no-await-in-loop
          await upsert(tx, 'agents', {id, order_prefix: prefix, sandbox_only: sandboxOnly});
        }
      });
      for(const agent of new Set(files.map(f => f.agent))) {
        await syncAgent(run, agent, files.filter(f => f.agent === agent)); // eslint-disable-line no-await-in-loop
      }
    } catch(err) {
      const status = isLost(err) ? 'unreachable' : 'failed';
      Object.assign(result, {status, error: hideClip(err.message, 200), code: err.code});
    }
    return result;
  } finally {
    try {
      await db.query('SELECT pg_advisory_unlock($1) AS unlocked', [LOCK_KEY]);
    } catch(err) {
      // It ends with the connection.
    }
  }
}

module.exports = {LOCK_KEY, SCHEMA_VERSION, historyFiles, isLost, syncHistory};
