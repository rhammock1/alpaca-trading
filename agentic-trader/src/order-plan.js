/*
 * Which plan entry each order came from: state/order-plan.json, {[client order id]: {planEntryId, kind, at}}. Alpaca keeps
 * neither, so it is written before the order is sent; the fill ledger takes it from here (agent-view.js).
 *
 * A day buy's record also has the holding's {horizon, stop, target (or null)}, which last as long as the holding does
 * (holdings.js) and are only ever tightened; shortenedAt says when its horizon was. A day sell's has exitReason: why.
 *
 * A read that fails is not a file that is gone: nothing is written over what could not be read. What is not JSON is
 * kept aside (order-plan.json.bad), and the owner told, before the file begins again.
 */

const fs = require('fs');
const path = require('path');
const {writeFileAtomic} = require('./ledger');
const {readFacts, tightenFacts} = require('./holdings');
const {redactClip} = require('./journal');
const {exitReasonOf} = require('./lots');

const ORDER_PLAN_FILE = 'order-plan.json';
const KEEP_MS = 400 * 86400e3;
// A read that fails is tried again this often, this far apart.
const READ_RETRIES = 2;
const RETRY_WAIT_MS = 100;

/**
 * @description True for a non-empty string.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isText = v => typeof v === 'string' && v !== '';

/**
 * @description True for a usable record.
 * @param {*} r Candidate.
 * @returns {boolean} whether it is one
 */
const isRecord = r => !!r && typeof r === 'object' && isText(r.planEntryId) && isText(r.kind)
  && !Number.isNaN(Date.parse(r.at));

/**
 * @description Reads the file's text. A read that fails (a missing file's does not count) is tried again, waiting
 *   in between.
 * @param {string} file Path.
 * @returns {string|null} text; null when there is no file. Throws when it cannot be read.
 */
function readText(file) {
  for(let retries = READ_RETRIES; ; retries -= 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch(err) {
      if(err.code === 'ENOENT') {
        return null;
      }
      if(retries === 0) {
        throw err;
      }
      // Callers are synchronous, and hold the account lock: nothing else is to run meanwhile.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_WAIT_MS);
    }
  }
}

/**
 * @description Reads the file.
 * @param {string} file Path.
 * @returns {{records: Map<string, Object>, isDamaged: boolean, error: (Error|null)}} isDamaged: it was read but is not
 *   the records (error says why). Throws when it cannot be read; a file that does not exist has no records.
 */
function readFile(file) {
  const text = readText(file);
  if(text === null) {
    return {records: new Map(), isDamaged: false, error: null};
  }
  try {
    const raw = JSON.parse(text);
    if(!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not an object');
    }
    return {records: new Map(Object.entries(raw).filter(([, r]) => isRecord(r))), isDamaged: false, error: null};
  } catch(error) {
    return {records: new Map(), isDamaged: true, error};
  }
}

/**
 * @description Reads the records, and whether they could be read. What is wrong is journaled.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {{records: Map<string, Object>, isUnread: boolean}} records by client order id, none when the file does not
 *   exist, is damaged or cannot be read; isUnread: it cannot be read, so it says nothing about what is on record
 */
function loadOrderPlans(stateDir, journal) {
  let error;
  let records = new Map();
  let isUnread = false;
  try {
    ({records, error} = readFile(path.join(stateDir, ORDER_PLAN_FILE)));
  } catch(err) {
    error = err;
    isUnread = true;
  }
  if(error) {
    journal.write('order_plan_unreadable', {error: redactClip(error.message, 120)});
  }
  return {records, isUnread};
}

/**
 * @description Reads the records. A file that cannot be read counts as empty, journaled: it only describes orders.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {Map<string, {planEntryId: string, kind: string, at: string}>} records by client order id; holdings.js
 *   readFacts reads the rest of a record
 */
const readOrderPlans = (stateDir, journal) => loadOrderPlans(stateDir, journal).records;

/**
 * @description Moves a damaged file aside, replacing none moved before, and alerts.
 * @param {string} file Path.
 * @param {{error: Error, now: Date, journal: Object, alert: Function}} o What is wrong with it, and see
 *   recordOrderPlan.
 */
