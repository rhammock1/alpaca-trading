/*
 * Number and text formatting for the web app. Pure, no imports (unit-tested in Node by test/web-lib.test.js).
 * Every signed figure carries its sign (+ or a real minus), so it never depends on colour alone. Unknown is a dash.
 */

export const DASH = '—';
export const MINUS = '−';

/**
 * @description Whether a value is a finite number.
 * @param {*} n Value.
 * @returns {boolean} whether it is
 */
export const isNum = n => typeof n === 'number' && Number.isFinite(n);

/**
 * @description Groups the integer part with commas.
 * @param {string} digits Unsigned number text, e.g. "2005.57".
 * @returns {string} "2,005.57"
 */
function group(digits) {
  const [int, frac] = digits.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac === undefined ? grouped : `${grouped}.${frac}`;
}

/**
 * @description The sign of a rounded figure: '+', the minus or '' for zero.
 * @param {string} rounded Absolute value as text.
 * @param {number} n The value.
 * @param {boolean} plus Whether to write '+' on a positive.
 * @returns {string} sign
 */
function signOf(rounded, n, plus) {
  if(Number(rounded) === 0) {
    return '';
  }
  if(n < 0) {
    return MINUS;
  }
  return plus ? '+' : '';
}

/**
 * @description Dollars: "$2,005.57", "−$0.05", with sign "+$2.52". Null or not a number is a dash.
 * @param {*} n Dollars.
 * @param { {sign?: boolean, whole?: boolean} } [opts] sign: write "+" on a gain; whole: no cents.
 * @returns {string} text
 */
export function money(n, {sign = false, whole = false} = {}) {
  if(!isNum(n)) {
    return DASH;
  }
  const abs = Math.abs(n).toFixed(whole ? 0 : 2);
  return `${signOf(abs, n, sign)}$${group(abs)}`;
}

/**
 * @description Percent with two decimals, signed by default: "+0.12%", "−2.36%", "0.00%".
 * @param {*} n Percent units (0.64 means 0.64%).
 * @param { {sign?: boolean} } [opts]
 * @returns {string} text
 */
export function pct(n, {sign = true} = {}) {
  if(!isNum(n)) {
    return DASH;
  }
  const abs = Math.abs(n).toFixed(2);
  return `${signOf(abs, n, sign)}${abs}%`;
}

/**
 * @description Shares: at least two decimals for fractions, up to four ("0.90", "0.9458", "0.004"); whole numbers plain.
 * @param {*} n Shares.
 * @returns {string} text
 */
export function qty(n) {
  if(!isNum(n)) {
    return DASH;
  }
  if(Number.isInteger(n)) {
    return String(n);
  }
  let text = n.toFixed(4).replace(/0+$/, '');
  if(text.split('.')[1].length < 2) {
    text = n.toFixed(2);
  }
  return text;
}

/**
 * @description Which way a figure goes, by its rounded cents: up, down, flat, or none when unknown.
 * @param {*} n Value.
 * @returns {'up'|'down'|'flat'|'none'} trend
 */
export function trend(n) {
  if(!isNum(n)) {
    return 'none';
  }
  if(Math.abs(n) < 0.005) {
    return 'flat';
  }
  return n > 0 ? 'up' : 'down';
}

/**
 * @description How long something was held: "29 m", "1 h 29 m", "4 d 23 h".
 * @param {*} minutes Minutes.
 * @returns {string} text
 */
export function heldFor(minutes) {
  if(!isNum(minutes)) {
    return DASH;
  }
  const m = Math.round(minutes);
  if(m < 60) {
    return `${m} m`;
  }
  if(m < 24 * 60) {
    const h = Math.floor(m / 60);
    return m % 60 ? `${h} h ${m % 60} m` : `${h} h`;
  }
  const d = Math.floor(m / (24 * 60));
  const h = Math.floor((m % (24 * 60)) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/**
 * @description "1 alert", "3 buys".
 * @param {number} n Count.
 * @param {string} one Singular.
 * @param {string} [many] Plural (one + "s" when not given).
 * @returns {string} text
 */
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * @description Claude's confidence, "conf 0.65", or null when unknown.
 * @param {*} c Confidence 0-1.
 * @returns {string|null} text
 */
export const conf = c => (isNum(c) ? `conf ${String(Math.round(c * 100) / 100)}` : null);

/**
 * @description A figure, or a dash with the reason it is unknown.
 * @param {*} value Value.
 * @param {Function} fmt Formatter.
 * @param {string|null} reason Why it would be unknown.
 * @returns { {text: string, reason: string|null} } text and reason (null when known)
 */
export function known(value, fmt, reason) {
  if(isNum(value)) {
    return {text: fmt(value), reason: null};
  }
  return {text: DASH, reason: reason || 'unknown'};
}

/**
 * @description An alert title without its agent prefix, capitalised: "Day trader: exits failing" -> "Exits failing".
 * @param {string} title Title.
 * @returns {string} text
 */
export function withoutAgent(title) {
  const m = /^(?:Day|Swing) trader: (.+)$/.exec(String(title));
  if(!m) {
    return String(title);
  }
  return m[1].charAt(0).toUpperCase() + m[1].slice(1);
}

/**
 * @description An http(s) URL, or null for anything else (javascript:, data:, ...).
 * @param {*} url URL.
 * @returns {string|null} url
 */
export function safeUrl(url) {
  if(typeof url !== 'string') {
    return null;
  }
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? url : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description The host of an http(s) URL without "www.", or null.
 * @param {*} url URL.
 * @returns {string|null} host
 */
export function hostOf(url) {
  const safe = safeUrl(url);
  return safe ? new URL(safe).hostname.replace(/^www\./, '') : null;
}

const SOURCE_CHIPS = Object.freeze({sec: 'SEC', news: 'News', fred: 'FRED', web: 'Web'});

/**
 * @description The chip of a source type.
 * @param {string} type sec, news, fred, web or other.
 * @returns {string} chip text
 */
export const sourceChip = type => SOURCE_CHIPS[type] || 'Source';

/**
 * @description The distinct symbols of several lists, sorted: the one quote set every screen asks for, so all of them
 * share the server's cached copy.
 * @param {...Array<string>} lists Symbol lists.
 * @returns {string[]} symbols
 */
export const symbolSet = (...lists) => [...new Set(lists.flat().filter(s => typeof s === 'string' && s))].sort();
