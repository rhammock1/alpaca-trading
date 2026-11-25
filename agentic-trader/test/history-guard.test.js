/*
 * Trading never needs the history: no module that trades, plans, reports or serves reaches history/ or pg, however it
 * is required.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {builtinModules, createRequire} = require('module');

const AGENT_DIR = path.join(__dirname, '..');
const ROOT = path.join(AGENT_DIR, '..');
const HISTORY = path.join(AGENT_DIR, 'history') + path.sep;
// Every command of cli.js but history, and what starts them.
const ENTRIES = ['src/monitor.js', 'src/review.js', 'src/report.js', 'src/day-runner.js', 'src/day-planning.js', 'src/day-session.js',
  'src/day-rehearsal.js', 'src/day-report.js', 'src/day-run.js', 'src/ledger-cli.js', 'src/limits-cli.js', 'src/broker.js', 'src/risk-gate.js',
  'server/index.js', 'decision-engine.js', 'index.js'];
const CALL_RE = /\b(require(?:\.resolve)?|import)\s*\(\s*([^)]*?)\s*\)/g;
const LITERAL_RE = /^(['"`])([^'"`$]+)\1$/;

/**
 * @description A module's code, without comments.
 * @param {string} file Path.
 * @returns {string} code
 */
const codeOf = file => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/**
 * @description What a module requires anywhere in it (also inside of functions).
 * @param {string} file Path.
 * @returns {{own: string[], packages: string[], unknown: string[]}} own files, package names, and calls that are no
 *   literal
 */
function requiresOf(file) {
  const out = {own: [], packages: [], unknown: []};
  for(const [call, , argument] of codeOf(file).matchAll(CALL_RE)) {
    const literal = LITERAL_RE.exec(argument);
    if(!literal) {
      out.unknown.push(call);
    } else if(literal[2].startsWith('.') || path.isAbsolute(literal[2])) {
      try {
        out.own.push(createRequire(file).resolve(literal[2]));
      } catch(err) {
        out.own.push(path.resolve(path.dirname(file), literal[2])); // a file that is not there (a config.json)
      }
    } else if(!literal[2].startsWith('node:') && !builtinModules.includes(literal[2])) {
      out.packages.push(literal[2]);
    }
  }
  return out;
}

/**
 * @description Everything that can be reached from some modules.
 * @param {string[]} entries Paths.
 * @param {Function} [isAllowed] Called with (from, to): false leaves an edge out.
 * @returns {{files: Set<string>, packages: Set<string>, unknown: string[]}} what is reached
 */
function reach(entries, isAllowed = () => true) {
  const found = {files: new Set(), packages: new Set(), unknown: []};
  const queue = [...entries];
  while(queue.length) {
    const file = queue.pop();
    if(!found.files.has(file)) {
      found.files.add(file);
      if(/\.js$/.test(file) && fs.existsSync(file)) {
        const {own, packages, unknown} = requiresOf(file);
        queue.push(...own.filter(to => isAllowed(file, to)));
        packages.forEach(p => found.packages.add(p));
        found.unknown.push(...unknown.map(u => `${path.relative(ROOT, file)}: ${u}`));
      }
    }
  }
  return found;
}

const isHistory = file => file.startsWith(HISTORY);
const isPg = name => /^pg($|[-/])/.test(name);

test('the walk sees requires wherever they are', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(require('os').tmpdir()), 'guard-')); // eslint-disable-line global-require
  fs.writeFileSync(path.join(dir, 'b.js'), 'const f = () => require("pg"); // require(\'x\')\n/* require("y") */');
  fs.writeFileSync(path.join(dir, 'c.js'), 'module.exports = async () => import(`pg-native`);');
  fs.writeFileSync(path.join(dir, 'a.js'), 'function g() { if(1) { require("./b"); } }\nconst n = "pg"; require(n);\nrequire.resolve(\'./c\');');
  const {files, packages, unknown} = reach([path.join(dir, 'a.js')]);
  assert.deepEqual([...files].map(f => path.basename(f)).sort(), ['a.js', 'b.js', 'c.js']);
  assert.deepEqual([...packages].sort(), ['pg', 'pg-native']);
  assert.deepEqual(unknown.length, 1);
});

test('no trading entry point reaches history/ or pg', () => {
  for(const entry of ENTRIES) {
    const {files, packages, unknown} = reach([path.join(AGENT_DIR, entry)]);
    assert.deepEqual([...files].filter(isHistory), [], entry);
    assert.deepEqual([...packages].filter(isPg), [], entry);
    assert.deepEqual(unknown, [], `${entry}: a require that is no literal`);
  }
});

