/*
 * What the history leaves out of every string, on top of the journal's redaction. The files it reads were redacted when they were
 * written, and the history itself knows no key (it reads neither .env nor the Keychain), so this goes by what keys look like.
 */

const {redact} = require('../src/journal');

const GONE = '[REDACTED]';
// Fields whose value is left out whatever it looks like. (journal.js has its own list, which comes first.)
const SECRET_FIELD_RE = /(user[-_ ]?agent|passwd|passphrase|bearer|cookie|private[-_ ]?key|access[-_ ]?key|^apca)/i;
const NAMES = [
  'api[\\s_-]?key', 'secret(?:[\\s_-]?(?:access[\\s_-]?)?key)?', '(?:access|auth|refresh)[\\s_-]?token', 'token', 'authorization',
  'password', 'passwd', 'passphrase', 'key[\\s_-]?id', 'credentials?', 'private[\\s_-]?key', 'access[\\s_-]?key', 'apca-[a-z-]{1,40}',
].join('|');
// Where a value begins: not inside of a word, but after what stands for a character in JSON that is in JSON, or in a URL.
const START = '(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt])|(?<=\\\\u[0-9A-Fa-f]{4})|(?<=%[0-9A-Fa-f]{2}))';
const BETWEEN = '(?:\\\\[nrt]|\\\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|[^A-Za-z0-9]){1,10}';
const QUOTE = '(?:%2[27]|\\\\{0,4}["\'])?';
const IS = `${QUOTE}\\s{0,5}(?:[:=]|%3[AD])\\s{0,5}${QUOTE}`;
const KEY_ID = `${START}[APC]K[A-Z0-9]{14,30}(?![A-Za-z0-9])`;

/**
 * @description A pattern, everywhere in a string.
 * @param {string} source Source.
 * @param {string} [flags] Other flags.
 * @returns {RegExp} pattern
 */
const all = (source, flags = '') => new RegExp(source, `g${flags}`);

/*
 * In this order: [pattern, replacement]. Every repetition that could start anywhere is bounded.
 */
const PATTERNS = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, GONE],
  [/sk-ant-[A-Za-z0-9_-]*/g, GONE],
  [all(`${START}sk-[A-Za-z0-9_-]{16,}`), GONE],
  // Alpaca key ids, and a secret that stands right beside one, or after a name that does.
  [all(`${KEY_ID}${BETWEEN}(?:[A-Za-z_-]{1,20}${BETWEEN})?[A-Za-z0-9+/=_-]{32,}`), GONE],
  [all(KEY_ID), GONE],
  [all(`${START}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]*)?`), GONE],
  // After "Authorization" whatever it is; elsewhere only what is no word ("Basic Materials").
  [all(`(authorization${IS}(?:bearer|basic)\\s{1,5})[^\\s"']+`, 'i'), `$1${GONE}`],
  [all(
    `${START}(bearer|basic)(?:\\s{1,5}|%20)(?:(?=[A-Za-z+/_.~:-]{0,80}[\\d=])[A-Za-z0-9+/_.~=:-]{8,}|[A-Za-z0-9+/_.~=:-]{24,})`,
    'i',
  ), `$1 ${GONE}`],
  // name: value, name=value, "name":"value"; short ones after the names that are only ever a secret's
  [all(`((?:password|passwd|api[\\s_-]?key|secret)${IS})(?!%2[27])[^\\s"'&\\\\]{6,}`, 'i'), `$1${GONE}`],
  [all(`((?:${NAMES})${IS})[A-Za-z0-9+/_.~=%-]{16,}`, 'i'), `$1${GONE}`],
  // a bare "key", and name value: only what is long and no word
  [all(`((?<![A-Za-z])key${IS})(?=[A-Za-z+/_=]{0,80}\\d)[A-Za-z0-9+/_=]{20,}`, 'i'), `$1${GONE}`],
  [all(`((?:${NAMES})\\s{1,5}(?:(?:is|was)\\s{1,5})?["']?)(?=[A-Za-z+/_=]{0,80}\\d)[A-Za-z0-9+/_=]{20,}`, 'i'), `$1${GONE}`],
  [/(user[-_ ]?agent\\?["']?\s{0,5}[:=]\s{0,5}\\?["']?)[^"'\n]{1,200}/gi, `$1${GONE}`],
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g, GONE],
];

// An amount that follows one of these words within the same clause: the account's, as far as a text tells.
const AMOUNT_OF = '(?:settled[\\s_-]?cash(?:[\\s_-]?usd)?|buying[\\s_-]?power|cash|(?<!us_)(?<!non-)equity|high-water(?:[\\s-]mark)?'
  + '|short[\\s_]market[\\s_]value)(?![a-z])';
const AMOUNT_RE = all(`(${AMOUNT_OF}[^\\d.,;}\\n]{0,40})\\d[\\d,]*(?:\\.\\d+)?(?:e[+-]?\\d+)?`, 'i');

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
 * @description A string without secrets and without the amounts of cash, buying power and equity in it. Not for ids and symbols:
 *   CASH is a symbol, too.
 * @param {string} s String.
 * @returns {string} string that can be stored
 */
const mask = s => hide(s).replace(AMOUNT_RE, '$1[AMOUNT]');

/**
 * @description A copy of a JSON value of which every string and key was masked, and the values of fields named like secrets left out.
 * @param {*} value Value (redacted as the journal does, see rows.js clean).
 * @returns {*} copy
 */
function maskAll(value) {
  if(typeof value === 'string') {
    return mask(value);
  }
  if(Array.isArray(value)) {
    return value.map(maskAll);
  }
  if(!value || typeof value !== 'object') {
    return value;
  }
  const of = (k, v) => (SECRET_FIELD_RE.test(k) ? GONE : maskAll(v));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), of(k, v)]));
}

/**
 * @description Text without secrets, then cut: a secret at the cut leaves no part of it.
 * @param {*} v Value.
 * @param {number} max Longest.
 * @returns {string} text
 */
const hideClip = (v, max) => hide(String(v)).slice(0, max).toWellFormed();

/**
 * @description Text without secrets and amounts, then cut.
 * @param {*} v Value.
 * @param {number} max Longest.
 * @returns {string} text
 */
const maskClip = (v, max) => mask(String(v)).slice(0, max).toWellFormed();

module.exports = {hide, hideClip, mask, maskAll, maskClip, storable};
