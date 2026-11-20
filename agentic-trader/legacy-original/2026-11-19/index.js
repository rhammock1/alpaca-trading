/*
 * Menu entry (node index.js 5). Runs ONE dry-run cycle of the paper-only agentic trader.
 * For paper order submission, scheduling and reports use agentic-trader/cli.js (see README.md).
 *
 * The previous version of this file looped with market orders and switched to live trading when
 * NODE_ENV=production; it was replaced by the gated, paper-only pipeline in src/.
 */

const {runCycle} = require('./src/cycle');

const run = async () => {
  const summary = await runCycle({dryRun: true});
  console.log(`\nSUMMARY ${JSON.stringify(summary)}`);
  console.log('This was a dry run. Use `node agentic-trader/cli.js cycle` to submit gate-approved orders to Alpaca PAPER.');
};

const name = () => 'AI Agentic Trader (paper, risk-gated; menu runs a dry-run cycle)';

module.exports = {run, name};
