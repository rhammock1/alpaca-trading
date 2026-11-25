/*
 * Loaded before cli.js in day-cli.test.js: a fixed clock (DAY_GATE_NOW), and an end to the process at anything that a run
 * outside its schedule must not touch: the network, another process, a lock, keys, or a module that trades.
 */
const Module = require('module');
const net = require('net');
const childProcess = require('child_process');

const now = Date.parse(process.env.DAY_GATE_NOW);
const RealDate = Date;
global.Date = class extends RealDate {
  /** @param {...*} args As Date's. */
  constructor(...args) {
    super(...args.length ? args : [now]);
  }

  /** @returns {number} the fixed time */
  static now() {
    return now;
  }
};
const stop = what => () => {
  console.error(`touched: ${what}`);
  process.exit(3);
};
net.connect = stop('network');
net.Socket.prototype.connect = stop('network');
['spawn', 'execFile', 'execFileSync', 'spawnSync', 'exec', 'execSync', 'fork'].forEach((name) => {
  childProcess[name] = stop(`child_process.${name}`);
});
const load = Module._load; // eslint-disable-line no-underscore-dangle
const NAMES = ['broker', 'credentials', 'lock', 'account-lock', 'day-runner', 'day-planning', 'day-session', 'cycle', 'monitor',
  'decision-engine'];
const FORBIDDEN = new RegExp(`(^|/)(${NAMES.join('|')})$`);
Module._load = (request, ...rest) => { // eslint-disable-line no-underscore-dangle
  if(FORBIDDEN.test(request)) {
    stop(request)();
  }
  return load(request, ...rest);
};
