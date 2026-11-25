/*
 * Loads and validates risk-limits.json.
 *
 * Invariants:
 *  - The file path is a constant (the agent's profile, agents.js), never taken from any writable config.
 *  - The file must have no write permission bits (chmod 444). This only protects against ACCIDENTAL
 *    writes: the agent runs as the file's owner, so any code in this process could chmod it back. It is
 *    not a security boundary. For any future live phase the file must be owned by root (see README
 *    "Path to live"), which the agent user cannot change.
 *  - Unknown keys are refused (catches typos that would silently disable a limit).
 *  - Every value is bounded by HARD_CAPS compiled into this file; a config above a cap is refused.
 *  - Values below swing's floors are refused for every agent but a sandboxOnly one (agents.js sandboxOnlyReasons).
 *  - Validated limits are good only for the agent they were validated for. Whatever decides by limits calls assertLimitsOf.
 *  - liveTrading.enabled === true is refused: live trading is not implemented in this phase.
 *  - The returned object is deep-frozen.
 */

const fs = require('fs');
const crypto = require('crypto');
const {getAgent, assertAgentMode, assertAgentLimits, assertKnownAgent, sandboxOnlyReasons} = require('./agents');

const HARD_CAPS = Object.freeze({
  maxNotionalPerOrderUsd: 10000,
  maxDeployedCapitalUsd: 50000,
  maxPositionPctOfBudget: 0.5,
  maxOrdersPerDay: 50,
  maxOpenPositions: 25,
  maxNewBuysPerWeek: 30,
  maxProposalsPerCycle: 20,
  maxLimitDeviationPct: 0.05,
  maxSellDeviationPct: 0.05,
  drawdownHaltPct: 0.5,
  maxQuoteAgeSeconds: 3600,
  maxSellQuoteAgeSeconds: 3600,
  maxSnapshotAgeSeconds: 600,
  sleeveStartingCapitalUsd: 50000,
});

// Hard caps on list lengths (counted before deduping), same rule as HARD_CAPS: a longer list is refused.
const LIST_CAPS = Object.freeze({nameDenylist: 60, newListingSymbols: 10});

// nameDenylist entry: 2-40 ASCII letters, digits, spaces, & or -, starting and ending with a letter or digit (so an
// entry can never be blank or pure punctuation).
const NAME_TERM_RE = /^(?=.{2,40}$)[A-Za-z0-9][A-Za-z0-9 &-]*[A-Za-z0-9]$/;

const SYMBOL_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;

const SCHEMA = Object.freeze({
  version: 'number',
  mode: 'string',
  maxNotionalPerOrderUsd: 'number',
  maxDeployedCapitalUsd: 'number',
  sleeveStartingCapitalUsd: 'number',
  maxPositionPctOfBudget: 'number',
  maxOrdersPerDay: 'number',
  maxNewBuysPerWeek: 'number',
  dailyLossLimitUsd: 'number',
  drawdownHaltPct: 'number',
  lossRebuyCooldownDays: 'number',
  rebuyCooldownMinutes: 'number',
  maxHoldTradingDays: 'number',
  minConfidenceForBuy: 'number',
  minAvgDollarVolumeUsd: 'number',
  minOrderNotionalUsd: 'number',
  maxOpenPositions: 'number',
  maxProposalsPerCycle: 'number',
  cashReserveUsd: 'number',
  minSharePriceUsd: 'number',
  allowFractional: 'boolean',
  maxLimitDeviationPct: 'number',
  maxSellDeviationPct: 'number',
  maxQuoteAgeSeconds: 'number',
  maxSellQuoteAgeSeconds: 'number',
  maxSnapshotAgeSeconds: 'number',
  noNewBuysMinutesBeforeClose: 'number',
  noSellsMinutesBeforeClose: 'number',
  blockSameDaySells: 'boolean',
  unsettledLookbackDays: 'number',
  symbolDenylist: 'array',
  nameDenylist: 'array',
  newListingSymbols: 'array',
  liveTrading: 'object',
  _comment: 'string',
});

// Keys whose value may be null: no such limit. (For maxNewBuysPerWeek only a sandboxOnly agent; see also agentReasons.)
const NULLABLE = new Set(['maxNewBuysPerWeek', 'rebuyCooldownMinutes', 'maxHoldTradingDays']);

