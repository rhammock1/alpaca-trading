/*
 * The web app's static files (server/web/), listed and read once at startup into a frozen allowlist. Requests never
 * become paths: a name from the URL is only ever a key into that list.
 *
 * - Listed: regular files (never symlinks) directly in web/ and in its views/ and lib/ folders (real folders, not
 *   symlinks; nothing deeper), whose names are plain and whose type is html, css, js, svg, webmanifest or png.
 * - index.html is the shell, served at / and /index.html only. Its `{{asset:<name>}}` placeholders become
 *   `/assets/<name>?v=<version>`; a placeholder naming no listed asset stops the server from starting.
 * - Each file's ETag is its sha256; its version (the ?v query) is the first 16 hex digits of it.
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
 * @description The plain regular files of one folder of web/ (not the shell).
 * @param {string} webDir web/.
 * @param {string} folder '' or a subfolder.
 * @returns {Object[]} entries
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
      return entryOf(name, readNoFollow(path.join(dir, d.name)));
    });
}

/**
 * @description Lists and reads web/ once.
 * @param {string} webDir The web folder.
 * @returns {{shell: Object, asset: Function, names: Function}} the shell, an asset by name (or null), the asset names
 */
function loadWebFiles(webDir) {
  const assets = new Map();
  for(const folder of ['', ...SUBFOLDERS]) {
    listFolder(webDir, folder).forEach(e => assets.set(e.name, e));
  }
  let html;
  try {
    html = readNoFollow(path.join(webDir, SHELL)).toString('utf8');
  } catch(err) {
    throw new Error(`the web app needs a plain ${SHELL} in ${webDir} (${err.code || err.message})`);
  }
  const filled = html.replace(PLACEHOLDER_RE, (all, name) => {
    const e = assets.get(name);
    if(!e) {
      throw new Error(`${SHELL} names an asset that is not served: ${name}`);
    }
    return `/assets/${name}?v=${e.version}`;
  });
  const shell = entryOf(SHELL, Buffer.from(filled, 'utf8'));
  return Object.freeze({
    shell,
    asset: name => (typeof name === 'string' && assets.has(name) ? assets.get(name) : null),
    names: () => [...assets.keys()].sort(),
  });
}

module.exports = {loadWebFiles, TYPES, SUBFOLDERS};
