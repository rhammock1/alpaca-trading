/*
 * Durable alerts about several things at once, each of which is said once: a thing is marked once the alert that names it was
 * sent, and while that alert is pending it is not raised again. Given up, it is neither, so it is said again if it lasts.
 */

const fs = require('fs');
const path = require('path');
const {readPending} = require('./pending-alerts');

/**
 * @description The marks in a file.
 * @param {string} file Path.
 * @returns {Object} key -> when; {} when there are none, or they cannot be read (then it is said again)
 */
function readMarks(file) {
  try {
    const marks = JSON.parse(fs.readFileSync(file, 'utf8'));
    return marks && typeof marks === 'object' && !Array.isArray(marks) ? marks : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description The things that no alert has said, or is about to say.
 * @param {string} stateDir State directory.
 * @param {string} file Name of the file with their marks.
 * @param {string[]} keys Their keys.
 * @returns {string[]} keys
 */
function untold(stateDir, file, keys) {
  const marks = readMarks(path.join(stateDir, file));
  const ofFile = readPending(stateDir).filter(p => p.mark && p.mark.file === file);
  const waiting = new Set(ofFile.flatMap(({mark}) => mark.keys || [mark.key]));
  return keys.filter(k => !marks[k] && !waiting.has(k));
}

/**
 * @description Sends (or queues) a durable alert about things.
 * @param {Object} run Run state {notify}.
 * @param {{file: string, keys: string[], message: string, opts: Object}} alert keys: what is marked when it was sent.
 */
function tellGroup({notify}, {file, keys, message, opts}) {
  notify(message, opts, {id: `${file}:${keys.join(',')}`, durable: true, mark: {file, keys}});
}

module.exports = {tellGroup, untold};
