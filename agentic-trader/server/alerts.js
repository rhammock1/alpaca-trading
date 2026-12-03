/*
 * What the owner must look at now, for GET /v1/status: built only from each agent's own files, and each kind with the rule by
 * which it is over (server/API.md "Alerts" has the table; test/server-status.test.js checks each open and over).
 *
 * The journal read is every day from the previous trading day's through today's (by the calendar the day runner keeps; the
 * previous weekday when it does not say; weekends and holidays in between included), in order, and the same rules hold across both; held_past_deadline looks back 5 days. Records of a dry run
 * (any record of its cycle says mode dry-run) neither raise nor clear anything. Repeats are one alert per agent, kind and
 * symbol: `since` is the first record since it was last over, the words are the newest record's, `count` how many.
 *
 *   alert_not_delivered   a durable alert in state/pending-alerts.jsonl, not sent, failed once or 2 minutes old; over once a
 *                         `done` line says it was sent (pending-alerts.js's rule, restated with the request's clock).
 *   alert_never_delivered one given up (12 failed sends that count, or 3 days old): still in the file, or journaled as
 *                         alert_given_up; shown for the rest of that day and the next trading day.
 *   exits_failing         (day) exits_failed of a run names the symbol; over once an own sell of it was sent or filled later,
 *                         or it is not held any more.
 *   exits_not_sent        (day) exits_at_risk; over once a later runner run (not a planning session, report or rehearsal)
 *                         ended without a halt, an own sell of the symbol was sent or filled later, or it is not held.
 *   held_past_deadline    (day) held_past_deadline of the last 5 days; over once an own sell went out or it is not held.
 *   dispute_short         account_disputed short, of a symbol the agent holds; over once a later account check
 *                         (`attribution`) does not list it as short.
 *   sync_failed           the newest finished run that got as far as its sync (no halt, or a halt for the sync) started after
 *                         the agent's last successful sync (order-agent.json lastSyncAt). Without lastSyncAt (dropped after a
 *                         fill conflict or a rebuild): a run halted for the sync, or an attribution_sync_failed in the window,
 *                         unless a later runner run started after it and finished without a halt.
 *                         The newest attribution_sync_failed gives the words.
 *   lock_stuck            exits_blocked_by_lock; over once a later run took the lock and checked the account (`attribution`).
 *   report_failed         report_error; over once a `report` record says its close was recorded, or a close of that day or
 *                         later is on record (sleeve-close.json).
 *   day_pnl_unknown       from state: the agent has started and no previous close is on record.
 * The status route adds kill_switch_holding, agent_stale (in the window open now, or, outside one, the last that ended; see
 * server/run-times.js staleness), books_unreadable (readAgent's books problem) and fills_not_booked (server/booking.js's
 * real gap) (killSwitchAlert, staleAlert, booksAlert, unbookedAlert).
 *
 * Not held: the agent's ledger has no shares of it (an unreadable ledger holds everything). Texts are redacted and clipped.
 */

const path = require('path');
const {agentOfClientOrderId} = require('../src/agents');
const {redactClip} = require('../src/journal');
const {coversDay, tradingDays} = require('../src/market-calendar');
const {PENDING_FILE, readLines} = require('../src/pending-alerts');
const {readCloses, sleeveDayPnl} = require('../src/sleeve-close');
const {ET_TZ, etDate} = require('../src/time');
const {shortDate} = require('./activity-text');
const {isRunnerJob} = require('./day-state');
const {addDays, journalDay, lastDays} = require('./state-read');

