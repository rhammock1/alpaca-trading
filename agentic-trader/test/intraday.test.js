/*
 * Intraday features, the day agent's candidates and the 5-minute bars they come from. Synthetic bars, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {dailyInputs, intradayFeatures, isSplitSuspected} = require('../src/intraday');
const {buildCandidates, buildDayCandidates, CORE_ETFS} = require('../src/universe');
const {FixtureBroker} = require('../src/fixture-broker');
const {MARKET_DATA_BASE_URL, PaperBroker} = require('../src/broker');
const {tradingDays} = require('../src/market-calendar');
const {rowsFor} = require('./market-days');
const {makeDayLimits, makeLimits} = require('./helpers');

const MINUTE = 60e3;
const calendar = rowsFor('2025-06-01', '2026-12-18');
const limits = makeDayLimits();
const at = iso => new Date(iso);
// Monday 2026-11-23, a full day (9:30 to 16:00 ET).
const OPEN = at('2026-11-23T14:30:00Z');
const CLOSE = at('2026-11-23T21:00:00Z');
const session = {open: OPEN, close: CLOSE};
const NO_TODAY = {gapPct: null, dayChangePct: null, vsVwapPct: null, relVolume: null, trend30mPct: null};
const NONE = {...NO_TODAY, range10dPct: null};

/**
 * @description A 5-minute bar.
 * @param {number} slot How many bars after the open (negative: before it).
 * @param {Object} [o] Overrides.
 * @returns {Object} bar
 */
const bar = (slot, o = {}) => ({
  t: new Date(OPEN.getTime() + (slot * 5 * MINUTE)).toISOString(),
  o: 100,
  h: 101,
  l: 99,
  c: 100,
  v: 1000,
  vw: 100,
  ...o,
});

/**
 * @description Consecutive bars from the open, closing at 100, 101...
 * @param {number} n How many.
 * @returns {Object[]} bars
 */
const flat = (slot, price) => bar(slot, {o: price, h: price, l: price, c: price, vw: price, v: 1e9});
const rising = i => bar(i, {o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, vw: 100 + i});
const bars = n => Array.from({length: n}, (_, i) => rising(i));

const later = minutes => new Date(OPEN.getTime() + (minutes * MINUTE));
const priorDays = Array.from({length: 12}, (_, i) => ({h: 110 + i, l: 90 + i, c: 100}));

/**
 * @description intradayFeatures of the session above.
 * @param {*} list Bars.
 * @param {Object} [o] {prevClose, adv, now} and other options.
 * @returns {Object} features
 */
function features(list, {prevClose = 100, adv = 78000, now = later(30), ...o} = {}) {
  return intradayFeatures(list, prevClose, adv, {now, session, priorDays, ...o});
}

/**
 * @description The features that come from today's bars.
 * @param {Object} f Features.
 * @returns {Object} those
 */
const todays = f => Object.fromEntries(Object.entries(f).filter(([key]) => key !== 'range10dPct'));

// ---------------------------------------------------------------- features

test('the features of a plain morning', () => {
  const list = bars(6);
  Object.assign(list[0], {o: 102, h: 103});
  assert.deepEqual(features(list), {
    gapPct: 2, // 102 against 100
    dayChangePct: 5, // 105 against 100
    vsVwapPct: 2.44, // 105 against 102.5
    relVolume: 1, // 6000 of 78000 x 30/390
    trend30mPct: 2.94, // 102 to 105
    range10dPct: 29, // 121 - 92 of the last 10 days
  });
});

test('the average price is weighted by volume; without vw a bar counts at (h + l + c) / 3', () => {
  const list = bars(6).map((b, i) => ({...b, v: i === 5 ? 5000 : 1000}));
  assert.equal(features(list).vsVwapPct, 1.45); // 105 against 1035000 / 10000 = 103.5
  assert.equal(features(list.map(b => ({...b, vw: undefined}))).vsVwapPct, 1.45);
});

test('thin bars: no trend under 3, no average price under 6; the rest is there', () => {
  const of = n => features(bars(n), {now: later(5 * n)});
  assert.deepEqual([of(1).trend30mPct, of(1).vsVwapPct], [null, null]);
  assert.deepEqual([of(1).gapPct, of(1).dayChangePct, of(1).relVolume], [0, 0, 1]);
  assert.equal(of(2).trend30mPct, null);
  assert.deepEqual([of(3).trend30mPct, of(3).vsVwapPct], [2, null]);
  assert.deepEqual([of(5).trend30mPct, of(5).vsVwapPct], [4, null]);
  assert.notEqual(of(6).vsVwapPct, null);
  // The trend is the last 30 minutes' alone, and they too must hold 3 bars.
  assert.equal(features(bars(20), {now: later(100)}).trend30mPct, Number((((119 / 114) - 1) * 100).toFixed(2)));
  const gappy = [...bars(6), bar(20), bar(21)];
  const f = features(gappy, {now: later(110)});
  assert.deepEqual([f.trend30mPct, f.vsVwapPct === null], [null, false]);
});

test('stale: no bar in the last 15 minutes makes everything of today null; after the close its last minutes count', () => {
  const list = bars(6); // the last begins 25 minutes after the open
  assert.notEqual(features(list, {now: later(40)}).dayChangePct, null);
  assert.deepEqual(todays(features(list, {now: new Date(later(40).getTime() + 1)})), NO_TODAY);
  assert.equal(features(list, {now: later(400)}).range10dPct, 29, 'not from today\'s bars');
  const full = bars(78);
  assert.equal(features(full, {now: later(450)}).relVolume, 1, 'the whole session and no more');
  assert.equal(features(full, {now: later(450)}).dayChangePct, 77);
  assert.deepEqual(todays(features(bars(70), {now: later(450)})), NO_TODAY);
  // Another day's session says nothing about today.
  assert.deepEqual(todays(features(full, {now: at('2026-11-24T14:00:00Z')})), NO_TODAY);
  assert.deepEqual(todays(features(full, {now: at('2026-11-23T14:29:59Z')})), NO_TODAY, 'before the open');
  assert.deepEqual(todays(features(full, {now: OPEN})), NO_TODAY);
});

test('only bars of today\'s session count: not yesterday\'s, the pre-market\'s, the evening\'s or any from the future', () => {
  const day = 288; // 5-minute slots
  const other = [flat(-day, 500), flat(-day + 77, 900), flat(-1, 50)];
  const base = features(bars(6));
  assert.deepEqual(features([...other, ...bars(6)]), base);
  assert.deepEqual(todays(features(other)), NO_TODAY);
  assert.deepEqual(features([...bars(6), flat(7, 900)]), base, 'it has not begun');
  const evening = [flat(78, 900), flat(80, 900)];
  assert.deepEqual(features([...bars(78), ...evening], {now: later(450)}), features(bars(78), {now: later(450)}));
});

