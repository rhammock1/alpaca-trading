/*
 * Operator commands that change risk state: `limits use <preset>` (swing only) and `resume`; and `limits show`, which only reads.
 * They are meant to be run by a human at a terminal; none is reachable from the trading cycle.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const {AGENT_DIR, STATE_DIR} = require('./paths');
const {getAgent, assertKnownAgent} = require('./agents');
const {loadLimits, validateLimits, LimitsError} = require('./limits');

const PRESETS_DIR = path.join(AGENT_DIR, 'limit-presets');
const PRESET_NAME_RE = /^[a-z]+$/;

/**
 * @description Atomically writes a file (temp file in the same directory, then rename).
 * @param {string} filePath
 * @param {string} text
 * @param {number} [mode]
 */
function writeFileAtomic(filePath, text, mode = 0o644) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, {mode});
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
  } catch(err) {
    fs.rmSync(tmp, {force: true});
    throw err;
  }
}

/**
 * @description Builds a key-by-key diff between two limits objects.
 * @param {Object} oldObj
 * @param {Object} newObj
 * @returns {string}
 */
function diffLimits(oldObj, newObj) {
  const lines = [];
  const keys = [...new Set([...Object.keys(oldObj), ...Object.keys(newObj)])].filter(k => k !== '_comment');
  for(const k of keys) {
    const a = JSON.stringify(oldObj[k]);
    const b = JSON.stringify(newObj[k]);
    if(a !== b) {
      lines.push(`  ${k}: ${a === undefined ? '(absent)' : a} -> ${b === undefined ? '(absent)' : b}`);
    }
  }
  return lines.length ? lines.join('\n') : '  (no differences)';
}

/**
 * @description Replaces swing's risk-limits.json with a named preset after an interactive typed confirmation. The presets are
 *   swing's: any other agent is refused.
 * @param {Object} opts
 * @param {string} opts.presetName - conservative | standard | aggressive (any file in presetsDir)
 * @param {boolean} opts.isTTY - refused unless true
 * @param {function(string): Promise<string>} opts.confirm - receives the diff text, returns what the user typed
 * @param {Object} [opts.agent] Profile from getAgent. Default swing.
 * @param {string} [opts.limitsPath]
 * @param {string} [opts.presetsDir]
 * @returns {Promise<{changed: boolean, sha256: string, previousSha256: string|null}>}
 */
async function applyPreset({
  presetName,
  isTTY,
  confirm,
  agent = getAgent('swing'),
  limitsPath = agent.limitsPath,
  presetsDir = PRESETS_DIR,
}) {
  assertKnownAgent(agent);
  if(agent !== getAgent('swing')) {
    throw new LimitsError(`the ${agent.id} agent has no presets (those are swing's): its limits are ${limitsPath}, which only the owner `
      + `edits. To see them: limits show --agent ${agent.id}`);
  }
  if(!isTTY) {
    throw new LimitsError('limits use requires an interactive terminal (no TTY detected)');
  }
  if(typeof presetName !== 'string' || !PRESET_NAME_RE.test(presetName)) {
    throw new LimitsError(`invalid preset name ${JSON.stringify(presetName)}`);
  }
  const presetPath = path.join(presetsDir, `${presetName}.json`);
  if(!fs.existsSync(presetPath)) {
    const available = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
    throw new LimitsError(`unknown preset "${presetName}" (available: ${available.join(', ')})`);
  }
  const presetText = fs.readFileSync(presetPath, 'utf8');
  const preset = JSON.parse(presetText);
  validateLimits(preset, {agent});

  let oldText = null;
  let oldObj = {};
  if(fs.existsSync(limitsPath)) {
    oldText = fs.readFileSync(limitsPath, 'utf8');
    try {
      oldObj = JSON.parse(oldText);
    } catch(err) {
      oldObj = {};
    }
  }
  const sha = text => crypto.createHash('sha256').update(text).digest('hex');
  const newSha = sha(presetText);
  const oldSha = oldText === null ? null : sha(oldText);

  const answer = await confirm(`Changes to ${limitsPath} for preset "${presetName}":\n${diffLimits(oldObj, JSON.parse(presetText))}`);
  if(String(answer).trim() !== presetName) {
    throw new LimitsError(`confirmation failed: type the preset name "${presetName}" exactly to apply it`);
  }
  if(oldSha === newSha) {
    return {changed: false, sha256: newSha, previousSha256: oldSha};
  }
  writeFileAtomic(limitsPath, presetText, 0o444);
  return {changed: true, sha256: newSha, previousSha256: oldSha};
}

/**
 * @description An agent's limits as a run would load them. Reads only; throws when they would be refused.
 * @param {Object} agent Profile from getAgent.
 * @returns {{agent: string, path: string, sha256: string, limits: Object}} limits
 */
function showLimits(agent) {
  const {limits, sha256, path: from} = loadLimits({agent});
  return {agent: agent.id, path: from, sha256, limits};
}

/**
 * @description Clears the drawdown buy halt and resets the equity high-water mark (re-seeded from current equity).
 * @param {Object} [opts]
 * @param {string} [opts.stateDir]
 * @returns {{cleared: boolean}} cleared is true if a halt file was present
 */
function resumeBuying({stateDir = STATE_DIR} = {}) {
  fs.mkdirSync(stateDir, {recursive: true});
  const haltPath = path.join(stateDir, 'drawdown-halt.json');
  const cleared = fs.existsSync(haltPath);
  writeFileAtomic(path.join(stateDir, 'equity-hwm.json'), `${JSON.stringify({hwm: null})}\n`);
  fs.rmSync(haltPath, {force: true});
  return {cleared};
}

/**
 * @description Prompts on stdin/stdout and resolves with the typed line.
 * @param {string} diffText
 * @returns {Promise<string>}
 */
function readlineConfirm(diffText) {
  const rl = readline.createInterface({input: process.stdin, output: process.stdout});
  return new Promise((resolve) => {
    rl.question(`${diffText}\n\nType the preset name to apply: `, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

module.exports = {applyPreset, showLimits, resumeBuying, readlineConfirm, diffLimits, PRESETS_DIR};
