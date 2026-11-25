/*
 * Append-only files of one JSON object per line: every append is fsynced, and text after the last newline is a torn write.
 * Readers ignore it and the next append removes it, unless it is a whole valid line that only lost its newline: that one
 * counts, and the next append ends it. Which lines are valid is the caller's business.
 */

const fs = require('fs');
const path = require('path');

const NEWLINE = 10;

/**
 * @description fsyncs a directory, so a file just created in it survives a crash.
 * @param {string} dir Directory.
 */
function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @description Reads a file's whole lines. Never writes.
 * @param {string} file Path.
 * @param {Object} o {isWhole (text => boolean), journal (or null)}.
 * @returns {{exists: boolean, rows: string[]}} whether there is a file, and its whole lines as text
 */
function readRows(file, {isWhole, journal = null}) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return {exists: false, rows: []};
    }
    throw err;
  }
  const rows = content.split('\n');
  const torn = rows.pop();
  if(torn && isWhole(torn)) {
    rows.push(torn);
  } else if(torn && journal) {
    journal.write('ledger_truncated_line', {line: rows.length + 1, length: torn.length});
  }
  return {exists: true, rows};
}

/**
 * @description Cuts a torn last line off an open file, or ends a whole valid one that lacks its newline.
 * @param {number} fd Descriptor open for reading and writing.
 * @param {Object} o {name (for messages), isWhole, journal}.
 */
function repairTail(fd, {name, isWhole, journal}) {
  const {size} = fs.fstatSync(fd);
  if(size === 0) {
    return;
  }
  const last = Buffer.alloc(1);
  fs.readSync(fd, last, 0, 1, size - 1);
  if(last[0] === NEWLINE) {
    return;
  }
  const all = Buffer.alloc(size);
  let got = 0;
  while(got < size) {
    const n = fs.readSync(fd, all, got, size - got, got);
    if(n === 0) {
      throw new Error(`${name} changed while it was being repaired`);
    }
    got += n;
  }
  const keep = all.lastIndexOf(NEWLINE) + 1;
  if(isWhole(all.subarray(keep).toString('utf8'))) {
    fs.writeSync(fd, '\n');
    if(journal) {
      journal.write('ledger_line_repaired', {droppedBytes: 0});
    }
    return;
  }
  fs.ftruncateSync(fd, keep);
  if(journal) {
    journal.write('ledger_line_repaired', {droppedBytes: size - keep});
  }
}

/**
 * @description Appends text to a file in one write and fsyncs it, after removing a torn last line.
 * @param {string} file Path (its directory is created if missing).
 * @param {string} content Whole lines.
 * @param {Object} o {isWhole, journal (or null)}.
 */
function appendText(file, content, {isWhole, journal = null}) {
  if(!content) {
    return;
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, {recursive: true});
  const isNew = !fs.existsSync(file);
  const fd = fs.openSync(file, 'a+');
  try {
    repairTail(fd, {name: path.basename(file), isWhole, journal});
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if(isNew) {
    fsyncDir(dir);
  }
}

module.exports = {appendText, fsyncDir, readRows};