test('no gap without the opening bar', () => {
  const list = bars(6).slice(1);
  assert.equal(features(list).gapPct, null);
  assert.equal(features(list).dayChangePct, 5);
});

test('relative volume: the fraction of the session elapsed, half days included', () => {
  const of = (n, minutes, o) => features(bars(n), {now: later(minutes), ...o}).relVolume;
  assert.equal(of(6, 30, {adv: 39000}), 2);
  assert.equal(of(39, 195, {adv: 78000}), 1);
  // Friday 2026-11-27 closes at 13:00: 210 minutes.
  const half = {open: OPEN, close: later(210)};
  assert.equal(of(21, 105, {adv: 42000, session: half}), 1, 'half of it is over');
  assert.equal(of(21, 105, {adv: 42000}), 1.86);
  assert.equal(of(42, 300, {adv: 42000, session: half}), 1, 'all of it');
  assert.equal(features([bar(0)], {now: new Date(OPEN.getTime())}).relVolume, null, 'nothing has elapsed');
});

test('missing, zero or unusable inputs give null, never NaN or a throw', () => {
  for(const bad of [null, 0, -1, NaN, Infinity, '100', {}, true]) {
    const noClose = features(bars(6), {prevClose: bad});
    const unknown = {gapPct: null, dayChangePct: null, range10dPct: null};
    assert.deepEqual(noClose, {...features(bars(6)), ...unknown}, `prevClose ${String(bad)}`);
    assert.deepEqual(features(bars(6), {adv: bad}), {...features(bars(6)), relVolume: null}, `adv ${String(bad)}`);
  }
  assert.deepEqual(intradayFeatures(bars(6), undefined, undefined, {now: later(30), session}).dayChangePct, null);
  for(const bad of [null, undefined, 5, 'x', {}, [], [null, undefined, 5, 'x', [], {}]]) {
    assert.deepEqual(todays(features(bad)), NO_TODAY, JSON.stringify(bad));
  }
  const sessions = [null, undefined, {}, {open: OPEN}, {open: CLOSE, close: OPEN}, {open: 'x', close: 5}, {open: at('x'), close: CLOSE}];
  for(const bad of sessions) {
    assert.deepEqual(todays(features(bars(6), {session: bad === undefined ? null : bad})), NO_TODAY);
  }
  for(const bad of [null, at('x'), 'x', 5]) {
    assert.deepEqual(todays(features(bars(6), {now: bad})), NO_TODAY);
  }
  assert.deepEqual(intradayFeatures(bars(6), 100, 78000), NONE);
  assert.deepEqual(intradayFeatures(), NONE);
  const huge = bars(6).map(b => ({...b, v: 1e308}));
  Object.values(features(huge)).forEach(v => assert.ok(v === null || Number.isFinite(v)));
});

test('malformed bars are dropped; the others count', () => {
  const base = features(bars(6));
  const fields = ['o', 'h', 'l', 'c', 'v'];
  const values = [undefined, null, NaN, Infinity, 0, -1, '100', {}];
  const junk = fields.flatMap(key => values.map(v => bar(6, {[key]: v})));
  const times = [undefined, null, 5, '', 'x', {}, '2026-11-23'].map(t => bar(6, {t, c: 100.5}));
  const odd = [bar(6, {h: 98}), bar(6, {l: 100.5}), bar(6, {c: 102}), bar(6, {o: 98}), bar(6, {vw: NaN}), bar(6, {vw: 500}), bar(6, {vw: '100'})];
  for(const b of [null, undefined, 5, 'x', [], {}, ...junk, ...times, ...odd]) {
    assert.deepEqual(features([...bars(6), b, b], {now: later(30)}), base, JSON.stringify(b));
    assert.deepEqual(features([b, ...bars(6)], {now: later(30)}), base);
  }
  // At a time when a seventh bar would count.
  const now = later(32);
  assert.deepEqual(features([...bars(6), ...junk, ...times, ...odd], {now}), features(bars(6), {now}));
  assert.notDeepEqual(features([...bars(6), bar(6)], {now}), features(bars(6), {now}));
});

test('bars in any order, and the same one twice', () => {
  assert.deepEqual(features([...bars(6)].reverse()), features(bars(6)));
  assert.deepEqual(features([...bars(6), ...bars(6)]), features(bars(6)));
  const [first] = bars(1);
  assert.deepEqual(features([...bars(6), {...first, t: first.t.replace('.000Z', 'Z')}]), features(bars(6)), 'the same time');
  const list = Object.freeze(bars(6).map(Object.freeze));
  assert.deepEqual(features(list), features(bars(6)), 'inputs are not changed');
});

test('the 10-day range: high to low of the last 10 days before today, of the previous close', () => {
  const of = o => features(bars(6), o).range10dPct;
  assert.equal(of({prevClose: 200}), 14.5);
  assert.equal(of({priorDays: priorDays.slice(-9)}), null);
  for(const bad of [undefined, null, 5, [], [null]]) {
    assert.equal(of({priorDays: bad === undefined ? null : bad}), null);
  }
  for(const key of ['h', 'l']) {
    for(const v of [0, -1, NaN, null, '5']) {
      assert.equal(of({priorDays: priorDays.map((d, i) => (i === 5 ? {...d, [key]: v} : d))}), null);
    }
  }
  assert.equal(of({priorDays: priorDays.map((d, i) => (i === 0 ? {...d, h: NaN} : d))}), 29, 'the 11th day does not count');
});

// ---------------------------------------------------------------- daily inputs

/**
 * @description Daily bars for the trading days up to a day.
 * @param {number} n How many.
 * @param {Object} [o] {until: the last day, and bar fields}.
 * @returns {Object[]} bars, oldest first
 */
function dailyBars(n, {until = '2026-11-23', ...o} = {}) {
  const days = tradingDays(calendar).filter(d => d <= until).slice(-n);
  return days.map((d, i) => ({t: `${d}T05:00:00Z`, o: 100, h: 101, l: 99, c: 100 + (i === n - 1 ? 7 : 0), v: 1e6, ...o}));
}

const before = day => tradingDays(calendar).filter(d => d < day);
const inputs = (list, o = {}) => dailyInputs(list, {previousDays: before('2026-11-23'), ...o});

