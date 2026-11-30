/*
 * GET /v1/activity?days=7&kind=: swing's journal events as plain-English items, newest first. days is 1-30 (default 7);
 * kind is one of order|alert|checkin|rejected|info (empty = all). See server/activity-text.js and server/API.md.
 *
 * Swing's runs also journal what concerned them of the day agent's and the owner's orders and shares. Those records are left
 * out, or shown without them (isOthers, and isOurs in activity-text.js).
 */

const {agentOfClientOrderId} = require('../../src/agents');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {describeRecord, collapseKey, tradeContext, KINDS} = require('../activity-text');
const {lastDays, journalDay, readCooldowns} = require('../state-read');
const {ourSymbols} = require('../swing-state');

const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;

/**
 * @description Parses and checks the query.
 * @param {URLSearchParams} query
 * @returns {{days: number, kind: (string|null)}}
 */
function parseQuery(query) {
  const rawDays = query.get('days');
  let days = DEFAULT_DAYS;
  if(rawDays !== null) {
    if(!/^\d{1,2}$/.test(rawDays) || Number(rawDays) < 1 || Number(rawDays) > MAX_DAYS) {
      throw clientError(400, 'days must be an integer from 1 to 30');
    }
    days = Number(rawDays);
  }
  const rawKind = query.get('kind');
  if(rawKind && !KINDS.includes(rawKind)) {
    throw clientError(400, 'unknown kind');
  }
  return {days, kind: rawKind || null};
}

/**
 * @description Whether a record is about an order that is not swing's. A fill needs swing's prefix: before swing had a ledger,
 *   its runs journaled every fill of the account.
 * @param {Object} r Journal record.
 * @returns {boolean} whether to leave it out
 */
const isOthers = r => (typeof r.clientOrderId === 'string' || r.event === 'fill')
  && agentOfClientOrderId(r.clientOrderId) !== 'swing';

/**
 * @description Items for one ET date's journal records. Repeated plan events keep only their latest record.
 * @param {string} day
 * @param {Object[]} all Records.
 * @param {Object} cooldowns
 * @param {Function} [isOurs] Whether a symbol is swing's (see activity-text.js).
 * @returns {Object[]}
 */
function itemsForDay(day, all, cooldowns, isOurs) {
  // Kept in place: an item's id is its line number.
  const records = all.map(r => (isOthers(r) ? {} : r));
  const lastByKey = new Map();
  const byCycle = new Map();
  records.forEach((r, i) => {
    const key = collapseKey(r);
    if(key) {
      lastByKey.set(key, i);
    }
    const list = byCycle.get(r.cycleId) || [];
    list.push(r);
    byCycle.set(r.cycleId, list);
  });
  const trades = tradeContext(records);
  const items = [];
  records.forEach((r, i) => {
    const key = collapseKey(r);
    if(key && lastByKey.get(key) !== i) {
      return;
    }
    const item = r.event === undefined && isOthers(all[i]) ? null
      : describeRecord(r, {cycleRecords: byCycle.get(r.cycleId) || [], cooldowns, trades, isOurs});
    if(item) {
      const time = typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts)) ? r.ts : `${day}T00:00:00.000Z`;
      items.push({id: `${day}-${String(i).padStart(5, '0')}`, time, kind: item.kind, title: item.title, body: item.body});
    }
  });
  return items;
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (query).
 * @param {Object} deps {cache, journals}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function activity(ctx, {cache, journals}) {
  const {days, kind} = parseQuery(ctx.query);
  const now = ctx.now();
  const cooldowns = readCooldowns(cache, ctx.stateDir);
  const isOurs = ourSymbols(cache, ctx.stateDir);
  const items = lastDays(etDate(now), days)
    .flatMap(day => itemsForDay(day, journalDay(journals, ctx.logDir, day), cooldowns, isOurs))
    .filter(i => !kind || i.kind === kind)
    .sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
  return {status: 200, body: {asOf: now.toISOString(), days, kind, items}};
}

module.exports = {activity, parseQuery, itemsForDay};
