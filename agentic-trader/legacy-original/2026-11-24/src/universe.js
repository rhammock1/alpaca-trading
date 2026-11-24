/*
 * Weekly candidate universe: held symbols, research picks, most-actives, movers and core ETFs, filtered by
 * eligibility and annotated with computed features.
 */
const {computeFeatures} = require('./features');
const {eligibilityReasons} = require('./eligibility');
const {SYMBOL_RE} = require('./limits');

const CORE_ETFS = Object.freeze(['SPY', 'QQQ', 'IWM', 'DIA', 'VTI', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP',
  'XLU', 'XLB', 'XLRE', 'XLC']);
const BARS_SPAN_DAYS = 380;
const BARS_CHUNK = 50;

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
 * @description Builds the ordered, deduped, valid-symbol pool: held, research, actives, movers, core ETFs.
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker.
 * @param {string[]} args.heldSymbols Held symbols.
 * @param {string[]} args.researchNext Research picks.
 * @returns {Promise<string[]>} symbols
 */
async function poolSymbols({broker, heldSymbols, researchNext}) {
  const [actives, movers] = await Promise.all([
    broker.getMostActives(20).then(r => r || {}, () => ({})),
    broker.getMovers(20).then(r => r || {}, () => ({})),
  ]);
  const raw = [
    ...heldSymbols,
    ...Array.isArray(researchNext) ? researchNext : [],
    ...(actives.most_actives || []).map(r => r.symbol),
    ...(movers.gainers || []).map(r => r.symbol),
    ...(movers.losers || []).map(r => r.symbol),
    ...CORE_ETFS,
  ];
  const held = new Set(heldSymbols);
  return [...new Set(raw)].filter(s => held.has(s) || (typeof s === 'string' && SYMBOL_RE.test(s)));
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
 * @returns {Promise<Object|null>} candidate
 */
async function evaluate({broker, symbol, bars, isHeld, limits, journal}) {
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
  if(skipReason && !isHeld) {
    return null;
  }
  const features = computeFeatures(bars || []);
  const reasons = eligibilityReasons(
    {symbol, asset, price: features.last, avgDollarVolume20d: features.avgDollarVolume20d},
    limits,
  );
  if(skipReason) {
    reasons.unshift(skipReason);
  }
  if(reasons.length && !isHeld) {
    return null;
  }
  const name = (asset && asset.name) || symbol;
  return {symbol, name, features, eligible: reasons.length === 0, ineligibleReasons: reasons};
}

/**
 * @description Builds the weekly candidate list. Held symbols come first and are always included (flagged
 *   ineligible with reasons when data is missing or rules fail); other symbols must be eligible. Capped at
 *   total is capped at maxCandidates, except held symbols are exempt (they may exceed it).
 * @param {Object} args Inputs.
 * @param {Object} args.broker Broker with getAsset, getDailyBars, getMostActives, getMovers.
 * @param {string[]} args.heldSymbols Currently held symbols.
 * @param {string[]} args.researchNext Symbols the model asked to research.
 * @param {Object} args.limits Frozen limits.
 * @param {Object} args.journal Journal with write(event, data).
 * @param {number} [args.maxCandidates] Cap.
 * @returns {Promise<{candidates: Object[], avgDollarVolume20d: Object}>} result
 */
async function buildCandidates({broker, heldSymbols, researchNext, limits, journal, maxCandidates = 40}) {
  const held = new Set(heldSymbols);
  const symbols = await poolSymbols({broker, heldSymbols, researchNext});
  const barsBySymbol = await fetchBars(broker, symbols, journal);
  const candidates = [];
  const avgDollarVolume20d = {};

  if(held.size >= maxCandidates) {
    journal.write('candidate_cap_exceeded_by_held', {held: held.size, maxCandidates});
  }
  for(const symbol of symbols) {
    if(!held.has(symbol) && candidates.length >= Math.max(maxCandidates, held.size)) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const c = await evaluate({broker, symbol, bars: barsBySymbol[symbol], isHeld: held.has(symbol), limits, journal});
    if(c) {
      candidates.push(c);
      if(Number.isFinite(c.features.avgDollarVolume20d)) {
        avgDollarVolume20d[symbol] = c.features.avgDollarVolume20d;
      }
    }
  }
  return {candidates, avgDollarVolume20d};
}

module.exports = {buildCandidates, CORE_ETFS};
