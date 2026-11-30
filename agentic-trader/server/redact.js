/*
 * Response redaction for the app server. Wraps the journal's redact() so every JSON body the server sends gets the
 * same scrubbing as every journal line: secret-looking keys are replaced and registered secret values (Alpaca keys,
 * the server token, FRED key, SEC contact) are cut out of any string. On top of that, the server's own: keys naming a
 * cookie, and any string shaped like a session cookie (server/web-session.js), are replaced too.
 */

const {redact, registerSecret} = require('../src/journal');
const {SECURITY_HEADERS} = require('./headers');

const COOKIE_KEY_RE = /cookie/i;
const COOKIE_VALUE_RE = /v1\.\d{1,12}\.[A-Za-z0-9_-]{43}/g;
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 14;

/**
 * @description Replaces cookie-named keys and cookie-shaped strings.
 * @param {*} value Redacted value.
 * @param {number} [depth]
 * @returns {*} copy
 */
function scrubCookies(value, depth = 0) {
  if(typeof value === 'string') {
    return value.replace(COOKIE_VALUE_RE, REDACTED);
  }
  if(depth > MAX_DEPTH || value === null || typeof value !== 'object') {
    return value;
  }
  if(Array.isArray(value)) {
    return value.map(v => scrubCookies(v, depth + 1));
  }
  const scrub = ([k, v]) => [k, COOKIE_KEY_RE.test(k) ? REDACTED : scrubCookies(v, depth + 1)];
  return Object.fromEntries(Object.entries(value).map(scrub));
}

/**
 * @description Redacts a response body.
 * @param {*} body Any JSON-serialisable value.
 * @returns {*} deep copy with secrets removed
 */
function redactBody(body) {
  return scrubCookies(redact(body));
}

/**
 * @description Serialises a body through redactBody() and writes it as JSON with no caching and the security headers.
 * @param {import('http').ServerResponse} res
 * @param {number} status HTTP status.
 * @param {*} body Response body.
 * @param {Object} [headers] Extra headers.
 */
function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(redactBody(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

module.exports = {redactBody, scrubCookies, sendJson, registerSecret};
