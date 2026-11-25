/*
 * What the day runner keeps between its runs, in its own state directory.
 *
 * day-run.json: {v, pendingExits, tightened}, what dayIntents returned (day-executor.js), for the next call's lastRun. Written
 * atomically, under the account lock, before any exit is cancelled to be priced again: a crash in between must not forget
 * that the exit was decided. What cannot be read counts as nothing, and is said; that can only leave a holding with the
 * facts on record, which are never looser than they were.
 *
 * day-assets.json: what Alpaca said today about assets. No sell depends on it (the gate takes a sell without asset data).
 *
 * day-calendar.json: Alpaca's calendar as it was read today. The schedule gate reads it, too (schedule-window.js).
 */

const fs = require('fs');
const path = require('path');
const {withDeadline} = require('./deadline');
const {redactClip} = require('./journal');
const {writeFileAtomic} = require('./ledger');
const {coversDay, tradingDays} = require('./market-calendar');
const {notifyOnce} = require('./notify');
const {readText} = require('./order-plan');
const {DAY_CALENDAR_FILE, readDayCalendar} = require('./schedule-window');
const {etDate} = require('./time');

const DAY_RUN_FILE = 'day-run.json';
const ASSETS_FILE = 'day-assets.json';
const ALERT_FILE_RE = /^(?:exit-)?alerts-(\d{4}-\d{2}-\d{2})\.json$/;
const KEEP_ALERT_DAYS = 60;
const CALENDAR_BACK_DAYS = 40;
const CALENDAR_AHEAD_DAYS = 5;
const DAY_MS = 86400e3;

/**
 * @description True for a plain object.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @description True for an item that names a holding.
 * @param {*} x Candidate.
 * @returns {boolean} whether it does
 */
const namesHolding = x => isObj(x) && typeof x.symbol === 'string' && typeof x.firstFillTime === 'string';

/**
 * @description True for a usable pending exit.
 * @param {*} x Candidate.
 * @returns {boolean} whether it is one
 */
const isPending = x => namesHolding(x) && ['stop', 'target', 'exit'].includes(x.kind);

/**
 * @description True for a usable tightening. Its values are checked where they are used (holdings.js tightenFacts), which
 *   ignores what is looser or not usable.
 * @param {*} x Candidate.
 * @returns {boolean} whether it is one
 */
const isTightening = x => namesHolding(x) && Array.isArray(x.clientOrderIds) && x.clientOrderIds.every(id => typeof id === 'string');

/**
 * @description The day run's alert about its own file, once a day.
 * @param {Object} run Run state.
 * @param {string} what What is wrong.
 */
function alertDayRun(run, what) {
  notifyOnce(
    run,
    `alerts-${run.today || etDate()}.json`,
    'day_run_unreadable',
    `Trader: ${DAY_RUN_FILE} ${what}. An exit that was being priced again may have to be decided anew; stops, targets and `
      + 'deadlines go on.',
    'Trader alert',
    {thread: 'ops', priority: 'high'},
    true,
  );
}

/**
 * @description Reads what the last run kept.
 * @param {Object} run Run state {stateDir, journal, isDry, notify, today}.
 * @returns {{lastRun: {pendingExits: Object[], tightened: Object[]}, text: (string|null), isUnread: boolean}} text: as it is on
 *   disk; isUnread: it cannot be read now, and must not be written over
 */
function readDayRun(run) {
  const {stateDir, journal, isDry} = run;
  const file = path.join(stateDir, DAY_RUN_FILE);
  const nothing = {pendingExits: [], tightened: []};
  let text;
  try {
    text = readText(file);
  } catch(err) {
    journal.write('day_run_unreadable', {error: redactClip(err.message, 120)});
    alertDayRun(run, 'could not be read');
    return {lastRun: nothing, text: null, isUnread: true};
  }
  if(text === null) {
    return {lastRun: nothing, text, isUnread: false};
  }
  try {
    const raw = JSON.parse(text);
    if(!isObj(raw) || raw.v !== 1 || !Array.isArray(raw.pendingExits) || !Array.isArray(raw.tightened)) {
      throw new Error('invalid shape');
    }
    const lastRun = {pendingExits: raw.pendingExits.filter(isPending), tightened: raw.tightened.filter(isTightening)};
    const bad = raw.pendingExits.length + raw.tightened.length - lastRun.pendingExits.length - lastRun.tightened.length;
    if(bad) {
      journal.write('day_run_unreadable', {error: `${bad} item(s) are malformed`});
      alertDayRun(run, 'is damaged in part');
    }
    return {lastRun, text, isUnread: false};
  } catch(err) {
    journal.write('day_run_unreadable', {error: redactClip(err.message, 120)});
    if(!isDry) {
      try {
        fs.copyFileSync(file, `${file}.bad`);
      } catch(e) {
        // it is journaled and alerted either way
      }
    }
    alertDayRun(run, `is damaged${isDry ? '' : ` (kept as ${DAY_RUN_FILE}.bad)`}`);
    return {lastRun: nothing, text, isUnread: false};
  }
}

/**
 * @description Writes what the next run needs, if it has changed.
 * @param {Object} run Run state.
 * @param {{pendingExits: Object[], tightened: Object[]}} decided From dayIntents.
 * @param {{text: (string|null), isUnread: boolean}} was From readDayRun.
 * @returns {{ok: boolean, text: (string|null)}} ok: it is on disk
 */
