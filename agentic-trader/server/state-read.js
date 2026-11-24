/*
 * Read-only views of trader state for the app server: sleeve, baseline, halts, journal scans, spend, plan entries and
 * source links. Small helpers that live in trading modules (halt and baseline files, the ET week start) are
 * reimplemented here so the server never requires cycle/monitor/review/report/executor/broker. Nothing here writes.
 */

const fs = require('fs');
const path = require('path');
const {readJournal} = require('../src/journal');
const {loadSleeve} = require('../src/ledger');
const {loadPlan} = require('../src/plan');
const {computeSleeve, num} = require('../src/sleeve');
const {SpendTracker} = require('../src/spend');
const {SYMBOL_RE} = require('../src/limits');
const {etDate, etMonth} = require('../src/time');
const {activeKillSwitch} = require('../src/agents');
const {shortDate} = require('./activity-text');

const DAY_MS = 864e5;
const JOURNAL_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const MONITOR_LOOKBACK_DAYS = 7;
const PLAN_REJECTION_WINDOW_DAYS = 2;

/**
 * @description Rounds to cents; null for non-finite.
 * @param {*} v
 * @returns {(number|null)}
 */
function cents(v) {
  const n = num(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * @description A fraction (0.0123) as percent rounded to 2 decimals (1.23); null for non-finite.
 * @param {*} frac
 * @returns {(number|null)}
 */
function pct(frac) {
  const n = num(frac);
  return Number.isFinite(n) ? Math.round(n * 1e4) / 100 : null;
}

/**
 * @description Finite number or null.
 * @param {*} v
 * @returns {(number|null)}
 */
function numOrNull(v) {
  const n = num(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * @description Adds calendar days to YYYY-MM-DD.
 * @param {string} day
 * @param {number} days
 * @returns {string}
 */
function addDays(day, days) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + (days * DAY_MS)).toISOString().slice(0, 10);
}

/**
 * @description The `n` ET dates ending today, newest first.
 * @param {string} today YYYY-MM-DD
 * @param {number} n
 * @returns {string[]}
 */
function lastDays(today, n) {
  return Array.from({length: n}, (_, i) => addDays(today, -i));
}

/**
 * @description Monday (YYYY-MM-DD) of the ET week containing `today` (same rule as the trader's etWeekStart).
 * @param {string} today
 * @returns {string}
 */
function weekStartDate(today) {
  const back = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(today, -back);
}

/**
 * @description Journal records for one ET date, cached by file mtime.
 * @param {import('./state-cache').StateCache} cache
 * @param {string} logDir
 * @param {string} day
 * @returns {Object[]}
 */
function journalDay(cache, logDir, day) {
  return cache.read(path.join(logDir, `${day}.jsonl`), () => readJournal(day, logDir)) || [];
}

/**
 * @description ET dates of the journal files in logDir from `fromDay` on, ascending. A missing dir lists nothing.
 * @param {string} logDir
 * @param {string} fromDay
 * @returns {string[]}
 */
function journalDaysSince(logDir, fromDay) {
  let names;
  try {
    names = fs.readdirSync(logDir);
  } catch(err) {
    return [];
  }
  return names.map(n => JOURNAL_FILE_RE.exec(n)).filter(Boolean).map(m => m[1]).filter(d => d >= fromDay)
    .sort();
}

/**
 * @description The sleeve's stored record ({startDate, startingCapitalUsd, ...}) from cost-basis.json, or null when
 *   absent, not started or unreadable.
 * @param {Object} cache
 * @param {string} stateDir
 * @returns {(Object|null)}
 */
function readSleeveRecord(cache, stateDir) {
  try {
    const state = cache.read(path.join(stateDir, 'cost-basis.json'), () => loadSleeve(stateDir));
    return state && state.sleeve ? state.sleeve : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description The sleeve, never throwing: a corrupt cost-basis.json makes it unknown with the reason.
 * @param {Object} cache
 * @param {string} stateDir
 * @param {Object[]} positions
 * @param {Object[]} openOrders
 * @returns {Object} computeSleeve result
 */
function readSleeve(cache, stateDir, positions, openOrders) {
  let state;
  try {
    state = cache.read(path.join(stateDir, 'cost-basis.json'), () => loadSleeve(stateDir));
  } catch(err) {
    return {
      known: false,
      reasons: [`cost-basis.json unreadable (${err.message})`],
      cashUsd: null,
      equityUsd: null,
      investedCostUsd: 0,
      openBuyUsd: 0,
      marketValueUsd: 0,
    };
  }
  return computeSleeve({sleeve: state ? state.sleeve : null, book: state ? state.book : {}, positions, openOrders});
}

/**
 * @description state/baseline.json, only when it is the sleeve's: well formed, and its date and equity equal the
 *   sleeve's startDate and startingCapitalUsd (the test src/report.js ensureSleeveBaseline uses). An older,
 *   account-sized baseline, or any baseline before the sleeve has started, reads as null ("pending").
 * @param {Object} cache
 * @param {string} stateDir
 * @param {(Object|null)} sleeveRecord readSleeveRecord() result.
 * @returns {({date: string, equity: number, spyPrice: number, spyPriceApprox: boolean}|null)}
 */
function readBaseline(cache, stateDir, sleeveRecord) {
  if(!sleeveRecord) {
    return null;
  }
  let b;
  try {
    b = cache.json(path.join(stateDir, 'baseline.json'));
  } catch(err) {
    return null;
  }
  const ok = b && typeof b === 'object' && typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date)
    && num(b.equity) > 0 && num(b.spyPrice) > 0;
  if(!ok || b.date !== sleeveRecord.startDate || b.equity !== sleeveRecord.startingCapitalUsd) {
    return null;
  }
  return {date: b.date, equity: num(b.equity), spyPrice: num(b.spyPrice), spyPriceApprox: b.spyPriceApprox === true};
}

/**
 * @description A small JSON halt file's {at, reason}; {} when unreadable.
 * @param {Object} cache
 * @param {string} file
 * @returns {Object}
 */
function haltInfo(cache, file) {
  try {
    const v = cache.json(file);
    return v && typeof v === 'object' ? v : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description Active halts: a kill switch file (shared or the agent's own; the first one found), today's daily-loss
 *   halt file, the drawdown halt file.
 * @param {Object} cache
 * @param {string} stateDir
 * @param {string} today
 * @param {string|string[]} killSwitchPath One path or a list
 * @returns {{killSwitch: boolean, halts: Object[]}}
 */
function readHalts(cache, stateDir, today, killSwitchPath) {
  const halts = [];
  const killSwitch = activeKillSwitch(killSwitchPath);
  if(killSwitch) {
    let since = null;
    try {
      since = fs.statSync(killSwitch).mtime.toISOString();
    } catch(err) {
      since = null;
    }
    halts.push({kind: 'kill_switch', since, reason: `${path.basename(killSwitch)} file present; no orders are placed`});
  }
  const daily = path.join(stateDir, `halt-${today}.json`);
  if(fs.existsSync(daily)) {
    const h = haltInfo(cache, daily);
    halts.push({
      kind: 'daily_loss',
      since: typeof h.at === 'string' ? h.at : null,
      reason: typeof h.reason === 'string' ? h.reason : 'daily loss limit reached',
    });
  }
  const drawdown = path.join(stateDir, 'drawdown-halt.json');
  if(fs.existsSync(drawdown)) {
    const h = haltInfo(cache, drawdown);
    const dd = num(h.drawdownPct);
    halts.push({
      kind: 'drawdown',
      since: typeof h.at === 'string' ? h.at : null,
      reason: Number.isFinite(dd) ? `equity ${(dd * 100).toFixed(1)}% below its high-water mark; buying stopped until resume`
        : 'drawdown halt; buying stopped until resume',
    });
  }
  return {killSwitch: killSwitch !== null, halts};
}

/**
 * @description The most recent monitor_end within the last week.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir
 * @param {string} today
 * @returns {(Object|null)} {at, mode, ok, halted, error, submitted}
 */
function lastMonitorRun(journals, logDir, today) {
  for(const day of lastDays(today, MONITOR_LOOKBACK_DAYS)) {
    const ends = journalDay(journals, logDir, day).filter(r => r.event === 'monitor_end');
    if(ends.length) {
      const r = ends[ends.length - 1];
      const errors = Array.isArray(r.errors) ? r.errors : [];
      const halted = typeof r.halted === 'string' ? r.halted : null;
      const error = typeof r.error === 'string' ? r.error : null;
      return {
        at: typeof r.ts === 'string' ? r.ts : null,
        mode: typeof r.mode === 'string' ? r.mode : null,
        ok: !halted && !error && errors.length === 0,
        halted,
        error,
        submitted: numOrNull(r.submitted),
      };
    }
  }
  return null;
}

/**
 * @description Distinct symbols with a buy order submitted since Monday 00:00 ET (the gate counts buy orders created
 *   this week; the journal's order_submitted records are the server's read-only view of the same orders).
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir
 * @param {string} today
 * @returns {{weekStart: string, symbols: string[]}}
 */
function buysThisWeek(journals, logDir, today) {
  const weekStart = weekStartDate(today);
  const symbols = new Set();
  for(const day of journalDaysSince(logDir, weekStart).filter(d => d <= today)) {
    for(const r of journalDay(journals, logDir, day)) {
      if(r.event === 'order_submitted' && r.side === 'buy' && typeof r.symbol === 'string') {
        symbols.add(r.symbol);
      }
    }
  }
  return {weekStart, symbols: [...symbols].sort()};
}

/**
 * @description This ET month's Claude spend. Read only: SpendTracker.read() never writes, and the tracker is only built
 *   when the state dir exists (its constructor would otherwise create it).
 * @param {Object} cache
 * @param {string} stateDir
 * @param {Date} now
 * @param {*} capUsd
 * @returns {{month: string, spentUsd: number, capUsd: (number|null), unreadable: boolean}}
 */
function readSpend(cache, stateDir, now, capUsd) {
  const month = etMonth(now);
  const out = {month, spentUsd: 0, capUsd: numOrNull(capUsd), unreadable: false};
  if(!fs.existsSync(stateDir)) {
    return out;
  }
  const tracker = new SpendTracker({monthlyCapUsd: out.capUsd, dir: stateDir, journal: {write: () => {}}});
  const reading = cache.read(tracker.file(month), () => tracker.read(month)) || tracker.read(month);
  return {...out, spentUsd: cents(reading.totalUsd) || 0, unreadable: !!reading.unreadable};
}

/**
 * @description Loss-rebuy cooldowns {SYMBOL: 'YYYY-MM-DD'}; {} when missing or unreadable.
 * @param {Object} cache
 * @param {string} stateDir
 * @returns {Object}
 */
function readCooldowns(cache, stateDir) {
  try {
    const v = cache.json(path.join(stateDir, 'loss-sales.json'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description The plan, cached by mtime: {state: 'ok', plan} | {state: 'none'} | {state: 'unreadable'}.
 * @param {Object} cache
 * @param {string} stateDir
 * @returns {{state: string, plan: (Object|null)}}
 */
function readPlan(cache, stateDir) {
  try {
    const plan = cache.read(path.join(stateDir, 'plan.json'), () => loadPlan(stateDir));
    return plan ? {state: 'ok', plan} : {state: 'none', plan: null};
  } catch(err) {
    return {state: 'unreadable', plan: null};
  }
}

const ENTRY_RANK = {active: 0, filled: 0, expired: 1, superseded: 2};

/**
 * @description The plan entry that describes `symbol` now: active or filled first, then one with an exit plan, then
 *   the newest. Superseded entries are never used.
 * @param {(Object|null)} plan
 * @param {string} symbol
 * @returns {(Object|null)}
 */
function entryFor(plan, symbol) {
  const list = (plan ? plan.entries : []).filter(e => e.symbol === symbol && e.status !== 'superseded');
  list.sort((a, b) => (ENTRY_RANK[a.status] - ENTRY_RANK[b.status]) || ((b.exitPlan ? 1 : 0) - (a.exitPlan ? 1 : 0))
    || String(b.createdAt).localeCompare(String(a.createdAt)));
  return list[0] || null;
}

/**
 * @description Ticker -> zero-padded CIK from the EDGAR client's cache (state/cache/company_tickers.json); {} if absent.
 * @param {Object} cache
 * @param {string} stateDir
 * @returns {Object}
 */
function readCikMap(cache, stateDir) {
  try {
    const v = cache.json(path.join(stateDir, 'cache', 'company_tickers.json'));
    return v && v.map && typeof v.map === 'object' ? v.map : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description EDGAR company page for a CIK or ticker.
 * @param {string} who CIK (10 digits) or ticker.
 * @param {string} [form] Optional form filter.
 * @returns {string}
 */
function edgarCompanyUrl(who, form) {
  return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(who)}`
    + `${form ? `&type=${encodeURIComponent(form)}` : ''}`;
}

/**
 * @description A plan source as the app shows it: {id, type: sec|fred|news|web|other, label, title, url}.
 *   edgar: ids link to SEC pages, fred: ids to the FRED series page, news: ids carry only a headline (title), url
 *   sources link to themselves.
 * @param {{type: string, value: string}} src
 * @param {{symbol: string, cikMap: Object, headlines: Map<string, string>}} ctx
 * @returns {Object}
 */
function sourceView(src, {symbol, cikMap = {}, headlines = new Map()}) {
  const value = String(src && src.value);
  const view = (type, label, url = null, title = null) => ({id: value, type, label, title, url});
  if(src && src.type === 'url') {
    try {
      const u = new URL(value);
      if(u.protocol === 'https:' || u.protocol === 'http:') {
        return view('web', u.hostname.replace(/^www\./, ''), value);
      }
    } catch(err) {
      // fall through
    }
    return view('web', 'Link', null);
  }
  let m = /^edgar:(facts|form4):([A-Z.]{1,7})@(\d{4}-\d{2}-\d{2})$/.exec(value);
  if(m) {
    const who = SYMBOL_RE.test(m[2]) ? cikMap[m[2]] || m[2] : symbol;
    return m[1] === 'facts'
      ? view('sec', `SEC company facts (${shortDate(m[3])})`, edgarCompanyUrl(who))
      : view('sec', `SEC insider trades, Form 4 (${shortDate(m[3])})`, edgarCompanyUrl(who, '4'));
  }
  m = /^edgar:(\d{10}-\d{2}-\d{6})$/.exec(value);
  if(m) {
    const cik = cikMap[symbol];
    const url = cik && /^\d{1,10}$/.test(cik)
      ? `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${m[1].replace(/-/g, '')}/${m[1]}-index.htm`
      : edgarCompanyUrl(symbol);
    return view('sec', `SEC filing ${m[1]}`, url);
  }
  m = /^fred:([A-Z0-9_]{1,30})@(\d{4}-\d{2}-\d{2})$/.exec(value);
  if(m) {
    return view('fred', `FRED ${m[1]} (${shortDate(m[2])})`, `https://fred.stlouisfed.org/series/${m[1]}`);
  }
  m = /^news:(\S{1,40})$/.exec(value);
  if(m) {
    return view('news', 'News', null, headlines.get(m[1]) || null);
  }
  return view('other', value.slice(0, 80));
}

/**
 * @description News ids cited by a plan entry (without the `news:` prefix).
 * @param {(Object|null)} e
 * @returns {string[]}
 */
function newsIdsOf(e) {
  return (e ? e.sources : []).map(s => /^news:(\S{1,40})$/.exec(String(s.value))).filter(Boolean).map(m => m[1]);
}

/**
 * @description Headlines for the news ids an entry cites, looked up in Alpaca news for the 8 days before the entry
 *   was created (the review/check-in context window). Failures leave titles null.
 * @param {Object} up Upstream session.
 * @param {Object} alpaca
 * @param {(Object|null)} e Plan entry.
 * @returns {Promise<Map<string, string>>}
 */
async function headlinesFor(up, alpaca, e) {
  const ids = newsIdsOf(e);
  if(!ids.length || typeof alpaca.getNews !== 'function') {
    return new Map();
  }
  const created = Date.parse(e.createdAt);
  const end = Number.isFinite(created) ? new Date(created) : new Date();
  const start = new Date(end.getTime() - (8 * DAY_MS));
  const res = await up.optional(
    `news:${e.symbol}:${e.createdAt}`, 
    3600e3,
    () => alpaca.getNews({symbols: [e.symbol], start: start.toISOString(), end: end.toISOString(), limit: 50}), 
    null,
  );
  const map = new Map();
  for(const n of res && Array.isArray(res.news) ? res.news : []) {
    if(n && ids.includes(String(n.id)) && typeof n.headline === 'string') {
      map.set(String(n.id), n.headline.slice(0, 200));
    }
  }
  return map;
}

/**
 * @description An exit plan as the app shows it.
 * @param {Object} ep {stopPrice, targetPrice, reviewBy}
 * @returns {{stop: (number|null), target: (number|null), reviewBy: string}}
 */
function exitPlanView(ep) {
  return {stop: numOrNull(ep.stopPrice), target: numOrNull(ep.targetPrice), reviewBy: ep.reviewBy};
}

/**
 * @description Plan entry as the app shows it.
 * @param {Object} e
 * @param {Object} srcCtx sourceView context (without symbol).
 * @returns {Object}
 */
function entryView(e, srcCtx) {
  return {
    entryId: e.id,
    symbol: e.symbol,
    action: e.action,
    status: e.status,
    origin: e.origin,
    createdAt: e.createdAt,
    targetUsd: numOrNull(e.targetUsd),
    confidence: numOrNull(e.confidence),
    thesis: e.thesis,
    entry: e.entry ? {limitPrice: numOrNull(e.entry.limitPriceMax), validUntil: e.entry.validUntil} : null,
    exitPlan: e.exitPlan ? exitPlanView(e.exitPlan) : null,
    sources: e.sources.map(s => sourceView(s, {...srcCtx, symbol: e.symbol})),
  };
}

/**
 * @description An Alpaca position as the app shows it (no plan fields).
 * @param {Object} p
 * @param {(string|null)} name
 * @returns {Object}
 */
function positionView(p, name) {
  return {
    symbol: p.symbol,
    name,
    qty: numOrNull(p.qty),
    avgCost: numOrNull(p.avg_entry_price),
    price: numOrNull(p.current_price),
    valueUsd: cents(p.market_value),
    costUsd: cents(p.cost_basis),
    unrealizedUsd: cents(p.unrealized_pl),
    unrealizedPct: pct(p.unrealized_plpc),
    dayChangeUsd: cents(p.unrealized_intraday_pl),
    dayChangePct: pct(p.change_today),
  };
}

/**
 * @description Display names for symbols (Alpaca asset names, cached for the process); null when unavailable.
 * @param {Object} up Upstream session.
 * @param {Object} alpaca
 * @param {string[]} symbols
 * @returns {Promise<Object<string, (string|null)>>}
 */
async function namesFor(up, alpaca, symbols) {
  const out = {};
  await Promise.all([...new Set(symbols)].map(async (s) => {
    const asset = typeof alpaca.getAsset === 'function'
      ? await up.optional(`asset:${s}`, Infinity, () => alpaca.getAsset(s), null) : null;
    out[s] = asset && typeof asset.name === 'string' ? asset.name : null;
  }));
  return out;
}

/**
 * @description This ET date for the request clock.
 * @param {Function} now
 * @returns {string}
 */
const todayOf = now => etDate(now());

module.exports = {
  cents,
  pct,
  numOrNull,
  addDays,
  lastDays,
  weekStartDate,
  journalDay,
  journalDaysSince,
  readSleeve,
  readSleeveRecord,
  readBaseline,
  readHalts,
  lastMonitorRun,
  buysThisWeek,
  readSpend,
  readCooldowns,
  readPlan,
  entryFor,
  readCikMap,
  sourceView,
  headlinesFor,
  entryView,
  positionView,
  namesFor,
  todayOf,
  PLAN_REJECTION_WINDOW_DAYS,
};
