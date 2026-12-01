/*
 * Requests of more than 40 symbols (the server's most for /v1/quotes and /v1/sparklines; a full strip, 6 swing and 25
 * day holdings plus SPY, is one request). Such a request goes in chunks of at most 40, each its own request (the server counts each
 * against its Alpaca budget and caches each symbol set for its own time), and the answers are merged back into one.
 * Pure, no imports (unit-tested in Node by test/web-lib.test.js).
 */

export const MAX_SYMBOLS = 40;

const SPLIT = /^\/v1\/(quotes|sparklines)\?/;

/**
 * @description The paths to request for one path: itself, or for quotes and sparklines of more than 40 symbols, one per
 *   chunk of at most 40, the symbols sorted (the same set always makes the same chunks) and the other parameters kept.
 * @param {string|null} path API path.
 * @returns {Array<string|null>} paths
 */
export function chunkPaths(path) {
  if(typeof path !== 'string' || !SPLIT.test(path)) {
    return [path];
  }
  const [base, query] = path.split('?');
  const params = query.split('&');
  const at = params.findIndex(p => p.startsWith('symbols='));
  if(at < 0) {
    return [path];
  }
  const symbols = [...new Set(params[at].slice('symbols='.length).split(','))].sort();
  if(symbols.length <= MAX_SYMBOLS) {
    return [path];
  }
  const out = [];
  for(let i = 0; i < symbols.length; i += MAX_SYMBOLS) {
    const chunk = params.slice();
    chunk[at] = `symbols=${symbols.slice(i, i + MAX_SYMBOLS).join(',')}`;
    out.push(`${base}?${chunk.join('&')}`);
  }
  return out;
}

/**
 * @description One result from the chunks' results: the first failure as it is (the screen says why), else the rows
 *   (quotes or series) put together, stale when any chunk is, as of the oldest stale chunk. Only the fields the app reads.
 * @param {string} path The path the chunks were made from.
 * @param {Array<Object>} results api.get() results, one per chunk.
 * @returns {Object} result
 */
export function mergeChunks(path, results) {
  if(results.length === 1) {
    return results[0];
  }
  const failed = results.find(r => !r.ok);
  if(failed) {
    return failed;
  }
  const key = /^\/v1\/quotes\?/.test(path) ? 'quotes' : 'series';
  const stale = results.filter(r => r.body.stale === true);
  const body = {stale: stale.length > 0};
  if(stale.length) {
    const times = stale.map(r => r.body.staleAsOf).filter(t => typeof t === 'string').sort();
    body.staleAsOf = times.length ? times[0] : null;
  }
  body[key] = results.flatMap(r => (Array.isArray(r.body[key]) ? r.body[key] : []));
  const [first] = results;
  return {...first, body};
}
