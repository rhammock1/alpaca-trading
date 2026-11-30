/*
 * What the owner must look at now, for GET /v1/status: built only from each agent's own files, and each kind with the rule by
 * which it is over (server/API.md "Alerts" lists them):
 *
 *   alert_not_delivered  a durable alert in state/pending-alerts.jsonl not sent yet. Over once a `done` line says it was sent,
 *                        or once it is given up (12 failed sends that count, one per 30 minutes, or 3 days old; the agent then
 *                        journals alert_given_up, which Activity shows). pending-alerts.js readPending's rule, restated with the
 *                        request's clock (test/server-status.test.js compares the two).
 *   exits_failing        (day) today's exits_failed of a real run names the symbol. Over once an own sell of it was sent or
 *                        filled later, or it is not held any more.
 *   exits_not_sent       (day) today's exits_at_risk: a run could send no exits. Over once a later real run ended without a
 *                        halt (it could trade; exits_failed says what failed then), an own sell of the symbol was sent or
 *                        filled later, or it is not held any more.
 *   held_past_deadline   (day) held_past_deadline in the journal of the last 5 days. Over once an own sell of the symbol was
 *                        sent or filled later, or it is not held any more.
 *   dispute_short        today's account_disputed with status short, of a symbol the agent holds. Over once a later account
 *                        check (`attribution`) of the agent does not list it as short.
 *   sync_failed          today's attribution_sync_failed. Over once the agent's last successful sync (order-agent.json
 *                        lastSyncAt) is later.
 *   lock_stuck           today's exits_blocked_by_lock. Over once a later run of the agent took the lock and checked the
 *                        account (`attribution`).
 *   report_failed        today's report_error. Over once a later `report` record says a report was made.
 *   day_pnl_unknown      today's day_pnl_unknown. Over once the previous close is on record (sleeve-close.json).
 *
 * Not held: the agent's ledger has no shares of it (when the ledger cannot be read, a holding is taken as still held). A run is
 * real when its start was not a dry run. Nothing here writes; messages and reasons are redacted and clipped.
 */

const path = require('path');
const {agentOfClientOrderId} = require('../src/agents');
const {redactClip} = require('../src/journal');
const {PENDING_FILE, readLines} = require('../src/pending-alerts');
const {sleeveDayPnl} = require('../src/sleeve-close');
const {ET_TZ} = require('../src/time');
const {journalDay, lastDays} = require('./state-read');