function writeDayRun({stateDir, journal}, {pendingExits, tightened}, {text, isUnread}) {
  if(isUnread) {
    return {ok: false, text};
  }
  const next = `${JSON.stringify({v: 1, pendingExits, tightened})}\n`;
  if(next === text) {
    return {ok: true, text};
  }
  try {
    fs.mkdirSync(stateDir, {recursive: true});
    writeFileAtomic(path.join(stateDir, DAY_RUN_FILE), next);
    return {ok: true, text: next};
  } catch(err) {
    journal.write('day_run_write_failed', {error: redactClip(err.message, 200)});
    return {ok: false, text};
  }
}

/**
 * @description The days a calendar is read for: from 40 days before today to 5 days past the next month's end.
 * @param {string} today ET date.
 * @returns {{start: string, end: string}} first and last day
 */
function calendarRange(today) {
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const [year, month] = today.split('-').map(Number);
  // The day before the first of the month after the next one.
  const monthEnd = Date.UTC(year, month + 1, 1) - DAY_MS;
  const start = Date.parse(`${today}T12:00:00Z`) - (CALENDAR_BACK_DAYS * DAY_MS);
  return {start: day(start), end: day(monthEnd + (CALENDAR_AHEAD_DAYS * DAY_MS))};
}

/**
 * @description Alpaca's calendar around today: as read earlier today, or read now and (not dry) kept. Never throws, and waits
 *   only so long, as the exits wait for it.
 * @param {Object} run Run state {broker, stateDir, journal, isDry, deadlines}.
 * @returns {Promise<Object[]|null>} rows; null when they cannot be read
 */
async function loadDayCalendar({broker, stateDir, journal, isDry, deadlines}) {
  const today = etDate();
  const cached = readDayCalendar(stateDir);
  if(cached.fetchedOn === today && coversDay(today, cached.rows)) {
    return cached.rows;
  }
  const {start, end} = calendarRange(today);
  let rows;
  try {
    const {expired, value} = await withDeadline(deadlines.calendarMs, 0, () => broker.getCalendar(start, end));
    if(expired) {
      throw new Error('timed out');
    }
    if(tradingDays(value) === null) {
      throw new Error('unusable rows');
    }
    rows = value.map(({date, open, close}) => ({date, open, close}));
  } catch(err) {
    journal.write('day_calendar_unread', {error: redactClip(err.message, 150)});
    return null;
  }
  if(!isDry) {
    try {
      fs.mkdirSync(stateDir, {recursive: true});
      writeFileAtomic(path.join(stateDir, DAY_CALENDAR_FILE), `${JSON.stringify({fetchedOn: today, rows})}\n`);
    } catch(err) {
      journal.write('day_calendar_unread', {error: `not kept: ${redactClip(err.message, 150)}`});
    }
  }
  return rows;
}

/**
 * @description Removes the once-a-day alert marks of long ago. Only files with exactly these names, in this directory.
 * @param {string} stateDir State directory.
 * @param {string} today ET date.
 */
function pruneAlertFiles(stateDir, today) {
  const oldest = new Date(Date.parse(`${today}T12:00:00Z`) - (KEEP_ALERT_DAYS * DAY_MS)).toISOString().slice(0, 10);
  for(const name of fs.readdirSync(stateDir)) {
    const [, date = oldest] = ALERT_FILE_RE.exec(name) || [];
    if(date < oldest) {
      fs.unlinkSync(path.join(stateDir, name));
    }
  }
}

/**
 * @description What Alpaca says about assets, kept for the ET day on disk: asked once a day for each. Kept only for an asset
 *   that can be traded: what says otherwise is asked again. Nothing here ever throws but the request itself.
 * @param {Object} p {stateDir, journal, isDry}.
 * @returns {{get: Function, save: Function}} get(symbol, ask); save(): writes what is new (not dry)
 */
function createAssets({stateDir, journal, isDry}) {
  const file = path.join(stateDir, ASSETS_FILE);
  const today = etDate();
  const isUsable = (a, symbol) => isObj(a) && a.symbol === symbol && a.tradable === true && a.status === 'active';
  const kept = new Map(); // on disk, or to be
  const asked = new Map(); // in this run, whatever they say
  let isChanged = false;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if(raw.date === today && isObj(raw.assets)) {
      const usable = Object.entries(raw.assets).filter(([symbol, a]) => isUsable(a, symbol));
      usable.forEach(([symbol, a]) => kept.set(symbol, a));
    }
  } catch(err) {
    // none yet, or damaged: they are asked for
  }
  return {
    get: async (symbol, ask) => {
      if(kept.has(symbol)) {
        return kept.get(symbol);
      }
      if(!asked.has(symbol)) {
        asked.set(symbol, await ask(symbol));
      }
      const asset = asked.get(symbol);
      if(isUsable(asset, symbol)) {
        kept.set(symbol, asset);
        isChanged = true;
      }
      return asset;
    },
    save: () => {
      if(isDry || !isChanged) {
        return;
      }
      isChanged = false;
      try {
        fs.mkdirSync(stateDir, {recursive: true});
        writeFileAtomic(file, `${JSON.stringify({date: today, assets: Object.fromEntries(kept)})}\n`);
      } catch(err) {
        journal.write('day_assets_not_kept', {error: redactClip(err.message, 150)});
      }
    },
  };
}

module.exports = {
  DAY_RUN_FILE,
  calendarRange,
  createAssets,
  loadDayCalendar,
  pruneAlertFiles,
  readDayRun,
  writeDayRun,
};
