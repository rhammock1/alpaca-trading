/*
 * Child process for the watchdog tests: argv[2] scenario, argv[3] state directory (also the journal directory).
 * No network, no notify CLI.
 */
const {startWatchdog} = require('../../src/watchdog');
const {accountPhase} = require('../../src/account-phase');
const {createAlertQueue} = require('../../src/alert-queue');
const {Journal} = require('../../src/journal');

const [scenario, dir] = process.argv.slice(2);

if(scenario === 'idle') {
  startWatchdog({ms: 60000, onExpire: () => {}})();
} else if(scenario === 'released' || scenario === 'unsettled') {
  // Nothing but the watchdog keeps this process alive.
  const journal = new Journal({cycleId: 'child', dir, echo: false});
  const hang = scenario === 'unsettled' ? () => new Promise(() => {}) : () => {};
  const opts = {watchdogMs: scenario === 'unsettled' ? 300 : 60000};
  accountPhase({label: 'child', stateDir: dir, journal, alerts: createAlertQueue(() => {}, journal), opts}, hang);
} else if(scenario === 'hung') {
  const journal = new Journal({cycleId: 'child', dir, echo: false});
  const alerts = createAlertQueue(() => {}, journal);
  setInterval(() => {}, 1000); // what a hung socket does: keeps the process alive
  accountPhase({label: 'child', stateDir: dir, journal, alerts, opts: {watchdogMs: 100}}, () => new Promise(() => {}));
} else if(scenario === 'blocked') {
  setInterval(() => {}, 1000);
  startWatchdog({
    ms: 50,
    hardExitMs: 800,
    onExpire: () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25000); // like execFileSync on a hung CLI
    },
  });
} else if(scenario === 'resumed') {
  const stop = startWatchdog({ms: 50, hardExitMs: 600, onExpire: () => new Promise(() => {})});
  setTimeout(stop, 200); // the hung call came back; nothing else keeps the process alive
}
