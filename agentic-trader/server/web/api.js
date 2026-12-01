/*
 * The web app's only way to the server. Reads are GETs of /v1/*; the only POSTs are sign-in and logout. The browser
 * sends the HttpOnly session cookie by itself; this code never sees it.
 */

import {chunkPaths, mergeChunks} from '{{asset:lib/batch.js}}';

const TIMEOUT_MS = 15e3;

/**
 * @description A fetch that gives up after 15 s.
 * @param {string} path Same-origin path.
 * @param {Object} [init] fetch options.
 * @returns {Promise<Response>} response
 */
function fetchWithTimeout(path, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  return fetch(path, {credentials: 'same-origin', cache: 'no-store', ...init, signal: ctrl.signal})
    .finally(() => clearTimeout(timer));
}

/**
 * @description GETs one API path.
 * @param {string} path e.g. /v1/status.
 * @returns {Promise<{ok: boolean, status: number, body: *, network: boolean, error: string|null, retryAfterS: number|null}>}
 *   result; a network failure (server unreachable) has status 0 and network true; retryAfterS: a 429's Retry-After
 */
async function getOne(path) {
  let res;
  try {
    res = await fetchWithTimeout(path, {headers: {accept: 'application/json'}});
  } catch(err) {
    return {ok: false, status: 0, body: null, network: true, error: 'no answer', retryAfterS: null};
  }
  let body = null;
  try {
    body = await res.json();
  } catch(err) {
    body = null;
  }
  const error = res.ok ? null : (body && typeof body.error === 'string' && body.error) || `HTTP ${res.status}`;
  const retry = Number(res.headers.get('retry-after'));
  const retryAfterS = Number.isFinite(retry) && retry > 0 ? retry : null;
  return {ok: res.ok && body !== null, status: res.status, body, network: false, error, retryAfterS};
}

/**
 * @description GETs one API path; quotes and sparklines of more than 30 symbols (the server's most) in chunks of 30, each
 *   its own request, merged into one result (lib/batch.js).
 * @param {string} path e.g. /v1/status.
 * @returns {Promise<{ok: boolean, status: number, body: *, network: boolean, error: string|null, retryAfterS: number|null}>}
 *   result, as getOne() says it
 */
export async function get(path) {
  const paths = chunkPaths(path);
  return paths.length === 1 ? getOne(path) : mergeChunks(path, await Promise.all(paths.map(getOne)));
}

/**
 * @description POSTs JSON to sign-in or logout.
 * @param {'/v1/session'|'/v1/session/logout'} path Path.
 * @param {Object} payload Body.
 * @returns {Promise<{status: number, retryAfterS: number|null, network: boolean}>} result
 */
async function postJson(path, payload) {
  try {
    const res = await fetchWithTimeout(path, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(payload),
    });
    const retry = Number(res.headers.get('retry-after'));
    return {status: res.status, retryAfterS: Number.isFinite(retry) && retry > 0 ? retry : null, network: false};
  } catch(err) {
    return {status: 0, retryAfterS: null, network: true};
  }
}

/**
 * @description Signs this browser in with the app token (the server answers with the session cookie).
 * @param {string} token App token.
 * @returns {Promise<{status: number, retryAfterS: number|null, network: boolean}>} result
 */
export const signIn = token => postJson('/v1/session', {token});

/**
 * @description Signs this browser out (the server clears the cookie).
 * @returns {Promise<{status: number, retryAfterS: number|null, network: boolean}>} result
 */
export const signOut = () => postJson('/v1/session/logout', {});
