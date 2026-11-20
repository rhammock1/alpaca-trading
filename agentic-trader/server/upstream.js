/*
 * Alpaca read cache with stale fallback. Every upstream read in a request goes through a session:
 *   - ttlMs > 0 serves a cached value younger than ttlMs without calling Alpaca;
 *   - when Alpaca fails, the last good value is served and the session is marked stale (the response says
 *     `stale: true`); with no cached value the error propagates with `upstreamStatus` set, so the app answers 502.
 */

/**
 * @description Creates the per-process upstream cache.
 * @returns {{session: Function}}
 */
function createUpstream() {
  const store = new Map();

  /**
   * @description A request-scoped view; `stale` turns true when any read fell back to cached data.
   * @param {Function} now The request's clock.
   * @returns {{stale: boolean, get: Function, optional: Function}}
   */
  function session(now) {
    const s = {
      stale: false,

      /**
       * @description Reads `key` through the cache.
       * @param {string} key Cache key.
       * @param {number} ttlMs Freshness window (0 = always call Alpaca, cache only for fallback).
       * @param {Function} fn async () => value
       * @returns {Promise<*>}
       */
      async get(key, ttlMs, fn) {
        const t = now().getTime();
        const hit = store.get(key);
        if(hit && ttlMs > 0 && t - hit.at < ttlMs) {
          return hit.value;
        }
        try {
          const value = await fn();
          store.set(key, {value, at: t});
          return value;
        } catch(err) {
          if(hit) {
            s.stale = true;
            return hit.value;
          }
          if(err && err.upstreamStatus === undefined) {
            err.upstreamStatus = 0; // network failure or timeout: still an upstream problem (502), not a server bug
          }
          throw err;
        }
      },

      /**
       * @description Like get(), but a failure with nothing cached yields `fallback` instead of an error, and never
       *   marks the response stale. For decoration only (asset names, news headlines).
       * @param {string} key
       * @param {number} ttlMs
       * @param {Function} fn
       * @param {*} fallback
       * @returns {Promise<*>}
       */
      async optional(key, ttlMs, fn, fallback) {
        const t = now().getTime();
        const hit = store.get(key);
        if(hit && (ttlMs === Infinity || t - hit.at < ttlMs)) {
          return hit.value;
        }
        try {
          const value = await fn();
          store.set(key, {value, at: t});
          return value;
        } catch(err) {
          return hit ? hit.value : fallback;
        }
      },
    };
    return s;
  }

  return {session};
}

module.exports = {createUpstream};