// pending-alerts.js: MAX_FAILURES, COUNT_EVERY_MS, MAX_AGE_MS.
const MAX_FAILURES = 12;
const COUNT_EVERY_MS = 30 * 60e3;
const MAX_AGE_MS = 3 * 86400e3;
// A pending alert younger than this, and not failed yet, is still on its way.
const ON_ITS_WAY_MS = 2 * 60e3;
const DEADLINE_LOOKBACK_DAYS = 5;
const MAX_TEXT = 200;
const SYMBOL_RE = /^[A-Z][A-Z0-9.]{0,9}$/;
const ET_TIME = new Intl.DateTimeFormat('en-US', {timeZone: ET_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const NAMES = Object.freeze({swing: 'Swing trader', day: 'Day trader'});
const KILLED = 'Nothing is sold while a kill switch is on.';
// What marks a scheduled run of each agent (the day agent's: its runner's, day-runner.js job 'run').
const RUNS = Object.freeze({
  swing: {start: r => r.event === 'monitor_start', end: r => r.event === 'monitor_end'},
  day: {
    start: r => r.event === 'day_run_start' && isRunnerJob(r),
    end: r => r.event === 'day_run_end' && isRunnerJob(r),
  },
});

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
 * @description An alert message without its "Trader: " start.
 * @param {*} message Message.
 * @returns {string} text
 */
const messageText = message => say(String(message || '').replace(/^((Day|Swing) trader|Trader): /, ''), 'No text');

/**
 * @description Newest first; an alert without `since` last.
 * @param {Object} a Alert.
 * @param {Object} b Alert.
 * @returns {number} order
 */
const newestFirst = (a, b) => (a.since === null) - (b.since === null) || String(b.since).localeCompare(String(a.since))
  || a.agent.localeCompare(b.agent);

const SEVERITY_RANK = Object.freeze({urgent: 0, warning: 1});

/**
 * @description Sort order of the alerts /v1/status shows: urgent before warning, then newest first (as newestFirst), so
 *   the cap never cuts an urgent alert behind newer warnings.
 * @param {Object} a Alert.
 * @param {Object} b Alert.
 * @returns {number} order
 */
const rankOf = a => SEVERITY_RANK[a.severity] ?? 2;
const mostSevereFirst = (a, b) => rankOf(a) - rankOf(b) || newestFirst(a, b);

/**
 * @description The pending alerts of a file at an instant (pending-alerts.js readOpen and overReason).
 * @param {Object[]} lines The file's lines, in order.
 * @param {number} nowMs Clock reading.
 * @returns {{open: Object[], over: Object[]}} {id, at, message, opts, failures}, oldest first; over: given up, still there
 */
function pendingOf(lines, nowMs) {
  const all = new Map();
  for(const line of lines) {
    const {add, done, failed, cut} = line;
    const failedId = typeof failed === 'string' ? failed : cut;
    if(add && typeof add.id === 'string' && typeof add.message === 'string' && !all.has(add.id)) {
      all.set(add.id, {...add, failures: 0, countedMs: NaN, tries: 0});
    } else if(typeof done === 'string') {
      all.delete(done);
    } else if(typeof failedId === 'string' && all.has(failedId)) {
      const was = all.get(failedId);
      const atMs = Date.parse(line.at);
      const isCounted = Number.isNaN(atMs) || !(Math.abs(atMs - was.countedMs) < COUNT_EVERY_MS);
      all.set(failedId, {
        ...was,
        failures: was.failures + (isCounted ? 1 : 0),
        countedMs: isCounted && !Number.isNaN(atMs) ? atMs : was.countedMs,
        tries: was.tries + 1,
      });
    }
  }
  const isOver = p => p.failures >= MAX_FAILURES || Date.parse(p.at) < nowMs - MAX_AGE_MS;
  return {open: [...all.values()].filter(p => !isOver(p)), over: [...all.values()].filter(isOver)};
}

/**
 * @description The open alerts of a pending-alerts file at an instant (pending-alerts.js readPending's set).
 * @param {Object[]} lines The file's lines.
 * @param {number} nowMs Clock reading.
 * @returns {Object[]} open alerts
 */
const openPending = (lines, nowMs) => pendingOf(lines, nowMs).open;

/**
 * @description The ET date before today on which there was a session: by the calendar, or the previous weekday.
 * @param {string} today ET date.
 * @param {Object[]|null} rows Calendar rows.
 * @returns {string} ET date
 */
function previousTradingDay(today, rows) {
  let weekday = addDays(today, -1);
  while([0, 6].includes(new Date(`${weekday}T12:00:00Z`).getUTCDay())) {
    weekday = addDays(weekday, -1);
  }
  if(!coversDay(weekday, rows)) {
    return weekday;
  }
  return tradingDays(rows).filter(d => d < today).pop();
}

/**
 * @description The journal days read as recent: from the previous trading day through today, weekends and holidays in
 *   between included; today always, even when no previous trading day is known.
 * @param {string} today ET date.
 * @param {string|null|undefined} start The previous trading day.
 * @returns {Set<string>} ET dates, in order
 */
function recentDays(today, start) {
  const recent = new Set();
  for(let day = start; typeof day === 'string' && day < today; day = addDays(day, 1)) {
    recent.add(day);
  }
  recent.add(today);
  return recent;
}

/**
 * @description Whether a record is a sale of a symbol by the agent's own order (sent or filled).
 * @param {Object} r Journal record.
 * @param {string} agent Agent id.
 * @returns {boolean} whether it is
 */
const isOwnSell = (r, agent) => (r.event === 'order_submitted' || r.event === 'fill') && r.side === 'sell'
  && typeof r.symbol === 'string' && agentOfClientOrderId(r.clientOrderId) === agent;

/**
 * @description Open alerts by key: raised again, an alert keeps its first `since` and counts; over, it is gone.
 * @returns {{raise: Function, clear: Function, values: Function}} store
 */
function alertStore() {
  const open = new Map();
  return {
    raise: (key, ts, make) => {
      const was = open.get(key);
      open.set(key, {since: was ? was.since : ts, count: (was ? was.count : 0) + 1, make});
    },
    clear: test => [...open.keys()].filter(k => (typeof test === 'function' ? test(k) : k === test)).forEach(k => open.delete(k)),
    values: () => [...open.values()].map(({since, count, make}) => ({...make({since, count}), since, count})),
  };
}

/**
 * @description The day agent's and swing's alerts from the journal (see the top of this file).
 * @param {Object} p {agent, records (oldest first, each with isRecent), isHeld, killSwitch}.
 * @returns {{alerts: Object[], syncWords: (Object|null), runs: Object[]}} alerts; the newest attribution_sync_failed; the
 *   finished runs {startTs, end}
 */
function journalAlerts({agent, records, isHeld, killSwitch}) {
  const name = NAMES[agent];
  const store = alertStore();
  const starts = new Map();
  const runs = [];
  let syncWords = null;
  const retry = killSwitch ? KILLED : 'The next run tries again in 5 minutes.';
  const runsText = (count, since) => `Failed in ${count} run${count === 1 ? '' : 's'} since ${hhmm(since)}.`;
  for(const r of records) {
    const {isRecent} = r;
    if(RUNS[agent].start(r)) {
      starts.set(r.cycleId, r.ts);
    }
    if(RUNS[agent].end(r)) {
      runs.push({startTs: starts.get(r.cycleId) || null, end: r});
      if(!r.halted) {
        store.clear(k => k.startsWith('exits_not_sent|'));
      }
    }
    if(isOwnSell(r, agent)) {
      store.clear(k => k.endsWith(`|${r.symbol}`) && /^(exits_failing|exits_not_sent|held_past_deadline)\|/.test(k));
    }
    if(r.event === 'attribution') {
      const disputed = r.disputed && typeof r.disputed === 'object' ? r.disputed : {};
      store.clear(k => k === 'lock_stuck' || (k.startsWith('dispute_short|') && disputed[k.split('|')[1]] !== 'short'));
    }
    if(r.event === 'report' && r.closeRecorded === true) {
      store.clear('report_failed');
    }
    if(r.event === 'held_past_deadline' && agent === 'day' && Array.isArray(r.symbols)) {
      r.symbols.filter(s => typeof s === 'string' && SYMBOL_RE.test(s)).forEach(symbol => store.raise(`held_past_deadline|${symbol}`, r.ts, () => ({
        agent,
        severity: 'urgent',
        kind: 'held_past_deadline',
        title: `Day trader: ${symbol} is held past its deadline`,
        detail: `It was to be sold by the end of the session${r.isSynced === false ? ' (as of the last sync)' : ''}. `
          + `${killSwitch ? KILLED : 'It is sold from the next open on.'}`,
        symbol,
      })));
    }
    if(!isRecent) {
      continue; // eslint-disable-line no-continue
    }
    switch(r.event) {
      case 'exits_failed':
        if(agent === 'day' && r.exits && typeof r.exits === 'object') {
          Object.entries(r.exits).forEach(([symbol, why]) => store.raise(`exits_failing|${symbol}`, r.ts, ({since, count}) => ({
            agent,
            severity: 'urgent',
            kind: 'exits_failing',
            title: `Day trader: exits failing for ${symbol}`,
            detail: `${say(why, 'No reason recorded')}. ${runsText(count, since)} ${retry}`,
            symbol,
          })));
        }
        break;
      case 'exits_at_risk':
        if(agent === 'day' && Array.isArray(r.symbols)) {
          r.symbols.filter(s => typeof s === 'string').forEach((s) => {
            const symbol = SYMBOL_RE.test(s) ? s : null;
            store.raise(`exits_not_sent|${symbol || '*'}`, r.ts, () => ({
              agent,
              severity: 'urgent',
              kind: 'exits_not_sent',
              title: `Day trader: no exits could be sent for ${symbol || 'what is held'}`,
              detail: `${say(r.reason, 'The run could not trade')}. ${killSwitch ? KILLED : 'The next run tries again.'}`,
              ...symbol ? {symbol} : {},
            }));
          });
        }
        break;
      case 'account_disputed':
        if(r.status === 'short' && typeof r.symbol === 'string' && Number(r[agent]) > 0) {
          store.raise(`dispute_short|${r.symbol}`, r.ts, () => ({
            agent,
            severity: 'urgent',
            kind: 'dispute_short',
            title: `${name}: ${r.symbol} is short`,
            detail: 'Alpaca holds fewer shares than the agents own. Neither agent buys or sells it until it adds up.',
            symbol: r.symbol,
          }));
        }
        break;
      case 'attribution_sync_failed':
        syncWords = r;
        break;
      case 'exits_blocked_by_lock':
        store.raise('lock_stuck', r.ts, () => {
          const minutes = Number.isFinite(r.ageMs) ? Math.floor(r.ageMs / 60e3) : null;
          return {
            agent,
            severity: 'urgent',
            kind: 'lock_stuck',
            title: `${name}: the account lock is stuck`,
            detail: `Another process has held it${minutes === null ? '' : ` for ${minutes} minutes`} as of the run at `
              + `${hhmm(r.ts)}; no exits are sent until it is free.`,
          };
        });
        break;
      case 'report_error':
        store.raise('report_failed', r.ts, () => ({
          agent,
          severity: 'warning',
          kind: 'report_failed',
          title: `${name}: the daily report failed`,
          detail: `${say(r.error, 'Unknown error')}. It is made again on its schedule.`,
          day: etDate(new Date(r.ts)),
        }));
        break;
      case 'alert_given_up':
        store.raise(`alert_never_delivered|${String(r.id)}`, r.ts, () => ({
          agent,
          severity: 'urgent',
          kind: 'alert_never_delivered',
          title: `${name}: an alert never reached your phone`,
          detail: `${messageText(r.message)} (${say(r.reason, 'given up').replace(/:.*$/, '').toLowerCase()})`,
        }));
        break;
      default:
    }
  }
  const alerts = store.values().filter(a => !a.symbol || !['exits_failing', 'exits_not_sent', 'held_past_deadline'].includes(a.kind)
    || isHeld(a.symbol));
  return {alerts, syncWords, runs};
}

/**
 * @description Whether the last sync failed: the newest finished run that got to its sync started after the last good one;
 *   without a last good one on record, only a run halted for the sync or an attribution_sync_failed in the window says so.
 * @param {Object} p {agent, runs, lastSyncAt, syncWords}.
 * @returns {Object|null} alert
 */
function syncAlert({agent, runs, lastSyncAt, syncWords}) {
  const syncMs = Date.parse(lastSyncAt);
  const words = syncWords;
  let since;
  let haltedForSync = false;
  if(Number.isNaN(syncMs)) {
    // The trader drops lastSyncAt after a good sync with a fill conflict, and when the ledger is rebuilt: only a run that
    // says its sync failed counts then.
    const halted = runs.filter(x => /sync/.test(String(x.end.halted))).pop();
    if(!halted && !words) {
      return null;
    }
    // A runner run that started after the last word of a failure and finished without a halt has synced.
    const failedMs = [words && words.ts, halted && halted.end.ts].filter(Boolean).map(ts => Date.parse(ts));
    const lastFailMs = Math.max(...failedMs);
    if(runs.some(x => !x.end.halted && x.startTs && Date.parse(x.startTs) > lastFailMs)) {
      return null;
    }
    haltedForSync = !!halted;
    since = words ? words.ts : halted.startTs || halted.end.ts;
  } else {
    const synced = runs.filter(x => x.startTs && (!x.end.halted || /sync/.test(String(x.end.halted)))).pop();
    if(!synced || Date.parse(synced.startTs) <= syncMs) {
      return null;
    }
    haltedForSync = /sync/.test(String(synced.end.halted));
    since = words && !(Date.parse(words.ts) <= syncMs) ? words.ts : synced.startTs;
  }
  const isAll = (words && words.sells === 'none possible') || haltedForSync;
  return {
    agent,
    severity: isAll ? 'urgent' : 'warning',
    kind: 'sync_failed',
    title: `${NAMES[agent]}: fills could not be synced`,
    detail: `${say(words && words.error, 'The last run did not sync its fills')}. `
      + `${isAll ? 'No buys or sells' : 'No buys; sells continue'} until a sync works.`,
    since,
    count: 1,
  };
}

/**
 * @description Everything about one agent that the owner must look at now, from its files.
 * @param {Object} p {agent, cache, journals, stateDir, logDir, now, today, rows (calendar), books (readAgent's), lastSyncAt,
 *   started, killSwitch (whether one of its kill switches is on)}.
 * @returns {Object[]} alerts, newest first
 */
function agentAlerts(o) {
  const {agent, cache, journals, stateDir, logDir, now, today, rows, books, lastSyncAt, started, killSwitch} = o;
  const recent = recentDays(today, previousTradingDay(today, rows));
  const lookback = lastDays(today, DEADLINE_LOOKBACK_DAYS).reverse();
  const days = agent === 'day' ? [...new Set([...recent, ...lookback])].sort() : [...recent];
  const all = days.flatMap(day => journalDay(journals, logDir, day).map(r => ({...r, isRecent: recent.has(day)})));
  const dry = new Set(all.filter(r => r.mode === 'dry-run').map(r => r.cycleId));
  const records = all.filter(r => !dry.has(r.cycleId));
  const isHeld = symbol => !books || !books.summary || (books.summary.units.get(symbol) || 0n) > 0n;
  const found = journalAlerts({agent, records, isHeld, killSwitch});
  const out = found.alerts.filter((a) => {
    if(a.kind !== 'report_failed') {
      return true;
    }
    try {
      return !readCloses(stateDir).some(c => c.date >= a.day);
    } catch(err) {
      return true;
    }
  }).map(({day: _day, ...a}) => a);
  const sync = syncAlert({agent, runs: found.runs, lastSyncAt, syncWords: found.syncWords});
  if(sync) {
    out.push(sync);
  }
  const lines = cache.read(path.join(stateDir, PENDING_FILE), () => readLines(stateDir, PENDING_FILE)) || [];
  const pending = pendingOf(lines, now.getTime());
  const isOnItsWay = p => p.tries === 0 && !(now.getTime() - Date.parse(p.at) >= ON_ITS_WAY_MS);
  pending.open.filter(p => !isOnItsWay(p)).forEach(p => out.push({
    agent,
    severity: p.opts && p.opts.priority === 'high' ? 'urgent' : 'warning',
    kind: 'alert_not_delivered',
    title: `${NAMES[agent]}: an alert has not reached your phone`,
    detail: `${messageText(p.message)}${p.failures ? ` (${p.failures} failed send${p.failures === 1 ? '' : 's'})` : ''}`,
    since: typeof p.at === 'string' ? p.at : null,
    count: 1,
  }));
  const journaled = new Set(out.filter(a => a.kind === 'alert_never_delivered').map(a => a.detail));
  pending.over.forEach((p) => {
    const detail = `${messageText(p.message)} (${p.failures >= MAX_FAILURES ? `${p.failures} failed sends` : 'not sent in 3 days'})`;
    if(!journaled.has(detail)) {
      out.push({
        agent,
        severity: 'urgent',
        kind: 'alert_never_delivered',
        title: `${NAMES[agent]}: an alert never reached your phone`,
        detail,
        since: typeof p.at === 'string' ? p.at : null,
        count: 1,
      });
    }
  });
  if(started && sleeveDayPnl(stateDir, {known: true, equityUsd: 0}, today).reason !== null) {
    const event = records.filter(r => r.isRecent && r.event === 'day_pnl_unknown' && etDate(new Date(r.ts)) === today).pop();
    out.push({
      agent,
      severity: 'warning',
      kind: 'day_pnl_unknown',
      title: `${NAMES[agent]}: day P&L unknown`,
      detail: `${say(sleeveDayPnl(stateDir, {known: true, equityUsd: 0}, today).reason, 'No earlier close')}. No buys until a `
        + 'close is on record.',
      since: event ? event.ts : null,
      count: 1,
    });
  }
  return out.sort(newestFirst);
}

/**
 * @description The alert for a kill switch that is on while the agent holds shares: nothing of theirs is sold.
 * @param {Object} p {agent, held (symbols, not dust), since (when the file appeared), file (its name)}.
 * @returns {Object|null} alert
 */
const killSwitchAlert = ({agent, held, since, file}) => (held.length ? {
  agent,
  severity: 'urgent',
  kind: 'kill_switch_holding',
  title: `${NAMES[agent]}: kill switch on while holding ${held.join(', ')}`,
  detail: `${file || 'A kill switch file'} is present: no orders are placed, sells included, until it is removed.`,
  since: since || null,
  count: 1,
} : null);

/**
 * @description What is missing of an agent's runs, in words: "no run since 10:45 ET" (with the date when that was not
 *   today), "no run since Dec 1 15:58 ET, none on Dec 2" when the judged window saw none, "no run in the last week".
 * @param {Object} p {lastSeenMs (NaN or null: none on record), day (the judged window's ET date, or null), isOpen (it is
 *   today's, still open), now}.
 * @returns {string} text
 */
function noRunText({lastSeenMs, day, isOpen, now}) {
  if(!Number.isFinite(lastSeenMs)) {
    return 'no run in the last week';
  }
  const seenAt = new Date(lastSeenMs).toISOString();
  const seenDay = etDate(new Date(lastSeenMs));
  const since = seenDay === etDate(now) ? hhmm(seenAt) : `${shortDate(seenDay)} ${hhmm(seenAt)}`;
  return day && !isOpen && seenDay < day ? `no run since ${since}, none on ${shortDate(day)}` : `no run since ${since}`;
}

/**
 * @description The alert for runs that stopped coming: in the window open now, or in the last one that ended.
 * @param {Object} p {agent, lastSeenMs, everyMinutes, day, isOpen, now} (see noRunText).
 * @returns {Object} alert
 */
const staleAlert = ({agent, lastSeenMs, everyMinutes, day, isOpen, now}) => {
  const text = noRunText({lastSeenMs, day, isOpen, now});
  return {
    agent,
    severity: 'urgent',
    kind: 'agent_stale',
    title: `${NAMES[agent]}: its runs have stopped`,
    detail: `${text.charAt(0).toUpperCase()}${text.slice(1)}; one is due every ${everyMinutes} minutes while its window is `
      + 'open. Exits are not sent without runs.',
    since: Number.isFinite(lastSeenMs) ? new Date(lastSeenMs).toISOString() : null,
    count: 1,
  };
};

/**
 * @description The alert for an agent's books that cannot be read or do not agree: its sleeve is unknown, so it buys nothing.
 * @param {Object} p {agent, problem (readAgent's)}.
 * @returns {Object} alert
 */
const booksAlert = ({agent, problem}) => ({
  agent,
  severity: 'urgent',
  kind: 'books_unreadable',
  title: `${NAMES[agent]}: ${/disagree/.test(String(problem)) ? 'its books disagree' : 'its books can\'t be read'}`,
  detail: `${say(problem, 'The books are unknown')}. No buys until they are fixed (ledger check).`,
  since: null,
  count: 1,
});

/**
 * @description The alert for fills an agent's ledger still does not have when its last run should have booked them, or while
 *   its runs have stopped (booking.js's real gap): its sleeve is unknown, so it buys nothing.
 * @param {Object} p {agent, symbols, reason (bookingOf's), since (the earliest the fills can be from, or null)}.
 * @returns {Object} alert
 */
const unbookedAlert = ({agent, symbols, reason, since}) => ({
  agent,
  severity: 'warning',
  kind: 'fills_not_booked',
  title: `${NAMES[agent]}: fills not in its books: ${symbols.join(', ')}`,
  detail: `${say(reason, 'Fills are not in its ledger')}. No buys until they are booked; sells continue.`,
  since: since || null,
  count: 1,
});

module.exports = {
  agentAlerts,
  booksAlert,
  killSwitchAlert,
  mostSevereFirst,
  newestFirst,
  noRunText,
  openPending,
  previousTradingDay,
  recentDays,
  staleAlert,
  unbookedAlert,
};