// [key, min, max, integer]: inclusive range checks (exclusive lower bounds are handled separately).
const RANGES = Object.freeze([
  ['maxOpenPositions', 1, 25, true],
  ['maxNewBuysPerWeek', 1, 30, true],
  ['maxOrdersPerDay', 1, 50, true],
  ['maxProposalsPerCycle', 1, 20, true],
  ['drawdownHaltPct', 0.02, 0.5, false],
  ['lossRebuyCooldownDays', 0, 365, true], // swing: from 31, see sandboxOnlyReasons
  ['rebuyCooldownMinutes', 1, 1440, true],
  ['maxHoldTradingDays', 1, 2, true],
  ['minConfidenceForBuy', 0.5, 0.95, false],
  ['minAvgDollarVolumeUsd', 1000000, Infinity, false],
  ['minSharePriceUsd', 1, Infinity, false],
  ['minOrderNotionalUsd', 1, Infinity, false],
  // From 1: a sell can take 42 s to reach Alpaca (two attempts of 20 s, 2 s apart), and after the close it would wait for tomorrow.
  ['noSellsMinutesBeforeClose', 1, Infinity, false],
  ['sleeveStartingCapitalUsd', 100, 50000, false],
]);

class LimitsError extends Error {}

// Validated limits (the object validateLimits returned, no copy) -> the profile they were validated for.
const madeFor = new WeakMap();

/**
 * @description Recursively freezes an object.
 * @param {Object} obj
 * @returns {Object}
 */
function deepFreeze(obj) {
  Object.values(obj).forEach((v) => {
    if(v && typeof v === 'object' && !Object.isFrozen(v)) {
      deepFreeze(v);
    }
  });
  return Object.freeze(obj);
}

/**
 * @description What in an agent's limits does not go together with what it is.
 * @param {Object} agent Profile from getAgent.
 * @param {Object} raw Limits, every key present and of its type.
 * @returns {string[]} reasons
 */
function agentReasons(agent, raw) {
  const reasons = sandboxOnlyReasons(agent, raw);
  if(raw.lossRebuyCooldownDays === 0 && raw.rebuyCooldownMinutes === null) {
    reasons.push('"rebuyCooldownMinutes" must be a number when lossRebuyCooldownDays is 0');
  }
  // It is only enforced for a sandboxOnly agent (its executor), which must have it.
  if(agent.sandboxOnly !== (raw.maxHoldTradingDays !== null)) {
    reasons.push(`"maxHoldTradingDays" must be ${agent.sandboxOnly ? 'a number' : 'null'} for the ${agent.id} agent`);
  }
  return reasons;
}

/**
 * @description Validates a parsed limits object. Throws LimitsError listing every problem.
 * @param {Object} raw
 * @param {Object} [opts]
 * @param {Object} [opts.agent] Profile from getAgent. Default swing, for which the most is refused.
 * @returns {Object} deep-frozen limits
 */
