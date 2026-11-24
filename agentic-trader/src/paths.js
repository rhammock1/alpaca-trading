/*
 * Fixed filesystem locations. These are deliberately constants in code (not settings in any
 * writable config file) so nothing the agent process can edit can redirect them.
 */

const path = require('path');

const AGENT_DIR = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(AGENT_DIR, '..');

module.exports = Object.freeze({
  AGENT_DIR,
  PROJECT_ROOT,
  AGENTS_DIR: path.join(AGENT_DIR, 'agents'),
  RISK_LIMITS_PATH: path.join(AGENT_DIR, 'risk-limits.json'),
  SOURCES_PATH: path.join(AGENT_DIR, 'sources.json'),
  AGENT_CONFIG_PATH: path.join(AGENT_DIR, 'config.json'),
  KILL_SWITCH_PATH: path.join(AGENT_DIR, 'KILL_SWITCH'),
  LOG_DIR: path.join(AGENT_DIR, 'logs'),
  STATE_DIR: path.join(AGENT_DIR, 'state'),
  // One lock for the whole Alpaca account, so every agent uses swing's (src/account-lock.js).
  ACCOUNT_LOCK_PATH: path.join(AGENT_DIR, 'state', 'cycle.lock'),
  REPORT_DIR: path.join(AGENT_DIR, 'reports'),
  DOTENV_PATH: path.join(PROJECT_ROOT, '.env'),
});
