/*
 * A fetch() for server/alpaca-read.js over a method-level fake client (test/server-state-fixture.js fakeAlpaca, or a
 * test's own): every HTTP request the server would make is one call here, so tests count real requests. Bars are paged
 * as Alpaca pages them: at most `limit` (10,000) bars a page across all symbols, by symbol then time, with
 * next_page_token.
 */

/**
 * @description A Response-like object.
 * @param {number} status HTTP status.
 * @param {*} body JSON body.
 * @returns {Object} response
 */
const respond = (status, body) => ({ok: status >= 200 && status < 300, status, json: async () => body});

/**
 * @description The fetch over a fake client.
 * @param {Object} client Fake with alpaca-read's method names.
 * @param {Object[]} [requests] Collects {url, path} of every request.
 * @returns {Function} fetchImpl
 */
function alpacaHttpFake(client, requests = []) {
  return async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    const symbols = q.symbols ? q.symbols.split(',') : [];
    requests.push({url, path: u.pathname});
    try {
      if(u.pathname === '/v2/stocks/bars') {
        const {timeframe, start, end, feed} = q;
        const all = await client.getBars(symbols, {timeframe, start, end, feed});
        const flat = Object.keys(all).sort().flatMap(s => (all[s] || []).map(b => [s, b]));
        const from = Number(q.page_token || 0);
        const limit = Number(q.limit || 10000);
        const page = flat.slice(from, from + limit);
        const bars = {};
        for(const [s, b] of page) {
          bars[s] = (bars[s] || []).concat([b]);
        }
        return respond(200, {bars, next_page_token: from + limit < flat.length ? String(from + limit) : null});
      }
      const routes = {
        '/v2/account': () => client.getAccount(),
        '/v2/positions': () => client.getPositions(),
        '/v2/orders': () => client.getOpenOrders(),
        '/v2/account/portfolio/history': () => client.getPortfolioHistory(q),
        '/v2/account/activities': () => client.getActivities(q),
        '/v2/stocks/trades/latest': () => client.getLatestTrades(symbols),
        '/v2/stocks/snapshots': () => client.getSnapshots(symbols, {feed: q.feed}),
        '/v1beta1/news': () => client.getNews({symbols, start: q.start, end: q.end, limit: Number(q.limit)}),
      };
      if(u.pathname.startsWith('/v2/assets/')) {
        return respond(200, await client.getAsset(u.pathname.slice('/v2/assets/'.length)));
      }
      if(!routes[u.pathname]) {
        return respond(404, {message: 'not found'});
      }
      return respond(200, await routes[u.pathname]());
    } catch(err) {
      if(err && err.upstreamStatus) {
        return respond(err.upstreamStatus, {message: err.message});
      }
      throw err;
    }
  };
}

module.exports = {alpacaHttpFake};
