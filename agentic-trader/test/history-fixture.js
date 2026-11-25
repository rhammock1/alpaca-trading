/*
 * Two agents' files for the history tests, in a temp directory. Nothing is real.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {historyFiles, syncHistory} = require('../history/sync');
const {MemoryServer} = require('./history-db');

const NOW = new Date('2026-11-25T22:00:00.000Z');
const DAY = '2026-11-24';

/**
 * @description A fresh directory tree for two agents.
 * @returns {Object} {root, swing, day}: each agent {id, logDir, stateDir, reportDir}
 */
function makeAgents() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history-'));
  const of = (id) => {
    const agent = {id};
    for(const [key, name] of [['logDir', 'logs'], ['stateDir', 'state'], ['reportDir', 'reports']]) {
      agent[key] = path.join(root, id, name);
      fs.mkdirSync(agent[key], {recursive: true});
    }
    return agent;
  };
  return {root, swing: of('swing'), day: of('day')};
}

/**
 * @description Lines of JSON.
 * @param {Object[]} rows Values.
 * @returns {string} text
 */
const jsonl = rows => rows.map(r => `${JSON.stringify(r)}\n`).join('');

/**
 * @description Writes a file of an agent.
 * @param {Object} agent Agent.
 * @param {string} dir 'logDir', 'stateDir' or 'reportDir'.
 * @param {string} name File name.
 * @param {*} content Text, or a value to write as JSON.
 * @returns {string} path
 */
