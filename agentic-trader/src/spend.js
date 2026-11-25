/*
 * Anthropic spend tracking and monthly cap.
 * Costs are computed from response.usage with a per-model price table. Unknown models are priced at a
 * deliberately high rate so the cap errs on the side of stopping early.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {STATE_DIR} = require('./paths');
const {etMonth} = require('./time');

// USD per million tokens [input, output]. Cache writes are billed at 1.25x input, cache reads at 0.1x input.
const PRICES = Object.freeze({
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-opus-4-7': [5, 25],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
});
const UNKNOWN_PRICE = [10, 50];

// Web search server tool: $10 per 1,000 searches, billed on top of tokens (confirmed 2026-11-19 against the Claude
// API pricing docs). Web fetch has no per-request fee; its fetched content is billed as input tokens.
const WEB_SEARCH_USD_PER_REQUEST = 0.01;
// Worst-case input tokens a single search result set / fetched document adds, for the pre-call cap check.
const WORST_CASE_TOKENS_PER_SEARCH = 4000;
const WORST_CASE_TOKENS_PER_FETCH = 20000;

/**
 * @description Price pair for a model id (conservative fallback for unknown ids).
 * @param {string} model
 * @returns {number[]}
 */
function priceFor(model) {
  return PRICES[model] || UNKNOWN_PRICE;
}

/**
 * @description Number of web searches billed in a response's usage.
 * @param {Object} usage
 * @returns {number}
 */
function webSearchesOf(usage) {
  const n = usage && usage.server_tool_use && usage.server_tool_use.web_search_requests;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * @description Cost in USD of one response's usage (tokens priced at the more expensive of the models involved,
 * plus web search fees).
 * @param {Object} usage
 * @param {string[]} models
 * @returns {number}
 */
function costOf(usage, models) {
  const [inP, outP] = models.map(priceFor).reduce((a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1])], [0, 0]);
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const tokens = ((input * inP) + (cacheWrite * inP * 1.25) + (cacheRead * inP * 0.1) + (output * outP)) / 1e6;
  return tokens + (webSearchesOf(usage) * WEB_SEARCH_USD_PER_REQUEST);
}

class SpendTracker {
  /**
   * @param {Object} opts
   * @param {number} opts.monthlyCapUsd
   * @param {string} [opts.dir]
   * @param {Object} [opts.journal] - receives spend_file_unreadable; without one it is logged to stderr
   */
  constructor({monthlyCapUsd, dir = STATE_DIR, journal = null}) {
    this.cap = monthlyCapUsd;
    this.dir = dir;
    this.journal = journal;
    fs.mkdirSync(dir, {recursive: true});
  }

  /**
   * @description Usage file path for a month.
   * @param {string} [month] YYYY-MM (ET).
   * @returns {string} path
   */
  file(month = etMonth()) {
    return path.join(this.dir, `anthropic-usage-${month}.json`);
  }

  /**
   * @description Month's usage. Missing file => zero. A corrupt file (bad JSON, or a non-numeric total) is journaled
   *   (or logged) and returned with `unreadable: true`; canSpend() then refuses every call (fail closed).
   * @param {string} [month] YYYY-MM (ET).
   * @returns {{month: string, totalUsd: number, calls: number, unreadable?: boolean}}
   */
  read(month = etMonth()) {
    const empty = {month, totalUsd: 0, calls: 0, inputTokens: 0, outputTokens: 0};
    let text;
    try {
      text = fs.readFileSync(this.file(month), 'utf8');
    } catch(err) {
      if(err.code === 'ENOENT') {
        return empty;
      }
      return this.unreadable(empty, err.message);
    }
    try {
      const v = JSON.parse(text);
      if(!v || typeof v !== 'object' || !Number.isFinite(v.totalUsd) || v.totalUsd < 0) {
        return this.unreadable(empty, 'totalUsd is missing or not a non-negative number');
      }
      return v;
    } catch(err) {
      return this.unreadable(empty, err.message);
    }
  }

  /**
   * @description Records that the usage file could not be trusted and returns a fail-closed reading.
   * @param {Object} empty Zero reading for the month.
   * @param {string} error Why.
   * @returns {Object} reading with unreadable: true
   */
  unreadable(empty, error) {
    const file = path.basename(this.file(empty.month));
    if(this.journal) {
      this.journal.write('spend_file_unreadable', {file, error, effect: 'treated as monthly cap reached'});
    } else {
      console.error(`spend: ${file} unreadable (${error}); treating the monthly Anthropic cap as reached`);
    }
    return {...empty, unreadable: true};
  }

  /**
   * @description Whether a call with this worst-case cost fits under the cap.
   * @param {number} worstCaseUsd
   * @returns {{allowed: boolean, spentUsd: number, capUsd: number, reason?: string}}
   */
  canSpend(worstCaseUsd) {
    const s = this.read();
    if(s.unreadable) {
      return {
        allowed: false,
        spentUsd: 0,
        capUsd: this.cap,
        reason: `usage file ${path.basename(this.file())} is unreadable; treating the monthly cap as reached`,
      };
    }
    return {allowed: s.totalUsd + worstCaseUsd <= this.cap, spentUsd: s.totalUsd, capUsd: this.cap};
  }