function setAside(file, {error, now, journal, alert}) {
  let kept = `${file}.bad`;
  for(let n = now.getTime(); fs.existsSync(kept); n += 1) {
    kept = `${file}.bad-${n}`;
  }
  fs.renameSync(file, kept);
  const name = path.basename(kept);
  journal.write('order_plan_unreadable', {error: redactClip(error.message, 120), kept: name});
  try {
    alert(
      'order_plan_damaged',
      `Trader: ${ORDER_PLAN_FILE} was damaged. It is kept as ${name} and begun again. The plan entries of earlier orders are `
        + 'lost from it, and so are the day trader\'s exit plans: what it holds is sold the same day.',
    );
  } catch(err) {
    journal.write('notify_failed', {error: redactClip(err.message, 200)});
  }
}

/**
 * @description Writes the records, atomically.
 * @param {string} stateDir State directory (created if missing).
 * @param {Map<string, Object>} records Records by client order id.
 */
function writeOrderPlans(stateDir, records) {
  fs.mkdirSync(stateDir, {recursive: true});
  writeFileAtomic(path.join(stateDir, ORDER_PLAN_FILE), `${JSON.stringify(Object.fromEntries(records))}\n`);
}

/**
 * @description Records an order that is about to be sent, atomically, and forgets records older than 400 days. Throws,
 *   writing nothing, when the file cannot be read. Facts that are not usable are left out.
 * @param {string} stateDir State directory.
 * @param {Object} approved Gate-approved order {clientOrderId, planEntryId, kind}.
 * @param {Object} o
 * @param {Date} o.now Clock reading.
 * @param {Object} o.journal Journal.
 * @param {Object} [o.exit] A day buy's facts {horizon, stop, target}.
 * @param {string|null} [o.exitReason] Why a day sell is made (lots.js EXIT_REASONS).
 * @param {Function} [o.alert] (key, message): the owner is to be told at once.
 */
function recordOrderPlan(stateDir, {clientOrderId, planEntryId, kind}, o) {
  const {now, journal, exit = null, exitReason = null, alert = () => {}} = o;
  const file = path.join(stateDir, ORDER_PLAN_FILE);
  const oldest = now.getTime() - KEEP_MS;
  const {records: all, isDamaged, error} = readFile(file);
  if(isDamaged) {
    setAside(file, {error, now, journal, alert});
  }
  const records = new Map([...all].filter(([, r]) => Date.parse(r.at) >= oldest));
  const said = {...readFacts(exit), ...exitReasonOf({exitReason})};
  records.set(clientOrderId, {planEntryId, kind, at: now.toISOString(), ...said});
  writeOrderPlans(stateDir, records);
}

/**
 * @description Tightens the facts recorded for a holding's buys, atomically: an earlier horizon (and when that was
 *   said), a higher stop, a lower target. Nothing is ever loosened, and a record without facts gets none. Throws,
 *   writing nothing, when the file cannot be read; a damaged one has nothing to tighten.
 * @param {string} stateDir State directory.
 * @param {{clientOrderIds: string[], horizon?: string, stop?: number, target?: number, shortenedAt?: string}} tighter
 *   From dayIntents (day-executor.js).
 * @param {{journal: Object}} o Journal.
 */
function tightenOrderPlan(stateDir, {clientOrderIds, shortenedAt, ...tighter}, {journal}) {
  const {records, error} = readFile(path.join(stateDir, ORDER_PLAN_FILE));
  if(error) {
    journal.write('order_plan_unreadable', {error: redactClip(error.message, 120)});
  }
  let isChanged = false;
  for(const id of clientOrderIds) {
    const held = readFacts(records.get(id));
    const {facts, changes} = held ? tightenFacts(held, tighter) : {facts: null, changes: []};
    if(changes.length) {
      isChanged = true;
      const isShortened = changes.some(x => x.field === 'horizon') && isText(shortenedAt);
      records.set(id, {...records.get(id), ...facts, ...isShortened ? {shortenedAt} : {}});
    }
  }
  if(isChanged) {
    writeOrderPlans(stateDir, records);
  }
}

module.exports = {ORDER_PLAN_FILE, loadOrderPlans, readOrderPlans, readText, recordOrderPlan, tightenOrderPlan};
