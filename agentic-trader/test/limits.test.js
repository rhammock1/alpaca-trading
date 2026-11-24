const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {validateLimits, loadLimits} = require('../src/limits');
const {applyPreset, resumeBuying} = require('../src/limits-cli');

const PRESETS_DIR = path.join(__dirname, '..', 'limit-presets');

/**
 * @description Reads a preset file as an object.
 * @param {string} name
 * @returns {Object}
 */
function preset(name) {
  return JSON.parse(fs.readFileSync(path.join(PRESETS_DIR, `${name}.json`), 'utf8'));
}

/**
 * @description Makes a temp dir holding a read-only copy of the standard preset as risk-limits.json.
 * @returns {{dir: string, limitsPath: string}}
 */
function tempLimits() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-test-'));
  const limitsPath = path.join(dir, 'risk-limits.json');
  fs.copyFileSync(path.join(PRESETS_DIR, 'standard.json'), limitsPath);
  fs.chmodSync(limitsPath, 0o444);
  return {dir, limitsPath};
}

test('v2 standard preset validates and is frozen', () => {
  const limits = validateLimits(preset('standard'));
  assert.ok(Object.isFrozen(limits));
  assert.equal(limits.maxDeployedCapitalUsd, 1000);
});

test('each preset validates', () => {
  for(const name of ['conservative', 'standard', 'aggressive']) {
    assert.ok(Object.isFrozen(validateLimits(preset(name))), name);
  }
});

test('shipped risk-limits.json matches the standard preset', () => {
  const shipped = fs.readFileSync(path.join(__dirname, '..', 'risk-limits.json'), 'utf8');
  assert.deepEqual(JSON.parse(shipped), preset('standard'));
});

test('sleeveStartingCapitalUsd required and bounded', () => {
  const {sleeveStartingCapitalUsd, ...missing} = preset('standard');
  assert.equal(sleeveStartingCapitalUsd, 1000);
  assert.throws(() => validateLimits(missing), /missing key "sleeveStartingCapitalUsd"/);
  assert.throws(() => validateLimits({...preset('standard'), sleeveStartingCapitalUsd: 50}), /sleeveStartingCapitalUsd/);
  assert.throws(() => validateLimits({...preset('standard'), sleeveStartingCapitalUsd: 60000}), /sleeveStartingCapitalUsd/);
  assert.throws(() => validateLimits({...preset('standard'), sleeveStartingCapitalUsd: 999}), /sleeveStartingCapitalUsd/);
  assert.equal(validateLimits({...preset('standard'), sleeveStartingCapitalUsd: 1000}).sleeveStartingCapitalUsd, 1000);
  for(const name of ['conservative', 'standard', 'aggressive']) {
    assert.equal(preset(name).sleeveStartingCapitalUsd, 1000, name);
  }
});

test('rejects v1 keys', () => {
  assert.throws(() => validateLimits({...preset('standard'), symbolAllowlist: ['SPY']}), /unknown key "symbolAllowlist"/);
  assert.throws(() => validateLimits({...preset('standard'), maxSharesPerOrder: 10}), /unknown key "maxSharesPerOrder"/);
  assert.throws(() => validateLimits({...preset('standard'), version: 1}), /version must be 2/);
});

test('lossRebuyCooldownDays below 31 is refused', () => {
  assert.throws(() => validateLimits({...preset('standard'), lossRebuyCooldownDays: 30}), /lossRebuyCooldownDays/);
});

test('minConfidenceForBuy below 0.5 is refused', () => {
  assert.throws(() => validateLimits({...preset('standard'), minConfidenceForBuy: 0.49}), /minConfidenceForBuy/);
});

test('hard caps', () => {
  assert.throws(() => validateLimits({...preset('standard'), maxPositionPctOfBudget: 0.6}), /hard cap/);
});

test('symbolDenylist is validated and deduped; minOrderNotionalUsd stays below the order cap', () => {
  assert.deepEqual([...validateLimits({...preset('standard'), symbolDenylist: ['GME', 'GME']}).symbolDenylist], ['GME']);
  assert.throws(() => validateLimits({...preset('standard'), symbolDenylist: ['btc/usd']}), /symbolDenylist/);
  assert.throws(() => validateLimits({...preset('standard'), minOrderNotionalUsd: 350}), /minOrderNotionalUsd/);
});

