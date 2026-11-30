/*
 * A spy on fs's writing functions, for the app server's read-only tests: every call that could write, create, remove or lock a
 * file while a function runs.
 */
const fs = require('fs');

const WRITERS = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync',
  'copyFileSync', 'cpSync', 'linkSync', 'symlinkSync', 'chmodSync', 'chownSync', 'utimesSync', 'truncateSync', 'ftruncateSync',
  'writeSync', 'writevSync', 'fsyncSync', 'createWriteStream', 'writeFile', 'appendFile', 'mkdir', 'rename', 'rm', 'unlink',
  'copyFile', 'chmod', 'utimes', 'truncate'];

/**
 * @description Counts every call of fs's writing functions, and every open for writing, while fn runs.
 * @param {Function} fn async () => *
 * @returns {Promise<string[]>} the calls
 */
async function fsWrites(fn) {
  const seen = [];
  const saved = new Map();
  for(const name of WRITERS) {
    if(typeof fs[name] === 'function') {
      saved.set(name, fs[name]);
      fs[name] = function spy(...args) {
        seen.push(`${name} ${String(args[0])}`);
        return saved.get(name).apply(this, args);
      };
    }
  }
  const {openSync} = fs;
  fs.openSync = function spy(file, flags, ...rest) {
    if(/\+|w|a/.test(String(flags || 'r'))) {
      seen.push(`openSync ${file} ${flags}`);
    }
    return openSync.call(this, file, flags, ...rest);
  };
  const promises = new Map();
  for(const name of ['writeFile', 'appendFile', 'mkdir', 'rename', 'rm', 'unlink', 'open', 'copyFile']) {
    promises.set(name, fs.promises[name]);
    fs.promises[name] = function spy(...args) {
      if(name !== 'open' || /\+|w|a/.test(String(args[1] || 'r'))) {
        seen.push(`promises.${name} ${String(args[0])}`);
      }
      return promises.get(name).apply(this, args);
    };
  }
  try {
    await fn();
  } finally {
    saved.forEach((f, name) => {
      fs[name] = f;
    });
    fs.openSync = openSync;
    promises.forEach((f, name) => {
      fs.promises[name] = f;
    });
  }
  return seen;
}

module.exports = {WRITERS, fsWrites};
