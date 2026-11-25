/*
 * Child process for alert-durability.test.js: argv[2] how to die, argv[3] dirs as JSON. A monitor run books a realized loss
 * and then dies while submitting. No network; notify must never be reached.
 */
const fs = require('fs');
const path = require('path');
const {runMonitor} = require('../../src/monitor');
const {position, LiveBroker, hold, writePlan, writeLedger, setup} = require('../account-run-helpers');

const [how, dirsJson] = process.argv.slice(2);
const dirs = JSON.parse(dirsJson);
const broker = new LiveBroker({positions: [position('MSFT', 2, 400, 390)], prices: {MSFT: 390}});
broker.state.fills = [{
  id: 'f1',
  symbol: 'MSFT',
  side: 'sell',
  qty: '1',
  price: '360',
  order_id: 'x',
  transaction_time: new Date().toISOString(),
}];
const {deps} = setup({
  broker,
  // The phone is out of reach in this process: nothing may count as sent.
  notify: () => {
    throw new Error('phone out of reach');
  },
  accountLock: {waitMs: 0, watchdogMs: how === 'watchdog' ? 300 : 60000},
});
writeLedger(dirs, {MSFT: {qty: 3, avgCost: 400}});
writePlan(dirs, [hold('MSFT', 395, 500)]);
broker.submitOrder = () => {
  if(how === 'sigkill') {
    process.kill(process.pid, 'SIGKILL');
  }
  if(how === 'throw') {
    process.exit(3); // a crash
  }
  setInterval(() => {}, 1000);
  return new Promise(() => {});
};
fs.mkdirSync(path.join(dirs.stateDir), {recursive: true});
runMonitor({dirs, deps});
