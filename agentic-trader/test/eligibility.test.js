const test = require('node:test');
const assert = require('node:assert/strict');
const {eligibilityReasons, isDenied, isLeveragedOrInverse, ALLOWED_EXCHANGES} = require('../src/eligibility');
const {makeLimits} = require('./helpers');

const GOOD_ASSET = {class: 'us_equity', status: 'active', tradable: true, exchange: 'NYSE', name: 'Acme Corp'};

/**
 * @description Builds eligibility input with overrides.
 */
function input(overrides = {}) {
  return {symbol: 'ACME', asset: GOOD_ASSET, price: 50, avgDollarVolume20d: 50e6, ...overrides};
}

test('liquid NYSE stock is eligible', () => {
  assert.deepEqual(eligibilityReasons(input(), makeLimits()), []);
});

test('OTC is ineligible', () => {
  const r = eligibilityReasons(input({asset: {...GOOD_ASSET, exchange: 'OTC'}}), makeLimits());
  assert.ok(r.some(x => /exchange/.test(x)));
});

test('inactive is ineligible', () => {
  const r = eligibilityReasons(input({asset: {...GOOD_ASSET, status: 'inactive'}}), makeLimits());
  assert.ok(r.some(x => /active/.test(x)));
});

test('price below minimum', () => {
  const r = eligibilityReasons(input({price: 2}), makeLimits());
  assert.ok(r.some(x => /price/.test(x)));
});

test('non-finite price is ineligible', () => {
  assert.ok(eligibilityReasons(input({price: NaN}), makeLimits()).some(x => /price/.test(x)));
});

test('low dollar volume', () => {
  const r = eligibilityReasons(input({avgDollarVolume20d: 1e6}), makeLimits());
  assert.ok(r.some(x => /dollar volume/.test(x)));
});

test('unknown dollar volume', () => {
  const r = eligibilityReasons(input({avgDollarVolume20d: undefined}), makeLimits());
  assert.ok(r.includes('average dollar volume unknown'));
});

test('denylisted symbol', () => {
  const r = eligibilityReasons(input({symbol: 'BAD'}), makeLimits({symbolDenylist: ['BAD']}));
  assert.ok(r.some(x => /denylist/.test(x)));
});

test('missing asset fields fail closed and all reasons are returned', () => {
  const r = eligibilityReasons(input({asset: {}, price: 1}), makeLimits());
  assert.ok(r.length >= 5);
});

test('leveraged by name', () => {
  assert.equal(isLeveragedOrInverse('XYZ', 'ProShares UltraPro QQQ'), true);
});

test('leveraged by denylist', () => {
  assert.equal(isLeveragedOrInverse('SOXL', 'Direxion Daily Semiconductor'), true);
});

test('plain ETF is not leveraged', () => {
  assert.equal(isLeveragedOrInverse('SPY', 'SPDR S&P 500 ETF Trust'), false);
  assert.equal(isLeveragedOrInverse('SPY', null), false);
});

test('leveraged ETF is ineligible via eligibilityReasons', () => {
  const r = eligibilityReasons(input({symbol: 'TQQQ'}), makeLimits());
  assert.ok(r.some(x => /leveraged/.test(x)));
});

test('allowed exchanges constant', () => {
  assert.deepEqual(ALLOWED_EXCHANGES, ['NYSE', 'NASDAQ', 'ARCA', 'BATS', 'AMEX']);
});

test('leveraged name variants are caught', () => {
  for(const name of ['ProShares UltraShort QQQ', 'Bears 3x', 'Daily Bulls', 'Something -1x Fund']) {
    assert.equal(isLeveragedOrInverse('XYZ', name), true, name);
  }
});

test('added denylist tickers are caught', () => {
  assert.equal(isLeveragedOrInverse('DXD', 'Some Fund'), true);
  assert.equal(isLeveragedOrInverse('QID', 'Some Fund'), true);
});

test('plain ETF name still not leveraged', () => {
  assert.equal(isLeveragedOrInverse('SPY', 'SPDR S&P 500 ETF Trust'), false);
});

/**
 * @description Reasons for an otherwise good asset with the given name.
 * @param {*} name Asset name.
 * @param {Object} [limits] Limits.
 * @returns {string[]} reasons
 */
const nameReasons = (name, limits = makeLimits()) => eligibilityReasons(input({asset: {...GOOD_ASSET, name}}), limits);

