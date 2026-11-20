/*
 * GET /v1/plan: the latest plan's market view, its live actions, the actions the code rejected in that review (from
 * the review's journal events), research_next and the review's id, date and cost. See server/API.md.
 */

const {etDate} = require('../../src/time');
const {numOrNull, addDays, journalDay, readPlan} = require('../state-read');
const {readCikMap, headlinesFor, entryView, PLAN_REJECTION_WINDOW_DAYS} = require('../state-read');

const MAX_REASONS = 20;
const MAX_REASON_LENGTH = 500;
const MESSAGES = Object.freeze({
  none: 'No plan yet; the weekly review has not saved one',
  unreadable: 'plan.json could not be read',
});

/**
 * @description A rejected action as the app shows it. The action came from the model, so every field is checked.
 * @param {Object} r plan_rejected record
 * @returns {Object}
 */
function rejectedView(r) {
  const a = r.action && typeof r.action === 'object' && !Array.isArray(r.action) ? r.action : {};
  const short = v => (typeof v === 'string' && v.length <= 12 ? v : null);
  return {
    symbol: short(a.symbol),
    action: short(a.action),
    confidence: numOrNull(a.confidence),
    targetUsd: numOrNull(a.target_usd),
    reasons: (Array.isArray(r.reasons) ? r.reasons : []).filter(x => typeof x === 'string').slice(0, MAX_REASONS)
      .map(x => x.slice(0, MAX_REASON_LENGTH)),
  };
}

/**
 * @description The review's own journal records (cycleId = reviewId) from the day it was created and the next.
 * @param {Object} cache
 * @param {string} logDir
 * @param {Object} plan
 * @returns {Object[]}
 */
function reviewRecords(cache, logDir, plan) {
  const created = new Date(plan.createdAt);
  if(Number.isNaN(created.getTime())) {
    return [];
  }
  const first = etDate(created);
  const days = Array.from({length: PLAN_REJECTION_WINDOW_DAYS}, (_, i) => addDays(first, i));
  return days.flatMap(d => journalDay(cache, logDir, d)).filter(r => r.cycleId === plan.reviewId);
}

/**
 * @description Handler.
 * @param {Object} ctx Request context.
 * @param {Object} deps {cache, journals, upstream}
 * @returns {Promise<{status: number, body: Object}>}
 */
async function planView(ctx, {cache, journals, upstream}) {
  const {stateDir, logDir, alpaca} = ctx;
  const now = ctx.now();
  const {state, plan} = readPlan(cache, stateDir);
  if(!plan) {
    return {
      status: 200,
      body: {
        asOf: now.toISOString(),
        state,
        message: MESSAGES[state],
        review: null,
        marketView: null,
        notes: null,
        researchNext: [],
        actions: [],
        rejected: [],
      },
    };
  }
  const up = upstream.session(ctx.now);
  const live = plan.entries.filter(e => e.status === 'active' || e.status === 'filled');
  const headlines = await Promise.all(live.map(e => headlinesFor(up, alpaca, e)));
  const cikMap = readCikMap(cache, stateDir);
  const records = reviewRecords(journals, logDir, plan);
  const end = records.filter(r => r.event === 'review_end').pop();
  const decision = records.filter(r => r.event === 'llm_decision').pop();
  let costUsd = end ? numOrNull(end.costUsd) : null;
  if(costUsd === null && decision && decision.meta) {
    costUsd = numOrNull(decision.meta.costUsd);
  }
  const created = new Date(plan.createdAt);
  return {
    status: 200,
    body: {
      asOf: now.toISOString(),
      state,
      message: null,
      review: {
        id: plan.reviewId,
        createdAt: plan.createdAt,
        date: Number.isNaN(created.getTime()) ? null : etDate(created),
        costUsd,
      },
      marketView: plan.marketView,
      notes: plan.notes,
      researchNext: plan.researchNext,
      actions: live.map((e, i) => entryView(e, {cikMap, headlines: headlines[i]})),
      rejected: records.filter(r => r.event === 'plan_rejected' && r.origin !== 'checkin').map(rejectedView),
    },
  };
}

module.exports = {planView, rejectedView};