test('applyPreset refuses without a TTY', async () => {
  const {limitsPath} = tempLimits();
  const before = fs.readFileSync(limitsPath, 'utf8');
  await assert.rejects(
    applyPreset({presetName: 'aggressive', isTTY: false, confirm: async () => 'aggressive', limitsPath, presetsDir: PRESETS_DIR}),
    /interactive terminal/,
  );
  assert.equal(fs.readFileSync(limitsPath, 'utf8'), before);
});

test('applyPreset requires typing the preset name', async () => {
  const {limitsPath} = tempLimits();
  const before = fs.readFileSync(limitsPath, 'utf8');
  await assert.rejects(
    applyPreset({presetName: 'aggressive', isTTY: true, confirm: async () => 'yes', limitsPath, presetsDir: PRESETS_DIR}),
    /confirmation/,
  );
  assert.equal(fs.readFileSync(limitsPath, 'utf8'), before);

  let shownDiff = '';
  const res = await applyPreset({
    presetName: 'aggressive',
    isTTY: true,
    confirm: async (diff) => {
      shownDiff = diff;
      return 'aggressive';
    },
    limitsPath,
    presetsDir: PRESETS_DIR,
  });
  assert.equal(res.changed, true);
  assert.match(res.sha256, /^[0-9a-f]{64}$/);
  assert.match(shownDiff, /maxNotionalPerOrderUsd: 350 -> 500/);
  // eslint-disable-next-line no-bitwise
  assert.equal(fs.statSync(limitsPath).mode & 0o777, 0o444);
  assert.deepEqual(JSON.parse(fs.readFileSync(limitsPath, 'utf8')), preset('aggressive'));
});

test('applyPreset rejects unknown preset names and path tricks', async () => {
  const {limitsPath} = tempLimits();
  await Promise.all(['nope', '../standard', 'Standard'].map(presetName => assert.rejects(
    applyPreset({presetName, isTTY: true, confirm: async () => presetName, limitsPath, presetsDir: PRESETS_DIR}),
    /preset/,
  )));
});

test('applyPreset with the already-active preset reports changed: false', async () => {
  const {limitsPath} = tempLimits();
  const res = await applyPreset({presetName: 'standard', isTTY: true, confirm: async () => 'standard', limitsPath, presetsDir: PRESETS_DIR});
  assert.equal(res.changed, false);
});

test('resumeBuying removes state/drawdown-halt.json and resets the high-water mark file', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-test-'));
  fs.writeFileSync(path.join(stateDir, 'drawdown-halt.json'), '{"at":"x"}');
  fs.writeFileSync(path.join(stateDir, 'equity-hwm.json'), '{"hwm": 1234.5}');
  assert.deepEqual(resumeBuying({stateDir}), {cleared: true});
  assert.equal(fs.existsSync(path.join(stateDir, 'drawdown-halt.json')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'equity-hwm.json'), 'utf8')), {hwm: null});
  assert.deepEqual(resumeBuying({stateDir}), {cleared: false});
  assert.equal(fs.readdirSync(stateDir).length, 1, 'no temp files left behind');
});

const MUSK = ['TSLA', 'SPCX', 'TSLP', 'XSHP', 'XAIW', 'DXYZ'];
const FUNDS = ('META METAM MTAW FBY FBYY METW PLTR PLTY PLTW PLYY PLIB TSLY TSLW TSYY TSII TSL TEST TLA TSIB YSPC XVMT '
  + 'XVPT XVSP XVTS MEA MEIB PLA').split(' ');
const DEFENSE = ('LMT NOC RTX GD LHX HII BA LDOS KTOS AVAV CACI SAIC BAH CW MRCY DRS AMTM VVX KRMN VOYG BWXT RCAT UMAC '
  + 'ONDS DCO MOG.A ESLT NPK BBAI DFNS FITE ITA PPA XAR SHLD MISL EUAD IDEF GCAD WAR JEDI NATO KDEF WDEF ARMY SHLA FOWF '
  + 'ARKX WEPN WDAF WDGF XDEF DUTY AMMO AIRO').split(' ');
const NAMES = ['Tesla', 'TSLA', 'SpaceX', 'Space X', 'Space Exploration', 'SPCX', 'Meta Platforms', 'META', 'Palantir',
  'PLTR', 'defense', 'defence', 'military', 'missile', 'missiles', 'munition', 'munitions', 'armament', 'armaments',
  'weapon', 'weapons', 'warfare', 'drone', 'drones'];