test('denied terms in the asset name reject, as whole words and case-insensitively', () => {
  const cases = {
    'YieldMax TSLA Option Income Strategy ETF': 'TSLA',
    'T3 Defense Inc. Common Stock': 'defense',
    'Meta Platforms, Inc. Class A Common Stock': 'Meta Platforms',
    'Roundhill META WeeklyPay ETF': 'META',
    'Tesla, Inc. Common Stock': 'Tesla',
    'TESLA\'S SUPPLIERS FUND': 'Tesla',
    'Space Exploration Technologies Corp.': 'Space Exploration',
    'Space  Exploration Technologies': 'Space Exploration',
    'Palantir Technologies Inc. Class A': 'Palantir',
    'Global X DEFENSE Tech ETF': 'defense',
    'Aerospace/Defense Fund': 'defense',
    'Non-Defence Holdings': 'defence',
    'Drone Aviation Corp': 'drone',
    'Drones and Robots ETF': 'drones',
    'Anti-Missile Systems': 'missile',
    'Global Military ETF': 'military',
    'defense': 'defense',
  };
  for(const [name, term] of Object.entries(cases)) {
    assert.ok(nameReasons(name).includes(`name matches denied term "${term}"`), `${name}: ${nameReasons(name)}`);
  }
  assert.deepEqual(nameReasons('Global X DEFENSE Tech ETF'), ['name matches denied term "defense"']);
  assert.deepEqual(
    nameReasons('Meta Platforms, Inc. Class A Common Stock'),
    ['name matches denied term "Meta Platforms"', 'name matches denied term "META"'],
  );
});

test('longer words that merely contain a denied term do not match', () => {
  for(const name of ['Vanguard Consumer Defensive ETF', 'State Street SPDR S&P Metals and Mining ETF', 'Metadata Corp',
    'Teslar Inc', 'Spaceship Exploration Co', 'Exploration Space Co', 'Dronesville Bank', 'Militaryesque', 'Palantirs Co',
    'Metropolitan Bank', 'Antimissile2 Co', 'Anthropic, PBC Class A Common Stock', 'Defense2 Co', 'édefense']) {
    assert.deepEqual(nameReasons(name), [], name);
  }
});

test('a missing, non-string or blank name does not throw and is ineligible', () => {
  for(const name of [undefined, null, 5, {}, ['defense'], '', '   ', '\t\n', '\u00a0', '\u200b', '--']) {
    assert.deepEqual(nameReasons(name), ['asset name unknown'], JSON.stringify(name));
  }
  assert.doesNotThrow(() => eligibilityReasons(input({asset: null}), makeLimits()));
});

test('punctuation allowed in a term is literal', () => {
  const lim = makeLimits({nameDenylist: ['AT&T', 'Lock-heed']});
  assert.deepEqual(nameReasons('AT&T Inc', lim), ['name matches denied term "AT&T"']);
  assert.deepEqual(nameReasons('The lock-heed co', lim), ['name matches denied term "Lock-heed"']);
  assert.deepEqual(nameReasons('Lockheed', lim), []);
  // Unvalidated limits with regex metacharacters: still literal, no throw.
  const raw = {...makeLimits(), nameDenylist: ['a.c', '(x', 'b|d']};
  assert.deepEqual(nameReasons('abc xyz d', raw), []);
  assert.deepEqual(nameReasons('a.c', raw), ['name matches denied term "a.c"']);
});

test('matchers never go stale: each limits object uses its own list, and an unfrozen list is not cached', () => {
  assert.deepEqual(nameReasons('Zebra Co', makeLimits({nameDenylist: ['Zebra']})), ['name matches denied term "Zebra"']);
  assert.deepEqual(nameReasons('Zebra Co', makeLimits({nameDenylist: []})), []);
  const raw = {...makeLimits(), nameDenylist: ['Zebra']};
  assert.equal(nameReasons('Zebra Co', raw).length, 1);
  raw.nameDenylist[0] = 'Yak';
  assert.deepEqual(nameReasons('Zebra Co', raw), []);
  const same = makeLimits();
  for(const run of ['uncached', 'cached', 'cached again']) {
    assert.deepEqual(nameReasons('Tesla', same), ['name matches denied term "Tesla"'], run);
    assert.deepEqual(nameReasons('Acme Corp', same), [], run);
  }
});

test('the denylists beat the new-listing exception', () => {
  const lim = makeLimits({symbolDenylist: ['ANT'], newListingSymbols: ['ANT']});
  assert.deepEqual(eligibilityReasons(input({symbol: 'ANT'}), lim), ['symbol is on the denylist']);
  const byName = input({symbol: 'ANT', asset: {...GOOD_ASSET, name: 'Ant Defense'}});
  assert.deepEqual(eligibilityReasons(byName, makeLimits()), ['name matches denied term "defense"']);
});

test('every shipped denied symbol is rejected, and isDenied covers symbols and names', () => {
  const lim = makeLimits();
  for(const symbol of lim.symbolDenylist) {
    assert.ok(eligibilityReasons(input({symbol}), lim).includes('symbol is on the denylist'), symbol);
    assert.equal(isDenied({symbol}, lim), true, symbol);
  }
  assert.equal(isDenied({symbol: 'ACME', name: 'T3 Defense Inc.'}, lim), true);
  assert.equal(isDenied({symbol: 'ACME', name: 'Acme Corp'}, lim), false);
  assert.equal(isDenied({symbol: 'ANT', name: undefined}, lim), false);
});