function validateLimits(raw, {agent = getAgent('swing')} = {}) {
  assertKnownAgent(agent);
  const errors = [];
  if(!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LimitsError('risk limits must be a JSON object');
  }
  for(const key of Object.keys(raw)) {
    if(!(key in SCHEMA)) {
      errors.push(`unknown key "${key}"`);
    }
  }
  for(const [key, type] of Object.entries(SCHEMA)) {
    if(key === '_comment') {
      continue;
    }
    const v = raw[key];
    const isSet = !(v === null && NULLABLE.has(key));
    if(v === undefined) {
      errors.push(`missing key "${key}"`);
      // eslint-disable-next-line valid-typeof
    } else if(isSet && (type === 'array' ? !Array.isArray(v) : typeof v !== type || v === null)) {
      errors.push(`"${key}" must be ${type}`);
    } else if(isSet && type === 'number' && !Number.isFinite(v)) {
      errors.push(`"${key}" must be finite`);
    }
  }
  if(errors.length) {
    throw new LimitsError(`invalid risk limits: ${errors.join('; ')}`);
  }

  if(raw.version !== 2) {
    errors.push('version must be 2');
  }
  if(raw.mode !== 'paper') {
    errors.push('mode must be "paper" (live trading is not available in this phase)');
  }
  if(raw.liveTrading.enabled !== false) {
    errors.push('liveTrading.enabled must be false: live trading is disabled in this build (see README "Path to live")');
  }
  const positive = ['maxNotionalPerOrderUsd', 'maxDeployedCapitalUsd', 'maxPositionPctOfBudget',
    'dailyLossLimitUsd', 'maxLimitDeviationPct', 'maxSellDeviationPct', 'maxQuoteAgeSeconds', 'maxSellQuoteAgeSeconds',
    'maxSnapshotAgeSeconds'];
  for(const k of positive) {
    if(!(raw[k] > 0)) {
      errors.push(`"${k}" must be > 0`);
    }
  }
  for(const k of ['cashReserveUsd', 'noNewBuysMinutesBeforeClose', 'unsettledLookbackDays']) {
    if(!(raw[k] >= 0)) {
      errors.push(`"${k}" must be >= 0`);
    }
  }
  for(const [k, min, max, integer] of RANGES.filter(r => raw[r[0]] !== null)) {
    if(!(raw[k] >= min && raw[k] <= max)) {
      errors.push(`"${k}" must be between ${min} and ${max}`);
    }
    if(integer && !Number.isInteger(raw[k])) {
      errors.push(`"${k}" must be an integer`);
    }
  }
  for(const [k, cap] of Object.entries(HARD_CAPS)) {
    if(raw[k] > cap) {
      errors.push(`"${k}"=${raw[k]} exceeds hard cap ${cap}`);
    }
  }
  errors.push(...agentReasons(agent, raw));
  if(raw.noNewBuysMinutesBeforeClose < raw.noSellsMinutesBeforeClose) {
    errors.push('noNewBuysMinutesBeforeClose must be >= noSellsMinutesBeforeClose');
  }
  if(raw.maxNotionalPerOrderUsd > raw.maxDeployedCapitalUsd) {
    errors.push('maxNotionalPerOrderUsd must be <= maxDeployedCapitalUsd');
  }
  if(!(raw.sleeveStartingCapitalUsd >= raw.maxDeployedCapitalUsd)) {
    errors.push('sleeveStartingCapitalUsd must be >= maxDeployedCapitalUsd');
  }
  if(!(raw.minOrderNotionalUsd < raw.maxNotionalPerOrderUsd)) {
    errors.push('minOrderNotionalUsd must be < maxNotionalPerOrderUsd');
  }
  if(raw.dailyLossLimitUsd > raw.maxDeployedCapitalUsd) {
    errors.push('dailyLossLimitUsd must be <= maxDeployedCapitalUsd');
  }
  if(raw.unsettledLookbackDays < 2) {
    errors.push('unsettledLookbackDays must be >= 2 (T+1 settlement plus a buffer)');
  }
  for(const k of ['symbolDenylist', 'newListingSymbols']) {
    for(const s of raw[k]) {
      if(typeof s !== 'string' || !SYMBOL_RE.test(s)) {
        errors.push(`${k} entry ${JSON.stringify(s)} is not a plain US equity symbol`);
      }
    }
  }
  for(const s of raw.nameDenylist) {
    if(typeof s !== 'string' || !NAME_TERM_RE.test(s)) {
      errors.push(`nameDenylist entry ${JSON.stringify(s)} must be 2-40 letters, digits, spaces, & or -, `
        + 'starting and ending with a letter or digit');
    }
  }
  for(const [k, cap] of Object.entries(LIST_CAPS)) {
    if(raw[k].length > cap) {
      errors.push(`"${k}" has ${raw[k].length} entries, more than the hard cap ${cap}`);
    }
  }
  if(errors.length) {
    throw new LimitsError(`invalid risk limits: ${errors.join('; ')}`);
  }
  const copy = JSON.parse(JSON.stringify(raw));
  copy.symbolDenylist = [...new Set(copy.symbolDenylist)];
  copy.newListingSymbols = [...new Set(copy.newListingSymbols)];
  // Matching is case-insensitive, so entries that differ only by case are duplicates (the first spelling is kept).
  const seen = new Set();
  copy.nameDenylist = copy.nameDenylist.filter((s) => {
    const key = s.toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
  madeFor.set(copy, agent);
  return deepFreeze(copy);
}

/**
 * @description Throws unless these are the limits that validateLimits returned for this agent: the same object, the same profile.
 *   Called by whatever decides by them (the gate, the executor, snapshots, the sleeve's cash, the books, runs, the server).
 * @param {Object} agent Profile from getAgent.
 * @param {Object} limits Limits.
 */
function assertLimitsOf(agent, limits) {
  assertKnownAgent(agent);
  const owner = madeFor.get(limits);
  if(limits && owner !== agent) {
    // What would be wrong with them, if anything, says more.
    assertAgentLimits(agent, limits);
  }
  if(!owner || owner !== agent) {
    const whose = owner ? `they are the ${owner.id} agent's` : 'not from validateLimits';
    throw new LimitsError(`these limits may not be used for the ${agent.id} agent: ${whose}`);
  }
}

/**
 * @description An agent's limits with more entries in its denylists, which can only exclude more. Good for the same agent. (The caps
 *   on the length of a list are for what is written in a file.)
 * @param {Object} agent Profile from getAgent.
 * @param {Object} limits Its limits, from validateLimits.
 * @param {{symbolDenylist: string[], nameDenylist: string[]}} more Entries of other validated limits.
 * @returns {Object} deep-frozen limits
 */
function withDenylists(agent, limits, more) {
  assertLimitsOf(agent, limits);
  const copy = JSON.parse(JSON.stringify(limits));
  copy.symbolDenylist = [...new Set([...limits.symbolDenylist, ...more.symbolDenylist])];
  const known = new Set(limits.nameDenylist.map(n => n.toLowerCase()));
  copy.nameDenylist = [...limits.nameDenylist, ...more.nameDenylist.filter(n => !known.has(n.toLowerCase()))];
  madeFor.set(copy, agent);
  return deepFreeze(copy);
}

/**
 * @description Error for an agent whose limits file does not exist. There is never a fallback to another agent's file.
 * @param {Object} agent Profile from getAgent.
 * @param {string} filePath Missing file.
 * @returns {LimitsError} error
 */
function missingLimitsError(agent, filePath) {
  const who = agent === getAgent('swing') ? '' : ` for the ${agent.id} agent`;
  return new LimitsError(`risk limits file${who} not found at ${filePath}`);
}

/**
 * @description Reads an agent's risk-limits.json from its fixed path, verifies it is not writable, validates it, and
 *   refuses limits the agent may not run with (assertAgentMode, sandboxOnlyReasons).
 * @param {Object} [opts]
 * @param {Object} [opts.agent] Profile from getAgent. Default swing.
 * @param {string} [opts.filePath] - only overridable for tests
 * @returns {{limits: Object, sha256: string, path: string}}
 */
function loadLimits({agent = getAgent('swing'), filePath = agent.limitsPath} = {}) {
  assertKnownAgent(agent);
  if(!fs.existsSync(filePath)) {
    throw missingLimitsError(agent, filePath);
  }
  const stat = fs.statSync(filePath);
  // eslint-disable-next-line no-bitwise
  if(stat.mode & 0o222) {
    throw new LimitsError(`${filePath} is writable (mode ${(stat.mode & 0o777).toString(8)}). Run: chmod 444 "${filePath}"`);
  }
  let writable = true;
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch(err) {
    writable = false;
  }
  if(writable) {
    throw new LimitsError(`${filePath} is writable by this process; refusing to trade`);
  }
  const text = fs.readFileSync(filePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch(err) {
    throw new LimitsError(`risk limits file is not valid JSON: ${err.message}`);
  }
  assertAgentMode(agent, parsed);
  return {
    limits: validateLimits(parsed, {agent}),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    path: filePath,
    ownerUid: stat.uid,
  };
}

module.exports = {
  assertLimitsOf,
  loadLimits,
  validateLimits,
  withDenylists,
  missingLimitsError,
  LimitsError,
  HARD_CAPS,
  LIST_CAPS,
  SYMBOL_RE,
};
