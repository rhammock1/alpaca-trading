/*
 * Read-only, mtime-keyed cache for trader state files. A file is re-read only when its mtime or size changes. Nothing
 * here writes, creates or locks anything: a missing file reads as `undefined` and a missing directory is never created.
 */

const fs = require('fs');

class StateCache {
  constructor() {
    this.entries = new Map();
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
      return hit.value;
    }
    const value = loader(file);
    this.entries.set(file, {mtimeMs: st.mtimeMs, size: st.size, value});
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