function put(agent, dir, name, content) {
  const file = path.join(agent[dir], name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

/**
 * @description Appends journal records.
 * @param {Object} agent Agent.
 * @param {Object[]} records Records.
 * @param {string} [day] ET date.
 * @returns {string} path
 */
function journal(agent, records, day = DAY) {
  const file = path.join(agent.logDir, `${day}.jsonl`);
  fs.appendFileSync(file, jsonl(records));
  return file;
}

/**
 * @description A journal record.
 * @param {string} hhmm UTC time on DAY.
 * @param {string} cycleId Run.
 * @param {string} event Event.
 * @param {Object} [more] Fields.
 * @returns {Object} record
 */
const rec = (hhmm, cycleId, event, more = {}) => ({ts: `${DAY}T${hhmm}:00.000Z`, cycleId, event, ...more});

/**
 * @description A ledger line for a fill.
 * @param {string} agent Agent id.
 * @param {string} id Fill id.
 * @param {string} side buy or sell.
 * @param {string} symbol Symbol.
 * @param {string} qty Quantity.
 * @param {string} price Price.
 * @param {string} time Time.
 * @param {Object} [more] Fields.
 * @returns {Object} line
 */
const fill = (agent, id, side, symbol, qty, price, time, more = {}) => ({
  v: 1,
  type: 'fill',
  fillId: id,
  orderId: `o-${id}`,
  clientOrderId: `${agent === 'day' ? 'day' : 'swg'}-run-${side === 'buy' ? 'entry' : 'exit'}-0`,
  agent,
  symbol,
  side,
  qty,
  price,
  time,
  planEntryId: null,
  kind: side === 'buy' ? 'entry' : 'exit',
  ...more,
});

/**
 * @description A ledger line for an adjustment.
 * @param {string} agent Agent id.
 * @param {string} id Id.
 * @param {string} side buy or sell.
 * @param {string} symbol Symbol.
 * @param {string} qty Quantity.
 * @param {string} price Price.
 * @param {string} time Time.
 * @returns {Object} line
 */
const adjustment = (agent, id, side, symbol, qty, price, time) => (
  {v: 1, type: 'adjustment', id, agent, symbol, side, qty, price, time, reason: 'written off by the owner'});

// AAA: 15 shares in two buys and two sales, +29. BBB: 0.123456789 shares, -0.123456789. CCC: written off, no trade.
// DDD: held.
const DAY_LEDGER = [
  fill('day', 'f1', 'buy', 'AAA', '10', '100', `${DAY}T14:35:00.123456Z`, {planEntryId: 'dy20261124-0945-1'}),
  fill('day', 'f2', 'buy', 'AAA', '5', '102', `${DAY}T14:40:00.123456Z`, {planEntryId: 'dy20261124-0945-1'}),
  fill('day', 'f3', 'sell', 'AAA', '12', '103', `${DAY}T15:35:00.123456Z`, {exitReason: 'target'}),
  fill('day', 'f4', 'sell', 'AAA', '3', '101', `${DAY}T16:00:00.123456Z`, {exitReason: 'deadline'}),
  fill('day', 'f5', 'buy', 'BBB', '0.123456789', '10', `${DAY}T17:00:00Z`),
  fill('day', 'f6', 'sell', 'BBB', '0.123456789', '9', `${DAY}T12:30:00-05:00`, {exitReason: 'stop'}),
  fill('day', 'f7', 'buy', 'CCC', '1', '50', `${DAY}T17:40:00Z`),
  adjustment('day', 'adj1', 'sell', 'CCC', '1', '0', `${DAY}T18:00:00Z`),
  fill('day', 'f8', 'buy', 'DDD', '2', '20', `${DAY}T18:30:00Z`),
];
const SWING_LEDGER = [
  fill('swing', 's1', 'buy', 'SPY', '1', '600', '2026-11-16T15:00:00Z', {planEntryId: 'rv1-1'}),
  fill('swing', 's2', 'sell', 'SPY', '1', '660', `${DAY}T15:00:00Z`, {kind: 'target', clientOrderId: 'swg-run-target-0'}),
];

/**
 * @description A whole day of both agents.
 * @returns {Object} as makeAgents
 */
function makeWorld() {
  const world = makeAgents();
  const {swing, day} = world;
  journal(swing, [
    rec('15:00', 'rv1', 'review_start', {mode: 'paper'}),
    rec('15:01', 'rv1', 'account_snapshot', {equity: '98765.43', cash: '87654.32', positions: []}),
    rec('15:01', 'rv1', 'candidates', {count: 25, eligible: 20}),
    rec('15:02', 'rv1', 'llm_decision', {engine: 'claude', meta: {model: 'claude-opus-5-5', costUsd: 0.5}}),
    rec('15:03', 'rv1', 'plan_accepted', {
      entry: {
        id: 'rv1-1',
        symbol: 'SPY',
        action: 'buy',
        targetUsd: 250.5,
        entry: {limitPriceMax: 601, validUntil: '2026-11-30'},
        exitPlan: {stopPrice: 570, targetPrice: 660, reviewBy: '2026-12-10'},
        thesis: 'Broad and cheap.',
        confidence: 0.7,
        sources: [{type: 'news', value: 'news:1'}],
        createdAt: `${DAY}T15:02:00.000Z`,
        origin: 'review',
        status: 'active',
      },
    }),
    rec('15:03', 'rv1', 'plan_rejected', {
      action: {symbol: 'ZZZZ', action: 'buy', target_usd: 9000, thesis: 'Hot.', confidence: 0.2, sources: []},
      reasons: ['target_usd over the cap', 'confidence too low'],
    }),
    rec('15:04', 'rv1', 'plan_saved', {entries: 1}),
    rec('15:30', 'mon1', 'monitor_start', {mode: 'paper'}),
    rec('15:31', 'mon1', 'order_submitted', {orderId: 'o-s2', clientOrderId: 'swg-run-target-0', symbol: 'SPY', side: 'sell', qty: '1', limitPrice: '659', type: 'limit', status: 'new'}),
    rec('15:32', 'mon1', 'fill', {orderId: 'o-s2', clientOrderId: 'swg-run-target-0', symbol: 'SPY', side: 'sell', filledQty: '1', filledAvgPrice: '660', status: 'filled'}),
    rec('15:40', 'mon2', 'trigger', {type: 'drop_on_day', symbols: ['SPY'], detail: {changePct: -6}}),
    rec('15:41', 'mon2', 'llm_decision', {kind: 'check_in', engine: 'claude', reviewId: 'ci1', meta: {model: 'claude-opus-5-5', costUsd: 0.25}}),
    rec('15:42', 'mon2', 'halt', {reason: 'kill switch'}),
    rec('15:43', 'mon2', 'order_error', {symbol: 'SPY', side: 'sell', error: 'refused'}),
    rec('15:44', 'mon2', 'monitor_end', {mode: 'paper'}),
  ]);
  put(swing, 'stateDir', 'ledger.jsonl', jsonl(SWING_LEDGER));
  put(swing, 'stateDir', 'cost-basis.json', {book: {}, applied: {}, sleeve: {startDate: '2026-11-13', startingCapitalUsd: 1000, realizedPnlUsd: 60, realizedUnknown: false}});
  put(swing, 'stateDir', 'plan.json', {
    version: 1,
    reviewId: 'rv1',
    createdAt: `${DAY}T15:04:00.000Z`,
    marketView: 'Calm.',
    notes: '',
    researchNext: [],
    entries: [{id: 'rv1-1', symbol: 'SPY', action: 'buy', status: 'filled', sources: [], thesis: 'Broad and cheap.', confidence: 0.7}],
  });
  put(swing, 'reportDir', `${DAY}.json`, {
    day: DAY,
    perf: {dayPnl: 12.34, spyDayRet: 0.0123, spySinceBaselineRet: 0.05},
    sleeveEquityUsd: 1060.1,
    realizedUsd: 60,
    equity: 98765.43,
  });
  journal(day, [
    rec('14:45', 'd1', 'day_run_start', {}),
    rec('14:46', 'd1', 'context', {session: '09:45', candidates: ['AAA', 'BBB', 'CCC'], holdings: 0}),
    rec('14:47', 'd1', 'llm_decision', {kind: 'day', session: '09:45', engine: 'claude', meta: {model: 'claude-opus-5-5', costUsd: 0.3}}),
    rec('14:48', 'd1', 'plan_accepted', {entry: {id: 'dy20261124-0945-1', symbol: 'AAA', action: 'buy', targetUsd: 1500, horizon: 'same_day', sources: [], thesis: 'Up.', confidence: 0.6}}),
    rec('14:48', 'd1', 'plan_saved', {reviewId: 'dy20261124-0945', entries: 1}),
    rec('14:49', 'd1', 'order_submitted', {orderId: 'o-f1', clientOrderId: 'day-run-entry-0', symbol: 'AAA', side: 'buy', qty: '10', limitPrice: '100.5', type: 'limit', status: 'accepted'}),
    rec('14:50', 'd1', 'day_session_end', {status: 'saved'}),
  ]);
  put(day, 'stateDir', 'ledger.jsonl', jsonl(DAY_LEDGER));
  put(day, 'stateDir', 'order-plan.json', {'day-run-entry-0': {planEntryId: 'dy20261124-0945-1', kind: 'entry', at: `${DAY}T14:49:00.000Z`, horizon: 'same_day', stop: 95, target: 110}});
  put(day, 'stateDir', 'day-rehearsals.json', {date: DAY, calls: 1, costUsd: 0.2});
  put(day, 'stateDir', 'ledger-drops.jsonl', jsonl([
    {v: 1, type: 'drop', key: 'k', fillId: 'x', orderId: null, symbol: 'EEE', side: 'buy', reason: 'not ours', at: `${DAY}T20:00:00.000Z`},
  ]));
  put(day, 'reportDir', `${DAY}.json`, {day: DAY, agent: 'day', sleeveEquityUsd: 1028.88, dayPnlUsd: 28.88, realizedUsd: 28.88, claude: {todayUsd: 0.5}});
  return world;
}

/**
 * @description One sync of a world.
 * @param {Object} world From makeAgents.
 * @param {MemoryServer} server Database.
 * @param {Object} [more] Other arguments of syncHistory.
 * @returns {Promise<Object>} its result
 */
async function sync(world, server, more = {}) {
  const db = server.connect();
  try {
    return await syncHistory({files: historyFiles([world.swing, world.day]), db, now: NOW, ...more});
  } finally {
    await db.close();
  }
}

/**
 * @description A world that was synced once.
 * @returns {Promise<Object>} {world, server, result}
 */
async function synced() {
  const world = makeWorld();
  const server = new MemoryServer();
  const result = await sync(world, server);
  return {world, server, result};
}

const dates = {DAY, NOW};
const ledgers = {DAY_LEDGER, SWING_LEDGER, adjustment, fill};
module.exports = {...dates, ...ledgers, journal, jsonl, makeAgents, makeWorld, put, rec, sync, synced};
