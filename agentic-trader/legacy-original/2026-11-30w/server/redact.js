/*
 * Response redaction for the app server. Wraps the journal's redact() so every JSON body the server sends gets the
 * same scrubbing as every journal line: secret-looking keys are replaced and registered secret values (Alpaca keys,
 * the server token, FRED key, SEC contact) are cut out of any string.
 */

const {redact, registerSecret} = require('../src/journal');

/**
 * @description Redacts a response body.
 * @param {*} body Any JSON-serialisable value.
 * @returns {*} deep copy with secrets removed
 */
function redactBody(body) {
  return redact(body);
}

/**
 * @description Serialises a body through redactBody() and writes it as JSON with no caching.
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
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

module.exports = {redactBody, sendJson, registerSecret};
