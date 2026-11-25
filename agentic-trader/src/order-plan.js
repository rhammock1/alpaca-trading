/*
 * Which plan entry each order came from: state/order-plan.json, {[client order id]: {planEntryId, kind, at}}. Alpaca keeps
 * neither, so it is written before the order is sent; the fill ledger takes it from here (agent-view.js).
 *
 * A day buy's record also has the holding's {horizon, stop, target (or null)}, which last as long as the holding does (holdings.js)
 * and are only ever tightened.
 */

const fs = require('fs');
const path = require('path');
const {writeFileAtomic} = require('./ledger');
const {readFacts, tightenFacts} = require('./holdings');
const {redactClip} = require('./journal');

const ORDER_PLAN_FILE = 'order-plan.json';
const KEEP_MS = 400 * 86400e3;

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
 * @description Reads the records. A file that cannot be read counts as empty, journaled: it only describes orders.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {Map<string, {planEntryId: string, kind: string, at: string}>} records by client order id; holdings.js readFacts reads the
 *   rest of a record
 */
function readOrderPlans(stateDir, journal) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, ORDER_PLAN_FILE), 'utf8'));
    if(!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not an object');
    }
    return new Map(Object.entries(raw).filter(([, r]) => isRecord(r)));
  } catch(err) {
    if(err.code !== 'ENOENT') {
      journal.write('order_plan_unreadable', {error: redactClip(err.message, 120)});
    }
    return new Map();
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
 * @description Records an order that is about to be sent, atomically, and forgets records older than 400 days. Facts that are not
 *   usable are left out and journaled: the holding is then one without a record.
 * @param {string} stateDir State directory.
 * @param {Object} approved Gate-approved order {clientOrderId, planEntryId, kind}.
 * @param {{now: Date, journal: Object, exit?: Object}} o Clock reading, journal, and (a day buy's) facts {horizon, stop, target}.
 */
function recordOrderPlan(stateDir, {clientOrderId, planEntryId, kind}, {now, journal, exit = null}) {
  const oldest = now.getTime() - KEEP_MS;
  const records = new Map([...readOrderPlans(stateDir, journal)].filter(([, r]) => Date.parse(r.at) >= oldest));
  const facts = readFacts(exit);
  if(exit !== null && facts === null) {
    journal.write('exit_facts_unusable', {clientOrderId, planEntryId});
  }
  records.set(clientOrderId, {planEntryId, kind, at: now.toISOString(), ...facts});
  writeOrderPlans(stateDir, records);
}

/**
 * @description Tightens the facts recorded for the buys of a plan entry, atomically: an earlier horizon, a higher stop, a lower
 *   target. Nothing is ever loosened, and a record without facts gets none.
 * @param {string} stateDir State directory.
 * @param {{planEntryId: string, horizon?: string, stop?: number, target?: number}} tighter From dayIntents (day-executor.js).
 * @param {{journal: Object}} o Journal.
 */
function tightenOrderPlan(stateDir, {planEntryId, ...tighter}, {journal}) {
  let isChanged = false;
  const records = new Map([...readOrderPlans(stateDir, journal)].map(([id, r]) => {
    const held = r.planEntryId === planEntryId ? readFacts(r) : null;
    const {facts, changes} = held ? tightenFacts(held, tighter) : {facts: null, changes: []};
    isChanged = isChanged || changes.length > 0;
    return [id, changes.length ? {...r, ...facts} : r];
  }));
  if(isChanged) {
    writeOrderPlans(stateDir, records);
  }
}

module.exports = {ORDER_PLAN_FILE, readOrderPlans, recordOrderPlan, tightenOrderPlan};