  /**
   * @description Records actual usage.
   * @param {Object} usage
   * @param {string[]} models
   * @returns {number} cost of this call
   */
  record(usage, models) {
    const cost = costOf(usage, models);
    this.add(cost, usage);
    return cost;
  }

  /**
   * @description Records a call whose real usage will never be known (abandoned at its deadline) at its worst-case cost,
   *   so the cap errs on the side of stopping early.
   * @param {number} costUsd Worst-case cost.
   * @returns {number} the cost
   */
  recordWorstCase(costUsd) {
    this.add(costUsd, {});
    return costUsd;
  }

  /**
   * @description Charges a call's worst case before it is sent: a process that dies meanwhile leaves it charged. settle
   *   or release it afterwards.
   * @param {number} costUsd Worst-case cost.
   * @returns {{id: string, month: string, costUsd: number}|null} reservation; null when the usage file is unreadable
   */
  reserve(costUsd) {
    const month = etMonth();
    const s = this.read(month);
    if(s.unreadable) {
      return null;
    }
    const id = crypto.randomUUID();
    this.save(month, {
      ...s,
      totalUsd: Number((s.totalUsd + costUsd).toFixed(6)),
      calls: s.calls + 1,
      pending: {...s.pending, [id]: costUsd},
    });
    return {id, month, costUsd};
  }

  /**
   * @description Replaces a reservation with what the call cost. One that is not there is left alone.
   * @param {Object} held From reserve.
   * @param {number} costUsd What it cost (its worst case when that is unknown).
   * @param {Object} usage Token usage ({} when unknown).
   */
  settle(held, costUsd, usage) {
    this.close(held, s => SpendTracker.withUsage({...s, totalUsd: Number((s.totalUsd + costUsd).toFixed(6))}, usage));
  }

  /**
   * @description Takes back a reservation: Claude was certainly not asked.
   * @param {Object} held From reserve.
   */
  release(held) {
    this.close(held, s => ({...s, calls: s.calls - 1}));
  }

  /**
   * @description Removes a reservation and writes what next() makes of the month without it.
   * @param {Object} held From reserve.
   * @param {Function} next Called with the month's usage: the new one.
   */
  close({id, month}, next) {
    const {pending = {}, ...s} = this.read(month);
    if(s.unreadable || !Number.isFinite(pending[id])) {
      return;
    }
    const {[id]: costUsd, ...others} = pending;
    const left = {...s, totalUsd: Number(Math.max(s.totalUsd - costUsd, 0).toFixed(6))};
    this.save(month, {...next(left), ...Object.keys(others).length ? {pending: others} : {}});
  }

  /**
   * @description A month's usage with a call's tokens added.
   * @param {Object} s Usage.
   * @param {Object} usage Token usage ({} when unknown).
   * @returns {Object} usage
   */
  static withUsage(s, usage) {
    const inputTokens = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
      + (usage.cache_read_input_tokens || 0);
    return {
      ...s,
      inputTokens: (s.inputTokens || 0) + inputTokens,
      outputTokens: (s.outputTokens || 0) + (usage.output_tokens || 0),
      webSearchRequests: (s.webSearchRequests || 0) + webSearchesOf(usage),
    };
  }

  /**
   * @description Writes a month's file, atomically.
   * @param {string} month YYYY-MM (ET).
   * @param {Object} s Usage.
   */
  save(month, s) {
    const tmp = `${this.file(month)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, this.file(month));
  }

  /**
   * @description Adds one call to the month's file.
   * @param {number} cost USD.
   * @param {Object} usage Token usage ({} when unknown).
   * @returns {void}
   */
  add(cost, usage) {
    const s = this.read();
    if(s.unreadable) {
      return; // never overwrite a corrupt file with a smaller total: it stays fail-closed until repaired
    }
    s.totalUsd = Number((s.totalUsd + cost).toFixed(6));
    s.calls += 1;
    this.save(etMonth(), SpendTracker.withUsage(s, usage));
  }
}

/**
 * @description Worst-case cost of a request before sending it, including every allowed web search and fetch.
 * @param {string} model
 * @param {number} estInputTokens
 * @param {number} maxTokens
 * @param {Object} [web]
 * @param {number} [web.searches] - web_search max_uses
 * @param {number} [web.fetches] - web_fetch max_uses
 * @param {number} [web.searchTokens] - worst-case input tokens of one search
 * @returns {number}
 */
function worstCaseCost(model, estInputTokens, maxTokens, web = {}) {
  const {searches = 0, fetches = 0, searchTokens = WORST_CASE_TOKENS_PER_SEARCH} = web;
  const [inP, outP] = priceFor(model);
  // Server-side fallbacks may run a second model; budget the conservative price for the whole call.
  const [uIn, uOut] = UNKNOWN_PRICE;
  const input = estInputTokens + (searches * searchTokens) + (fetches * WORST_CASE_TOKENS_PER_FETCH);
  const tokens = ((input * Math.max(inP, uIn / 2)) + (maxTokens * Math.max(outP, uOut / 2))) / 1e6;
  return tokens + (searches * WEB_SEARCH_USD_PER_REQUEST);
}

module.exports = {SpendTracker, costOf, worstCaseCost, priceFor, WEB_SEARCH_USD_PER_REQUEST};
