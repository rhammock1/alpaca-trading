const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {validateLimits} = require('../src/limits');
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

test('every preset and the shipped risk-limits.json carry the Musk-company denylist; shipped equals standard', () => {
  const denylist = ['TSLA', 'SPCX', 'TSLP', 'XSHP', 'XAIW'];
  for(const name of ['conservative', 'standard', 'aggressive']) {
    assert.deepEqual(preset(name).symbolDenylist, denylist, name);
  }
  const shippedPath = path.join(__dirname, '..', 'risk-limits.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(shippedPath, 'utf8')).symbolDenylist, denylist);
  assert.equal(
    fs.readFileSync(shippedPath, 'utf8'),
    fs.readFileSync(path.join(PRESETS_DIR, 'standard.json'), 'utf8'),
  );
});
