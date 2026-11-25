/*
 * Turns Claude's untrusted weekly-review / check-in output into a validated plan and persists it
 * (state/plan.json). Nothing here trusts the model: shape, types, dates, price relationships and source
 * grounding are all checked in code, with no coercion.
 *
 * The day agent's plans (validatePlanOutput with `day`, saveDayPlan) differ: buy, hold and exit only; every entry has a
 * `horizon` (a buy's is required); an entry's validUntil is an instant that code sets; a stop is at most 8% under the
 * entry; review_by is ignored (it is today).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {checkGrounding} = require('./grounding');
const {SYMBOL_RE} = require('./limits');
const {deniedReasons, isDenied} = require('./eligibility');
const {isHorizon} = require('./market-calendar');

const ACTIONS = ['buy', 'add', 'trim', 'exit', 'hold'];
const ACTION_KEYS = ['symbol', 'action', 'target_usd', 'entry', 'exit_plan', 'thesis', 'confidence', 'sources'];
const TOP_KEYS = ['market_view', 'actions', 'research_next', 'notes_for_next_review'];
const STATUSES = ['active', 'filled', 'expired', 'superseded'];
const MARK_STATUSES = ['filled', 'expired', 'superseded'];
const MAX_NOTES = 2500;
const MAX_RESEARCH = 5;
const MAX_ENTRY_DAYS = 14;
const MAX_REVIEW_DAYS = 90;
const MAX_THESIS = 1000;
const MAX_MARKET_VIEW = 2000;
const MAX_SOURCE_VALUE = 500;
const MAX_SOURCES = 10;
const PLAN_FILE = 'plan.json';
const DAY_ACTIONS = ['buy', 'hold', 'exit'];
const DAY_MAX_STOP_PCT = 0.08;
const DAY_MAX_ABOVE_LAST = 0.03;
const PRICE_EPSILON = 1e-9;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/**
 * @description Atomic write (temp file + rename). Small duplicate of the helper in ledger.js (not exported there).
 * @param {string} filePath
 * @param {string} text
 * @returns {void}
 */
function writeFileAtomic(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, filePath);
  } catch(err) {
    fs.rmSync(tmp, {force: true});
    throw err;
  }
}

/**
 * @description True for a plain (non-array, non-null) object.
 * @param {*} v
 * @returns {boolean}
 */
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @description True for a finite number (no string coercion).
 * @param {*} v
 * @returns {boolean}
 */
function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * @description True when the object's keys are exactly the expected set.
 * @param {Object} o
 * @param {string[]} keys
 * @returns {boolean}
 */
function exactKeys(o, keys) {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every(x => Object.prototype.hasOwnProperty.call(o, x));
}

/**
 * @description True for a real calendar date in YYYY-MM-DD form.
 * @param {*} s
 * @returns {boolean}
 */
