/*
 * Candidate universes, filtered by eligibility and annotated with computed features. Weekly (swing): held symbols,
 * research picks, pinned symbols, core ETFs, most-actives and movers. Day: held, pinned, most-actives, movers and a few
 * core ETFs, with today's numbers (intraday.js). Reads only.
 */
const {featuresForSymbol} = require('./features');
const {eligibilityReasons, isDenied, isLeveragedOrInverse, valueReasons} = require('./eligibility');
const {isSplitSized} = require('./executor');
const {dailyInputs, intradayFeatures, isSplitSuspected, newestDate} = require('./intraday');
const {SYMBOL_RE} = require('./limits');
const {redactClip} = require('./journal');
const {closeOf, coversDay, openOf, tradingDays} = require('./market-calendar');
const {etDate} = require('./time');

const CORE_ETFS = Object.freeze(['SPY', 'QQQ', 'IWM', 'DIA', 'VTI', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP',
  'XLU', 'XLB', 'XLRE', 'XLC']);
const BARS_SPAN_DAYS = 380;
const BARS_CHUNK = 50;
const SCREENER_TOP = 50;
const DAY_CORE_ETFS = CORE_ETFS.slice(0, 5);
// The most asset lookups for a day list's screened symbols (its held, pinned and core ones always have theirs).
const DAY_MAX_LOOKUPS = 60;
const LOOKUP_BATCH = 5;
// Asset lookups stop after this many failures that are not a 404.
const MAX_LOOKUP_FAILURES = 3;
// An unheld day candidate's newest daily bar is at most this many trading days old.
const MAX_BAR_AGE_DAYS = 2;
const TEXT_MAX = 200;
const NAME_MAX = 100;

/**
 * @description The text of whatever was thrown.
 * @param {*} err Thrown value.
 * @returns {string} text
 */
const errorText = err => (err && typeof err.message === 'string' ? err.message : String(err));

/**
 * @description Redacted text, shortened.
 * @param {*} text Text.
 * @returns {string} at most 200 characters
 */
const clip = text => redactClip(text, TEXT_MAX);

/**
 * @description A read that gives way to an abort: the signal is checked first, and the read is left behind when it
 *   fires meanwhile.
 * @param {AbortSignal|undefined} signal Signal.
 * @param {Function} read Zero-arg function returning the read's promise.
 * @returns {Promise<*>} what it reads; rejects with the signal's reason
 */
