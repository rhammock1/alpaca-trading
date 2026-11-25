/*
 * One day run in a process that is killed at a given point, for day-crash.test.js. Arguments: a JSON file {dirs, swingDir,
 * market (what the exchange has, read and written back at every change), now, kill: {point: 'before'|'after'|'rename', n}, calls
 * (file: what was called, when it was not killed)}. No network, Keychain or phone.
 */
const fs = require('fs');
const {mock} = require('node:test');
const {API, CHILD_DEPS, DayMarket, loadMarket, marketText} = require('../day-market');
const {runDay} = require('../../src/day-runner');

const o = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
mock.timers.enable({apis: ['Date'], now: o.now});
const ex = loadMarket(new DayMarket(), fs.readFileSync(o.market, 'utf8'));
const die = () => process.kill(process.pid, 'SIGKILL');
const {point, n} = o.kill || {};
const calls = [];
for(const name of API) {
  const inner = ex[name].bind(ex);
  ex[name] = async (...args) => {
    calls.push(name);
    const isIt = calls.length === n;
    if(isIt && point === 'before') {
      die();
    }
    const out = await inner(...args);
    if(name === 'submitOrder' || name === 'cancelOrder') {
      fs.writeFileSync(o.market, marketText(ex)); // Alpaca has it, whatever becomes of this process
    }
    if(isIt && point === 'after') {
      die();
    }
    return out;
  };
}
let renames = 0;
const {renameSync} = fs;
fs.renameSync = (...args) => {
  renames += 1;
  if(point === 'rename' && renames === n) {
    die();
  }
  return renameSync.call(fs, ...args);
};
const sleep = async (ms) => {
  mock.timers.setTime(Date.now() + ms);
};
const once = (event, fn) => event === 'spawn' && setImmediate(fn);
const spawn = () => ({pid: 1, on: once, once, unref() {}});
runDay({dirs: o.dirs, deps: {...CHILD_DEPS(), broker: ex, sleep, spawn}}).then((out) => {
  fs.writeFileSync(o.calls, JSON.stringify({out, calls, renames}));
  process.exit(0);
});
