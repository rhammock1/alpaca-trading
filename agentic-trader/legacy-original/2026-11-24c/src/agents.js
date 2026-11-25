/*
 * Agent profiles. Two agents share one Alpaca PAPER account: `swing` (the original trader) and `day` (a sandbox).
 *
 * A profile is a frozen constant in code, like paths.js: nothing the agent process can edit redirects an agent's files
 * or changes its order prefix. Callers hold the profile object itself; isKnownAgent compares by identity, so a
 * lookalike (a copy, a proxy, a string) is never accepted. Loading this module touches no files.
 */

const fs = require('fs');
const path = require('path');
const {AGENT_DIR, AGENTS_DIR, KILL_SWITCH_PATH, LOG_DIR, STATE_DIR, REPORT_DIR} = require('./paths');
const {RISK_LIMITS_PATH, AGENT_CONFIG_PATH} = require('./paths');

const DAY_DIR = path.join(AGENTS_DIR, 'day');

/**
 * @description Kill switch files that stop an agent: the shared one, then its own.
 * @param {string} id Agent id.
 * @returns {string[]} Frozen list of paths.
 */
const killSwitchPathsFor = id => Object.freeze([KILL_SWITCH_PATH, path.join(AGENT_DIR, `KILL_SWITCH_${id}`)]);

const SWING = Object.freeze({
  id: 'swing',
  prefix: 'swg-',
  sandboxOnly: false,
  limitsPath: RISK_LIMITS_PATH,
  configPath: AGENT_CONFIG_PATH,
  stateDir: STATE_DIR,
  logDir: LOG_DIR,
  reportDir: REPORT_DIR,
  killSwitchPaths: killSwitchPathsFor('swing'),
});

const DAY = Object.freeze({
  id: 'day',
  prefix: 'day-',
  sandboxOnly: true,
  limitsPath: path.join(DAY_DIR, 'risk-limits.json'),
  configPath: path.join(DAY_DIR, 'config.json'),
  stateDir: path.join(DAY_DIR, 'state'),
  logDir: path.join(DAY_DIR, 'logs'),
  reportDir: path.join(DAY_DIR, 'reports'),
  killSwitchPaths: killSwitchPathsFor('day'),
});

const AGENTS = new Map([SWING, DAY].map(a => [a.id, a]));

/**
 * @description The profile for an agent id. Throws on anything but 'swing' or 'day'.
 * @param {string} id Agent id.
 * @returns {Object} Frozen profile {id, prefix, sandboxOnly, limitsPath, configPath, stateDir, logDir, reportDir,
 *   killSwitchPaths}
 */
function getAgent(id) {
  const agent = AGENTS.get(id);
  if(!agent) {
    throw new Error(`unknown agent ${typeof id === 'string' ? `"${id.slice(0, 20)}"` : typeof id} (use swing or day)`);
  }
  return agent;
}

/**
 * @description True only for the profile objects getAgent returns (by identity, never by content).
 * @param {*} agent Candidate profile.
 * @returns {boolean} Whether it is one of the two known profiles.
 */
const isKnownAgent = agent => agent === SWING || agent === DAY;

/**
 * @description Throws unless agent is a profile object from getAgent.
 * @param {*} agent Candidate profile.
 */
function assertKnownAgent(agent) {
  if(!isKnownAgent(agent)) {
    throw new Error('not a known agent profile (use getAgent)');
  }
}

/**
 * @description The agent that placed an order, from its client order id. Anything without an exact agent prefix is
 *   unattributed (null).
 * @param {*} clientOrderId Client order id.
 * @returns {string|null} 'swing', 'day' or null
 */
function agentOfClientOrderId(clientOrderId) {
  if(typeof clientOrderId !== 'string') {
    return null;
  }
  const agent = [...AGENTS.values()].find(a => clientOrderId.startsWith(a.prefix));
  return agent ? agent.id : null;
}

/**
 * @description Throws when a sandboxOnly agent is given limits that are, or might be, for live trading. Called wherever
 *   limits are loaded for an agent.
 * @param {Object} agent Profile from getAgent.
 * @param {Object} limits Limits (validated or not).
 */
function assertAgentMode(agent, limits) {
  assertKnownAgent(agent);
  if(!agent.sandboxOnly) {
    return;
  }
  const isPaper = !!limits && limits.mode === 'paper' && !!limits.liveTrading && limits.liveTrading.enabled === false;
  if(!isPaper) {
    throw new Error(`the ${agent.id} agent is sandbox-only: its limits must have mode "paper" and liveTrading.enabled false`);
  }
}

/**
 * @description The first kill switch file that exists. Throws when there is no path to check, so a missing argument
 *   never reads as "off".
 * @param {string|string[]} killSwitchPaths One path, or a list such as a profile's killSwitchPaths.
 * @returns {string|null} The path of a kill switch that is on, or null when all are off.
 */
function activeKillSwitch(killSwitchPaths) {
  const list = Array.isArray(killSwitchPaths) ? killSwitchPaths : [killSwitchPaths];
  if(!list.length || !list.every(p => typeof p === 'string' && p !== '')) {
    throw new Error('kill switch paths missing or invalid');
  }
  return list.find(p => fs.existsSync(p)) || null;
}

module.exports = {getAgent, isKnownAgent, assertKnownAgent, agentOfClientOrderId, assertAgentMode, activeKillSwitch};