test('every preset and the shipped risk-limits.json carry the three exclusion lists; shipped equals standard', () => {
  const shippedPath = path.join(__dirname, '..', 'risk-limits.json');
  const shipped = JSON.parse(fs.readFileSync(shippedPath, 'utf8'));
  for(const raw of [preset('conservative'), preset('standard'), preset('aggressive'), shipped]) {
    assert.equal(raw.version, 2);
    assert.deepEqual(raw.symbolDenylist, [...MUSK, ...FUNDS, ...DEFENSE]);
    assert.deepEqual(raw.nameDenylist, NAMES);
    assert.deepEqual(raw.newListingSymbols, ['ANT']);
    const limits = validateLimits(raw);
    for(const k of ['symbolDenylist', 'nameDenylist', 'newListingSymbols']) {
      assert.deepEqual([...limits[k]], raw[k], `${k} has no duplicates`);
      assert.ok(Object.isFrozen(limits[k]), k);
    }
  }
  assert.equal(
    fs.readFileSync(shippedPath, 'utf8'),
    fs.readFileSync(path.join(PRESETS_DIR, 'standard.json'), 'utf8'),
  );
});

test('limits use preserves the three exclusion lists whichever preset is applied', async () => {
  for(const presetName of ['conservative', 'standard', 'aggressive']) {
    const {limitsPath} = tempLimits();
    // eslint-disable-next-line no-await-in-loop
    await applyPreset({presetName, isTTY: true, confirm: async () => presetName, limitsPath, presetsDir: PRESETS_DIR});
    const {limits} = loadLimits({filePath: limitsPath});
    assert.deepEqual([...limits.symbolDenylist], [...MUSK, ...FUNDS, ...DEFENSE], presetName);
    assert.deepEqual([...limits.nameDenylist], NAMES, presetName);
    assert.deepEqual([...limits.newListingSymbols], ['ANT'], presetName);
  }
});

test('nameDenylist is required, validated, capped and deduped', () => {
  const {nameDenylist, ...missing} = preset('standard');
  assert.ok(nameDenylist.length);
  assert.throws(() => validateLimits(missing), /missing key "nameDenylist"/);
  const withNames = v => validateLimits({...preset('standard'), nameDenylist: v});
  for(const bad of ['x', {0: 'Tesla'}, null, 5]) {
    assert.throws(() => withNames(bad), /"nameDenylist" must be array/, JSON.stringify(bad));
  }
  for(const bad of ['a', '', '  ', ' Tesla', 'Tesla ', '-x', 'x'.repeat(41), 'Te.la', '(a+)+$', 'a|b', 'café', 'a\tb',
    'a\nb', 'a_b', 5, null, ['Tesla'], {}]) {
    assert.throws(() => withNames([bad]), /nameDenylist entry/, JSON.stringify(bad));
  }
  assert.deepEqual(
    [...withNames(['ab', 'x'.repeat(40), 'AT&T', 'Lock-heed', 'T3 Def']).nameDenylist],
    ['ab', 'x'.repeat(40), 'AT&T', 'Lock-heed', 'T3 Def'],
  );
  assert.deepEqual([...withNames(['Tesla', 'Tesla', 'TESLA', 'Meta']).nameDenylist], ['Tesla', 'Meta']);
  const many = n => Array.from({length: n}, (_, i) => `term ${i}`);
  assert.equal(withNames(many(60)).nameDenylist.length, 60);
  assert.throws(() => withNames(many(61)), /nameDenylist.*60/);
});

test('newListingSymbols is required, validated, capped and deduped', () => {
  const {newListingSymbols, ...missing} = preset('standard');
  assert.deepEqual(newListingSymbols, ['ANT']);
  assert.throws(() => validateLimits(missing), /missing key "newListingSymbols"/);
  const withNew = v => validateLimits({...preset('standard'), newListingSymbols: v});
  for(const bad of ['ANT', null, 5, {0: 'ANT'}]) {
    assert.throws(() => withNew(bad), /"newListingSymbols" must be array/, JSON.stringify(bad));
  }
  for(const bad of ['ant', 'BTC/USD', '', 'TOOLONG', 5, null, ['ANT']]) {
    assert.throws(() => withNew([bad]), /newListingSymbols entry/, JSON.stringify(bad));
  }
  assert.deepEqual([...withNew(['ANT', 'ANT', 'BRK.B']).newListingSymbols], ['ANT', 'BRK.B']);
  assert.deepEqual([...withNew([]).newListingSymbols], []);
  const many = n => Array.from({length: n}, (_, i) => `N${String.fromCharCode(65 + i)}`);
  assert.equal(withNew(many(10)).newListingSymbols.length, 10);
  assert.throws(() => withNew(many(11)), /newListingSymbols.*10/);
});
