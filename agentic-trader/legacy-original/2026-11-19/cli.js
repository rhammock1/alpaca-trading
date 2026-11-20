#!/usr/bin/env node
/*
 * Agentic trader CLI (PAPER ONLY).
 *
 *   node agentic-trader/cli.js cycle [--dry-run] [--llm] [--simulate-open] [--offline]
 *   node agentic-trader/cli.js report [--no-notify]
 *   node agentic-trader/cli.js check
 *
 * cycle            one full cycle; submits gate-approved limit orders to Alpaca PAPER
 *   --dry-run      everything except order submission and account-config changes; stub LLM by default
 *   --llm          (dry-run only) call Claude instead of the stub, if the Keychain key exists
 *   --simulate-open (dry-run only) pretend the market is open with fresh quotes, to exercise approvals
 *   --offline      (dry-run only) use built-in fixture data instead of Alpaca
 * report           end-of-day report + phone summary
 * check            read-only: validate limits, credentials, account configuration and state
 * enforce-account  PAPER: set max_margin_multiplier=1 and no_shorting=true (safety-tightening only), then check
 */

const {runCycle} = require('./src/cycle');
const {runReport} = require('./src/report');
const {loadLimits} = require('./src/limits');
const {PaperBroker} = require('./src/broker');
const {loadAlpacaPaperCredentials, loadAnthropicKeyFromKeychain} = require('./src/credentials');
const {enforceAccountConfig, checkAccount} = require('./src/account-guard');

/**
 * @description Read-only health check.
 */
async function check() {
  const out = {};
  const {limits, sha256} = loadLimits();
  out.limits = {ok: true, sha256, maxNotionalPerOrderUsd: limits.maxNotionalPerOrderUsd, maxDeployedCapitalUsd: limits.maxDeployedCapitalUsd};
  out.anthropicKeyInKeychain = !!loadAnthropicKeyFromKeychain();
  const creds = loadAlpacaPaperCredentials();
  out.alpacaPaperCredentials = !!creds;
  if(creds) {
    const broker = new PaperBroker(creds);
    const cfg = await enforceAccountConfig(broker, {readOnly: true});
    const account = await broker.getAccount();
    const acct = checkAccount(account, {blockSameDaySells: limits.blockSameDaySells});
    out.accountConfig = {ok: cfg.ok, reasons: cfg.reasons, max_margin_multiplier: cfg.config.max_margin_multiplier, no_shorting: cfg.config.no_shorting};
    out.account = {
      ok: acct.ok,
      reasons: acct.reasons,
      warnings: acct.warnings,
      status: account.status,
      multiplier: account.multiplier,
      shorting_enabled: account.shorting_enabled,
      pattern_day_trader: account.pattern_day_trader,
      cash: account.cash,
      equity: account.equity,
      buying_power: account.buying_power,
    };
    out.clock = await broker.getClock();
  }
  console.log(JSON.stringify(out, null, 2));
}

/**
 * @description Entry point.
 * @param {string[]} argv
 */
async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest);
  const known = new Set(['--dry-run', '--llm', '--simulate-open', '--offline', '--no-notify']);
  for(const f of flags) {
    if(!known.has(f)) {
      throw new Error(`unknown flag ${f}`);
    }
  }
  if(cmd === 'cycle') {
    const dryRun = flags.has('--dry-run');
    if(!dryRun && (flags.has('--llm') || flags.has('--simulate-open') || flags.has('--offline'))) {
      throw new Error('--llm, --simulate-open and --offline require --dry-run');
    }
    const summary = await runCycle({dryRun, useLlm: flags.has('--llm'), simulateOpen: flags.has('--simulate-open'), offline: flags.has('--offline')});
    console.log(`\nSUMMARY ${JSON.stringify(summary)}`);
  } else if(cmd === 'report') {
    const {md, notified} = await runReport({notify: !flags.has('--no-notify')});
    console.log(md);
    console.log(`notify: ${JSON.stringify(notified)}`);
  } else if(cmd === 'check') {
    await check();
  } else if(cmd === 'enforce-account') {
    const creds = loadAlpacaPaperCredentials();
    if(!creds) {
      throw new Error('Alpaca paper credentials not found');
    }
    const res = await enforceAccountConfig(new PaperBroker(creds), {readOnly: false});
    console.log(JSON.stringify({ok: res.ok, reasons: res.reasons, changed: res.changed}, null, 2));
    await check();
  } else {
    console.log('usage: node agentic-trader/cli.js cycle [--dry-run [--llm] [--simulate-open] [--offline]] | report [--no-notify] | check | enforce-account');
    process.exitCode = 2;
  }
}

if(require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`agentic-trader: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {main};
