/*
 * GET /v1/activity?days=7&kind=&agent=: journal events as plain-English items, newest first. days is 1-30 (default 7);
 * kind is one of order|alert|checkin|rejected|info (empty = all). Without `agent` the feed is swing's, exactly as it always was
 * (the iOS contract). With agent=swing|day|all it is that agent's, or both merged, each item tagged with its agent (and its id
 * prefixed with it), and kind may also be `alerts` (= alert). See server/activity-text.js and server/API.md.
 *
 * Each agent's runs also journal what concerned them of the other agent's and the owner's orders and shares. Those records are
 * left out, or shown without them (isOthers, and isOurs in activity-text.js).
 */

const {agentOfClientOrderId} = require('../../src/agents');
const {etDate} = require('../../src/time');
const {clientError} = require('../app');
const {describeRecord, collapseKey, tradeContext, KINDS} = require('../activity-text');
const {lastDays, journalDay, readCooldowns} = require('../state-read');
const {ourSymbols} = require('../swing-state');

const AGENTS = Object.freeze({swing: ['swing'], day: ['day'], all: ['swing', 'day']});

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
 * @description Parses the query of a request that names an agent (agent=swing|day|all), where kind may also be `alerts`.
 * @param {URLSearchParams} query
 * @returns {{days: number, kind: (string|null), agent: string}} agent 'swing', 'day' or 'all'
 */
function parseAgentQuery(query) {
  const agent = query.get('agent');
  if(!Object.prototype.hasOwnProperty.call(AGENTS, agent)) {
    throw clientError(400, 'agent must be swing, day or all');
  }
  const rest = new URLSearchParams(query);
  if(rest.get('kind') === 'alerts') {
    rest.set('kind', 'alert');
  }
  return {...parseQuery(rest), agent};
}

/**
 * @description Whether a record is about an order that is not swing's. A fill needs swing's prefix: before swing had a ledger,
 *   its runs journaled every fill of the account.
 * @param {Object} r Journal record.
 * @returns {boolean} whether to leave it out
 */
const isOthers = (r, agent = 'swing') => (typeof r.clientOrderId === 'string' || r.event === 'fill')
  && agentOfClientOrderId(r.clientOrderId) !== agent;

/**
 * @description Items for one ET date's journal records. Repeated plan events keep only their latest record.
 * @param {string} day
 * @param {Object[]} all Records.
 * @param {Object} cooldowns
 * @param {Function} [isOurs] Whether a symbol is the agent's (see activity-text.js).
 * @param {string} [agent] Whose journal it is: swing (the default) or day.
 * @returns {Object[]}
 */
function itemsForDay(day, all, cooldowns, isOurs, agent = 'swing') {
  // Kept in place: an item's id is its line number.
  const records = all.map(r => (isOthers(r, agent) ? {} : r));
  const lastByKey = new Map();
  const byCycle = new Map();
  records.forEach((r, i) => {
    const key = collapseKey(r, agent);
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
    const key = collapseKey(r, agent);
    if(key && lastByKey.get(key) !== i) {
      return;
    }
    const ctx = {cycleRecords: byCycle.get(r.cycleId) || [], cooldowns, trades, isOurs};
    const item = r.event === undefined && isOthers(all[i], agent) ? null
      : describeRecord(r, agent === 'swing' ? ctx : {...ctx, agent});
    if(item) {
      const time = typeof r.ts === 'string' && !Number.isNaN(Date.parse(r.ts)) ? r.ts : `${day}T00:00:00.000Z`;
      items.push({id: `${day}-${String(i).padStart(5, '0')}`, time, kind: item.kind, title: item.title, body: item.body});
    }
  });
  return items;
}

/**
 * @description One agent's items of the last days.
 * @param {Object} p {agent, cache, journals, stateDir, logDir, today, days}.
 * @returns {Object[]} items
 */
function agentItems({agent, cache, journals, stateDir, logDir, today, days}) {
  const cooldowns = readCooldowns(cache, stateDir);
  const isOurs = ourSymbols(cache, stateDir, agent);
  return lastDays(today, days)
    .flatMap(day => itemsForDay(day, journalDay(journals, logDir, day), cooldowns, isOurs, agent));
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (query).
 * @param {Object} deps {cache, journals}: swing's.
 * @param {Object} [dayDeps] The day trader's route deps {cache, journals, dirs}.
 * @returns {Promise<{status: number, body: Object}>}
 */
async function activity(ctx, {cache, journals}, dayDeps) {
  const now = ctx.now();
  const newestFirst = (a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id);
  if(ctx.query.get('agent') === null) {
    const {days, kind} = parseQuery(ctx.query);
    const swing = {agent: 'swing', cache, journals, stateDir: ctx.stateDir, logDir: ctx.logDir};
    const items = agentItems({...swing, today: etDate(now), days})
      .filter(i => !kind || i.kind === kind)
      .sort(newestFirst);
    return {status: 200, body: {asOf: now.toISOString(), days, kind, items}};
  }
  const {days, kind, agent} = parseAgentQuery(ctx.query);
  const sources = {
    swing: {cache, journals, stateDir: ctx.stateDir, logDir: ctx.logDir},
    day: dayDeps && {
      cache: dayDeps.cache,
      journals: dayDeps.journals,
      stateDir: dayDeps.dirs.stateDir,
      logDir: dayDeps.dirs.logDir,
    },
  };
  const items = AGENTS[agent].filter(a => sources[a])
    .flatMap(a => agentItems({agent: a, ...sources[a], today: etDate(now), days})
      .map(i => ({...i, id: `${a}-${i.id}`, agent: a})))
    .filter(i => !kind || i.kind === kind)
    .sort(newestFirst);
  return {status: 200, body: {asOf: now.toISOString(), agent, days, kind, items}};
}

module.exports = {activity, parseQuery, parseAgentQuery, itemsForDay};