async function abortable(signal, read) {
  if(!signal) {
    return read();
  }
  signal.throwIfAborted();
  let stop;
  const aborted = new Promise((resolve, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, {once: true});
  });
  try {
    const out = await Promise.race([read(), aborted]);
    signal.throwIfAborted();
    return out;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * @description Fetches bars in chunks of at most 50 symbols; a failed chunk yields no bars.
 * @param {string[]} symbols Symbols.
 * @param {Function} read Called with a chunk of symbols: their bars (promise of a map symbol -> bars).
 * @param {Function} onFail Called with the chunk and the error's text when that fails.
 * @param {AbortSignal} [signal] Checked before every chunk.
 * @returns {Promise<Object>} map symbol -> bars; rejects with the signal's reason
 */
async function fetchChunks(symbols, read, onFail, signal) {
  const out = {};
  for(let i = 0; i < symbols.length; i += BARS_CHUNK) {
    const chunk = symbols.slice(i, i + BARS_CHUNK);
    try {
      // eslint-disable-next-line no-await-in-loop
      Object.assign(out, await abortable(signal, () => read(chunk)));
    } catch(err) {
      if(signal) {
        signal.throwIfAborted();
      }
      onFail(chunk, errorText(err));
    }
  }
  return out;
}

/**
 * @description Fetches daily bars in chunks of at most 50 symbols; a failed chunk journals and yields no bars.
 * @param {Object} broker Broker with getDailyBars.
 * @param {string[]} symbols Symbols.
 * @param {Object} journal Journal with write(event, data).
 * @param {{signal?: AbortSignal, textOf?: Function}} [opts] textOf: what is journaled of an error's text.
 * @returns {Promise<Object>} map symbol -> bars
 */
function fetchBars(broker, symbols, journal, {signal, textOf = text => text} = {}) {
  const start = new Date(Date.now() - (BARS_SPAN_DAYS * 86400e3));
  return fetchChunks(symbols, chunk => broker.getDailyBars(chunk, start), (chunk, text) => {
    journal.write('candidate_skipped', {symbols: chunk, reason: `bars fetch failed: ${textOf(text)}`});
  }, signal);
}

/**
 * @description Calls one screener and normalizes the payload to {key: valid symbols}. A rejection or a malformed
 *   payload (not an object, or a present key that is not an array) is journaled as screener_failed; a payload with no
 *   valid symbols is journaled as screener_empty. Rows that are not objects with a SYMBOL_RE symbol are dropped.
 *   Never throws.
 * @param {string} source 'most_actives' or 'movers'.
 * @param {Function} call Zero-arg function returning the screener promise.
 * @param {string[]} keys Response keys that hold symbol rows.
 * @param {Object} journal Journal with write(event, data).
 * @param {number} [maxText] The most of an error's text that is journaled.
 * @returns {Promise<{lists: Object, issue: ?Object}>} symbol lists per key and {source, kind} or null
 */
async function screen(source, call, keys, journal, maxText = 300) {
  const lists = Object.fromEntries(keys.map(k => [k, []]));
  const fail = (error) => {
    journal.write('screener_failed', {source, error: redactClip(error, maxText)});
    return {lists: Object.fromEntries(keys.map(k => [k, []])), issue: {source, kind: 'failed'}};
  };
  let res;
  try {
    res = await call();
  } catch(err) {
    return fail(err && err.message ? err.message : String(err));
  }
  if(res === null || res === undefined) {
    res = {};
  }
  if(typeof res !== 'object' || Array.isArray(res) || keys.some(k => res[k] !== undefined && !Array.isArray(res[k]))) {
    return fail('malformed payload');
  }
  for(const k of keys) {
    for(const row of res[k] || []) {
      const sym = row && typeof row === 'object' ? row.symbol : null;
      if(typeof sym === 'string' && SYMBOL_RE.test(sym)) {
        lists[k].push(sym);
      }
    }
  }
  if(!keys.some(k => lists[k].length)) {
    journal.write('screener_empty', {source});
    return {lists, issue: {source, kind: 'empty'}};
  }
  return {lists, issue: null};
}

/**
 * @description Calls both screeners.
 * @param {Object} broker Broker with getMostActives, getMovers.
 * @param {Object} journal Journal with write(event, data).
 * @param {number} [maxText] See screen.
 * @returns {Promise<{actives: string[], gainers: string[], losers: string[], issues: Object[]}>} valid symbols, and the
 *   screeners that failed or were empty
 */
async function runScreeners(broker, journal, maxText) {
  const [a, m] = await Promise.all([
    screen('most_actives', () => broker.getMostActives(SCREENER_TOP), ['most_actives'], journal, maxText),
    screen('movers', () => broker.getMovers(SCREENER_TOP), ['gainers', 'losers'], journal, maxText),
  ]);
  const {gainers, losers} = m.lists;
  return {actives: a.lists.most_actives, gainers, losers, issues: [a.issue, m.issue].filter(Boolean)};
}

/**
 * @description Builds the ordered, deduped, valid-symbol pool: held, research, pinned, core ETFs, actives, movers.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker.
 * @param {string[]} args.heldSymbols Held symbols.
 * @param {string[]} args.researchNext Research picks.
 * @param {string[]} args.pinned Valid pinned symbols.
 * @param {Object} args.journal Journal with write(event, data).
 * @returns {Promise<{symbols: string[], screenerIssues: Object[]}>} symbols and failed/empty screeners
 */
async function poolSymbols({broker, heldSymbols, researchNext, pinned, journal}) {
  const {actives, gainers, losers, issues} = await runScreeners(broker, journal);
  const raw = [
    ...heldSymbols,
    ...Array.isArray(researchNext) ? researchNext : [],
    ...pinned,
    ...CORE_ETFS,
    ...actives,
    ...gainers,
    ...losers,
  ];
  const held = new Set(heldSymbols);
  const symbols = [...new Set(raw)].filter(s => held.has(s) || (typeof s === 'string' && SYMBOL_RE.test(s)));
  return {symbols, screenerIssues: issues};
}

/**
 * @description Pinned symbols from config: a non-array is ignored; entries that are not SYMBOL_RE strings are dropped.
 * @param {*} pinnedSymbols Raw config value.
 * @returns {string[]} valid, deduped symbols
 */
function validPinned(pinnedSymbols) {
  if(!Array.isArray(pinnedSymbols)) {
    return [];
  }
  return [...new Set(pinnedSymbols.filter(s => typeof s === 'string' && SYMBOL_RE.test(s)))];
}

/**
 * @description A symbol's features, and why it is ineligible.
 * @param {Object} o {symbol, asset (null: unknown), bars (daily), notes (reasons already known), limits}.
 * @returns {{features: Object, reasons: string[]}} reasons: the notes first
 */
function judge({symbol, asset, bars, notes, limits}) {
  const features = featuresForSymbol(symbol, bars || [], limits);
  const {last: price, avgDollarVolume20d} = features;
  return {features, reasons: [...notes, ...eligibilityReasons({symbol, asset, price, avgDollarVolume20d}, limits)]};
}

/**
 * @description Evaluates one symbol; returns null when a non-held symbol should be dropped.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker.
 * @param {string} args.symbol Symbol.
 * @param {Object[]} [args.bars] Daily bars.
 * @param {boolean} args.isHeld Whether currently held.
 * @param {Object} args.limits Limits.
 * @param {Object} args.journal Journal.
 * @param {Function} [args.onDrop] Called with the reasons when a non-held symbol is dropped.
 * @returns {Promise<Object|null>} candidate
 */
async function evaluate({broker, symbol, bars, isHeld, limits, journal, onDrop}) {
  let asset = null;
  let skipReason = bars && bars.length ? null : 'no bars';
  try {
    asset = await broker.getAsset(symbol);
  } catch(err) {
    skipReason = `asset lookup failed: ${err.message}`;
  }
  if(skipReason) {
    journal.write('candidate_skipped', {symbol, reason: skipReason, held: isHeld});
  }
  const {features, reasons} = judge({symbol, asset, bars, notes: skipReason ? [skipReason] : [], limits});
  if(reasons.length && !isHeld) {
    if(onDrop) {
      onDrop(reasons);
    }
    return null;
  }
  const name = (asset && asset.name) || symbol;
  return {symbol, name, features, eligible: reasons.length === 0, ineligibleReasons: reasons};
}

/**
 * @description Builds the weekly candidate list. Held symbols come first and are always included (flagged
 *   ineligible with reasons when data is missing or rules fail); other symbols must be eligible. Order after held:
 *   research picks, pinned symbols, core ETFs, actives, gainers, losers. Pinned symbols get no exemption from
 *   eligibility or the denylist; a dropped one is journaled as pinned_ineligible and returned in pinnedIneligible. Total is capped at maxCandidates, except held symbols are
 *   exempt (they may exceed it). screenerIssues lists screeners that failed or returned nothing.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker with getAsset, getDailyBars, getMostActives, getMovers.
 * @param {string[]} args.heldSymbols Currently held symbols.
 * @param {string[]} args.researchNext Symbols the model asked to research.
 * @param {*} [args.pinnedSymbols] Owner-pinned symbols (config universe.pinnedSymbols); non-arrays are ignored.
 * @param {Object} args.limits Frozen limits.
 * @param {Object} args.journal Journal with write(event, data).
 * @param {number} [args.maxCandidates] Cap.
 * @returns {Promise<{candidates: Object[], avgDollarVolume20d: Object, screenerIssues: Object[],
 *   pinnedIneligible: Object[]}>} result
 */
async function buildCandidates(args) {
  const {broker, heldSymbols, researchNext, pinnedSymbols, limits, journal, maxCandidates = 40} = args;
  const held = new Set(heldSymbols);
  const pinned = validPinned(pinnedSymbols);
  const pinnedSet = new Set(pinned);
  const {symbols, screenerIssues} = await poolSymbols({broker, heldSymbols, researchNext, pinned, journal});
  const barsBySymbol = await fetchBars(broker, symbols, journal);
  const candidates = [];
  const avgDollarVolume20d = {};
  const pinnedIneligible = [];

  if(held.size >= maxCandidates) {
    journal.write('candidate_cap_exceeded_by_held', {held: held.size, maxCandidates});
  }
  for(const symbol of symbols) {
    if(!held.has(symbol) && candidates.length >= Math.max(maxCandidates, held.size)) {
      break;
    }
    const onDrop = pinnedSet.has(symbol) ? (reasons) => {
      pinnedIneligible.push({symbol, reasons});
      journal.write('pinned_ineligible', {symbol, reasons});
    } : undefined;
    // eslint-disable-next-line no-await-in-loop
    const isHeld = held.has(symbol);
    // eslint-disable-next-line no-await-in-loop
    const c = await evaluate({broker, symbol, bars: barsBySymbol[symbol], isHeld, limits, journal, onDrop});
    if(c) {
      candidates.push(c);
      if(Number.isFinite(c.features.avgDollarVolume20d)) {
        avgDollarVolume20d[symbol] = c.features.avgDollarVolume20d;
      }
    }
  }
  return {candidates, avgDollarVolume20d, screenerIssues, pinnedIneligible};
}

/**
 * @description The second weekday before a day.
 * @param {string} day ET date.
 * @returns {string} ET date
 */
function weekdaysBefore(day) {
  let t = Date.parse(`${day}T12:00:00Z`);
  for(let left = MAX_BAR_AGE_DAYS; left > 0;) {
    t -= 86400e3;
    left -= new Date(t).getUTCDay() % 6 === 0 ? 0 : 1;
  }
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * @description Today's session and the trading days before it.
 * @param {*} calendar Calendar rows, untrusted.
 * @param {Date} now Clock reading.
 * @returns {{today: string, previousDays: string[], oldest: string, session: ({open: Date, close: Date}|null)}} session
 *   null: there is none today, or the calendar does not say; previousDays: none when it does not cover today; oldest: the
 *   day two trading days ago, or two weekdays when the calendar does not say
 */
function dayOf(calendar, now) {
  const today = etDate(now);
  const [open, close] = [openOf(today, calendar), closeOf(today, calendar)];
  const previousDays = coversDay(today, calendar) ? tradingDays(calendar).filter(d => d < today) : [];
  const oldest = previousDays[previousDays.length - MAX_BAR_AGE_DAYS] || weekdaysBefore(today);
  return {today, previousDays, oldest, session: open && close ? {open, close} : null};
}

/**
 * Asset lookups, 5 at a time, until too many have failed.
 */
class AssetLookups {
  /** @param {{broker: Object, signal: (AbortSignal|undefined)}} o Broker with getAsset, and what is checked before each. */
  constructor({broker, signal}) {
    this.broker = broker;
    this.signal = signal;
    this.failures = [];
    this.skipped = [];
  }

  /** @returns {boolean} whether there are no more lookups */
  get isStopped() {
    return this.failures.length >= MAX_LOOKUP_FAILURES;
  }

  /**
   * @param {string} symbol Symbol.
   * @returns {Promise<Object>} {asset} or {error}; rejects with the signal's reason
   */
  async readOne(symbol) {
    if(this.signal) {
      this.signal.throwIfAborted();
    }
    try {
      return {asset: await this.broker.getAsset(symbol)};
    } catch(err) {
      const error = `asset lookup failed: ${clip(errorText(err))}`;
      if(!err || err.status !== 404) {
        this.failures.push(error);
      }
      return {error};
    }
  }

  /**
   * @param {string[]} symbols Symbols, at most LOOKUP_BATCH.
   * @returns {Promise<Object[]>} in their order: {asset}, {error} or, when lookups have stopped, {isSkipped}
   */
  async read(symbols) {
    if(this.isStopped) {
      this.skipped.push(...symbols);
      return symbols.map(() => ({isSkipped: true}));
    }
    return abortable(this.signal, () => Promise.all(symbols.map(s => this.readOne(s))));
  }
}

/**
 * @description Whether a symbol is ineligible whatever its asset turns out to be, so that looking it up says nothing new.
 * @param {string} symbol Symbol.
 * @param {Object[]} bars Daily bars.
 * @param {Object} limits Frozen limits.
 * @returns {boolean} whether it is
 */
function isHopeless(symbol, bars, limits) {
  const {last: price, avgDollarVolume20d} = featuresForSymbol(symbol, bars, limits);
  return valueReasons({price, avgDollarVolume20d}, limits).length > 0 || isDenied({symbol, name: null}, limits)
    || isLeveragedOrInverse(symbol, null);
}

/**
 * @description Adds today's numbers to candidates.
 * @param {Object} o
 * @param {Object} o.broker Broker with getIntradayBars.
 * @param {Object[]} o.candidates Candidates.
 * @param {Object} o.dailyBars Daily bars by symbol.
 * @param {Object} o.day From dayOf.
 * @param {Date} o.now Clock reading.
 * @param {Object} o.journal Journal.
 * @param {AbortSignal} [o.signal] Checked before every request.
 * @returns {Promise<Object[]>} {candidate (with `intraday`, see intraday.js: null values without a session under way, or
 *   bars), isSplit: whether today's prices or daily bar suggest a split}
 */
async function withIntraday({broker, candidates, dailyBars, day, now, journal, signal}) {
  const {previousDays, session} = day;
  const symbols = session && now > session.open ? candidates.map(c => c.symbol) : [];
  const bars = await fetchChunks(symbols, chunk => broker.getIntradayBars(chunk, session.open), (chunk, text) => {
    journal.write('context_error', {source: 'bars_5m', error: clip(text), symbols: chunk.length});
  }, signal);
  return candidates.map((c) => {
    const {prevClose, adv, priorDays} = dailyInputs(dailyBars[c.symbol], {previousDays});
    const isSplit = isSplitSized(c.features.last, prevClose)
      || isSplitSuspected(bars[c.symbol], prevClose, {now, session});
    const intraday = intradayFeatures(bars[c.symbol], prevClose, adv, {now, session, priorDays});
    const unknown = isSplit ? {gapPct: null, dayChangePct: null} : {};
    return {candidate: {...c, intraday: {...intraday, ...unknown}}, isSplit};
  });
}

/**
 * @description Builds the day agent's candidate list: held, pinned, most actives, gainers, losers, then 5 core ETFs, each
 *   symbol once. Held symbols are always included, flagged ineligible with reasons when they are. The others must be
 *   eligible by the same rules as swing's, have a daily bar of the last two trading days, and not look like a split; pinned
 *   ones too (a dropped one is journaled and in pinnedIneligible). At most maxCandidates in all, but held ones may exceed
 *   it. Failed and empty screeners are journaled; without any the list is held, pinned and core ETFs.
 *   Reads only, and a bounded number of them: 2 screeners, a request (and its pages) per 50 symbols for daily bars, an
 *   asset per held, pinned and core symbol and at most 60 for screened ones, and a request per 50 candidates for 5-minute
 *   bars. Asset lookups stop after 3 failures that are not a 404 (held symbols' and the others' separately); nothing
 *   that was not looked up is eligible.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker with getAsset, getDailyBars, getIntradayBars, getMostActives, getMovers.
 * @param {string[]} args.heldSymbols The day agent's holdings.
 * @param {*} [args.pinnedSymbols] Owner-pinned symbols (config universe.pinnedSymbols); non-arrays are ignored.
 * @param {Object} args.limits Frozen limits.
 * @param {*} args.calendar Alpaca's calendar rows (broker.getCalendar) up to today or later; null when they could not be
 *   read. relVolume needs 20 trading days before today in them, range10dPct 10: 40 calendar days are enough.
 * @param {Date} args.now Clock reading.
 * @param {Object} args.journal Journal with write(event, data).
 * @param {number} [args.maxCandidates] Cap.
 * @param {AbortSignal} [args.signal] Checked before every lookup and every request for bars: when it fires this rejects
 *   with its reason and sends nothing more (what is under way goes on, with the client's own retries).
 * @returns {Promise<{candidates: Object[], avgDollarVolume20d: Object, screenerIssues: Object[],
 *   pinnedIneligible: Object[]}>} as buildCandidates; each candidate also has isHeld and intraday
 */
async function buildDayCandidates(args) {
  const {broker, heldSymbols, pinnedSymbols, limits, calendar, now, journal, maxCandidates = 40, signal} = args;
  const day = dayOf(calendar, now);
  const held = new Set(heldSymbols || []);
  const pinned = new Set(validPinned(pinnedSymbols));
  const {actives, gainers, losers, issues} = await abortable(signal, () => runScreeners(broker, journal, TEXT_MAX));
  const screened = [actives, gainers, losers].flatMap(list => list.slice(0, SCREENER_TOP));
  const symbols = [...new Set([...held, ...pinned, ...screened, ...DAY_CORE_ETFS])];
  const fetched = await fetchBars(broker, symbols, journal, {signal, textOf: clip});
  const barsOf = s => (Array.isArray(fetched[s]) ? fetched[s] : []).filter(b => b && typeof b === 'object');
  const dailyBars = Object.fromEntries(symbols.map(s => [s, barsOf(s)]));
  const staleNote = `newest daily bar too old (before ${day.oldest})`;
  const isStale = s => dailyBars[s].length > 0 && !(newestDate(dailyBars[s], day.today) >= day.oldest);
  const found = [];
  const pinnedIneligible = [];
  const lookups = new AssetLookups({broker, signal});
  // Held symbols are listed whatever their lookups do: those failing must not cost the others theirs.
  const heldLookups = new AssetLookups({broker, signal});
  const skip = (list, reason) => list.length && journal.write('candidate_skipped', {symbols: list, reason});
  const dropPinned = (symbol, reasons) => {
    pinnedIneligible.push({symbol, reasons});
    journal.write('pinned_ineligible', {symbol, reasons});
  };

  const add = (symbol, {asset = null, error = null, isSkipped = false}) => {
    const isHeld = held.has(symbol);
    const bars = dailyBars[symbol];
    const problem = error || (bars.length ? null : 'no bars');
    if(problem && !isSkipped) {
      journal.write('candidate_skipped', {symbol, reason: problem, held: isHeld});
    }
    const notes = [isSkipped && 'asset lookups stopped', problem, isStale(symbol) && staleNote].filter(Boolean);
    const {features, reasons: all} = judge({symbol, asset, bars, notes, limits});
    const reasons = all.map(clip);
    if(!reasons.length || isHeld) {
      const hasName = asset && typeof asset.name === 'string' && asset.name !== '';
      const name = hasName ? redactClip(asset.name, NAME_MAX) : symbol;
      found.push({symbol, name, features, eligible: !reasons.length, ineligibleReasons: reasons, isHeld});
    } else if(pinned.has(symbol)) {
      dropPinned(symbol, reasons);
    }
  };
  const addAll = async (list, reader, roomOf) => {
    for(const rest = [...list]; rest.length && roomOf() > 0;) {
      const batch = rest.splice(0, Math.min(LOOKUP_BATCH, roomOf()));
      // eslint-disable-next-line no-await-in-loop
      const results = await reader.read(batch);
      batch.forEach((s, i) => add(s, results[i]));
    }
  };

  if(held.size >= maxCandidates) {
    journal.write('candidate_cap_exceeded_by_held', {held: held.size, maxCandidates});
  }
  await addAll([...held], heldLookups, () => LOOKUP_BATCH);
  const possible = symbols.filter(s => !held.has(s) && (pinned.has(s) || !isHopeless(s, dailyBars[s], limits)));
  const isDropped = s => !pinned.has(s) && isStale(s);
  skip(possible.filter(isDropped), staleNote);
  const queue = possible.filter(s => !isDropped(s));
  const isScreened = s => !pinned.has(s) && !DAY_CORE_ETFS.includes(s);
  const unlooked = queue.filter(isScreened).slice(DAY_MAX_LOOKUPS);
  const room = () => maxCandidates - found.length;
  await addAll(queue.filter(s => !unlooked.includes(s)), lookups, room);
  const stopReason = l => `asset lookups stopped after ${l.failures.length} failures: ${l.failures[0]}`;
  skip(heldLookups.skipped, stopReason(heldLookups));
  if(lookups.isStopped) {
    const reason = stopReason(lookups);
    journal.write('candidate_skipped', {symbols: [...lookups.skipped, ...unlooked], reason});
  } else if(room() > 0) {
    skip(unlooked, `asset lookup limit (${DAY_MAX_LOOKUPS}) reached`);
  }

  const results = await withIntraday({broker, candidates: found, dailyBars, day, now, journal, signal});
  const splitNote = 'suspected split or bad tick (40% or more under the previous close)';
  const isOut = r => r.isSplit && !r.candidate.isHeld;
  const out = results.filter(isOut).map(r => r.candidate.symbol);
  out.filter(s => pinned.has(s)).forEach(s => dropPinned(s, [splitNote]));
  skip(out.filter(s => !pinned.has(s)), splitNote);
  const flagged = c => ({...c, eligible: false, ineligibleReasons: [...c.ineligibleReasons, splitNote]});
  const candidates = results.filter(r => !isOut(r)).map(r => (r.isSplit ? flagged(r.candidate) : r.candidate));
  const isKnown = c => Number.isFinite(c.features.avgDollarVolume20d);
  const volumes = candidates.filter(isKnown).map(c => [c.symbol, c.features.avgDollarVolume20d]);
  return {candidates, avgDollarVolume20d: Object.fromEntries(volumes), screenerIssues: issues, pinnedIneligible};
}

module.exports = {abortable, buildCandidates, buildDayCandidates, CORE_ETFS};