// pending-alerts.js: MAX_FAILURES, COUNT_EVERY_MS, MAX_AGE_MS.
const MAX_FAILURES = 12;
const COUNT_EVERY_MS = 30 * 60e3;
const MAX_AGE_MS = 3 * 86400e3;
const DEADLINE_LOOKBACK_DAYS = 5;
const MAX_TEXT = 200;
const SYMBOL_RE = /^[A-Z][A-Z0-9.]{0,9}$/;
const ET_TIME = new Intl.DateTimeFormat('en-US', {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const NAMES = Object.freeze({swing: 'Swing trader', day: 'Day trader'});

/**
 * @description "HH:MM ET" of an instant.
 * @param {string} ts ISO time.
 * @returns {string} text
 */
const hhmm = ts => (Number.isNaN(Date.parse(ts)) ? '?' : `${ET_TIME.format(new Date(ts))} ET`);

/**
 * @description A redacted, clipped string field, or a fallback, sentence-cased.
 * @param {*} v Value.
 * @param {string} fallback Fallback.
 * @returns {string} text
 */
function say(v, fallback) {
  const t = typeof v === 'string' && v ? redactClip(v, MAX_TEXT) : fallback;
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

/**
 * @description The open alerts of a pending-alerts file at an instant (pending-alerts.js readOpen and overReason).
 * @param {Object[]} lines The file's lines, in order.
 * @param {number} nowMs Clock reading.
 * @returns {Object[]} {id, at, message, opts, failures}, oldest first; without those that are given up
 */
function openPending(lines, nowMs) {
  const open = new Map();
  for(const line of lines) {
    const {add, done, failed, cut} = line;
    const failedId = typeof failed === 'string' ? failed : cut;
    if(add && typeof add.id === 'string' && typeof add.message === 'string' && !open.has(add.id)) {
      open.set(add.id, {...add, failures: 0, countedMs: NaN});
    } else if(typeof done === 'string') {
      open.delete(done);
    } else if(typeof failedId === 'string' && open.has(failedId)) {
      const was = open.get(failedId);
      const atMs = Date.parse(line.at);
      const isCounted = Number.isNaN(atMs) || !(Math.abs(atMs - was.countedMs) < COUNT_EVERY_MS);
      open.set(failedId, {
        ...was,
        failures: was.failures + (isCounted ? 1 : 0),
        countedMs: isCounted && !Number.isNaN(atMs) ? atMs : was.countedMs,
      });
    }
  }
  return [...open.values()].filter(p => p.failures < MAX_FAILURES && !(Date.parse(p.at) < nowMs - MAX_AGE_MS));
}

/**
 * @description The durable alerts an agent has not sent yet.
 * @param {Object} p {agent, cache, stateDir, now}.
 * @returns {Object[]} alerts
 */
function pendingAlerts({agent, cache, stateDir, now}) {
  const file = path.join(stateDir, PENDING_FILE);
  const lines = cache.read(file, () => readLines(stateDir, PENDING_FILE)) || [];
  return openPending(lines, now.getTime()).map(p => ({
    agent,
    severity: p.opts && p.opts.priority === 'high' ? 'urgent' : 'warning',
    kind: 'alert_not_delivered',
    title: `${NAMES[agent]}: an alert has not reached your phone`,
    detail: `${say(p.message.replace(/^((Day|Swing) trader|Trader): /, ''), 'No text')}`
      + `${p.failures ? ` (${p.failures} failed send${p.failures === 1 ? '' : 's'})` : ''}`,
    since: typeof p.at === 'string' ? p.at : null,
  }));
}

/**
 * @description Whether a record is a sale of a symbol by the agent's own order (sent or filled).
 * @param {Object} r Journal record.
 * @param {string} agent Agent id.
 * @param {string} symbol Symbol.
 * @returns {boolean} whether it is
 */
const isOwnSell = (r, agent, symbol) => (r.event === 'order_submitted' || r.event === 'fill') && r.side === 'sell'
  && r.symbol === symbol && agentOfClientOrderId(r.clientOrderId) === agent;

/**
 * @description The day agent's exit alerts from its journal (exits_failing, exits_not_sent, held_past_deadline).
 * @param {Object} p {records (today's), older (the last days' before today, oldest first), isHeld}.
 * @returns {Object[]} alerts
 */
function exitAlerts({records, older, isHeld}) {
  const dry = new Set(records.filter(r => r.event === 'day_run_start' && r.mode === 'dry-run').map(r => r.cycleId));
  const out = [];
  const failing = new Map();
  const notSent = [];
  records.forEach((r, i) => {
    if(r.event === 'exits_failed' && !dry.has(r.cycleId) && r.exits && typeof r.exits === 'object') {
      Object.entries(r.exits).forEach(([symbol, why]) => {
        const was = failing.get(symbol);
        failing.set(symbol, {since: was ? was.since : r.ts, count: (was ? was.count : 0) + 1, why});
      });
    } else if(r.event === 'exits_at_risk' && !dry.has(r.cycleId) && Array.isArray(r.symbols)) {
      notSent.push({r, i});
    }
    if(r.event === 'order_submitted' || r.event === 'fill') {
      [...failing.keys()].filter(s => isOwnSell(r, 'day', s)).forEach(s => failing.delete(s));
    }
  });
  for(const [symbol, {since, count, why}] of failing) {
    if(isHeld(symbol)) {
      out.push({
        agent: 'day',
        severity: 'urgent',
        kind: 'exits_failing',
        title: `Day trader: exits failing for ${symbol}`,
        detail: `${say(why, 'No reason recorded')}. Failed in ${count} run${count === 1 ? '' : 's'} since ${hhmm(since)}; `
          + 'the next run tries again in 5 minutes.',
        since,
        symbol,
      });
    }
  }
  for(const {r, i} of notSent) {
    const later = records.slice(i + 1);
    const isTraded = later.some(x => x.event === 'day_run_end' && x.mode === 'paper' && !x.halted && !dry.has(x.cycleId));
    const symbols = r.symbols.filter(s => typeof s === 'string');
    const open = symbols.filter(s => !SYMBOL_RE.test(s) || (isHeld(s) && !later.some(x => isOwnSell(x, 'day', s))));
    if(!isTraded && open.length) {
      out.push({
        agent: 'day',
        severity: 'urgent',
        kind: 'exits_not_sent',
        title: `Day trader: no exits could be sent for ${open.map(s => (SYMBOL_RE.test(s) ? s : 'what is held')).join(', ')}`,
        detail: `${say(r.reason, 'The run could not trade')}. The next run tries again.`,
        since: r.ts,
        ...open.length === 1 && SYMBOL_RE.test(open[0]) ? {symbol: open[0]} : {},
      });
    }
  }
  const all = [...older, ...records];
  all.forEach((r, i) => {
    if(r.event !== 'held_past_deadline' || !Array.isArray(r.symbols)) {
      return;
    }
    const later = all.slice(i + 1);
    r.symbols.filter(s => typeof s === 'string' && SYMBOL_RE.test(s) && isHeld(s) && !later.some(x => isOwnSell(x, 'day', s)))
      .forEach(symbol => out.push({
        agent: 'day',
        severity: 'urgent',
        kind: 'held_past_deadline',
        title: `Day trader: ${symbol} is held past its deadline`,
        detail: `It was to be sold by the end of the session${r.isSynced === false ? ' (as of the last sync)' : ''}. `
          + 'It is sold from the next open on, unless a kill switch is on.',
        since: r.ts,
        symbol,
      }));
  });
  // One per symbol: the newest.
  const seen = new Set();
  return out.sort((a, b) => String(b.since).localeCompare(String(a.since)))
    .filter(a => !a.symbol || (seen.has(`${a.kind}|${a.symbol}`) ? false : seen.add(`${a.kind}|${a.symbol}`)));
}

/**
 * @description An agent's alerts from today's journal about its account and runs (dispute_short, sync_failed, lock_stuck,
 *   report_failed, day_pnl_unknown).
 * @param {Object} p {agent, records (today's), lastSyncAt, isCloseKnown (() => whether the previous close is on record)}.
 * @returns {Object[]} alerts
 */
function runAlerts({agent, records, lastSyncAt, isCloseKnown}) {
  const name = NAMES[agent];
  const out = [];
  const shorts = new Map();
  records.forEach((r, i) => {
    const later = records.slice(i + 1);
    switch(r.event) {
      case 'account_disputed': {
        const own = Number(r[agent]);
        if(r.status === 'short' && typeof r.symbol === 'string' && own > 0) {
          const checks = later.filter(x => x.event === 'attribution' && x.disputed && typeof x.disputed === 'object');
          const isOver = checks.length > 0 && checks[checks.length - 1].disputed[r.symbol] !== 'short';
          if(!isOver && !shorts.has(r.symbol)) {
            shorts.set(r.symbol, {
              agent,
              severity: 'urgent',
              kind: 'dispute_short',
              title: `${name}: ${r.symbol} is short`,
              detail: 'Alpaca holds fewer shares than the agents own. Neither agent buys or sells it until it adds up.',
              since: r.ts,
              symbol: r.symbol,
            });
          }
        }
        break;
      }
      case 'attribution_sync_failed':
        if(!(Date.parse(lastSyncAt) > Date.parse(r.ts))) {
          const isAll = r.sells === 'none possible';
          out.push({
            agent,
            severity: isAll ? 'urgent' : 'warning',
            kind: 'sync_failed',
            title: `${name}: fills could not be synced`,
            detail: `${say(r.error, 'Unknown error')}. ${isAll ? 'No buys or sells' : 'No buys; sells continue'} until a sync works.`,
            since: r.ts,
          });
        }
        break;
      case 'exits_blocked_by_lock':
        if(!later.some(x => x.event === 'attribution')) {
          const minutes = Number.isFinite(r.ageMs) ? Math.floor(r.ageMs / 60e3) : null;
          out.push({
            agent,
            severity: 'urgent',
            kind: 'lock_stuck',
            title: `${name}: the account lock is stuck`,
            detail: `Another process has held it${minutes === null ? '' : ` for ${minutes} minutes`}; no exits are sent until it `
              + 'is free.',
            since: r.ts,
          });
        }
        break;
      case 'report_error':
        if(!later.some(x => x.event === 'report')) {
          out.push({
            agent,
            severity: 'warning',
            kind: 'report_failed',
            title: `${name}: the daily report failed`,
            detail: `${say(r.error, 'Unknown error')}. It is made again on its schedule.`,
            since: r.ts,
          });
        }
        break;
      case 'day_pnl_unknown':
        if(!isCloseKnown()) {
          out.push({
            agent,
            severity: 'warning',
            kind: 'day_pnl_unknown',
            title: `${name}: day P&L unknown`,
            detail: `${say(r.reason, 'No earlier close')}. No buys until a close is on record.`,
            since: r.ts,
          });
        }
        break;
      default:
    }
  });
  return [...out, ...shorts.values()];
}

/**
 * @description Everything about one agent that the owner must look at now.
 * @param {Object} p {agent, cache, journals, stateDir, logDir, now, today, books (readAgent's), lastSyncAt}.
 * @returns {Object[]} alerts, newest first
 */
function agentAlerts({agent, cache, journals, stateDir, logDir, now, today, books, lastSyncAt}) {
  const records = journalDay(journals, logDir, today);
  const isHeld = symbol => !books || !books.summary || (books.summary.units.get(symbol) || 0n) > 0n;
  const older = agent === 'day' ? lastDays(today, DEADLINE_LOOKBACK_DAYS).slice(1).reverse()
    .flatMap(day => journalDay(journals, logDir, day)) : [];
  const isCloseKnown = () => sleeveDayPnl(stateDir, {known: true, equityUsd: 0}, today).reason === null;
  return [
    ...pendingAlerts({agent, cache, stateDir, now}),
    ...agent === 'day' ? exitAlerts({records, older, isHeld}) : [],
    ...runAlerts({agent, records, lastSyncAt, isCloseKnown}),
  ].sort((a, b) => String(b.since).localeCompare(String(a.since)));
}

module.exports = {agentAlerts, openPending};