test('the previous close and average volume are of completed days: today\'s own bar is none of them', () => {
  const list = dailyBars(22);
  list[21].v = 1; // today, so far
  list[20].c = 103;
  const res = inputs(list);
  assert.deepEqual([res.prevClose, res.adv, res.priorDays.length], [103, 1e6, 10]);
  assert.equal(res.priorDays[9].c, 103);
  assert.deepEqual(inputs(list.slice(0, 21)).prevClose, 103, 'before today has one');
  assert.deepEqual(inputs([...list].reverse()).prevClose, 103);
  assert.equal(inputs([...list, list[20]]).priorDays.length, 10);
  const none = {prevClose: null, adv: null, priorDays: []};
  for(const bad of [null, undefined, 5, 'x', {}, [], [null, 5, {t: 'x'}, {t: 5}, {}]]) {
    assert.deepEqual(inputs(bad), none, JSON.stringify(bad));
  }
  assert.deepEqual(inputs(dailyBars(30), {previousDays: []}), none, 'not known which days those are');
  const noClose = dailyBars(30).map((x, i) => (i === 28 ? {...x, c: 0} : x));
  assert.equal(inputs(noClose).prevClose, null);
});

test('only bars of the previous trading days count: all 10 for the range, 15 of 20 for the volume', () => {
  const without = (...ago) => dailyBars(40).filter((x, i) => !ago.includes(39 - i)); // 0 is today
  const of = list => [inputs(list).prevClose, inputs(list).adv, inputs(list).priorDays.length];
  assert.deepEqual(of(without(0)), [100, 1e6, 10]);
  assert.deepEqual(of(without(1)), [null, 1e6, 0], 'the previous day is missing');
  assert.deepEqual(of(without(10)), [100, 1e6, 0]);
  assert.deepEqual(of(without(11)), [100, 1e6, 10]);
  assert.deepEqual(of(without(11, 12, 13, 14, 15)), [100, 1e6, 10], '15 of 20');
  assert.deepEqual(of(without(11, 12, 13, 14, 15, 16)), [100, null, 10], '14 of 20, whatever is older');
  const sparse = dailyBars(200).filter((x, i) => (199 - i) % 5 === 1);
  assert.deepEqual(of(sparse), [100, null, 0]);
  assert.deepEqual(of(dailyBars(5)), [100, null, 0]);
  // Days that are not trading days are none of them.
  const weekend = {...dailyBars(1)[0], t: '2026-11-21T05:00:00Z', c: 500, h: 900, v: 9e9};
  assert.deepEqual(inputs([...dailyBars(40), weekend]), inputs(dailyBars(40)));
  // The calendar must reach as far.
  const reach = n => inputs(dailyBars(40), {previousDays: before('2026-11-23').slice(-n)});
  assert.deepEqual([reach(20).adv, reach(19).adv], [1e6, null]);
  assert.deepEqual([reach(10).priorDays.length, reach(9).priorDays.length, reach(1).prevClose], [10, 0, 100]);
});

test('average volume: the last 20 days\', null when one of them is not usable', () => {
  const recent = dailyBars(40).map((x, i) => ({...x, v: i < 19 ? 9e9 : 2e6}));
  assert.equal(inputs(recent).adv, 2e6);
  const some = dailyBars(40).filter((x, i) => i !== 30).map((x, i) => ({...x, v: i % 2 ? 1e6 : 3e6}));
  assert.ok(Math.abs(inputs(some).adv - 2e6) < 1e5, 'of the days there are');
  for(const v of [NaN, -1, null, '5']) {
    assert.equal(inputs(dailyBars(30).map((x, i) => (i === 20 ? {...x, v} : x))).adv, null, String(v));
  }
  assert.equal(inputs(dailyBars(30, {v: 0})).adv, null);
});

test('a suspected split (40% under the previous close) has no gap or change of the day', () => {
  const of = (list, prevClose) => {
    const f = features(list, {prevClose});
    const isSuspected = isSplitSuspected(list, prevClose, {now: later(30), session});
    return [f.gapPct, f.dayChangePct, f.vsVwapPct !== null, isSuspected];
  };
  const at60 = bars(6).map(x => ({...x, o: 60, h: 60, l: 60, c: 60, vw: 60}));
  assert.deepEqual(of(at60, 100), [null, null, true, true]);
  assert.deepEqual(of(at60, 99.9), [-39.94, -39.94, true, false]);
  const at70 = {o: 70, h: 70, l: 70, c: 70, vw: 70};
  const opened = [{...at60[0], h: 70}, ...at60.slice(1).map(x => ({...x, ...at70}))];
  assert.deepEqual(of(opened, 100), [null, null, true, true], 'the opening bar');
  for(const bad of [null, undefined, 0, NaN, 'x']) {
    assert.equal(isSplitSuspected(at60, bad, {now: later(30), session}), false);
  }
  assert.equal(isSplitSuspected(at60, 100, {now: later(300), session}), false, 'stale');
  assert.equal(isSplitSuspected(null, 100, {}), false);
});

// ---------------------------------------------------------------- broker

/**
 * @description A PaperBroker over a fake fetch.
 * @param {Function} answer (url, request number) -> body, or {status, body}.
 * @returns {{broker: PaperBroker, urls: string[]}} broker and what it asked for
 */
function paper(answer) {
  const urls = [];
  const broker = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async (url, init) => {
    urls.push(url);
    assert.equal(init.method, 'GET');
    const {status = 200, body} = answer(url, urls.length);
    return {ok: status < 300, status, text: async () => JSON.stringify(body)};
  }, async () => {});
  return {broker, urls};
}

const letter = i => String.fromCharCode(65 + i);
const names = n => Array.from({length: n}, (_, i) => `S${letter(Math.floor(i / 26))}${letter(i % 26)}`);
const symbolsOf = url => new URL(url).searchParams.get('symbols').split(',');

test('getIntradayBars: 5-minute IEX bars, at most 50 symbols a request, every page', async () => {
  const {broker, urls} = paper((url) => {
    const [first] = symbolsOf(url);
    const isSecond = new URL(url).searchParams.get('page_token') === 'p2';
    return {body: {bars: {[first]: [{t: isSecond ? 'b' : 'a'}]}, next_page_token: isSecond ? null : 'p2'}};
  });
  const out = await broker.getIntradayBars(names(120), OPEN);
  assert.equal(urls.length, 6);
  assert.deepEqual(urls.map(u => symbolsOf(u).length), [50, 50, 50, 50, 20, 20]);
  assert.deepEqual(out, {SAA: [{t: 'a'}, {t: 'b'}], SBY: [{t: 'a'}, {t: 'b'}], SDW: [{t: 'a'}, {t: 'b'}]});
  const url = new URL(urls[0]);
  assert.equal(`${url.origin}${url.pathname}`, `${MARKET_DATA_BASE_URL}/v2/stocks/bars`);
  url.searchParams.delete('symbols');
  const q = {feed: 'iex', timeframe: '5Min', limit: '10000', adjustment: 'split', start: OPEN.toISOString()};
  assert.deepEqual(Object.fromEntries(url.searchParams), q);
  const none = paper(() => assert.fail('no request'));
  assert.deepEqual(await none.broker.getIntradayBars([], OPEN), {});
});

