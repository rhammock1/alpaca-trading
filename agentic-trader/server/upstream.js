/*
 * Alpaca read cache with stale fallback and a call budget. One cache serves every route (server/routes/index.js), so all
 * screens together stay within a small share of the 200 requests a minute both agents share. Every upstream read in a
 * request goes through a session:
 *   - ttlMs > 0 serves a cached value younger than ttlMs without calling Alpaca (account, positions and open orders:
 *     LIVE_TTL_MS, 15 s);
 *   - concurrent reads of one key share one call;
 *   - at most CALLS_PER_MINUTE (20) HTTP requests in any minute by the request clock: a read takes one slot, and each
 *     further request it makes (another page of bars, the IEX retry of a refused SIP request) takes one more through the
 *     `extra` function its fn is given, which throws budgetError() when none is left; decorations (optional(): asset names,
 *     headlines) stop at OPTIONAL_CALLS_PER_MINUTE (15), so figures keep the rest. Over the budget a read serves its cached
 *     value as stale, or else fails as `budgetSpent` (the app answers 503 busy);
 *   - when Alpaca fails, the last good value is served and the session is marked stale (the response says
 *     `stale: true`, and `staleAsOf`, when the oldest value it fell back to was fetched); with no cached value the error
 *     propagates with `upstreamStatus` set, so the app answers 502.
 */

// Largest finite TTL any caller uses (daily bars, news). Older entries are pruned, so the stale fallback reaches back
// at most this far, and asset names are re-fetched hourly.
const MAX_AGE_MS = 3600e3;
// Account, positions and open orders: a screen's requests (and both agents' screens) share one read for this long.
const LIVE_TTL_MS = 15e3;
const CALLS_PER_MINUTE = 20;
const OPTIONAL_CALLS_PER_MINUTE = 15;
const BUDGET_WINDOW_MS = 60e3;

/**
 * @description The error of a read the budget did not allow, with nothing cached to serve.
 * @returns {Error} error (budgetSpent, upstreamStatus 0)
 */
function budgetError() {
  const err = new Error('the Alpaca read budget of this minute is spent');
  err.budgetSpent = true;
  err.upstreamStatus = 0;
  return err;
}

/**
 * @description Creates the per-process upstream cache.
 * @returns {{session: Function}}
 */
function createUpstream() {
  const store = new Map();
  const inflight = new Map();
  let calls = [];

  /**
   * @description Stores a value and drops entries older than the largest TTL (MAX_AGE_MS).
   * @param {string} key
   * @param {*} value
   * @param {number} t Clock reading (ms).
   */
  function put(key, value, t) {
    for(const [k, e] of store) {
      if(t - e.at > MAX_AGE_MS) {
        store.delete(k);
      }
    }
    store.set(key, {value, at: t});
  }

  /**
   * @description Takes one call of the budget, if the last minute (by the clock) left one under the limit.
   * @param {number} t Clock reading (ms).
   * @param {number} limit Calls allowed in a minute.
   * @returns {boolean} whether the call may be made
   */
  function take(t, limit) {
    calls = calls.filter(c => c <= t && t - c < BUDGET_WINDOW_MS);
    if(calls.length >= limit) {
      return false;
    }
    calls.push(t);
    return true;
  }

  /**
   * @description Calls Alpaca for a key once: a call already on its way is shared; a new one needs the budget, one slot
   *   for its first request and one for each further request (fn calls `extra()` before making it).
   * @param {string} key Cache key.
   * @param {Function} fn async (extra) => value
   * @param {number} t Clock reading (ms).
   * @param {number} limit Calls allowed in a minute.
   * @returns {Promise<*>} value; rejects with Alpaca's error or budgetError()
   */
  function fetchOnce(key, fn, t, limit) {
    if(inflight.has(key)) {
      return inflight.get(key);
    }
    if(!take(t, limit)) {
      return Promise.reject(budgetError());
    }
    const extra = () => {
      if(!take(t, limit)) {
        throw budgetError();
      }
    };
    const call = (async () => {
      try {
        const value = await fn(extra);
        put(key, value, t);
        return value;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, call);
    return call;
  }

  /**
   * @description A request-scoped view; `stale` turns true when any read fell back to cached data, and `staleAsOf` is
   *   when the oldest value it fell back to was fetched (ISO), else null.
   * @param {Function} now The request's clock.
   * @returns {{stale: boolean, staleAsOf: (string|null), get: Function, optional: Function, staleFields: Function}}
   */
  function session(now) {
    const s = {
      stale: false,
      staleAsOf: null,

      /**
       * @description What a response adds when it fell back to cached data: {staleAsOf}, else nothing.
       * @returns {Object} fields
       */
      staleFields() {
        return s.stale ? {staleAsOf: s.staleAsOf} : {};
      },

      /**
       * @description Reads `key` through the cache.
       * @param {string} key Cache key.
       * @param {number} ttlMs Freshness window (0 = always call Alpaca, cache only for fallback).
       * @param {Function} fn async (extra) => value; extra() takes a budget slot for each request after the first
       * @returns {Promise<*>}
       */
      async get(key, ttlMs, fn) {
        const t = now().getTime();
        const hit = store.get(key);
        if(hit && ttlMs > 0 && t - hit.at < ttlMs) {
          return hit.value;
        }
        try {
          return await fetchOnce(key, fn, t, CALLS_PER_MINUTE);
        } catch(err) {
          if(hit) {
            const at = new Date(hit.at).toISOString();
            s.stale = true;
            s.staleAsOf = s.staleAsOf === null || at < s.staleAsOf ? at : s.staleAsOf;
            return hit.value;
          }
          if(err && err.upstreamStatus === undefined) {
            err.upstreamStatus = 0; // network failure or timeout: still an upstream problem (502), not a server bug
          }
          throw err;
        }
      },

      /**
       * @description Like get(), but a failure (or a spent budget) with nothing cached yields `fallback` instead of an
       *   error, and never marks the response stale. For decoration only (asset names, news headlines).
       * @param {string} key
       * @param {number} ttlMs
       * @param {Function} fn
       * @param {*} fallback
       * @returns {Promise<*>}
       */
      async optional(key, ttlMs, fn, fallback) {
        const t = now().getTime();
        const hit = store.get(key);
        if(hit && t - hit.at < Math.min(ttlMs, MAX_AGE_MS)) {
          return hit.value;
        }
        try {
          return await fetchOnce(key, fn, t, OPTIONAL_CALLS_PER_MINUTE);
        } catch(err) {
          return hit ? hit.value : fallback;
        }
      },
    };
    return s;
  }

  return {session};
}

module.exports = {createUpstream, CALLS_PER_MINUTE, LIVE_TTL_MS, MAX_AGE_MS, OPTIONAL_CALLS_PER_MINUTE};
