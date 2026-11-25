/*
 * Candidate universes, filtered by eligibility and annotated with computed features. Weekly (swing): held symbols,
 * research picks, pinned symbols, core ETFs, most-actives and movers. Day: held, pinned, most-actives, movers and a few
 * core ETFs, with today's numbers (intraday.js). Reads only.
 */
const {featuresForSymbol} = require('./features');
const {eligibilityReasons, isDenied, isLeveragedOrInverse, valueReasons} = require('./eligibility');
const {dailyInputs, intradayFeatures} = require('./intraday');
const {SYMBOL_RE} = require('./limits');
const {redactClip} = require('./journal');
const {closeOf, openOf, tradingDays} = require('./market-calendar');
const {etDate} = require('./time');

const CORE_ETFS = Object.freeze(['SPY', 'QQQ', 'IWM', 'DIA', 'VTI', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP',
  'XLU', 'XLB', 'XLRE', 'XLC']);
const BARS_SPAN_DAYS = 380;
const BARS_CHUNK = 50;
const SCREENER_TOP = 50;
const DAY_CORE_ETFS = CORE_ETFS.slice(0, 5);
// The most asset lookups for a day list's screened symbols (its held, pinned and core ones always have theirs).
const DAY_MAX_LOOKUPS = 100;

/**
 * @description Fetches bars in chunks of at most 50 symbols; a failed chunk yields no bars.
 * @param {string[]} symbols Symbols.
 * @param {Function} read Called with a chunk of symbols: their bars (promise of a map symbol -> bars).
 * @param {Function} onFail Called with the chunk and the error when that fails.
 * @returns {Promise<Object>} map symbol -> bars
 */
async function fetchChunks(symbols, read, onFail) {
  const out = {};
  for(let i = 0; i < symbols.length; i += BARS_CHUNK) {
    const chunk = symbols.slice(i, i + BARS_CHUNK);
    try {
      // eslint-disable-next-line no-await-in-loop
      Object.assign(out, await read(chunk));
    } catch(err) {
      onFail(chunk, err);
    }
  }
  return out;
}

/**
 * @description Fetches daily bars in chunks of at most 50 symbols; a failed chunk journals and yields no bars.
 * @param {Object} broker Broker with getDailyBars.
 * @param {string[]} symbols Symbols.
 * @param {Object} journal Journal with write(event, data).
 * @returns {Promise<Object>} map symbol -> bars
 */
