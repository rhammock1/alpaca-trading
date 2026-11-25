/*
 * A planning process for day-planning.test.js, in the place of `cli.js day-session`: the same code, on a fixture exchange and
 * an engine that takes its time. Arguments: a JSON file {stateDir, logDir, now, calendar, engineMs, die, done}.
 * No network, Keychain or phone.
 */
const fs = require('fs');
const {mock} = require('node:test');
const {DayMarket, buyOf, CHILD_DEPS} = require('../day-market');
const {runDayPlanning} = require('../../src/day-planning');

const o = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
mock.timers.enable({apis: ['Date'], now: o.now});
const ex = new DayMarket();
// The real engine, whose request ends this process: what it has reserved by then is on disk.
const clientOptions = {
  fetch: async () => {
    fs.writeFileSync(`${o.done}.asked`, String(process.pid));
    process.kill(process.pid, 'SIGKILL');
    return new Promise(() => {});
  },
};
const slow = {
  kind: 'claude',
  planDay: async () => {
    fs.writeFileSync(`${o.done}.asked`, String(process.pid));
    await new Promise((resolve) => {
      setTimeout(resolve, o.engineMs);
    });
    const output = {market_view: 'm', actions: [buyOf(ex, 'NVDA')], research_next: [], notes_for_next_review: ''};
    return {output, retrievedUrls: [], meta: {model: 'claude-opus-5-5', costUsd: 0.2}};
  },
};
const dirs = {stateDir: o.stateDir, logDir: o.logDir};
const deps = {...CHILD_DEPS(), broker: ex, clientOptions, ...o.die ? {} : {engine: slow}};
runDayPlanning({dirs, deps}).then((out) => {
  fs.writeFileSync(o.done, JSON.stringify({out, sent: ex.submitted.map(a => [a.symbol, a.side])}));
  process.exit(0);
});
