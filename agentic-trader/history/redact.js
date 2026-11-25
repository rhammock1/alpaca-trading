/*
 * What the history leaves out of every string, on top of the journal's redaction. The files it reads were redacted when they were
 * written, and the history itself knows no key (it reads neither .env nor the Keychain), so this goes by what keys look like.
 */

const {redact} = require('../src/journal');

const GONE = '[REDACTED]';
// Fields whose value is left out whatever it looks like. (journal.js has its own list, which comes first.)
const SECRET_FIELD_RE = /(user[-_ ]?agent|passwd|passphrase|bearer|cookie|private[-_ ]?key|access[-_ ]?key|^apca)/i;
const NAMES = 'api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|(?:access|auth|refresh)[_-]?token|token|authorization|password'
  + '|passwd|passphrase|key[_-]?id|credentials?|private[_-]?key|access[_-]?key|apca-[a-z-]+';
/*
 * In this order: [pattern, replacement]. Every repetition that could start anywhere is bounded.
 */
const PATTERNS = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, GONE],
  [/(?<![A-Za-z0-9])sk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, GONE],
  [/(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]*/g, GONE],
  // Alpaca key ids, and a secret that stands right beside one.
  [/(?<![A-Za-z0-9])[APC]K[A-Z0-9]{14,30}(?![A-Za-z0-9])[^A-Za-z0-9]{1,10}[A-Za-z0-9+/=]{32,}/g, GONE],
  [/(?<![A-Za-z0-9])[APC]K[A-Z0-9]{14,30}(?![A-Za-z0-9])/g, GONE],
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, GONE],
  // After "Authorization" whatever it is; elsewhere only what is no word ("Basic Materials").
  [/(authorization\\?["']?\s{0,5}[:=]\s{0,5}\\?["']?(?:bearer|basic)\s{1,5})[^\s"']+/gi, `$1${GONE}`],
  [/\b(bearer|basic)\s{1,5}(?:(?=[A-Za-z+/_.~:-]{0,80}[\d=])[A-Za-z0-9+/_.~=:-]{8,}|[A-Za-z0-9+/_.~=:-]{24,})/gi, `$1 ${GONE}`],
  // name: value, name=value, "name":"value"
  [new RegExp(`(${NAMES})(\\\\?["']?\\s{0,5}(?:[:=]|%3D)\\s{0,5}\\\\?["']?)[A-Za-z0-9+/_.~=%-]{16,}`, 'gi'), `$1$2${GONE}`],
  // name value: only what is long and no word
  [new RegExp(`(${NAMES})(\\s{1,5}(?:(?:is|was)\\s{1,5})?["']?)(?=[A-Za-z+/_=]{0,80}\\d)[A-Za-z0-9+/_=]{20,}`, 'gi'), `$1$2${GONE}`],
  [/(user[-_ ]?agent\\?["']?\s{0,5}[:=]\s{0,5}\\?["']?)[^"'\n]{1,200}/gi, `$1${GONE}`],
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g, GONE],
];

/**
 * @description A string that Postgres takes: no NUL, no half of a character. Before anything is looked for: what is left out must
 *   not hide a secret that shows once it is gone.
 * @param {string} s String.
 * @returns {string} string
 */
const storable = s => s.toWellFormed().replaceAll('\u0000', '');

/**
 * @description A string without what is, or looks like, a secret.
 * @param {string} s String.
 * @returns {string} string that can be stored
 */
const hide = s => PATTERNS.reduce((out, [pattern, by]) => out.replace(pattern, by), redact(storable(s)));

/**
 * @description A copy of a JSON value of which every string and key was hidden, and the values of fields named like secrets left out.
 * @param {*} value Value (redacted as the journal does, see rows.js clean).
 * @returns {*} copy
 */
function hideAll(value) {
  if(typeof value === 'string') {
    return hide(value);
  }
  if(Array.isArray(value)) {
    return value.map(hideAll);
  }
  if(!value || typeof value !== 'object') {
    return value;
  }
  const of = (k, v) => (SECRET_FIELD_RE.test(k) ? GONE : hideAll(v));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [hide(k), of(k, v)]));
}

/**
 * @description Text without secrets, then cut: a secret at the cut leaves no part of it.
 * @param {*} v Value.
 * @param {number} max Longest.
 * @returns {string} text
 */
const hideClip = (v, max) => hide(String(v)).slice(0, max).toWellFormed();

module.exports = {hide, hideAll, hideClip, storable};