test('primes with a large commercial business and broad ETFs are eligible on symbol and name', () => {
  const names = {
    GE: 'GE Aerospace Common Stock',
    HON: 'Honeywell International Inc. Common Stock',
    HWM: 'Howmet Aerospace Inc.',
    HEI: 'HEICO Corporation',
    TDG: 'TransDigm Group Incorporated',
    AIR: 'AAR Corp.',
    ATRO: 'Astronics Corporation Common Stock',
    RKLB: 'Rocket Lab Corporation Common Stock',
    TXT: 'Textron Inc.',
    OSK: 'Oshkosh Corporation (Holding Company)',
    PSN: 'Parsons Corporation Common Stock',
    SPY: 'State Street SPDR S&P 500 ETF Trust',
    QQQ: 'Invesco QQQ Trust, Series 1',
    XLI: 'State Street Industrial Select Sector SPDR ETF',
    XLY: 'State Street Consumer Discretionary Select Sector SPDR ETF',
  };
  for(const [symbol, name] of Object.entries(names)) {
    assert.deepEqual(eligibilityReasons(input({symbol, asset: {...GOOD_ASSET, name}}), makeLimits()), [], symbol);
  }
  assert.ok(eligibilityReasons(input({symbol: 'BA'}), makeLimits()).length, 'Boeing stays denied');
  for(const symbol of ['AIRO', 'DXYZ']) {
    assert.deepEqual(eligibilityReasons(input({symbol}), makeLimits()), ['symbol is on the denylist'], symbol);
  }
});

test('share classes: a denied base denies every class, plain symbols are never prefix-matched', () => {
  const lim = makeLimits();
  for(const symbol of ['MOG.B', 'MOG', 'GD.A', 'BA.X']) {
    assert.match(eligibilityReasons(input({symbol}), lim).join('; '), /symbol is on the denylist \(share class of /, symbol);
    assert.equal(isDenied({symbol}, lim), true, symbol);
  }
  assert.deepEqual(eligibilityReasons(input({symbol: 'MOG.B'}), lim), ['symbol is on the denylist (share class of MOG.A)']);
  assert.deepEqual(eligibilityReasons(input({symbol: 'MOG.A'}), lim), ['symbol is on the denylist']);
  for(const symbol of ['MOGA', 'MO', 'G', 'GDX', 'GDA', 'BAC', 'BABA', 'BRK.B', 'AAPL']) {
    assert.equal(isDenied({symbol}, lim), false, symbol);
  }
  const listed = makeLimits({symbolDenylist: ['ANT.A'], newListingSymbols: ['ANT.B']});
  assert.deepEqual(eligibilityReasons(input({symbol: 'ANT.B'}), listed), ['symbol is on the denylist (share class of ANT.A)']);
});

test('names are normalized and spaces and hyphens in terms are interchangeable', () => {
  const cases = {
    'T3 De­fense Inc.': 'defense',
    'T3 De​fense Inc.': 'defense',
    'ＤＥＦＥＮＳＥ Co': 'defense',
    'Space-X Holdings': 'Space X',
    'Space X Holdings': 'Space X',
    'Space - X Holdings': 'Space X',
    'Space‑Exploration Corp': 'Space Exploration',
    'Meta-Platforms Income ETF': 'Meta Platforms',
    'Global Weapons ETF': 'weapons',
    'Weapon Systems Co': 'weapon',
    'Munition Makers': 'munition',
    'World Armaments Fund': 'armaments',
  };
  for(const [name, term] of Object.entries(cases)) {
    assert.ok(nameReasons(name).includes(`name matches denied term "${term}"`), `${name}: ${nameReasons(name)}`);
  }
  const hyphen = makeLimits({nameDenylist: ['Lock-heed']});
  assert.deepEqual(nameReasons('The Lock heed Co', hyphen), ['name matches denied term "Lock-heed"']);
  assert.deepEqual(nameReasons('Weaponry Co'), []);
});

test('trademark signs and zero-width characters neither hide nor join words', () => {
  const cases = {
    'Tesla™ Fund': 'Tesla',
    'Palantir℠ ETF': 'Palantir',
    'Tesla® Fund': 'Tesla',
    'Tesla© Fund': 'Tesla',
    'Tesla™Inc': 'Tesla',
    'Tesla​Inc': 'Tesla',
    'Meta​Platforms Inc': 'Meta Platforms',
    'Space™ Exploration Co': 'Space Exploration',
    'De­fense Co': 'defense',
    'De​fense™ Co': 'defense',
    'Ｔｅｓｌａ™ Fund': 'Tesla',
  };
  for(const [name, term] of Object.entries(cases)) {
    assert.ok(nameReasons(name).includes(`name matches denied term "${term}"`), `${name}: ${nameReasons(name)}`);
  }
  assert.deepEqual(nameReasons('Palantir℠ ETF'), ['name matches denied term "Palantir"'], 'one reason per term');
  assert.deepEqual(nameReasons('Acme™ Consumer Defensive® ETF'), []);
});
