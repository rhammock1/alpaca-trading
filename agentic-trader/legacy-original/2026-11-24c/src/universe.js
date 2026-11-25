/*
 * Weekly candidate universe: held symbols, research picks, pinned symbols, core ETFs, most-actives and movers, filtered by
 * eligibility and annotated with computed features.
 */
const {featuresForSymbol} = require('./features');
const {eligibilityReasons} = require('./eligibility');
const {SYMBOL_RE} = require('./limits');
const {redactClip} = require('./journal');

const CORE_ETFS = Object.freeze(['SPY', 'QQQ', 'IWM', 'DIA', 'VTI', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP',
  'XLU', 'XLB', 'XLRE', 'XLC']);
const BARS_SPAN_DAYS = 380;
const BARS_CHUNK = 50;
const SCREENER_TOP = 50;

/**
 * @description Fetches bars in chunks of at most 50 symbols; a failed chunk journals and yields no bars.
 * @param {Object} broker Broker with getDailyBars.
 * @param {string[]} symbols Symbols.
 * @param {Object} journal Journal with write(event, data).
 * @returns {Promise<Object>} map symbol -> bars
 */
async function fetchBars(broker, symbols, journal) {
  const start = new Date(Date.now() - (BARS_SPAN_DAYS * 86400e3));
  const out = {};
  for(let i = 0; i < symbols.length; i += BARS_CHUNK) {
    const chunk = symbols.slice(i, i + BARS_CHUNK);
    try {
      // eslint-disable-next-line no-await-in-loop
      Object.assign(out, await broker.getDailyBars(chunk, start));
    } catch(err) {
      journal.write('candidate_skipped', {symbols: chunk, reason: `bars fetch failed: ${err.message}`});
    }
  }
  return out;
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
  const [a, m] = await Promise.all([
    screen('most_actives', () => broker.getMostActives(SCREENER_TOP), ['most_actives'], journal),
    screen('movers', () => broker.getMovers(SCREENER_TOP), ['gainers', 'losers'], journal),
  ]);
  const screenerIssues = [a.issue, m.issue].filter(Boolean);
  const raw = [
    ...heldSymbols,
    ...Array.isArray(researchNext) ? researchNext : [],
    ...pinned,
    ...CORE_ETFS,
    ...a.lists.most_actives,
    ...m.lists.gainers,
    ...m.lists.losers,
  ];
  const held = new Set(heldSymbols);
  const symbols = [...new Set(raw)].filter(s => held.has(s) || (typeof s === 'string' && SYMBOL_RE.test(s)));
  return {symbols, screenerIssues};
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

module.exports = {buildCandidates, CORE_ETFS};
