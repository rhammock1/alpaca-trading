/*
 * Credential loading. Nothing here prints, logs or exports a secret.
 *
 * - Alpaca PAPER keys: APCA_API_KEY_ID / APCA_API_SECRET_KEY from the process env or the project .env
 *   (parsed into a private object; process.env is NOT modified).
 * - Anthropic key: read at runtime from the macOS Keychain (service "anthropic-api-key"). It is never
 *   placed in process.env and no shell rc file is touched. Missing key => caller degrades to dry-run.
 */

const fs = require('fs');
const {execFileSync} = require('child_process');
const dotenv = require('dotenv');
const {DOTENV_PATH} = require('./paths');
const {registerSecret} = require('./journal');

const KEYCHAIN_SERVICE = 'anthropic-api-key';

/**
 * @description Loads Alpaca paper credentials. Returns null if missing.
 * @returns {{keyId: string, secretKey: string}|null}
 */
function loadAlpacaPaperCredentials() {
  let fileVars = {};
  if(fs.existsSync(DOTENV_PATH)) {
    fileVars = dotenv.parse(fs.readFileSync(DOTENV_PATH));
  }
  const keyId = process.env.APCA_API_KEY_ID || fileVars.APCA_API_KEY_ID;
  const secretKey = process.env.APCA_API_SECRET_KEY || fileVars.APCA_API_SECRET_KEY;
  if(!keyId || !secretKey) {
    return null;
  }
  registerSecret(keyId);
  registerSecret(secretKey);
  return {keyId, secretKey};
}

/**
 * @description Loads data-source settings (SEC EDGAR User-Agent, FRED key). process.env wins over the project .env;
 *   nothing is written to process.env. The FRED key and the SEC User-Agent (it carries a name and e-mail address) are
 *   registered for redaction.
 * @param {Object} [opts] Injection points for tests.
 * @param {string} [opts.dotenvPath] .env location.
 * @param {Object} [opts.env] Environment to consult first.
 * @returns {{secUserAgent: string|null, fredApiKey: string|null}}
 */
function loadDataSourceConfig({dotenvPath = DOTENV_PATH, env = process.env} = {}) {
  let fileVars = {};
  if(fs.existsSync(dotenvPath)) {
    fileVars = dotenv.parse(fs.readFileSync(dotenvPath));
  }
  const secUserAgent = env.SEC_USER_AGENT || fileVars.SEC_USER_AGENT || null;
  const fredApiKey = env.FRED_API_KEY || fileVars.FRED_API_KEY || null;
  if(fredApiKey) {
    registerSecret(fredApiKey);
  }
  if(secUserAgent) {
    registerSecret(secUserAgent);
  }
  return {secUserAgent, fredApiKey};
}

/**
 * @description Reads the Anthropic API key from the login Keychain. Returns null if absent.
 * @returns {string|null}
 */
function loadAnthropicKeyFromKeychain() {
  if(process.platform !== 'darwin') {
    return null;
  }
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).toString().trim();
    if(!out) {
      return null;
    }
    registerSecret(out);
    return out;
  } catch(err) {
    return null;
  }
}

module.exports = {loadAlpacaPaperCredentials, loadDataSourceConfig, loadAnthropicKeyFromKeychain, KEYCHAIN_SERVICE};