test('getIntradayBars: reads are repeated, unasked symbols are ignored, and a list that does not end is refused', async () => {
  const good = {bars: {SPY: [1], XXX: [2]}, next_page_token: null};
  const flaky = paper((url, n) => (n < 3 ? {status: 503, body: {}} : {body: good}));
  assert.deepEqual(await flaky.broker.getIntradayBars(['SPY'], OPEN), {SPY: [1]});
  assert.equal(flaky.urls.length, 3);
  const endless = paper(() => ({body: {bars: {}, next_page_token: 'more'}}));
  await assert.rejects(endless.broker.getIntradayBars(['SPY'], OPEN), {code: 'TOO_MANY_ROWS'});
  assert.equal(endless.urls.length, 10);
  for(const body of [{}, {bars: null}, {bars: {SPY: 'x'}}]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await paper(() => ({body})).broker.getIntradayBars(['SPY'], OPEN), {});
  }
  await assert.rejects(paper(() => ({body: null})).broker.getIntradayBars(['SPY'], OPEN));
  await assert.rejects(flaky.broker.getIntradayBars(['SPY'], at('x')));
});

test('FixtureBroker: deterministic 5-minute bars', async () => {
  const broker = new FixtureBroker();
  const out = await broker.getIntradayBars(['SPY', 'NONE'], OPEN);
  assert.deepEqual(Object.keys(out), ['SPY']);
  assert.equal(out.SPY.length, 78);
  assert.deepEqual([out.SPY[0].t, out.SPY[77].t], [OPEN.toISOString(), '2026-11-23T20:55:00.000Z']);
  assert.deepEqual(await new FixtureBroker().getIntradayBars(['SPY'], OPEN), out);
  const f = intradayFeatures(out.SPY, 600, 5.75e6, {now: later(120), session, priorDays});
  Object.entries(f).forEach(([key, v]) => assert.ok(Number.isFinite(v), key));
});

// ---------------------------------------------------------------- candidates

const NOW = later(90); // 11:00 ET
const countOf = (broker, name) => broker.calls.filter(c => c[0] === name).length;

/**
 * @description Broker with bars for every symbol except `missing`, which counts its requests.
 * @param {Object} [o] {actives, gainers, losers (symbols), activesFail, moversFail, dailyFail, intradayFail, missing,
 *   names, daily {symbol: bars}, intraday {symbol: bars}, assetFail, asset ((symbol, lookup number) -> asset)}.
 * @returns {Object} broker; calls: [method, ...]
 */
