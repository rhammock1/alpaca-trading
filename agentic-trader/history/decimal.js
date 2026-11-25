/*
 * Exact decimals, as text ("-0.123456789") outside and as BigInt inside: what Postgres numeric columns take and give.
 * No amount of the trade history goes through floating point.
 */

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * @description Parses a plain decimal. Throws on anything else.
 * @param {string} text Decimal.
 * @returns {{n: bigint, scale: number}} value x 10^scale
 */
function parse(text) {
  if(typeof text !== 'string' || !DECIMAL_RE.test(text)) {
    throw new Error('not a plain decimal');
  }
  const [whole, fraction = ''] = text.split('.');
  return {n: BigInt(whole + fraction), scale: fraction.length};
}

/**
 * @description A value at another scale. Digits are only ever added.
 * @param {{n: bigint, scale: number}} d Decimal.
 * @param {number} scale At least its own.
 * @returns {bigint} value x 10^scale
 */
const at = ({n, scale}, to) => n * (10n ** BigInt(to - scale));

/**
 * @description Formats a decimal, without trailing zeros.
 * @param {{n: bigint, scale: number}} d Decimal.
 * @returns {string} text
 */
function format({n, scale}) {
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, '0');
  const cut = digits.length - scale;
  const fraction = digits.slice(cut).replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${digits.slice(0, cut)}${fraction ? `.${fraction}` : ''}`;
}

/**
 * @description Sum.
 * @param {string[]} list Decimals.
 * @returns {string} sum; "0" of none
 */
function sum(list) {
  const total = list.map(parse).reduce((a, b) => {
    const scale = Math.max(a.scale, b.scale);
    return {n: at(a, scale) + at(b, scale), scale};
  }, {n: 0n, scale: 0});
  return format(total);
}

/**
 * @description Difference.
 * @param {string} a Decimal.
 * @param {string} b Decimal.
 * @returns {string} a - b
 */
const subtract = (a, b) => sum([a, b.startsWith('-') ? b.slice(1) : `-${b}`]);

/**
 * @description Compares two decimals.
 * @param {string} a Decimal.
 * @param {string} b Decimal.
 * @returns {number} negative, 0 or positive
 */
function compare(a, b) {
  const {n} = parse(subtract(a, b));
  if(n === 0n) {
    return 0;
  }
  return n < 0n ? -1 : 1;
}

/**
 * @description Whole cents, halves up (as day-trades.js toCents rounds).
 * @param {string} usd Dollars.
 * @returns {bigint} cents
 */
function cents(usd) {
  const {n, scale} = parse(usd);
  if(scale <= 2) {
    return at({n, scale}, 2);
  }
  const unit = 10n ** BigInt(scale - 2);
  const up = n + (unit / 2n);
  const floor = up / unit;
  return up < 0n && up % unit !== 0n ? floor - 1n : floor;
}

module.exports = {cents, compare, parse, format, subtract, sum};
