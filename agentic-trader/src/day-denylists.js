/*
 * What the day agent never buys: what its own limits exclude and what swing's do (symbolDenylist, nameDenylist), so that a change
 * the owner made to only one of the files holds for both. A difference is journaled and alerted once a day. While swing's file
 * cannot be read (missing, writable, not valid) the day agent buys nothing. Exits know no denylist.
 */

const {getAgent} = require('./agents');
const {readJournal, redactClip} = require('./journal');
const {loadLimits, withDenylists} = require('./limits');
const {alertDaily} = require('./notify');
const {etDate} = require('./time');

const UNREAD = 'swing\'s denylists could not be read';
const MAX_LISTED = 300;

/**
 * @description Journals something once a day.
 * @param {Object} run Run state {journal, logDir}.
 * @param {string} event Event.
 * @param {string} detail What tells it from others of the day.
 */
function noteDaily({journal, logDir}, event, detail) {
  if(!readJournal(etDate(), logDir).some(r => r.event === event && r.detail === detail)) {
    journal.write(event, {detail});
  }
}

/**
 * @description What is in one list only.
 * @param {string[]} list List.
 * @param {string[]} other Other list.
 * @returns {string[]} entries
 */
function onlyIn(list, other) {
  const known = new Set(other.map(x => x.toLowerCase()));
  return list.filter(x => !known.has(x.toLowerCase()));
}

/**
 * @description Swing's denylists. (The name is what the isolation test knows as a caller that may ask for swing's profile.)
 * @param {Object} deps {swingLimitsPath: tests only}.
 * @returns {{symbolDenylist: string[], nameDenylist: string[]}} lists. Throws when swing's limits cannot be loaded.
 */
function swingDenylists({swingLimitsPath}) {
  const swing = getAgent('swing');
  const {limits} = loadLimits({agent: swing, filePath: swingLimitsPath || swing.limitsPath});
  return limits;
}

/**
 * @description The day agent's limits with swing's denylists added (see the top of this file).
 * @param {Object} run Run state {agent, deps, journal, stateDir, logDir, isDry, notify, buyHalts (added to)}.
 * @param {Object} limits The day agent's, as loaded.
 * @returns {Object} limits
 */
function withSwingDenylists(run, limits) {
  const {agent, deps, buyHalts} = run;
  if(deps.limits && deps.swingLimitsPath === undefined) {
    return limits; // a test's limits are all there is
  }
  let swing;
  try {
    swing = swingDenylists(deps);
  } catch(err) {
    const why = redactClip(err.message, 150);
    buyHalts.push(UNREAD);
    noteDaily(run, 'denylists_unread', why);
    alertDaily(run, 'denylists_unread', `Trader: swing's risk-limits.json could not be read (${why}), so neither could its denylists. `
      + 'No buys; sells go on.');
    return limits;
  }
  const of = (a, b) => ['symbolDenylist', 'nameDenylist'].flatMap(key => onlyIn(a[key], b[key])).join(', ');
  const [swings, days] = [of(swing, limits), of(limits, swing)];
  const parts = [...swings ? [`only in swing's: ${swings}`] : [], ...days ? [`only in the day trader's: ${days}`] : []];
  if(parts.length) {
    const detail = redactClip(parts.join('; '), MAX_LISTED);
    noteDaily(run, 'denylists_differ', detail);
    alertDaily(run, 'denylists_differ', `Trader: the denylists differ (${detail}). The day trader buys nothing that either excludes. Make `
      + 'both risk-limits.json the same.');
  }
  return withDenylists(agent, limits, swing);
}

module.exports = {withSwingDenylists};