function stub(o = {}) {
  const calls = [];
  const rows = list => (list || []).map(symbol => ({symbol}));
  const isThere = s => !(o.missing || []).includes(s);
  const fill = (symbols, of) => Object.fromEntries(symbols.filter(isThere).map(s => [s, of(s)]));
  const failIf = (isFailing) => {
    if(isFailing) {
      throw new Error('down');
    }
  };
  return {
    calls,
    async getAsset(symbol) {
      calls.push(['getAsset', symbol]);
      if(o.asset) {
        return o.asset(symbol, countOf({calls}, 'getAsset'));
      }
      failIf((o.assetFail || []).includes(symbol));
      const name = (o.names || {})[symbol] || symbol;
      return {symbol, name, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ'};
    },
    async getDailyBars(symbols) {
      calls.push(['getDailyBars', symbols]);
      failIf(o.dailyFail);
      return fill(symbols, s => (o.daily || {})[s] || dailyBars(260));
    },
    async getIntradayBars(symbols, start) {
      calls.push(['getIntradayBars', symbols, start]);
      failIf(o.intradayFail);
      return fill(symbols, s => (o.intraday || {})[s] || bars(18));
    },
    async getMostActives(top) {
      calls.push(['getMostActives', top]);
      failIf(o.activesFail);
      return o.rawActives || {most_actives: rows(o.actives)};
    },
    async getMovers(top) {
      calls.push(['getMovers', top]);
      failIf(o.moversFail);
      return {gainers: rows(o.gainers), losers: rows(o.losers)};
    },
  };
}

/**
 * @description Builds the day's candidates.
 * @param {Object} broker Broker.
 * @param {Object} [o] Overrides.
 * @returns {Promise<Object>} result, with symbols and the journal's events
 */
async function build(broker, o = {}) {
  const events = [];
  const journal = {write: (event, data) => events.push({event, ...data})};
  const res = await buildDayCandidates({broker, heldSymbols: [], limits, calendar, now: NOW, journal, ...o});
  return {...res, events, symbols: res.candidates.map(c => c.symbol)};
}

const CORE = CORE_ETFS.slice(0, 5);

test('the order: held, pinned, actives, gainers, losers, 5 core ETFs; every symbol once', async () => {
  const broker = stub({actives: ['ACTA', 'HELDA', 'QQQ', 'PINA'], gainers: ['GAINA', 'ACTA'], losers: ['LOSEA', 'GAINA']});
  const res = await build(broker, {heldSymbols: ['HELDB', 'HELDA', 'HELDB'], pinnedSymbols: ['PINA', 'HELDA', 'bad!', 'PINA']});
  assert.deepEqual(res.symbols, ['HELDB', 'HELDA', 'PINA', 'ACTA', 'QQQ', 'GAINA', 'LOSEA', 'SPY', 'IWM', 'DIA', 'VTI']);
  assert.deepEqual([res.screenerIssues, res.pinnedIneligible, res.events], [[], [], []]);
  const acta = res.candidates.find(c => c.symbol === 'ACTA');
  assert.deepEqual([acta.name, acta.eligible, acta.isHeld, res.candidates[0].isHeld], ['ACTA', true, false, true]);
  assert.equal(typeof acta.features.ret60dPct, 'number');
  // Yesterday's daily bar closed at 100, today's bars run 100..117.
  assert.deepEqual([acta.intraday.dayChangePct, acta.intraday.gapPct, acta.intraday.range10dPct], [17, 0, 2]);
  assert.equal(res.avgDollarVolume20d.ACTA, acta.features.avgDollarVolume20d);
  assert.deepEqual((await build(stub(), {heldSymbols: null, pinnedSymbols: 'ANT'})).symbols, CORE);
});

test('at most 40, counted after eligibility; held symbols are always there', async () => {
  const many = names(60);
  const broker = stub({actives: ['TQQQ', 'TSLA', ...many], missing: many.slice(0, 5)});
  const res = await build(broker, {heldSymbols: ['HELDA'], pinnedSymbols: ['PINA']});
  assert.equal(res.symbols.length, 40);
  assert.deepEqual(res.symbols.slice(0, 3), ['HELDA', 'PINA', many[5]]);
  assert.ok(!res.symbols.includes('SPY'), 'the core ETFs come last');
  const held = names(45);
  const full = await build(stub({actives: ['ACTA']}), {heldSymbols: held, pinnedSymbols: ['PINA']});
  assert.deepEqual(full.symbols, held);
  assert.ok(full.events.some(e => e.event === 'candidate_cap_exceeded_by_held'));
  assert.deepEqual((await build(stub({actives: ['ACTA', 'ACTB']}), {maxCandidates: 1})).symbols, ['ACTA']);
});

test('a held symbol that is ineligible is there, flagged; another is not', async () => {
  const penny = dailyBars(260, {o: 2, h: 2, l: 2, c: 2, v: 1e9});
  const broker = stub({daily: {PENNY: penny, CHEAP: penny}, actives: ['CHEAP'], missing: ['GONE'], assetFail: ['LOST']});
  const res = await build(broker, {heldSymbols: ['PENNY', 'TSLA', 'GONE', 'LOST']});
  assert.deepEqual(res.symbols, ['PENNY', 'TSLA', 'GONE', 'LOST', ...CORE]);
  const held = res.candidates.slice(0, 4);
  assert.ok(held.every(c => c.eligible === false && c.isHeld === true && c.ineligibleReasons.length > 0));
  assert.deepEqual(res.candidates[2].intraday, NONE);
  assert.ok(res.events.some(e => e.event === 'candidate_skipped' && e.symbol === 'GONE' && e.held === true));
});

test('eligibility is swing\'s: denylist, names, leveraged, dollar volume, price, new listings', async () => {
  const thin = dailyBars(260, {v: 190000}); // $19M a day
  const cheap = dailyBars(260, {o: 4, h: 4, l: 4, c: 4.99, v: 1e8});
  const young = dailyBars(4).map(b => ({...b, v: 1e6}));
  const opts = {
    actives: ['TSLA', 'TQQQ', 'NAMEA', 'NAMEB', 'THIN', 'CHEAP', 'NEWCO', 'GOOD', 'bad!', 'MOG.B'],
    names: {NAMEA: 'T3 Defense Inc.', NAMEB: 'Daily 2X Something ETF'},
    daily: {THIN: thin, CHEAP: cheap, NEWCO: young, ANT: young},
  };
  const res = await build(stub(opts), {pinnedSymbols: ['ANT', 'META']});
  assert.deepEqual(res.symbols, ['ANT', 'GOOD', ...CORE]);
  assert.deepEqual(res.pinnedIneligible, [{symbol: 'META', reasons: ['symbol is on the denylist', 'name matches denied term "META"']}]);
  assert.deepEqual(res.events.filter(e => e.event === 'pinned_ineligible').map(e => e.symbol), ['META']);
  // What swing would take of them is the same.
  const journal = {write: () => {}};
  const swing = await buildCandidates({broker: stub(opts), heldSymbols: [], researchNext: [], pinnedSymbols: ['ANT', 'META'], limits, journal});
  assert.deepEqual(swing.candidates.map(c => c.symbol).filter(s => !CORE_ETFS.includes(s)), ['ANT', 'GOOD']);
});

test('screeners that fail or say nothing are journaled; without any the list is held, pinned and core ETFs', async () => {
  const one = await build(stub({activesFail: true, gainers: ['GAINA']}), {pinnedSymbols: ['ANT']});
  assert.deepEqual(one.symbols, ['ANT', 'GAINA', ...CORE]);
  assert.deepEqual(one.screenerIssues, [{source: 'most_actives', kind: 'failed'}]);
  const args = {heldSymbols: ['HELDA'], pinnedSymbols: ['ANT']};
  const both = await build(stub({activesFail: true, moversFail: true}), args);
  assert.deepEqual(both.symbols, ['HELDA', 'ANT', ...CORE]);
  assert.deepEqual(both.events.map(e => [e.event, e.source]), [['screener_failed', 'most_actives'], ['screener_failed', 'movers']]);
  const empty = await build(stub({rawActives: {most_actives: [null, {}, {symbol: 5}]}}), args);
  assert.deepEqual(empty.screenerIssues.map(x => x.kind), ['empty', 'empty']);
  const bad = await build(stub({rawActives: {most_actives: 'x'}}), args);
  assert.deepEqual(bad.screenerIssues.map(x => x.kind), ['failed', 'empty']);
});

test('bars that fail: without daily ones only what is held is left, without 5-minute ones the features are null', async () => {
  const daily = await build(stub({dailyFail: true, actives: ['ACTA']}), {heldSymbols: ['HELDA'], pinnedSymbols: ['ANT']});
  assert.deepEqual([daily.symbols, daily.candidates[0].eligible], [['HELDA'], false]);
  assert.ok(daily.events.some(e => e.event === 'candidate_skipped' && /bars fetch failed/.test(e.reason)));
  const five = await build(stub({intradayFail: true, actives: ['ACTA']}));
  assert.deepEqual(five.symbols, ['ACTA', ...CORE]);
  assert.deepEqual(todays(five.candidates[0].intraday), NO_TODAY);
  assert.equal(five.candidates[0].intraday.range10dPct, 2);
  assert.deepEqual(five.events.filter(e => e.event === 'context_error'), [{event: 'context_error', source: 'bars_5m', error: 'down', symbols: 6}]);
  const odd = {ACTA: 5, ACTB: [null, 5], SPY: 'x'};
  const res = await build(stub({actives: ['ACTA', 'ACTB', 'ACTC'], intraday: odd}));
  assert.deepEqual(res.symbols.slice(0, 3), ['ACTA', 'ACTB', 'ACTC']);
  assert.deepEqual(todays(res.candidates[1].intraday), NO_TODAY);
  const oddDaily = await build(stub({actives: ['ACTA', 'ACTB'], daily: {ACTA: 5, ACTB: [null, 5, ...dailyBars(260)]}}));
  assert.deepEqual(oddDaily.symbols, ['ACTB', ...CORE]);
});

test('without a session today, or a calendar that says, nothing of today is read', async () => {
  for(const o of [{now: at('2026-11-22T16:00:00Z')}, {now: at('2026-11-23T14:00:00Z')}, {calendar: null}, {calendar: [{date: 'x'}]}]) {
    const broker = stub({actives: ['ACTA']});
    // eslint-disable-next-line no-await-in-loop
    const res = await build(broker, o);
    assert.equal(countOf(broker, 'getIntradayBars'), 0);
    assert.deepEqual([res.symbols, todays(res.candidates[0].intraday)], [['ACTA', ...CORE], NO_TODAY]);
  }
  // On a half day the volume is compared with that day's length.
  const now = at('2026-11-27T16:00:00Z');
  const shift = list => list.map(b => ({...b, t: new Date(Date.parse(b.t) + (4 * 86400e3)).toISOString()}));
  const daily = dailyBars(260, {until: '2026-11-25', v: 1e6});
  const broker = stub({actives: ['ACTA'], intraday: {ACTA: shift(bars(18))}, daily: {ACTA: daily}});
  const res = await build(broker, {now});
  assert.equal(res.candidates[0].intraday.relVolume, Number((18000 / (1e6 * (90 / 210))).toFixed(2)));
  assert.equal(res.candidates[0].intraday.gapPct, Number((((100 / 107) - 1) * 100).toFixed(2)), 'Wednesday\'s close');
});

test('requests are bounded: lookups only for what may be eligible, at most 60 of them for screened symbols', async () => {
  const [held, rest] = [names(25), names(400).slice(25)];
  const lists = {actives: rest.slice(0, 120), gainers: rest.slice(120, 240), losers: rest.slice(240)};
  const denied = Object.fromEntries(rest.map(s => [s, 'Daily 2X Something ETF']));
  const worst = stub({...lists, names: denied});
  const res = await build(worst, {heldSymbols: held, pinnedSymbols: ['ANT']});
  assert.deepEqual(res.symbols, [...held, 'ANT', ...CORE]);
  const counts = ['getMostActives', 'getMovers', 'getDailyBars', 'getAsset', 'getIntradayBars'].map(n => countOf(worst, n));
  assert.deepEqual(counts, [1, 1, 4, 25 + 1 + 60 + 5, 1]);
  assert.ok(worst.calls.every(([, list]) => !Array.isArray(list) || list.length <= 50));
  const [skip] = res.events.filter(e => e.event === 'candidate_skipped');
  assert.match(skip.reason, /lookup limit/);
  assert.equal(skip.symbols.length, 90, 'three lists of 50 were looked at');
  // What cannot be eligible anyway needs no lookup.
  const penny = dailyBars(260, {o: 2, h: 2, l: 2, c: 2, v: 1e9});
  const cheap = stub({gainers: ['CHEAP', 'TSLA', 'TQQQ', 'GONE'], daily: {CHEAP: penny}, missing: ['GONE']});
  await build(cheap);
  assert.deepEqual(cheap.calls.filter(c => c[0] === 'getAsset').map(c => c[1]), CORE);
});

test('5-minute bars are asked for from today\'s open, for the candidates only, 50 at a time', async () => {
  const broker = stub({actives: ['ACTA', 'TSLA']});
  await build(broker);
  assert.deepEqual(broker.calls.filter(c => c[0] === 'getIntradayBars'), [['getIntradayBars', ['ACTA', ...CORE], OPEN]]);
  const many = stub();
  await build(many, {heldSymbols: names(60)});
  assert.deepEqual(many.calls.filter(c => c[0] === 'getIntradayBars').map(c => c[1].length), [50, 10]);
});

const assetOf = symbol => ({symbol, name: symbol, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ'});

const throttled = () => {
  throw Object.assign(new Error('too many requests'), {status: 429});
};

test('asset lookups stop after 3 failures that are not a 404; held symbols stay, flagged', async () => {
  const held = names(7);
  const broker = stub({actives: names(50).slice(7), asset: throttled});
  const res = await build(broker, {heldSymbols: held, pinnedSymbols: ['ANT']});
  assert.equal(countOf(broker, 'getAsset'), 10, 'one batch of held ones, one of the others');
  assert.deepEqual(res.symbols, held);
  assert.ok(res.candidates.every(c => c.isHeld && !c.eligible && c.ineligibleReasons.length > 0));
  assert.match(res.candidates[6].ineligibleReasons[0], /lookups stopped/);
  assert.deepEqual(res.pinnedIneligible.map(p => p.symbol), ['ANT']);
  const stops = res.events.filter(e => e.event === 'candidate_skipped' && /lookups stopped/.test(e.reason));
  assert.equal(stops.length, 2, 'journaled once for each');
  assert.ok(stops.every(e => /too many requests/.test(e.reason)));
  assert.deepEqual(stops[0].symbols, ['SAF', 'SAG']);
  assert.deepEqual(stops[1].symbols.slice(0, 2), ['SAL', 'SAM']);
  assert.ok(stops[1].symbols.includes('VTI'), 'core ETFs too');
  // Two failures, or any number of 404s, do not stop them.
  const some = stub({actives: names(45), asset: (symbol, n) => (n <= 2 ? throttled() : assetOf(symbol))});
  const ok = await build(some);
  assert.deepEqual(ok.symbols.slice(0, 2), ['SAC', 'SAD']);
  assert.equal(ok.symbols.length, 40);
  const missing = stub({
    actives: names(40),
    asset: () => {
      throw Object.assign(new Error('not found'), {status: 404});
    },
  });
  await build(missing);
  assert.equal(countOf(missing, 'getAsset'), 45);
  // Failures add up, also when others succeed between them.
  const odd = stub({
    actives: names(40),
    asset: (symbol, n) => {
      if(n % 5 === 0) {
        throttled();
      }
      return assetOf(symbol);
    },
  });
  assert.equal((await build(odd)).symbols.length, 12);
  assert.equal(countOf(odd, 'getAsset'), 15);
});

test('failures of held lookups do not use up the 3 that stop the others', async () => {
  const held = names(7);
  const asset = symbol => (held.includes(symbol) ? throttled() : assetOf(symbol));
  const broker = stub({actives: names(12).slice(7), asset});
  const res = await build(broker, {heldSymbols: held, pinnedSymbols: ['ANT']});
  assert.deepEqual(res.symbols, [...held, 'ANT', ...names(12).slice(7), ...CORE]);
  assert.ok(res.candidates.slice(7).every(c => c.eligible));
  const stops = res.events.filter(e => e.event === 'candidate_skipped' && /lookups stopped/.test(e.reason));
  assert.deepEqual(stops.map(e => e.symbols), [['SAF', 'SAG']], 'held lookups stop by themselves: reads stay bounded');
  // Two held failures and two others are not three of either.
  const bad = [...held.slice(0, 2), 'SAI', 'SAJ'];
  const few = stub({actives: names(12).slice(7), asset: s => (bad.includes(s) ? throttled() : assetOf(s))});
  const some = await build(few, {heldSymbols: held});
  assert.deepEqual(some.symbols, [...held, 'SAH', 'SAK', 'SAL', ...CORE]);
});

test('every asset answering 429: the number of requests, over the real client', async () => {
  for(const [status, body] of [[429, {message: 'too many'}], [503, {}]]) {
    const {broker, urls} = paper((url) => {
      const {pathname, searchParams} = new URL(url);
      if(pathname.includes('/assets/')) {
        return {status, body};
      }
      if(pathname.includes('most-actives')) {
        return {body: {most_actives: names(50).map(symbol => ({symbol}))}};
      }
      if(pathname.includes('movers')) {
        const rows = names(150).map(symbol => ({symbol}));
        return {body: {gainers: rows.slice(50, 100), losers: rows.slice(100)}};
      }
      return {body: {bars: Object.fromEntries(searchParams.get('symbols').split(',').map(s => [s, dailyBars(260)]))}};
    });
    // eslint-disable-next-line no-await-in-loop
    const res = await build(broker);
    assert.deepEqual(res.symbols, []);
    assert.equal(urls.filter(u => u.includes('/assets/')).length, 15, '5 lookups, 3 attempts each');
    assert.equal(urls.length, 2 + 4 + 15);
  }
});

test('lookups are made 5 at a time, no more than there is room for, and their order is the list\'s', async () => {
  let running = 0;
  let most = 0;
  const asset = async (symbol, n) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => {
      setTimeout(resolve, 6 - (n % 6));
    });
    running -= 1;
    return assetOf(symbol);
  };
  const broker = stub({actives: names(60), asset});
  const res = await build(broker, {heldSymbols: ['HELDA', 'HELDB']});
  assert.deepEqual(res.symbols, ['HELDA', 'HELDB', ...names(38)]);
  assert.deepEqual([most, countOf(broker, 'getAsset')], [5, 40]);
});

test('an abort: rejects with its reason, also while a read hangs, and sends nothing more', async () => {
  const never = new Promise(() => {});
  const tick = () => new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  const reason = new Error('deadline');
  const cases = {
    getMostActives: b => Object.assign(b, {getMostActives: () => b.calls.push(['getMostActives']) && never}),
    getDailyBars: b => Object.assign(b, {getDailyBars: s => b.calls.push(['getDailyBars', s]) && never}),
    getAsset: b => Object.assign(b, {getAsset: s => b.calls.push(['getAsset', s]) && never}),
    getIntradayBars: b => Object.assign(b, {getIntradayBars: s => b.calls.push(['getIntradayBars', s]) && never}),
  };
  for(const [name, hang] of Object.entries(cases)) {
    const ctl = new AbortController();
    const broker = hang(stub({actives: names(20)}));
    const failing = assert.rejects(build(broker, {signal: ctl.signal, heldSymbols: names(60)}), reason);
    /* eslint-disable no-await-in-loop */
    await tick();
    const sent = broker.calls.length;
    assert.ok(countOf(broker, name) > 0, name);
    ctl.abort(reason);
    await failing;
    await tick();
    /* eslint-enable no-await-in-loop */
    assert.equal(broker.calls.length, sent, name);
  }
  // Between lookups and between chunks; before anything.
  const ctl = new AbortController();
  const during = stub({actives: names(20), asset: async () => ctl.abort(reason)});
  await assert.rejects(build(during, {signal: ctl.signal}), reason);
  assert.equal(countOf(during, 'getAsset'), 1, 'checked before every one');
  const chunked = new AbortController();
  const bySecond = stub({dailyFail: false});
  const {getDailyBars} = bySecond;
  bySecond.getDailyBars = (symbols) => {
    chunked.abort(reason);
    return getDailyBars(symbols);
  };
  await assert.rejects(build(bySecond, {signal: chunked.signal, heldSymbols: names(120)}), reason);
  assert.equal(countOf(bySecond, 'getDailyBars'), 1);
  const none = stub();
  await assert.rejects(build(none, {signal: AbortSignal.abort(reason)}), reason);
  assert.deepEqual(none.calls, []);
  const quiet = stub({actives: ['ACTA']});
  const events = [];
  await build(quiet, {signal: new AbortController().signal, journal: {write: e => events.push(e)}});
  assert.ok(!events.includes('candidate_skipped'));
});

test('error texts and names are clipped; a denied term far into a name still counts', async () => {
  const long = 'y'.repeat(1e5);
  const fail = () => {
    throw new Error(long);
  };
  const broker = stub({actives: ['ACTA'], names: {ACTA: `A${long}`, ACTB: `A${long} Defense`}, assetFail: []});
  const {getAsset} = broker;
  broker.getAsset = async s => (s === 'HELDA' ? fail() : {...await getAsset(s), ...s === 'HELDB' ? {name: {a: 1}, status: long} : {}});
  broker.getIntradayBars = async () => fail();
  broker.getMovers = async () => fail();
  const res = await build(broker, {heldSymbols: ['HELDA', 'HELDB'], pinnedSymbols: ['ACTB']});
  assert.deepEqual(res.symbols.slice(0, 3), ['HELDA', 'HELDB', 'ACTA']);
  assert.equal(res.candidates[2].name.length, 100);
  assert.equal(res.candidates[1].name, 'HELDB');
  assert.ok(res.candidates.every(c => c.ineligibleReasons.every(r => r.length <= 240)));
  assert.match(res.pinnedIneligible[0].reasons.join(), /Defense/i);
  assert.ok(res.events.length >= 4);
  res.events.forEach(e => assert.ok(JSON.stringify(e).length < 500, e.event));
  const daily = stub();
  daily.getDailyBars = async () => fail();
  const none = await build(daily, {heldSymbols: ['HELDA']});
  none.events.forEach(e => assert.ok(JSON.stringify(e).length < 500, e.event));
});

test('errors that are nothing at all', async () => {
  for(const thrown of [null, undefined, 'x', 5, {}]) {
    for(const name of ['getAsset', 'getDailyBars', 'getIntradayBars', 'getMovers']) {
      const broker = stub({actives: ['ACTA']});
      broker[name] = async () => {
        throw thrown;
      };
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await build(broker, {heldSymbols: ['HELDA']})).symbols[0], 'HELDA', `${name} ${thrown}`);
    }
  }
});

