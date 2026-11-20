const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {normalizeUrl, hostAllowed, checkGrounding} = require('../src/grounding');
const {loadSources} = require('../src/sources');

const DOMAINS = ['sec.gov', 'reuters.com'];
const ID = 'edgar:0000320193-26-000105';

/**
 * @description Builds a grounding context.
 * @param {Object} [over]
 * @returns {Object}
 */
function ctx(over = {}) {
  return {contextIds: new Set([ID]), retrievedUrls: new Set(), domains: DOMAINS, ...over};
}

test('URL normalization matches cosmetic variants only', () => {
  assert.equal(normalizeUrl('http://www.Reuters.com/a/b/?utm_source=x#top'), normalizeUrl('https://reuters.com/a/b'));
  assert.notEqual(normalizeUrl('https://reuters.com/a/c'), normalizeUrl('https://reuters.com/a/b'));
  assert.equal(normalizeUrl('ftp://reuters.com/a'), null);
});

test('subdomain allowed, lookalike refused', () => {
  assert.equal(hostAllowed('https://www.sec.gov/x', ['sec.gov']), true);
  assert.equal(hostAllowed('https://notsec.gov/x', ['sec.gov']), false);
  assert.equal(hostAllowed('https://sec.gov.evil.com/', ['sec.gov']), false);
});

test('context id verifies', () => {
  const r = checkGrounding([{type: 'id', value: ID}], ctx());
  assert.equal(r.ok, true);
  assert.equal(r.verified.length, 1);
});

test('url must have been retrieved this response', () => {
  const r = checkGrounding([{type: 'url', value: 'https://www.sec.gov/a'}], ctx());
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /not retrieved/);
  const ok = checkGrounding(
    [{type: 'url', value: 'https://www.sec.gov/a/'}],
    ctx({retrievedUrls: new Set(['https://sec.gov/a'])}),
  );
  assert.equal(ok.ok, true);
});

test('retrieved but off-list host is refused', () => {
  const r = checkGrounding(
    [{type: 'url', value: 'https://evil.com/a'}],
    ctx({retrievedUrls: new Set(['https://evil.com/a'])}),
  );
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /not on the approved source list/);
});

test('empty sources is ungrounded', () => {
  const r = checkGrounding([], ctx());
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /no sources/);
});

test('one bad source fails the whole entry', () => {
  const r = checkGrounding([{type: 'id', value: ID}, {type: 'id', value: 'nope'}, {type: 'x', value: 'y'},
    {type: 'id', value: 5}], ctx());
  assert.equal(r.ok, false);
  assert.equal(r.verified.length, 1);
  assert.equal(r.reasons.length, 3);
});

test('loadSources refuses a writable file, unknown keys, bad domains; accepts valid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-test-'));
  const write = (name, obj, mode) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, JSON.stringify(obj));
    fs.chmodSync(p, mode);
    return p;
  };
  const good = {version: 1, domains: ['sec.gov', 'sec.gov', 'reuters.com']};
  assert.throws(() => loadSources({filePath: write('w.json', good, 0o644)}), /writable/);
  assert.throws(() => loadSources({filePath: write('k.json', {...good, extra: 1}, 0o444)}), /unknown key/);
  assert.throws(() => loadSources({filePath: write('d.json', {version: 1, domains: ['Bad_Host']}, 0o444)}), /domain/);
  assert.throws(() => loadSources({filePath: write('v.json', {...good, version: 2}, 0o444)}), /version/);
  const r = loadSources({filePath: write('ok.json', good, 0o444)});
  assert.deepEqual([...r.domains], ['sec.gov', 'reuters.com']);
  assert.ok(Object.isFrozen(r.domains));
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
});

test('shipped sources.json loads', () => {
  assert.ok(loadSources().domains.includes('sec.gov'));
});
