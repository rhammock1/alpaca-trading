/*
 * Intraday features, the day agent's candidates and the 5-minute bars they come from. Synthetic bars, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {dailyInputs, intradayFeatures} = require('../src/intraday');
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

const inputs = (list, o = {}) => dailyInputs(list, {today: '2026-11-23', previousDay: '2026-11-20', isNewListing: false, ...o});

test('the previous close and average volume are of completed days: today\'s own bar is none of them', () => {
  const list = dailyBars(22);
  list[21].v = 1; // today, so far
  list[20].c = 103;
  const res = inputs(list);
  assert.deepEqual([res.prevClose, res.adv, res.priorDays.length], [103, 1e6, 21]);
  assert.equal(res.priorDays[20].c, 103);
  assert.deepEqual(inputs(list.slice(0, 21)).prevClose, 103, 'before today has one');
  assert.deepEqual(inputs([...list].reverse()).prevClose, 103);
  assert.equal(inputs([...list, list[20]]).priorDays.length, 21);
});

test('a symbol without a bar of the previous trading day has no previous close, volume or range', () => {
  const none = {prevClose: null, adv: null, priorDays: []};
  assert.deepEqual(inputs(dailyBars(30, {until: '2026-11-19'})), none);
  assert.deepEqual(inputs(dailyBars(30), {previousDay: null}), none, 'not known which day that is');
  for(const bad of [null, undefined, 5, 'x', {}, [], [null, 5, {t: 'x'}, {t: 5}, {}]]) {
    assert.deepEqual(inputs(bad), none, JSON.stringify(bad));
  }
});

test('average volume: 20 days, or 3 for a new listing, from its first trade on', () => {
  assert.equal(inputs(dailyBars(20)).adv, null, '19 and today');
  assert.equal(inputs(dailyBars(21)).adv, 1e6);
  const recent = dailyBars(40).map((b, i) => ({...b, v: i < 19 ? 9e9 : 2e6}));
  assert.equal(inputs(recent).adv, 2e6, 'the last 20');
  const listed = list => inputs(list, {isNewListing: true}).adv;
  assert.deepEqual([listed(dailyBars(3)), listed(dailyBars(4))], [null, 1e6]);
  const untraded = dailyBars(6).map((b, i) => ({...b, v: i < 2 ? 0 : 1e6}));
  assert.equal(listed(untraded), 1e6);
  for(const v of [NaN, -1, null, '5']) {
    assert.equal(inputs(dailyBars(30).map((b, i) => (i === 20 ? {...b, v} : b))).adv, null, String(v));
  }
  assert.equal(inputs(dailyBars(30, {v: 0})).adv, null);
  const noClose = dailyBars(30).map((b, i) => (i === 28 ? {...b, c: 0} : b));
  assert.equal(inputs(noClose).prevClose, null);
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

/**
 * @description Broker with bars for every symbol except `missing`, which counts its requests.
 * @param {Object} [o] {actives, gainers, losers (symbols), activesFail, moversFail, dailyFail, intradayFail, missing,
 *   names, daily {symbol: bars}, intraday {symbol: bars}, assetFail}.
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
const countOf = (broker, name) => broker.calls.filter(c => c[0] === name).length;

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

test('requests are bounded: lookups only for what may be eligible, at most 100 of them for screened symbols', async () => {
  const [held, rest] = [names(25), names(400).slice(25)];
  const lists = {actives: rest.slice(0, 120), gainers: rest.slice(120, 240), losers: rest.slice(240)};
  const denied = Object.fromEntries(rest.map(s => [s, 'Daily 2X Something ETF']));
  const worst = stub({...lists, names: denied});
  const res = await build(worst, {heldSymbols: held, pinnedSymbols: ['ANT']});
  assert.deepEqual(res.symbols, [...held, 'ANT', ...CORE]);
  const counts = ['getMostActives', 'getMovers', 'getDailyBars', 'getAsset', 'getIntradayBars'].map(n => countOf(worst, n));
  assert.deepEqual(counts, [1, 1, 4, 25 + 1 + 100 + 5, 1]);
  assert.ok(worst.calls.every(([, list]) => !Array.isArray(list) || list.length <= 50));
  const [skip] = res.events.filter(e => e.event === 'candidate_skipped');
  assert.match(skip.reason, /lookup limit/);
  assert.equal(skip.symbols.length, 50, 'three lists of 50 were looked at');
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
  const day = await build(new FixtureBroker(), {heldSymbols: ['MSFT'], pinnedSymbols: ['ANT']});
  assert.deepEqual(day.symbols, ['MSFT', 'SPY', 'QQQ', 'AAPL', 'NVDA']);
  const isKnown = ({intraday: {vsVwapPct, trend30mPct}}) => Number.isFinite(vsVwapPct) && Number.isFinite(trend30mPct);
  assert.ok(day.candidates.every(isKnown));
  assert.deepEqual(day.pinnedIneligible.map(p => p.symbol), ['ANT']);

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