test('a symbol whose newest daily bar is older than 2 trading days is dropped, pinned ones too; held ones are flagged', async () => {
  const until = d => dailyBars(260, {until: d});
  const daily = {OLDA: until('2026-11-18'), OLDP: until('2026-11-18'), OLDH: until('2026-11-18'), OKAY: until('2026-11-19'), NOTIM: until('2026-11-23').map((x, i) => ({...x, t: `x${i}`}))};
  const broker = stub({actives: ['OLDA', 'OKAY', 'NOTIM'], daily});
  const res = await build(broker, {heldSymbols: ['OLDH'], pinnedSymbols: ['OLDP']});
  assert.deepEqual(res.symbols, ['OLDH', 'OKAY', ...CORE]);
  assert.match(res.candidates[0].ineligibleReasons.join(), /too old/);
  assert.deepEqual(res.pinnedIneligible.map(p => [p.symbol, p.reasons.length]), [['OLDP', 1]]);
  assert.ok(!broker.calls.some(c => c[0] === 'getAsset' && c[1] === 'OLDA'));
  const lines = res.events.filter(e => e.event === 'candidate_skipped' && e.symbols && /too old/.test(e.reason));
  assert.deepEqual(lines.map(e => e.symbols), [['OLDA', 'NOTIM']]);
  assert.ok(res.events.some(e => e.event === 'pinned_ineligible' && e.symbol === 'OLDP'));
  // Over Thanksgiving: on Monday the 30th, Wednesday is 2 trading days ago; without a calendar, 2 weekdays count.
  const over = {OLDA: until('2026-11-24'), OKAY: until('2026-11-25')};
  const args = {now: at('2026-11-30T16:00:00Z')};
  const thanks = await build(stub({actives: ['OLDA', 'OKAY'], daily: over}), args);
  assert.deepEqual(thanks.symbols, ['OKAY']);
  for(const cal of [null, rowsFor('2026-10-01', '2026-10-30')]) {
    // eslint-disable-next-line no-await-in-loop
    const unknown = await build(stub({actives: ['OLDA', 'OKAY'], daily}), {calendar: cal});
    assert.deepEqual(unknown.symbols, ['OKAY', ...CORE]);
  }
});

