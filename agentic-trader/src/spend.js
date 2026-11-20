/*
 * Anthropic spend tracking and monthly cap.
 * Costs are computed from response.usage with a per-model price table. Unknown models are priced at a
 * deliberately high rate so the cap errs on the side of stopping early.
 */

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

/**
 * @description Price pair for a model id (conservative fallback for unknown ids).
 * @param {string} model
 * @returns {number[]}
 */
function priceFor(model) {
  return PRICES[model] || UNKNOWN_PRICE;
}

/**
 * @description Cost in USD of one response's usage, priced at the more expensive of the models involved.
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
  return ((input * inP) + (cacheWrite * inP * 1.25) + (cacheRead * inP * 0.1) + (output * outP)) / 1e6;
}

class SpendTracker {
  /**
   * @param {Object} opts
   * @param {number} opts.monthlyCapUsd
   * @param {string} [opts.dir]
   */
  constructor({monthlyCapUsd, dir = STATE_DIR}) {
    this.cap = monthlyCapUsd;
    this.dir = dir;
    fs.mkdirSync(dir, {recursive: true});
  }

  file(month = etMonth()) {
    return path.join(this.dir, `anthropic-usage-${month}.json`);
  }

  /**
   * @returns {{month: string, totalUsd: number, calls: number}}
   */
  read(month = etMonth()) {
    try {
      return JSON.parse(fs.readFileSync(this.file(month), 'utf8'));
    } catch(err) {
      return {month, totalUsd: 0, calls: 0, inputTokens: 0, outputTokens: 0};
    }
  }

  /**
   * @description Whether a call with this worst-case cost fits under the cap.
   * @param {number} worstCaseUsd
   * @returns {{allowed: boolean, spentUsd: number, capUsd: number}}
   */
  canSpend(worstCaseUsd) {
    const s = this.read();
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
    const s = this.read();
    s.totalUsd = Number((s.totalUsd + cost).toFixed(6));
    s.calls += 1;
    s.inputTokens = (s.inputTokens || 0) + (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    s.outputTokens = (s.outputTokens || 0) + (usage.output_tokens || 0);
    const tmp = `${this.file()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, this.file());
    return cost;
  }
}

/**
 * @description Worst-case cost of a request before sending it.
 * @param {string} model
 * @param {number} estInputTokens
 * @param {number} maxTokens
 * @returns {number}
 */
function worstCaseCost(model, estInputTokens, maxTokens) {
  const [inP, outP] = priceFor(model);
  // Server-side fallbacks may run a second model; budget the conservative price for the whole call.
  const [uIn, uOut] = UNKNOWN_PRICE;
  return ((estInputTokens * Math.max(inP, uIn / 2)) + (maxTokens * Math.max(outP, uOut / 2))) / 1e6;
}

module.exports = {SpendTracker, costOf, worstCaseCost, priceFor};
