/*
 * A runner or a planning process on an exchange in a file that another process trades on, too (day-processes.test.js). Arguments: a
 * JSON file {kind ('run' or 'session'), dirs, market, log, done, now, delayMs}. Every request reads the exchange, acts and writes
 * it back, and is logged. No network, Keychain or phone.
 */
const fs = require('fs');
const {mock} = require('node:test');
const {API, CHILD_DEPS, DayMarket, buyOf, loadMarket, marketText} = require('../day-market');
const {runDay} = require('../../src/day-runner');
const {runDayPlanning} = require('../../src/day-planning');

const o = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
mock.timers.enable({apis: ['Date'], now: o.now});
const ex = new DayMarket();
const reload = () => loadMarket(ex, fs.readFileSync(o.market, 'utf8'));
reload();
for(const name of API) {
  const inner = ex[name].bind(ex);
  ex[name] = async (...args) => {
    fs.appendFileSync(o.log, `${o.kind} ${name}\n`);
    await new Promise((resolve) => {
      setTimeout(resolve, o.delayMs);
    });
    reload();
    const out = await inner(...args);
    if(name === 'submitOrder' || name === 'cancelOrder') {
      fs.writeFileSync(o.market, marketText(ex));
    }
    return out;
  };
}
const engine = {
  kind: 'claude',
  planDay: async () => ({
    output: {market_view: 'm', actions: [buyOf(ex, 'NVDA')], research_next: [], notes_for_next_review: ''},
    retrievedUrls: [],
    meta: {model: 'claude-opus-5-5', costUsd: 0.2},
  }),
};
const once = (event, fn) => event === 'spawn' && setImmediate(fn);
const spawn = () => ({pid: 1, on: once, once, unref() {}});
const deps = {...CHILD_DEPS(), accountLock: {}, broker: ex, engine, spawn};
const call = o.kind === 'run' ? runDay : runDayPlanning;
call({dirs: o.dirs, deps}).then((out) => {
  fs.writeFileSync(o.done, JSON.stringify(out));
  process.exit(0);
});