test('a suspected split is dropped, held ones are flagged', async () => {
  const at50 = bars(18).map(x => ({...x, o: 50, h: 50, l: 50, c: 50, vw: 50}));
  const broken = dailyBars(260).map((x, i) => (i === 259 ? {...x, o: 50, h: 50, l: 50, c: 50} : x));
  const broker = stub({actives: ['SPLIT', 'DAILY', 'FINE'], intraday: {SPLIT: at50, HELDA: at50, PINA: at50}, daily: {DAILY: broken}});
  const res = await build(broker, {heldSymbols: ['HELDA'], pinnedSymbols: ['PINA']});
  assert.deepEqual(res.symbols, ['HELDA', 'FINE', ...CORE]);
  const [held] = res.candidates;
  assert.deepEqual([held.eligible, held.intraday.gapPct, held.intraday.dayChangePct], [false, null, null]);
  assert.match(held.ineligibleReasons.join(), /split/);
  assert.deepEqual(res.pinnedIneligible.map(p => p.symbol), ['PINA']);
  assert.ok(!('SPLIT' in res.avgDollarVolume20d) && 'HELDA' in res.avgDollarVolume20d);
  const lines = res.events.filter(e => e.event === 'candidate_skipped' && /split/.test(e.reason));
  assert.deepEqual(lines.map(e => e.symbols), [['SPLIT', 'DAILY']]);
  // Today's daily bar says so too, without 5-minute ones.
  const only = await build(stub({actives: ['DAILY', 'FINE'], daily: {DAILY: broken}, intradayFail: true}));
  assert.deepEqual(only.symbols, ['FINE', ...CORE]);
});

