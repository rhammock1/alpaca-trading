/*
 * The web app's static files (server/web/), listed and read once at startup into a frozen allowlist. Requests never
 * become paths: a name from the URL is only ever a key into that list.
 *
 * - Listed: regular files (never symlinks) directly in web/ and in its views/ and lib/ folders (real folders, not
 *   symlinks; nothing deeper), whose names are plain and whose type is html, css, js, svg, webmanifest or png.
 * - index.html is the shell, served at / and /index.html only.
 * - In the shell and in every css, js and webmanifest file, `{{asset:<name>}}` becomes `/assets/<name>?v=<version>`, so
 *   every reference (module imports included) names the file's current version and can be cached for a day. A placeholder
 *   naming no listed asset, or a cycle of them, stops the server from starting.
 * - Each file's ETag is the sha256 of what is served (placeholders filled in); its version (the ?v query) is the first 16
 *   hex digits of it. A file's version thus changes with any file it names.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
});
const SUBFOLDERS = Object.freeze(['views', 'lib']);
const SHELL = 'index.html';
const NAME_RE = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.(?:html|css|js|svg|webmanifest|png)$/i;
const MAX_NAME = 64;
const VERSION_DIGITS = 16;
const PLACEHOLDER_RE = /\{\{asset:([^}]*)\}\}/g;
// Types whose placeholders are filled in.
const TEMPLATED = Object.freeze(['.html', '.css', '.js', '.webmanifest']);

/**
 * @description Reads a regular file without following a symlink.
 * @param {string} file Path.
 * @returns {Buffer} contents
 */
function readNoFollow(file) {
  // eslint-disable-next-line no-bitwise
  return fs.readFileSync(file, {flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW});
}

/**
 * @description A served file.
 * @param {string} name Name (with its folder).
 * @param {Buffer} body Contents.
 * @returns {Object} {name, body, type, etag, version}
 */
function entryOf(name, body) {
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  return Object.freeze({name, body, type: TYPES[path.extname(name).toLowerCase()], etag: `"${hash}"`, version: hash.slice(0, VERSION_DIGITS)});
}

/**
 * @description The plain regular files of one folder of web/ (not the shell), as read.
 * @param {string} webDir web/.
 * @param {string} folder '' or a subfolder.
 * @returns {{name: string, body: Buffer}[]} files
 */
function listFolder(webDir, folder) {
  const dir = path.join(webDir, folder);
  if(folder) {
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch(err) {
      return [];
    }
    if(!st.isDirectory()) {
      return []; // a symlinked folder is left out
    }
  }
  return fs.readdirSync(dir, {withFileTypes: true})
    .filter(d => d.isFile() && d.name.length <= MAX_NAME && NAME_RE.test(d.name) && !(folder === '' && d.name === SHELL))
    .map((d) => {
      const name = folder ? `${folder}/${d.name}` : d.name;
      return {name, body: readNoFollow(path.join(dir, d.name))};
    });
}

/**
 * @description Lists and reads web/ once.
 * @param {string} webDir The web folder.
 * @returns {{shell: Object, asset: Function, names: Function}} the shell, an asset by name (or null), the asset names
 */
function loadWebFiles(webDir) {
  const raw = new Map();
  for(const folder of ['', ...SUBFOLDERS]) {
    listFolder(webDir, folder).forEach(f => raw.set(f.name, f.body));
  }
  let html;
  try {
    html = readNoFollow(path.join(webDir, SHELL));
  } catch(err) {
    throw new Error(`the web app needs a plain ${SHELL} in ${webDir} (${err.code || err.message})`);
  }
  const assets = new Map();
  const resolving = [];

  /**
   * @description A file with its placeholders filled in, the files it names first.
   * @param {string} name File name.
   * @param {Buffer} body As read.
   * @returns {Object} entry
   */
  function resolve(name, body) {
    if(!TEMPLATED.includes(path.extname(name).toLowerCase())) {
      return entryOf(name, body);
    }
    resolving.push(name);
    const text = body.toString('utf8').replace(PLACEHOLDER_RE, (all, dep) => {
      if(!raw.has(dep)) {
        throw new Error(`${name} names an asset that is not served: ${dep}`);
      }
      if(resolving.includes(dep)) {
        throw new Error(`a cycle of asset placeholders: ${[...resolving, dep].join(' -> ')}`);
      }
      if(!assets.has(dep)) {
        assets.set(dep, resolve(dep, raw.get(dep)));
      }
      return `/assets/${dep}?v=${assets.get(dep).version}`;
    });
    resolving.pop();
    return entryOf(name, Buffer.from(text, 'utf8'));
  }

  for(const [name, body] of raw) {
    if(!assets.has(name)) {
      assets.set(name, resolve(name, body));
    }
  }
  const shell = resolve(SHELL, html);
  return Object.freeze({
    shell,
    asset: name => (typeof name === 'string' && assets.has(name) ? assets.get(name) : null),
    names: () => [...assets.keys()].sort(),
  });
}

module.exports = {loadWebFiles, TYPES, SUBFOLDERS};
