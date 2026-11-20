/*
 * Loads and validates sources.json (approved domains Claude may cite). Same read-only-file
 * protections as limits.js: accidental-write protection only, not a security boundary.
 */

const fs = require('fs');
const crypto = require('crypto');
const {SOURCES_PATH} = require('./paths');

const ALLOWED_KEYS = Object.freeze(['_comment', 'version', 'domains']);
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_DOMAINS = 64;

class SourcesError extends Error {}

/**
 * @description Reads sources.json, verifies it is not writable, validates it.
 * @param {Object} [opts]
 * @param {string} [opts.filePath] - only overridable for tests
 * @returns {{domains: string[], sha256: string}}
 */
function loadSources({filePath = SOURCES_PATH} = {}) {
  if(!fs.existsSync(filePath)) {
    throw new SourcesError(`sources file not found at ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  // eslint-disable-next-line no-bitwise
  if(stat.mode & 0o222) {
    // eslint-disable-next-line no-bitwise
    throw new SourcesError(`${filePath} is writable (mode ${(stat.mode & 0o777).toString(8)}). Run: chmod 444 "${filePath}"`);
  }
  let writable = true;
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch(err) {
    writable = false;
  }
  if(writable) {
    throw new SourcesError(`${filePath} is writable by this process; refusing to use it`);
  }
  const text = fs.readFileSync(filePath, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch(err) {
    throw new SourcesError(`sources file is not valid JSON: ${err.message}`);
  }
  if(!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SourcesError('sources must be a JSON object');
  }
  const errors = [];
  Object.keys(raw).filter(k => !ALLOWED_KEYS.includes(k)).forEach(k => errors.push(`unknown key "${k}"`));
  if(raw.version !== 1) {
    errors.push('version must be 1');
  }
  if(Array.isArray(raw.domains)) {
    if(raw.domains.length > MAX_DOMAINS) {
      errors.push(`at most ${MAX_DOMAINS} domains allowed`);
    }
    raw.domains.forEach((d) => {
      if(typeof d !== 'string' || !DOMAIN_RE.test(d)) {
        errors.push(`domain ${JSON.stringify(d)} is not a lowercase hostname`);
      }
    });
  } else {
    errors.push('"domains" must be an array');
  }
  if(errors.length) {
    throw new SourcesError(`invalid sources: ${errors.join('; ')}`);
  }
  return {
    domains: Object.freeze([...new Set(raw.domains)]),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
  };
}

module.exports = {loadSources, SourcesError};