function isDate(s) {
  if(typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return false;
  }
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * @description True for an ISO instant in UTC.
 * @param {*} s Candidate.
 * @returns {boolean} whether it is one
 */
function isInstant(s) {
  return typeof s === 'string' && INSTANT_RE.test(s) && !Number.isNaN(Date.parse(s));
}

/**
 * @description Adds calendar days to a YYYY-MM-DD date.
 * @param {string} s
 * @param {number} days
 * @returns {string}
 */
function addDays(s, days) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * @description Reasons a date is not within [today, today+maxDays] (empty when fine).
 * @param {*} value
 * @param {string} label
 * @param {string} today
 * @param {number} maxDays
 * @returns {string[]}
 */
function dateWindowReasons(value, label, today, maxDays) {
  if(!isDate(value)) {
    return [`${label} is not a valid YYYY-MM-DD date`];
  }
  if(value < today || value > addDays(today, maxDays)) {
    return [`${label} ${value} outside [${today}, ${addDays(today, maxDays)}]`];
  }
  return [];
}

/**
 * @description Shape reasons for one action (strict: exact keys, exact types).
 * @param {*} a
 * @param {boolean} isDay Whether it may have a horizon (which is checked elsewhere: an exit is not lost for it).
 * @returns {string[]}
 */
function shapeReasons(a, isDay) {
  if(!isObj(a)) {
    return ['action is not an object'];
  }
  const reasons = [];
  const extra = Object.keys(a).filter(k => !ACTION_KEYS.includes(k) && !(isDay && k === 'horizon'));
  const missing = ACTION_KEYS.filter(k => !Object.prototype.hasOwnProperty.call(a, k));
  if(extra.length) {
    reasons.push(`unknown keys: ${extra.join(', ')}`);
  }
  if(missing.length) {
    reasons.push(`missing keys: ${missing.join(', ')}`);
  }
  if(reasons.length) {
    return reasons;
  }
  if(typeof a.symbol !== 'string' || !SYMBOL_RE.test(a.symbol)) {
    reasons.push('invalid symbol');
  }
  if(!ACTIONS.includes(a.action)) {
    reasons.push('invalid action');
  }
  if(a.target_usd !== null && !isNum(a.target_usd)) {
    reasons.push('target_usd must be a number or null');
  }
  if(!isNum(a.confidence) || a.confidence < 0 || a.confidence > 1) {
    reasons.push('confidence must be a number in [0, 1]');
  }
  if(typeof a.thesis !== 'string' || a.thesis.trim() === '') {
    reasons.push('thesis must be a non-empty string');
  }
  if(!Array.isArray(a.sources)) {
    reasons.push('sources must be an array');
  }
  if(a.entry !== null && !(isObj(a.entry) && exactKeys(a.entry, ['limit_price_max', 'valid_until'])
    && isNum(a.entry.limit_price_max) && typeof a.entry.valid_until === 'string')) {
    reasons.push('entry must be null or {limit_price_max: number, valid_until: string}');
  }
  if(a.exit_plan !== null && !(isObj(a.exit_plan) && exactKeys(a.exit_plan, ['stop_price', 'target_price', 'review_by'])
    && isNum(a.exit_plan.stop_price) && isNum(a.exit_plan.target_price) && typeof a.exit_plan.review_by === 'string')) {
    reasons.push('exit_plan must be null or {stop_price: number, target_price: number, review_by: string}');
  }
  return reasons;
}

/**
 * @description Reasons an exit plan is invalid on its own (prices and review window).
 * @param {Object} ep exit_plan
 * @returns {string[]}
 */
function exitPlanReasons(ep) {
  const reasons = [];
  if(!(ep.stop_price > 0) || !(ep.target_price > 0)) {
    reasons.push('stop_price and target_price must be > 0');
  } else if(!(ep.stop_price < ep.target_price)) {
    reasons.push('stop_price must be below target_price');
  }
  return reasons;
}

/**
 * @description The symbol and, when the caller supplied it, the asset name, as the exclusion checks take them.
 * @param {string} symbol Symbol.
 * @param {Object} c validation context
 * @returns {{symbol: string, name: (string|undefined)}}
 */
function security(symbol, c) {
  return {symbol, name: c.assetNames ? c.assetNames.get(symbol) : undefined};
}

/**
 * @description Reasons an exit plan's review_by is invalid. The day agent's is ignored.
 * @param {Object} ep exit_plan
 * @param {Object} c validation context
 * @returns {string[]} reasons
 */
function reviewByReasons(ep, c) {
  return c.day ? [] : dateWindowReasons(ep.review_by, 'review_by', c.today, MAX_REVIEW_DAYS);
}

/**
 * @description What the day agent's rules say of a shape-valid action, besides the checks both agents share.
 * @param {Object} a Action.
 * @param {boolean} held Whether its symbol is held.
 * @param {Object} c validation context
 * @returns {string[]} reasons
 */
function dayReasons(a, held, {day}) {
  const {action, horizon = null} = a;
  if(!DAY_ACTIONS.includes(action)) {
    return [`"${action}" is not allowed for the day agent (only ${DAY_ACTIONS.join(', ')})`];
  }
  const reasons = [];
  if(action === 'buy' && !(day.offered && day.offered.has(a.symbol))) {
    reasons.push('not among the candidates offered in this session');
  }
  if(action === 'buy' && held) {
    reasons.push('already held: the day agent does not add to a position');
  }
  const mayBeNull = action !== 'buy';
  if(action !== 'exit' && !(mayBeNull && horizon === null) && !isHorizon(horizon)) {
    reasons.push(`horizon must be same_day or two_day${mayBeNull ? ', or null' : ''}`);
  }
  const last = day.lastPrices ? day.lastPrices.get(a.symbol) : null;
  if(action === 'buy' && a.entry !== null && isNum(last)
    && a.entry.limit_price_max > (last * (1 + DAY_MAX_ABOVE_LAST)) + PRICE_EPSILON) {
    reasons.push(`limit_price_max is more than ${DAY_MAX_ABOVE_LAST * 100}% above the last price ${last}`);
  }
  if(action === 'buy' && a.entry !== null && a.exit_plan !== null) {
    const lowest = a.entry.limit_price_max * (1 - DAY_MAX_STOP_PCT);
    if(a.exit_plan.stop_price < lowest - PRICE_EPSILON) {
      reasons.push(`stop_price is more than ${DAY_MAX_STOP_PCT * 100}% below limit_price_max`);
    }
  }
  return reasons;
}

/**
 * @description Semantic checks for a shape-valid action.
 * @param {Object} a
 * @param {Object} c validation context
 * @param {boolean} held
 * @returns {{reasons: string[], sources: Object[]}}
 */
function semanticReasons(a, c, held) {
  const reasons = [];
  let sources = [];
  const {action} = a;
  if(action === 'buy' || action === 'add') {
    if(action === 'add' && !held) {
      reasons.push('add requires a held symbol');
    }
    reasons.push(...deniedReasons(security(a.symbol, c), c.limits).map(r => `excluded by the owner: ${r}`));
    const capped = a.sources.slice(0, MAX_SOURCES).map(src => (isObj(src) && typeof src.value === 'string'
      && src.value.length > MAX_SOURCE_VALUE ? {...src, value: null} : src));
    const g = checkGrounding(capped, {contextIds: c.contextIds, retrievedUrls: c.retrievedUrls, domains: c.domains});
    if(!g.ok) {
      reasons.push(...g.reasons);
    }
    sources = g.verified;
    if(a.confidence < c.limits.minConfidenceForBuy) {
      reasons.push(`confidence ${a.confidence} below minimum ${c.limits.minConfidenceForBuy}`);
    }
    if(a.target_usd === null || !(a.target_usd > 0)) {
      reasons.push('target_usd must be > 0');
    }
    if(a.entry === null) {
      reasons.push('entry required');
    } else {
      if(!(a.entry.limit_price_max > 0)) {
        reasons.push('limit_price_max must be > 0');
      }
      // The day agent's is set by code.
      reasons.push(...c.day ? [] : dateWindowReasons(a.entry.valid_until, 'valid_until', c.today, MAX_ENTRY_DAYS));
    }
    if(a.exit_plan === null) {
      reasons.push('exit_plan required');
    } else {
      reasons.push(...exitPlanReasons(a.exit_plan));
      reasons.push(...reviewByReasons(a.exit_plan, c));
      if(a.entry !== null && !(a.exit_plan.stop_price < a.entry.limit_price_max
        && a.entry.limit_price_max < a.exit_plan.target_price)) {
        reasons.push('need stop_price < limit_price_max < target_price');
      }
    }
    return {reasons, sources};
  }
  if(!held) {
    reasons.push(`${action} of a symbol that is not held`);
  }
  if(action === 'trim' && (a.target_usd === null || a.target_usd < 0)) {
    reasons.push('trim needs target_usd >= 0');
  }
  if((action === 'hold' || action === 'trim') && a.exit_plan !== null) {
    reasons.push(...exitPlanReasons(a.exit_plan));
    reasons.push(...reviewByReasons(a.exit_plan, c));
  }
  return {reasons, sources};
}

/**
 * @description Builds a PlanEntry from a validated action. Fields that do not apply to the action (entry on
 *   hold/trim/exit, target_usd on hold/exit, exit_plan on exit) are ignored, not rejected, and noted in
 *   `warnings` as `ignored field X`. A trim keeps its own exit_plan (the remaining shares stay protected).
 * @param {Object} a
 * @param {Object[]} sources verified sources
 * @param {string} id
 * @param {Object} c validation context
 * @returns {Object}
 */
function toEntry(a, sources, id, c) {
  const keepsPlan = a.action !== 'exit';
  const isBuy = a.action === 'buy' || a.action === 'add';
  const warnings = [];
  const reviewBy = c.day ? c.today : (a.exit_plan || {}).review_by;
  if(!isBuy && a.entry !== null) {
    warnings.push('ignored field entry');
  }
  if(a.action !== 'trim' && !isBuy && a.target_usd !== null) {
    warnings.push('ignored field target_usd');
  }
  if(!keepsPlan && a.exit_plan !== null) {
    warnings.push('ignored field exit_plan');
  }
  return {
    id,
    symbol: a.symbol,
    action: a.action,
    targetUsd: isBuy || a.action === 'trim' ? a.target_usd : null,
    entry: isBuy
      ? {limitPriceMax: a.entry.limit_price_max, validUntil: c.day ? c.day.validUntil : a.entry.valid_until} : null,
    exitPlan: keepsPlan && a.exit_plan
      ? {stopPrice: a.exit_plan.stop_price, targetPrice: a.exit_plan.target_price, reviewBy}
      : null,
    thesis: a.thesis.slice(0, MAX_THESIS),
    confidence: a.confidence,
    sources,
    createdAt: c.now || new Date().toISOString(),
    origin: c.origin || 'review',
    status: 'active',
    ...c.day ? {horizon: keepsPlan && a.horizon !== undefined ? a.horizon : null} : {},
    ...warnings.length ? {warnings} : {},
  };
}

/**
 * @description Leaves out the buys beyond the most that are accepted: those with the lowest confidence, the later ones
 *   first among equals.
 * @param {{result: Object, actions: Map<string, Object>}} o validatePlanOutput's result (changed), and the action of
 *   each accepted entry's id.
 * @param {number} max The most.
 */
function dropExtraBuys({result, actions}, max) {
  const buys = result.accepted.filter(e => e.action === 'buy');
  const order = new Map(buys.map((e, i) => [e.id, i]));
  const ranked = [...buys].sort((x, y) => y.confidence - x.confidence || order.get(x.id) - order.get(y.id));
  const extra = new Set(ranked.slice(max).map(e => e.id));
  result.accepted.filter(e => extra.has(e.id)).forEach((e) => {
    result.rejected.push({action: actions.get(e.id), reasons: [`at most ${max} buys per session`]});
  });
  result.accepted = result.accepted.filter(e => !extra.has(e.id));
}

/**
 * @description Validates Claude's plan output. Untrusted: every action is checked independently. A buy or add of an
 *   excluded symbol or name is rejected and excluded symbols are dropped from researchNext; hold, trim and exit are not
 *   affected. assetNames (symbol -> asset name) is optional: for a symbol missing from it only the symbol is checked.
 *   day ({validUntil: instant, maxBuys, offered (symbols that may be bought; none without it), lastPrices (symbol ->
 *   last price; optional), staleOf (entry => why it is out of date, or null; optional)}): the day agent's rules apply, and every entry has a horizon (null: none said).
 * @param {*} output
 * @param {{contextIds: Set<string>, retrievedUrls: Set<string>, domains: string[], limits: Object, today: string,
 *   heldSymbols: Set<string>, assetNames?: Map<string, string>, reviewId?: string, origin?: string, now?: string,
 *   day?: {validUntil: string, maxBuys: number, offered: Set<string>, lastPrices?: Map<string, number>,
 *   staleOf?: Function}}} c
 * @returns {{accepted: Object[], rejected: Array<{action: *, reasons: string[]}>, researchNext: string[],
 *   notes: string, marketView: string}}
 */
function validatePlanOutput(output, c) {
  const result = {accepted: [], rejected: [], researchNext: [], notes: '', marketView: ''};
  if(!isObj(output) || !exactKeys(output, TOP_KEYS) || typeof output.market_view !== 'string'
    || !Array.isArray(output.actions) || !Array.isArray(output.research_next)
    || typeof output.notes_for_next_review !== 'string') {
    result.rejected.push({action: null, reasons: ['malformed plan output']});
    return result;
  }
  result.marketView = output.market_view.slice(0, MAX_MARKET_VIEW);
  result.notes = output.notes_for_next_review.slice(0, MAX_NOTES);
  result.researchNext = output.research_next
    .filter(r => isObj(r) && typeof r.symbol === 'string' && SYMBOL_RE.test(r.symbol))
    .map(r => r.symbol).filter((sym, i, arr) => arr.indexOf(sym) === i && !isDenied(security(sym, c), c.limits))
    .slice(0, MAX_RESEARCH);
  const seen = new Set();
  const reviewId = c.reviewId || 'review';
  const actions = new Map();
  output.actions.forEach((a) => {
    let reasons = shapeReasons(a, !!c.day);
    let sources = [];
    if(!reasons.length) {
      if(seen.has(a.symbol)) {
        reasons = ['duplicate symbol'];
      } else {
        const held = c.heldSymbols.has(a.symbol);
        const day = c.day ? dayReasons(a, held, c) : [];
        ({reasons, sources} = semanticReasons(a, c, held));
        reasons = [...day, ...reasons];
      }
    }
    if(reasons.length) {
      result.rejected.push({action: a, reasons});
      return;
    }
    seen.add(a.symbol);
    const entry = toEntry(a, sources, `${reviewId}-${result.accepted.length + 1}`, c);
    const stale = c.day && c.day.staleOf ? c.day.staleOf(entry) : null;
    if(stale) {
      result.rejected.push({action: a, reasons: [stale]});
      return;
    }
    actions.set(entry.id, a);
    result.accepted.push(entry);
  });
  if(c.day) {
    dropExtraBuys({result, actions}, c.day.maxBuys);
  }
  return result;
}

/**
 * @description True when a stored entry's nested fields are well formed.
 * @param {*} e
 * @returns {boolean}
 */
function entryOk(e) {
  if(!isObj(e)) {
    return false;
  }
  const isDay = Object.prototype.hasOwnProperty.call(e, 'horizon');
  const isUntil = isDay ? isInstant : isDate;
  const entryFieldOk = e.entry === null
    || (isObj(e.entry) && isNum(e.entry.limitPriceMax) && isUntil(e.entry.validUntil));
  const horizonOk = !isDay || isHorizon(e.horizon) || (e.horizon === null && e.action !== 'buy');
  const exitOk = e.exitPlan === null || (isObj(e.exitPlan) && isNum(e.exitPlan.stopPrice)
    && isNum(e.exitPlan.targetPrice) && isDate(e.exitPlan.reviewBy));
  return typeof e.id === 'string' && typeof e.symbol === 'string' && SYMBOL_RE.test(e.symbol)
    && ACTIONS.includes(e.action) && STATUSES.includes(e.status) && entryFieldOk && exitOk && horizonOk
    && (e.targetUsd === null || isNum(e.targetUsd)) && typeof e.thesis === 'string'
    && isNum(e.confidence) && e.confidence >= 0 && e.confidence <= 1
    && Array.isArray(e.sources) && e.sources.every(x => isObj(x) && typeof x.type === 'string'
      && typeof x.value === 'string')
    && typeof e.createdAt === 'string' && (e.origin === 'review' || e.origin === 'checkin');
}

/**
 * @description Validates a plan's shape (including nested entries and unique ids); throws when untrustworthy.
 * @param {*} p
 * @returns {Object} the plan
 */
function assertPlanShape(p) {
  const ok = isObj(p) && p.version === 1 && typeof p.reviewId === 'string' && typeof p.createdAt === 'string'
    && typeof p.marketView === 'string' && typeof p.notes === 'string'
    && Array.isArray(p.researchNext) && p.researchNext.every(s => typeof s === 'string')
    && Array.isArray(p.entries) && p.entries.every(entryOk);
  if(!ok) {
    throw new Error('plan has an invalid shape');
  }
  if(new Set(p.entries.map(e => e.id)).size !== p.entries.length) {
    throw new Error('plan has duplicate entry ids');
  }
  return p;
}

/**
 * @description Loads the persisted plan. Null when absent; throws when corrupt (fail closed).
 * @param {string} stateDir
 * @returns {Object|null}
 */
function loadPlan(stateDir) {
  const file = path.join(stateDir, PLAN_FILE);
  if(!fs.existsSync(file)) {
    return null;
  }
  return assertPlanShape(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * @description Validates (throws on an invalid plan or duplicate ids) and atomically writes the plan.
 * @param {Object} plan
 * @param {string} stateDir
 * @returns {Object} the plan
 */
function writePlan(plan, stateDir) {
  assertPlanShape(plan);
  fs.mkdirSync(stateDir, {recursive: true});
  writeFileAtomic(path.join(stateDir, PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`);
  return plan;
}

/**
 * @description True when an entry can protect a held position: active or filled, with an exitPlan.
 * @param {Object} e Plan entry.
 * @returns {boolean} whether it protects
 */
function protects(e) {
  return (e.status === 'active' || e.status === 'filled') && e.exitPlan !== null && e.exitPlan !== undefined;
}

/**
 * @description The previous protecting exitPlan for a symbol: the last active entry with one, else the last filled.
 * @param {Object[]} prevEntries Previous plan entries.
 * @param {string} symbol Symbol.
 * @returns {Object|null} the previous entry
 */
function previousProtection(prevEntries, symbol) {
  const mine = prevEntries.filter(e => e.symbol === symbol && protects(e));
  return mine.filter(e => e.status === 'active').pop() || mine.pop() || null;
}

/**
 * @description New hold/trim entries for held symbols that carry no exitPlan inherit the previous protecting entry's
 *   exitPlan for that symbol (active or filled), so a hold or trim never silently drops a stop/target. Pure.
 * @param {Object[]} entries New entries.
 * @param {Object[]} prevEntries Previous plan entries.
 * @param {Set<string>|null} [heldSymbols] When given, only these symbols inherit (hold/trim already require held).
 * @returns {Object[]} entries with inherited exit plans
 */
function withInheritedExitPlans(entries, prevEntries, heldSymbols = null) {
  return entries.map((e) => {
    if(e.exitPlan !== null || (e.action !== 'hold' && e.action !== 'trim')
      || (heldSymbols && !heldSymbols.has(e.symbol))) {
      return e;
    }
    const prev = previousProtection(prevEntries || [], e.symbol);
    if(!prev) {
      return e;
    }
    return {...e, exitPlan: {...prev.exitPlan}, warnings: [...e.warnings || [], `exit_plan inherited from ${prev.id}`]};
  });
}

/**
 * @description Held symbols with no protecting exitPlan in the plan (no active/filled entry with one). Symbols with
 *   an active 'exit' entry are being sold and are not listed.
 * @param {Object|null} plan Plan.
 * @param {Iterable<string>} heldSymbols Held symbols.
 * @returns {string[]} unprotected held symbols
 */
function unprotectedHeldSymbols(plan, heldSymbols) {
  const entries = (plan && plan.entries) || [];
  return [...heldSymbols].filter(sym => !entries.some(e => e.symbol === sym
    && (protects(e) || (e.status === 'active' && e.action === 'exit'))));
}

/**
 * @description Saves a review as the whole plan. For each held symbol the review did not mention, the previous
 *   plan's entry is carried forward only if it is 'active' or 'filled' (a filled buy is what makes the symbol
 *   held) and has an exitPlan; it becomes an active 'hold' (entry and targetUsd null; exitPlan, thesis, id, origin,
 *   sources and confidence kept). Expired/superseded entries and entries with no exitPlan are dropped. A new hold/trim
 *   for a held symbol with no exitPlan inherits the previous protecting one (withInheritedExitPlans).
 * @param {{reviewId: string, createdAt?: string, entries: Object[], marketView: string, notes: string,
 *   researchNext: string[]}} planInput
 * @param {string} stateDir
 * @param {{heldSymbols?: Set<string>, previousPlan?: Object|null}} [opts] previousPlan defaults to loadPlan(stateDir)
 * @returns {Object} the saved plan
 */
function savePlan(planInput, stateDir, {heldSymbols = new Set(), previousPlan} = {}) {
  const prev = previousPlan === undefined ? loadPlan(stateDir) : previousPlan;
  const entries = withInheritedExitPlans(planInput.entries, prev ? prev.entries : [], heldSymbols);
  const mentioned = new Set(entries.map(e => e.symbol));
  const carried = prev
    ? prev.entries.filter(e => heldSymbols.has(e.symbol) && !mentioned.has(e.symbol) && (e.status === 'active' || e.status === 'filled')
      && e.exitPlan !== null).map(e => ({...e, action: 'hold', entry: null, targetUsd: null, status: 'active'})) : [];
  return writePlan({
    version: 1,
    reviewId: planInput.reviewId,
    createdAt: planInput.createdAt || new Date().toISOString(),
    marketView: planInput.marketView,
    notes: planInput.notes,
    researchNext: planInput.researchNext,
    entries: [...entries, ...carried],
  }, stateDir);
}

/**
 * @description What a day plan keeps of the last one for a held symbol: its exit that was decided, or its hold facts.
 * @param {Object[]} prevEntries The last plan's entries.
 * @param {string} symbol Symbol.
 * @returns {Object|null} entry, null when there is nothing to keep
 */
function dayCarried(prevEntries, symbol) {
  const mine = prevEntries.filter(e => e.symbol === symbol && (e.status === 'active' || e.status === 'filled'));
  const last = mine.filter(e => e.status === 'active').pop() || mine.pop();
  if(!last) {
    return null;
  }
  if(last.action === 'exit') {
    return last.status === 'active' ? last : null;
  }
  return {...last, action: 'hold', entry: null, targetUsd: null, status: 'active'};
}

/**
 * @description Saves a planning session of the day agent as the whole plan. A held symbol that it does not mention
 *   keeps its previous hold facts (as a hold, with its id and createdAt), or the exit that was decided. A hold without
 *   an exit plan or a horizon keeps those of the last entry (its horizon only from a hold: a buy's is on record with
 *   its order).
 * @param {Object} planInput As savePlan's; entries from validatePlanOutput with `day`.
 * @param {string} stateDir
 * @param {{heldSymbols: Set<string>, previousPlan?: Object|null}} opts previousPlan defaults to loadPlan(stateDir)
 * @returns {Object} the saved plan
 */
function saveDayPlan(planInput, stateDir, {heldSymbols, previousPlan}) {
  const prev = previousPlan === undefined ? loadPlan(stateDir) : previousPlan;
  const prevEntries = prev ? prev.entries : [];
  const entries = withInheritedExitPlans(planInput.entries, prevEntries, heldSymbols).map((e) => {
    const last = e.action === 'hold' && e.horizon === null ? dayCarried(prevEntries, e.symbol) : null;
    const wasHold = last && prevEntries.some(p => p.id === last.id && p.action === 'hold');
    return wasHold ? {...e, horizon: last.horizon} : e;
  });
  const mentioned = new Set(entries.map(e => e.symbol));
  const unmentioned = [...heldSymbols].filter(s => !mentioned.has(s));
  const carried = unmentioned.map(s => dayCarried(prevEntries, s)).filter(Boolean);
  return writePlan({
    version: 1,
    reviewId: planInput.reviewId,
    createdAt: planInput.createdAt,
    marketView: planInput.marketView,
    notes: planInput.notes,
    researchNext: planInput.researchNext,
    entries: [...entries, ...carried],
  }, stateDir);
}

/**
 * @description Merges check-in entries: replaces entries for the same symbols only. A hold/trim with no exitPlan
 *   inherits the replaced entry's protecting exitPlan. Inputs are validated and the merged plan must have unique ids
 *   (throws otherwise).
 * @param {Object} plan
 * @param {Object[]} entries
 * @param {string} stateDir
 * @returns {Object} the updated plan
 */
function mergeCheckIn(plan, entries, stateDir) {
  assertPlanShape(plan);
  if(!Array.isArray(entries) || !entries.every(entryOk)) {
    throw new Error('invalid check-in entries');
  }
  const next = withInheritedExitPlans(entries, plan.entries);
  const symbols = new Set(next.map(e => e.symbol));
  return writePlan({...plan, entries: [...plan.entries.filter(e => !symbols.has(e.symbol)), ...next]}, stateDir);
}

/**
 * @description Sets an entry's status and persists.
 * @param {Object} plan
 * @param {string} id
 * @param {string} status filled|expired|superseded
 * @param {string} stateDir
 * @returns {Object} the updated plan
 */
function markEntry(plan, id, status, stateDir) {
  if(!MARK_STATUSES.includes(status)) {
    throw new Error(`invalid status: ${status}`);
  }
  if(!plan.entries.some(e => e.id === id)) {
    throw new Error(`no plan entry with id ${id}`);
  }
  return writePlan({...plan, entries: plan.entries.map(e => (e.id === id ? {...e, status} : e))}, stateDir);
}

/**
 * @description Replaces entries by id (same ids, new contents), validates and persists. Used by the monitor to mark
 *   entries filled/expired and to turn an expired buy of a held symbol into an active hold.
 * @param {Object} plan
 * @param {Object[]} updates entries whose ids already exist in the plan
 * @param {string} stateDir
 * @returns {Object} the updated plan
 */
function updateEntries(plan, updates, stateDir) {
  assertPlanShape(plan);
  if(!Array.isArray(updates) || !updates.every(entryOk)) {
    throw new Error('invalid entry updates');
  }
  const byId = new Map(updates.map(e => [e.id, e]));
  for(const id of byId.keys()) {
    if(!plan.entries.some(e => e.id === id)) {
      throw new Error(`no plan entry with id ${id}`);
    }
  }
  return writePlan({...plan, entries: plan.entries.map(e => byId.get(e.id) || e)}, stateDir);
}

module.exports = {
  validatePlanOutput,
  savePlan,
  saveDayPlan,
  mergeCheckIn,
  loadPlan,
  markEntry,
  updateEntries,
  withInheritedExitPlans,
  unprotectedHeldSymbols,
};
