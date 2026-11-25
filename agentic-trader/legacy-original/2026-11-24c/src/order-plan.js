/*
 * Which plan entry each order came from: state/order-plan.json, {[client order id]: {planEntryId, kind, at}}. Alpaca keeps
 * neither, so it is written before the order is sent; the fill ledger takes it from here (agent-view.js).
 */

const fs = require('fs');
const path = require('path');
const {writeFileAtomic} = require('./ledger');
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
 * @returns {Map<string, {planEntryId: string, kind: string, at: string}>} records by client order id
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
 * @description Records an order that is about to be sent, atomically, and forgets records older than 400 days.
 * @param {string} stateDir State directory.
 * @param {Object} approved Gate-approved order {clientOrderId, planEntryId, kind}.
 * @param {{now: Date, journal: Object}} o Clock reading and journal.
 */
function recordOrderPlan(stateDir, {clientOrderId, planEntryId, kind}, {now, journal}) {
  const oldest = now.getTime() - KEEP_MS;
  const records = new Map([...readOrderPlans(stateDir, journal)].filter(([, r]) => Date.parse(r.at) >= oldest));
  records.set(clientOrderId, {planEntryId, kind, at: now.toISOString()});
  fs.mkdirSync(stateDir, {recursive: true});
  writeFileAtomic(path.join(stateDir, ORDER_PLAN_FILE), `${JSON.stringify(Object.fromEntries(records))}\n`);
}

module.exports = {ORDER_PLAN_FILE, readOrderPlans, recordOrderPlan};