test('nothing but reads', async () => {
  const broker = stub({actives: ['ACTA']});
  const only = ['getAsset', 'getDailyBars', 'getIntradayBars', 'getMostActives', 'getMovers'];
  const guarded = new Proxy(broker, {
    get(target, key) {
      assert.ok([...only, 'calls', 'then'].includes(key), String(key));
      return target[key];
    },
  });
  await build(guarded);
});

test('on the fixture: day candidates are built, and swing\'s are what they were', async () => {
  const args = {heldSymbols: ['MSFT'], pinnedSymbols: ['ANT']};
  const day = await build(new FixtureBroker({lastDailyBar: '2026-11-22'}), args);
  assert.deepEqual(day.symbols, ['MSFT', 'SPY', 'QQQ', 'AAPL', 'NVDA']);
  assert.ok(day.candidates.every(c => Object.values(c.intraday).every(Number.isFinite)), 'every feature');
  const isKnown = ({intraday: {vsVwapPct, trend30mPct}}) => Number.isFinite(vsVwapPct) && Number.isFinite(trend30mPct);
  assert.ok(day.candidates.every(isKnown));
  assert.deepEqual(day.pinnedIneligible.map(p => p.symbol), ['ANT']);
  // Its own daily bars end in April.
  assert.deepEqual((await build(new FixtureBroker(), args)).symbols, ['MSFT']);

  const events = [];
  const journal = {write: (event, data) => events.push([event, data.symbol])};
  const swing = await buildCandidates({broker: new FixtureBroker(), heldSymbols: ['MSFT'], researchNext: ['NVDA', 'bad!'], pinnedSymbols: ['ANT'], limits: makeLimits(), journal});
  assert.deepEqual(swing.candidates.map(c => c.symbol), ['MSFT', 'NVDA', 'SPY', 'QQQ', 'AAPL']);
  const keys = ['symbol', 'name', 'features', 'eligible', 'ineligibleReasons'];
  swing.candidates.forEach(c => assert.deepEqual(Object.keys(c), keys));
  assert.deepEqual(Object.keys(swing), ['candidates', 'avgDollarVolume20d', 'screenerIssues', 'pinnedIneligible']);
  assert.deepEqual(swing.pinnedIneligible, [{symbol: 'ANT', reasons: ['no bars', 'price unknown', 'average dollar volume unknown']}]);
  const noBars = CORE_ETFS.filter(s => !['SPY', 'QQQ'].includes(s));
  const skipped = noBars.map(s => ['candidate_skipped', s]);
  assert.deepEqual(events, [['candidate_skipped', 'ANT'], ['pinned_ineligible', 'ANT'], ...skipped]);
});
