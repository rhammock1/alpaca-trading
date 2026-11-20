/*
 * Child process for the lock race test. Waits until argv[3] (ms epoch), tries the lock once, prints
 * {"acquired":bool,"pid":n}. A winner keeps holding (never releases) until the parent creates argv[4],
 * so late losers can never see a dead holder and take over.
 */
const fs = require('fs');
const {acquireLock} = require('../../src/lock');

const [lockPath, startAtRaw, doneFile] = process.argv.slice(2);
const startAt = Number(startAtRaw);
while(Date.now() < startAt) {
  // spin to line up all racers
}
const res = acquireLock(lockPath);
process.stdout.write(`${JSON.stringify({acquired: res.acquired, pid: process.pid})}\n`);
if(!res.acquired) {
  process.exit(0);
}
const timer = setInterval(() => {
  if(fs.existsSync(doneFile)) {
    clearInterval(timer);
    process.exit(0);
  }
}, 5);
setTimeout(() => process.exit(3), 20000);
