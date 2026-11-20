/*
 * Menu entry (node index.js 5). Runs ONE dry-run monitor pass of the paper-only agentic trader.
 * For paper order submission, the weekly review, scheduling and reports use agentic-trader/cli.js (see README.md).
 *
 * The previous version of this file looped with market orders and switched to live trading when
 * NODE_ENV=production; it was replaced by the gated, paper-only pipeline in src/.
 */

const {runMonitor} = require('./src/monitor');

/**
 * @description Runs one dry-run monitor pass and prints its summary.
 * @returns {Promise<void>}
 */
const run = async () => {
  const summary = await runMonitor({dryRun: true});
  console.log(`\nSUMMARY ${JSON.stringify(summary)}`);
  console.log('This was a dry run. Use `node agentic-trader/cli.js monitor` to submit gate-approved orders to Alpaca PAPER.');
};

/**
 * @description Menu name.
 * @returns {string}
 */
const name = () => 'AI Agentic Trader (paper, risk-gated; menu runs a dry-run monitor pass)';

module.exports = {run, name};