test('nor does any other module of the trader, whoever may load it', () => {
  const dirs = ['src', 'server', 'data-sources'];
  const all = dirs.flatMap(d => fs.readdirSync(path.join(AGENT_DIR, d), {recursive: true}).filter(n => n.endsWith('.js')).map(n => path.join(AGENT_DIR, d, n)));
  assert.ok(all.length > 80);
  const {files, packages} = reach([...all, path.join(AGENT_DIR, 'decision-engine.js'), path.join(AGENT_DIR, 'index.js'), path.join(ROOT, 'index.js')]);
  assert.deepEqual([...files].filter(isHistory), []);
  assert.deepEqual([...packages].filter(isPg), []);
});

test('cli.js reaches history/ by one require, inside the history command', () => {
  const cli = path.join(AGENT_DIR, 'cli.js');
  const {own} = requiresOf(cli);
  assert.deepEqual(own.filter(isHistory), [path.join(HISTORY, 'cli.js')]);
  const code = codeOf(cli);
  const body = /if\(cmd === 'history'\) \{([\s\S]*?)\n {2}\}\n/.exec(code);
  assert.match(body[1], /require\('\.\/history\/cli'\)/);
  assert.match(body[1], /return;/);
  const {files, packages} = reach([cli], (from, to) => !(from === cli && isHistory(to)));
  assert.deepEqual([...files].filter(isHistory), []);
  assert.deepEqual([...packages].filter(isPg), []);
});

test('only history/db.js names pg, inside a function; history/ is the only place that uses a database', () => {
  const names = fs.readdirSync(HISTORY).filter(n => n.endsWith('.js')).sort();
  const withPg = names.filter(n => requiresOf(path.join(HISTORY, n)).packages.some(isPg));
  assert.deepEqual(withPg, ['db.js']);
  const code = codeOf(path.join(HISTORY, 'db.js'));
  assert.doesNotMatch(code, /^(const|let|var) .*= require\('pg'\)/m);
  assert.equal(code.match(/require\('pg'\)/g).length, 1);
});

test('history/ has no way to trade: it reaches no broker, gate, lock or Claude', () => {
  const entries = fs.readdirSync(HISTORY).filter(n => n.endsWith('.js')).map(n => path.join(HISTORY, n));
  const {files} = reach(entries);
  const names = ['broker', 'risk-gate', 'monitor', 'review', 'executor', 'cycle', 'account-lock', 'account-phase', 'lock', 'run-lock',
    'agent-view', 'day-run', 'day-pass', 'ledger-cli'];
  const forbidden = new RegExp(`^(src/(${names.join('|')})|decision-engine|server/)`);
  assert.deepEqual([...files].map(f => path.relative(AGENT_DIR, f)).filter(n => forbidden.test(n)), []);
});

test('history/ needs no keys: it reaches neither the credentials nor dotenv, and names no .env, Keychain or environment key', () => {
  const entries = fs.readdirSync(HISTORY).filter(n => n.endsWith('.js')).map(n => path.join(HISTORY, n));
  const {files, packages, unknown} = reach([...entries]);
  assert.deepEqual(unknown, []);
  assert.deepEqual([...packages].filter(p => p !== 'pg'), []);
  const reached = [...files].filter(f => !f.endsWith(path.join('src', 'paths.js')));
  const isOfKeys = f => /credential|keychain|dotenv|server\/config|data-sources/i.test(path.relative(AGENT_DIR, f));
  assert.deepEqual(reached.filter(isOfKeys), []);
  for(const file of reached.filter(f => f.endsWith('.js'))) {
    const code = codeOf(file);
    assert.doesNotMatch(code, /DOTENV_PATH|find-generic-password|usr\/bin\/security|[A-Z]_API_(KEY|SECRET)/, file);
    assert.doesNotMatch(code, /SEC_USER_AGENT|APCA_API/, file);
  }
  // At run time, too, with everything of it loaded (pg is not).
  const script = `
    for(const f of ${JSON.stringify(entries)}) { require(f); }
    process.stdout.write(JSON.stringify(Object.keys(require.cache).filter(f => /credentials|dotenv|node_modules/.test(f))));
    process.exit(0);`;
  const res = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', cwd: require('os').tmpdir(), timeout: 60e3}); // eslint-disable-line global-require
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '[]');
});

test('in a process: loading every entry point, and cli.js, loads neither', () => {
  const script = `
    const before = new Set();
    for(const f of ${JSON.stringify([...ENTRIES, 'cli.js'].map(e => path.join(AGENT_DIR, e)))}) { require(f); }
    const bad = Object.keys(require.cache).filter(f => f.startsWith(${JSON.stringify(HISTORY)}) || /node_modules\\/pg/.test(f));
    process.stdout.write(JSON.stringify(bad) + '\\n');
    process.exit(0);`;
  const res = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', cwd: require('os').tmpdir(), timeout: 60e3}); // eslint-disable-line global-require
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), '[]');
});
