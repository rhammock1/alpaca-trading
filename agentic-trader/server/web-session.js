/*
 * Browser sign-in cookie for the app server (POST /v1/session). The value is
 *   v1.<expiry, epoch seconds>.<base64url HMAC-SHA256(key, "web-session|v1|" + expiry)>
 * with key = HMAC-SHA256(token, "trader-web-cookie-key"): nothing is stored, a restart keeps every cookie and a new token
 * logs every browser out. Cookies last 30 days; one with less than 10 days left is renewed (a new Set-Cookie) on an
 * authenticated request that carries it. The cookie is HttpOnly and SameSite=Strict, and not Secure: the server
 * speaks plain HTTP over WireGuard. Neither the cookie nor the token is ever journaled or sent back (server/redact.js).
 */

const crypto = require('crypto');

const COOKIE_NAME = 'trader_session';
const MAX_AGE_S = 30 * 86400;
const KEY_LABEL = 'trader-web-cookie-key';
const MAC_LABEL = 'web-session|v1|';
const ATTRIBUTES = 'Path=/; HttpOnly; SameSite=Strict';
// A base64url HMAC-SHA256 is 43 characters; the expiry is a plain positive integer.
const VALUE_RE = /^v1\.([1-9]\d{0,11})\.([A-Za-z0-9_-]{43})$/;
const MAX_COOKIE_HEADER = 8192;
// How many session cookies of one header are looked at (an old one of another path may be sent along).
const MAX_SESSION_COOKIES = 4;
// A cookie may not claim to last longer than it was issued for (plus clock slack).
const EXPIRY_SLACK_S = 60;
// A valid cookie with less than this left is renewed on an authenticated request.
const RENEW_WITHIN_S = 10 * 86400;

/**
 * @description The cookie key derived from the app token.
 * @param {string} token App token.
 * @returns {Buffer} key
 */
function cookieKey(token) {
  return crypto.createHmac('sha256', token).update(KEY_LABEL).digest();
}

/**
 * @description The MAC of an expiry.
 * @param {Buffer} key Cookie key.
 * @param {string|number} expiry Epoch seconds, as written in the cookie.
 * @returns {string} base64url
 */
function macOf(key, expiry) {
  return crypto.createHmac('sha256', key).update(`${MAC_LABEL}${expiry}`).digest('base64url');
}

/**
 * @description A new session cookie, valid for 30 days from nowMs.
 * @param {Buffer} key Cookie key.
 * @param {number} nowMs Clock reading.
 * @returns {{value: string, header: string}} the value and the Set-Cookie header
 */
function issueCookie(key, nowMs) {
  const expiry = Math.floor(nowMs / 1000) + MAX_AGE_S;
  const value = `v1.${expiry}.${macOf(key, expiry)}`;
  return {value, header: `${COOKIE_NAME}=${value}; Max-Age=${MAX_AGE_S}; ${ATTRIBUTES}`};
}

// Set-Cookie that removes the session cookie.
const CLEAR_COOKIE = `${COOKIE_NAME}=; Max-Age=0; ${ATTRIBUTES}`;

/**
 * @description Whether a cookie value is one this key issued and has not expired. The MAC is compared in constant time.
 * @param {*} value Cookie value.
 * @param {Buffer} key Cookie key.
 * @param {number} nowMs Clock reading.
 * @returns {boolean} whether it is valid
 */
function verifyCookie(value, key, nowMs) {
  const m = typeof value === 'string' ? VALUE_RE.exec(value) : null;
  if(!m) {
    return false;
  }
  const expiry = Number(m[1]);
  const nowS = nowMs / 1000;
  const isMac = crypto.timingSafeEqual(Buffer.from(macOf(key, m[1])), Buffer.from(m[2]));
  return isMac && expiry > nowS && expiry <= nowS + MAX_AGE_S + EXPIRY_SLACK_S;
}

/**
 * @description The session cookie's values in a Cookie header, in order, at most 4 (a browser may send an old one of
 * another path along with the current one).
 * @param {*} header Cookie header.
 * @returns {string[]} values
 */
function sessionCookiesOf(header) {
  if(typeof header !== 'string' || header.length > MAX_COOKIE_HEADER) {
    return [];
  }
  const values = [];
  for(const part of header.split(';')) {
    const eq = part.indexOf('=');
    if(eq > 0 && part.slice(0, eq).trim() === COOKIE_NAME) {
      values.push(part.slice(eq + 1).trim());
      if(values.length === MAX_SESSION_COOKIES) {
        break;
      }
    }
  }
  return values;
}

/**
 * @description The session cookie's value in a Cookie header (the first of that name), or null.
 * @param {*} header Cookie header.
 * @returns {string|null} value
 */
function sessionCookieOf(header) {
  const [first] = sessionCookiesOf(header);
  return first === undefined ? null : first;
}

/**
 * @description Whether any of the header's session cookies (up to 4) is valid.
 * @param {*} header Cookie header.
 * @param {Buffer} key Cookie key.
 * @param {number} nowMs Clock reading.
 * @returns {boolean} whether one is
 */
function hasValidSession(header, key, nowMs) {
  return sessionCookiesOf(header).some(value => verifyCookie(value, key, nowMs));
}

/**
 * @description Whether the header's valid session cookie (the one that lasts longest, of up to 4) has less than 10 days
 *   left, so a new one should be sent with the response. False when none is valid.
 * @param {*} header Cookie header.
 * @param {Buffer} key Cookie key.
 * @param {number} nowMs Clock reading.
 * @returns {boolean} whether to renew it
 */
function needsRenewal(header, key, nowMs) {
  const expiries = sessionCookiesOf(header).filter(value => verifyCookie(value, key, nowMs))
    .map(value => Number(VALUE_RE.exec(value)[1]));
  return expiries.length > 0 && Math.max(...expiries) - (nowMs / 1000) < RENEW_WITHIN_S;
}

module.exports = {
  COOKIE_NAME,
  MAX_AGE_S,
  CLEAR_COOKIE,
  cookieKey,
  issueCookie,
  verifyCookie,
  sessionCookieOf,
  sessionCookiesOf,
  hasValidSession,
  needsRenewal,
  RENEW_WITHIN_S,
};
