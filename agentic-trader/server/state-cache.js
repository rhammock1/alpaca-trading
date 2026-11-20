/*
 * Read-only, mtime-keyed cache for trader state files. A file is re-read only when its mtime or size changes. Nothing
 * here writes, creates or locks anything: a missing file reads as `undefined` and a missing directory is never created.
 */

const fs = require('fs');

class StateCache {
  /**
   * @param {{maxEntries?: number}} [opts] Least-recently-used entries beyond maxEntries are dropped.
   */
  constructor({maxEntries = Infinity} = {}) {
    this.entries = new Map();
    this.maxEntries = maxEntries;
  }

  /**
   * @description Returns loader(file), re-running it only when the file's mtime or size changed. Loader errors are
   *   not cached (the next call retries).
   * @param {string} file Absolute path.
   * @param {Function} loader (file) => value
   * @returns {*} the loaded value, or undefined when the file does not exist
   */
  read(file, loader) {
    let st;
    try {
      st = fs.statSync(file);
    } catch(err) {
      if(err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        this.entries.delete(file);
        return undefined;
      }
      throw err;
    }
    const hit = this.entries.get(file);
    if(hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      this.entries.delete(file);
      this.entries.set(file, hit); // most recently used last
      return hit.value;
    }
    const value = loader(file);
    this.entries.delete(file);
    this.entries.set(file, {mtimeMs: st.mtimeMs, size: st.size, value});
    while(this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
    return value;
  }

  /**
   * @description Parsed JSON of a file, cached by mtime.
   * @param {string} file
   * @returns {*} parsed value, or undefined when missing; throws on bad JSON
   */
  json(file) {
    return this.read(file, f => JSON.parse(fs.readFileSync(f, 'utf8')));
  }
}

module.exports = {StateCache};
