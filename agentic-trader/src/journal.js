/*
 * Append-only JSONL journal of every decision, rejection, order and fill.
 * Every record passes through redact() so credentials can never land on disk.
 */

const fs = require('fs');
const path = require('path');
const {LOG_DIR} = require('./paths');
const {etDate} = require('./time');

const SECRET_KEY_PATTERN = /(api[_-]?key|secret|token|authorization|password|key[_-]?id|credential)/i;
const registeredSecrets = new Set();

/**
 * @description Registers a secret value so it is scrubbed from any string written to logs.
 * @param {string} value
 */
function registerSecret(value) {
  if(typeof value === 'string' && value.length >= 8) {
    registeredSecrets.add(value);
  }
}

/**
 * @description Deep-copies `value`, replacing secret-looking keys and any registered secret substrings.
 * @param {*} value
 * @param {number} [depth]
 * @returns {*}
 */
function redact(value, depth = 0) {
  if(depth > 12) {
    return '[TRUNCATED]';
  }
  if(typeof value === 'string') {
    let out = value;
    for(const s of registeredSecrets) {
      if(out.includes(s)) {
        out = out.split(s).join('[REDACTED]');
      }
    }
    return out;
  }
  if(Array.isArray(value)) {
    return value.map(v => redact(v, depth + 1));
  }
  if(value instanceof Error) {
    return {name: value.name, message: redact(value.message, depth + 1), status: value.status};
  }
  if(value && typeof value === 'object') {
    const out = {};
    for(const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_PATTERN.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * @description Redacts a value's text, THEN cuts it to `max` characters, so a secret that straddles the cut can never
 *   leave a partial (unmatchable) fragment behind. Use this wherever a message or journal field is shortened.
 * @param {*} value Text (or anything; converted with String()).
 * @param {number} max Maximum length.
 * @returns {string} redacted, shortened text
 */
function redactClip(value, max) {
  return redact(String(value)).slice(0, max);
}

class Journal {
  /**
   * @param {Object} opts
   * @param {string} opts.cycleId
   * @param {string} [opts.dir]
   * @param {boolean} [opts.echo] - also print a one-line summary to stdout
   */
  constructor({cycleId, dir = LOG_DIR, echo = true}) {
    this.cycleId = cycleId;
    this.dir = dir;
    this.echo = echo;
    fs.mkdirSync(this.dir, {recursive: true});
  }

  /**
   * @description Path of the journal file for an ET date.
   * @param {string} [day]
   * @returns {string}
   */
  fileFor(day = etDate()) {
    return path.join(this.dir, `${day}.jsonl`);
  }

  /**
   * @description Appends one event.
   * @param {string} event
   * @param {Object} [data]
   */
  write(event, data = {}) {
    const record = redact({ts: new Date().toISOString(), cycleId: this.cycleId, event, ...data});
    fs.appendFileSync(this.fileFor(), `${JSON.stringify(record)}\n`);
    if(this.echo) {
      const brief = JSON.stringify(record).slice(0, 300);
      console.log(brief);
    }
  }
}

/**
 * @description Reads all journal records for an ET date.
 * @param {string} day
 * @param {string} [dir]
 * @returns {Object[]}
 */
function readJournal(day, dir = LOG_DIR) {
  const file = path.join(dir, `${day}.jsonl`);
  if(!fs.existsSync(file)) {
    return [];
  }
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch(err) {
      return {event: 'unparseable_line'};
    }
  });
}

module.exports = {Journal, readJournal, redact, redactClip, registerSecret};
