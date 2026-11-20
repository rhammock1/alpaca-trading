/*
 * GET /v1/activity?days=7&kind=: journal events as plain-English items, newest first. days is 1-30 (default 7); kind
 * is one of order|alert|checkin|rejected|info (empty = all). See server/activity-text.js and server/API.md.
 */

const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {describeRecord, collapseKey, tradeContext, KINDS} = require('../activity-text');
const {lastDays, journalDay, readCooldowns} = require('../state-read');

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
 * @description Items for one ET date's journal records. Repeated plan events keep only their latest record.
 * @param {string} day
 * @param {Object[]} records
 * @param {Object} cooldowns
 * @returns {Object[]}
 */
function itemsForDay(day, records, cooldowns) {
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
    const item = describeRecord(r, {cycleRecords: byCycle.get(r.cycleId) || [], cooldowns, trades});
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
  const items = lastDays(etDate(now), days)
    .flatMap(day => itemsForDay(day, journalDay(journals, ctx.logDir, day), cooldowns))
    .filter(i => !kind || i.kind === kind)
    .sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
  return {status: 200, body: {asOf: now.toISOString(), days, kind, items}};
}

module.exports = {activity, parseQuery, itemsForDay};