function fetchBars(broker, symbols, journal) {
  const start = new Date(Date.now() - (BARS_SPAN_DAYS * 86400e3));
  return fetchChunks(symbols, chunk => broker.getDailyBars(chunk, start), (chunk, err) => {
    journal.write('candidate_skipped', {symbols: chunk, reason: `bars fetch failed: ${err.message}`});
  });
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
 * @returns {Promise<{lists: Object, issue: ?Object}>} symbol lists per key and {source, kind} or null
 */
async function screen(source, call, keys, journal) {
  const lists = Object.fromEntries(keys.map(k => [k, []]));
  const fail = (error) => {
    journal.write('screener_failed', {source, error: redactClip(error, 300)});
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
 * @returns {Promise<{actives: string[], gainers: string[], losers: string[], issues: Object[]}>} valid symbols, and the
 *   screeners that failed or were empty
 */
async function runScreeners(broker, journal) {
  const [a, m] = await Promise.all([
    screen('most_actives', () => broker.getMostActives(SCREENER_TOP), ['most_actives'], journal),
    screen('movers', () => broker.getMovers(SCREENER_TOP), ['gainers', 'losers'], journal),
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
  const features = featuresForSymbol(symbol, bars || [], limits);
  const reasons = eligibilityReasons(
    {symbol, asset, price: features.last, avgDollarVolume20d: features.avgDollarVolume20d},
    limits,
  );
  if(skipReason) {
    reasons.unshift(skipReason);
  }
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
 * @description Today's session and the trading day before it.
 * @param {*} calendar Calendar rows, untrusted.
 * @param {Date} now Clock reading.
 * @returns {{today: string, previousDay: (string|null), session: ({open: Date, close: Date}|null)}} session null: there is
 *   none today, or the calendar does not say; previousDay null: it does not say
 */
function dayOf(calendar, now) {
  const today = etDate(now);
  const [open, close] = [openOf(today, calendar), closeOf(today, calendar)];
  const before = (tradingDays(calendar) || []).filter(d => d < today);
  const previousDay = before.length ? before[before.length - 1] : null;
  return {today, previousDay, session: open && close ? {open, close} : null};
}

/**
 * @description Adds today's numbers to candidates.
 * @param {Object} o
 * @param {Object} o.broker Broker with getIntradayBars.
 * @param {Object[]} o.candidates Candidates.
 * @param {Object} o.dailyBars Daily bars by symbol.
 * @param {Object} o.limits Frozen limits (newListingSymbols).
 * @param {*} o.calendar Calendar rows, untrusted.
 * @param {Date} o.now Clock reading.
 * @param {Object} o.journal Journal.
 * @returns {Promise<Object[]>} candidates with `intraday` (intraday.js); its values are null without a session under way,
 *   or bars
 */
async function withIntraday({broker, candidates, dailyBars, limits, calendar, now, journal}) {
  const {today, previousDay, session} = dayOf(calendar, now);
  const symbols = session && now > session.open ? candidates.map(c => c.symbol) : [];
  const bars = await fetchChunks(symbols, chunk => broker.getIntradayBars(chunk, session.open), (chunk, err) => {
    journal.write('context_error', {source: 'bars_5m', error: redactClip(err.message, 200), symbols: chunk.length});
  });
  return candidates.map((c) => {
    const isNewListing = limits.newListingSymbols.includes(c.symbol);
    const {prevClose, adv, priorDays} = dailyInputs(dailyBars[c.symbol], {today, previousDay, isNewListing});
    return {...c, intraday: intradayFeatures(bars[c.symbol], prevClose, adv, {now, session, priorDays})};
  });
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
 * @description Builds the day agent's candidate list: held, pinned, most actives, gainers, losers, then 5 core ETFs, each
 *   symbol once. Held symbols are always included (flagged ineligible with reasons when they are); the others must be
 *   eligible, by the same rules as swing's, pinned ones too (a dropped one is journaled and in pinnedIneligible). At most
 *   maxCandidates in all, but held ones may exceed it. Failed and empty screeners are journaled; without any the list is
 *   held, pinned and core ETFs. Reads only, and a bounded number of them: 2 screeners, a request (and its pages) per 50
 *   symbols for daily bars, an asset per held, pinned and core symbol and at most 100 for screened ones, and a request per
 *   50 candidates for 5-minute bars.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker with getAsset, getDailyBars, getIntradayBars, getMostActives, getMovers.
 * @param {string[]} args.heldSymbols The day agent's holdings.
 * @param {*} [args.pinnedSymbols] Owner-pinned symbols (config universe.pinnedSymbols); non-arrays are ignored.
 * @param {Object} args.limits Frozen limits.
 * @param {*} args.calendar Alpaca's calendar rows around today (broker.getCalendar); null when they could not be read.
 * @param {Date} args.now Clock reading.
 * @param {Object} args.journal Journal with write(event, data).
 * @param {number} [args.maxCandidates] Cap.
 * @returns {Promise<{candidates: Object[], avgDollarVolume20d: Object, screenerIssues: Object[],
 *   pinnedIneligible: Object[]}>} as buildCandidates; each candidate also has isHeld and intraday
 */
async function buildDayCandidates(args) {
  const {broker, heldSymbols, pinnedSymbols, limits, calendar, now, journal, maxCandidates = 40} = args;
  const held = new Set(heldSymbols || []);
  const pinned = new Set(validPinned(pinnedSymbols));
  const {actives, gainers, losers, issues} = await runScreeners(broker, journal);
  const screened = [actives, gainers, losers].flatMap(list => list.slice(0, SCREENER_TOP));
  const symbols = [...new Set([...held, ...pinned, ...screened, ...DAY_CORE_ETFS])];
  const fetched = await fetchBars(broker, symbols, journal);
  const barsOf = s => (Array.isArray(fetched[s]) ? fetched[s] : []).filter(b => b && typeof b === 'object');
  const dailyBars = Object.fromEntries(symbols.map(s => [s, barsOf(s)]));
  const candidates = [];
  const pinnedIneligible = [];
  const unlooked = [];
  let lookups = 0;

  if(held.size >= maxCandidates) {
    journal.write('candidate_cap_exceeded_by_held', {held: held.size, maxCandidates});
  }
  for(const symbol of symbols) {
    const [isHeld, isPinned] = [held.has(symbol), pinned.has(symbol)];
    if(!isHeld && candidates.length >= maxCandidates) {
      break;
    }
    const isScreened = !isHeld && !isPinned && !DAY_CORE_ETFS.includes(symbol);
    const isSkipped = !isHeld && !isPinned && isHopeless(symbol, dailyBars[symbol], limits);
    if(!isSkipped && isScreened && lookups >= DAY_MAX_LOOKUPS) {
      unlooked.push(symbol);
    } else if(!isSkipped) {
      lookups += isScreened ? 1 : 0;
      const onDrop = isPinned ? (reasons) => {
        pinnedIneligible.push({symbol, reasons});
        journal.write('pinned_ineligible', {symbol, reasons});
      } : undefined;
      // eslint-disable-next-line no-await-in-loop
      const c = await evaluate({broker, symbol, bars: dailyBars[symbol], isHeld, limits, journal, onDrop});
      if(c) {
        candidates.push({...c, isHeld});
      }
    }
  }
  if(unlooked.length) {
    journal.write('candidate_skipped', {symbols: unlooked, reason: `asset lookup limit (${DAY_MAX_LOOKUPS}) reached`});
  }
  const isKnown = c => Number.isFinite(c.features.avgDollarVolume20d);
  const volumes = candidates.filter(isKnown).map(c => [c.symbol, c.features.avgDollarVolume20d]);
  return {
    candidates: await withIntraday({broker, candidates, dailyBars, limits, calendar, now, journal}),
    avgDollarVolume20d: Object.fromEntries(volumes),
    screenerIssues: issues,
    pinnedIneligible,
  };
}

module.exports = {buildCandidates, buildDayCandidates, CORE_ETFS};
