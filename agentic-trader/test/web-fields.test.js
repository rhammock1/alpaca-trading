/*
 * The web app and the API cannot drift apart: every response field the app reads (test/web-fields.json, which the
 * browser render check test/web-render.js compares with the fields the app really touched) exists in the recorded
 * fixtures of its endpoint, and every endpoint the app requests has fixtures and declared fields.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {ENDPOINTS, endpointOf} = require('./web-fields-paths');

const DECLARED = require('./web-fields.json');

const FIXTURES = path.join(__dirname, '..', 'server', 'fixtures');
const WEB = path.join(__dirname, '..', 'server', 'web');

/**
 * @description Whether a field path ("a.b[].c") exists in a value: every object key on the way is an own property
 * (its value may be null); "[]" looks into any element. A null on the way ends that branch.
 * @param {*} value Value.
 * @param {string[]} parts Path parts.
 * @returns {boolean} whether it does
 */
function exists(value, parts) {
  if(!parts.length) {
    return true;
  }
  const [head, ...rest] = parts;
  if(head === '[]') {
    return Array.isArray(value) && value.some(v => exists(v, rest));
  }
  if(value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(value, head) && exists(value[head], rest);
}

/**
 * @description "a.b[].c[]" -> ["a", "b", "[]", "c", "[]"].
 * @param {string} p Path.
 * @returns {string[]} parts
 */
const partsOf = p => p.replace(/\[\]/g, '.[]').split('.').filter(Boolean);

/**
 * @description The JS source of the app (views and shared modules).
 * @returns {string} text
 */
function appSource() {
  const files = [
    ...fs.readdirSync(WEB).filter(f => f.endsWith('.js')).map(f => path.join(WEB, f)),
    ...fs.readdirSync(path.join(WEB, 'views')).map(f => path.join(WEB, 'views', f)),
  ];
  return files.map(f => fs.readFileSync(f, 'utf8')).join('\n');
}

test('the exists() rule: own keys, nulls allowed at the end, [] looks into any element', () => {
  const v = {a: {b: [{c: null}, {d: 1}]}, n: null};
  assert.equal(exists(v, partsOf('a.b[].c')), true);
  assert.equal(exists(v, partsOf('a.b[].d')), true);
  assert.equal(exists(v, partsOf('a.b[].e')), false);
  assert.equal(exists(v, partsOf('n')), true);
  assert.equal(exists(v, partsOf('n.x')), false);
  assert.equal(exists(v, partsOf('toString')), false);
});

test('every field the web app reads is in a recorded fixture of its endpoint', () => {
  const missing = [];
  for(const [key, fields] of Object.entries(DECLARED)) {
    const ep = ENDPOINTS.find(e => e.key === key);
    assert.ok(ep, `web-fields.json names an unknown endpoint ${key}`);
    const bodies = ep.fixtures.map(f => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${f}.json`), 'utf8')));
    for(const field of fields) {
      if(!bodies.some(b => exists(b, partsOf(field)))) {
        missing.push(`${key} ${field}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'fields the app reads but no fixture has');
});

test('every endpoint the web app requests has fixtures and declared fields; it requests nothing that writes', () => {
  const src = appSource();
  const paths = [...src.matchAll(/['`](\/v1\/[^'`]*)['`]/g)].map(m => m[1]);
  assert.ok(paths.length >= 12, `found ${paths.length} API paths`);
  for(const p of paths.filter(x => x !== '/v1/session' && x !== '/v1/session/logout')) {
    const concrete = p.replace(/\$\{[^}]+\}/g, 'X');
    const key = endpointOf(concrete);
    assert.ok(key, `the app requests ${p}, which has no fixtures`);
    assert.ok((DECLARED[key] || []).length > 0, `no declared fields for ${key}`);
  }
  // The only POSTs are sign-in and sign-out (api.js); no view sends anything.
  assert.deepEqual([...src.matchAll(/method: '([A-Z]+)'/g)].map(m => m[1]), ['POST']);
  assert.doesNotMatch(src, /\/v1\/devices/);
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.doesNotMatch(src, /\.style\b|setAttribute\('style'/);
});

test('every module reference of the web app goes through the {{asset:...}} placeholder', () => {
  const src = appSource();
  const imports = [...src.matchAll(/^import [^;]*? from '([^']+)';$/gm)].map(m => m[1]);
  assert.ok(imports.length > 10);
  for(const spec of imports) {
    assert.match(spec, /^\{\{asset:[a-z/.-]+\}\}$/, spec);
  }
  for(const f of fs.readdirSync(path.join(WEB, 'lib'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(WEB, 'lib', f), 'utf8'), /^import /m, `lib/${f} imports nothing`);
  }
});
