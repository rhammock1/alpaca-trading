#!/usr/bin/env node
/*
 * Agentic trader CLI (PAPER ONLY).
 *
 *   node agentic-trader/cli.js monitor [--in-window] [--dry-run [--simulate-open] [--offline]] [--no-notify]
 *   node agentic-trader/cli.js review [--scheduled] [--dry-run [--llm] [--offline]] [--no-notify]
 *   node agentic-trader/cli.js report [--scheduled] [--no-notify]
 *   node agentic-trader/cli.js check
 *   node agentic-trader/cli.js limits use <conservative|standard|aggressive>
 *   node agentic-trader/cli.js resume
 *   node agentic-trader/cli.js serve [--allow-loopback-for-test]
 *
 * monitor          one monitor pass: executes state/plan.json through the risk gate and submits gate-approved
 *                  limit orders to Alpaca PAPER; a trigger may fire one capped Claude check-in
 *   --in-window    scheduled runs: do nothing (journal monitor_skipped_outside_window, exit 0) unless Mon-Fri 09:40-15:40 ET
 *   --dry-run      everything except order submission, account-config changes and trading-state writes; stub engine
 *   --simulate-open (dry-run only) pretend the market is open with fresh quotes, to exercise approvals
 *   --offline      (dry-run only) use built-in fixture data instead of Alpaca
 * cycle            retired: prints "cycle was replaced by monitor" and exits 2
 * --scheduled     (review, report) launchd runs: do nothing (journal review_/report_skipped_schedule, exit 0) unless in the
 *                  window (review Sun 18:00-23:59 ET and no plan saved today; report Mon-Fri 16:20-23:59 ET and no report today)
 * review           weekly review: gathers data, asks Claude for a plan, validates and saves state/plan.json.
 *                  Places NO orders. --dry-run validates but does not save (stub engine unless --llm);
 *                  --offline (dry-run only) uses fixture data and skips EDGAR/FRED
 * report           end-of-day report + phone summary
 * check            read-only: validate limits, credentials, account configuration and state
 * limits use      interactive (TTY) only: replace risk-limits.json with a preset after typing its name
 * resume          clear the drawdown buy halt and reset the equity high-water mark
 * serve           read-only app server for the iPhone app, bound to server.bindAddress (WireGuard) from config.json
 *   --allow-loopback-for-test  permit a 127.0.0.1 bind for local checks (never in config or the launchd plist)
 * enforce-account  PAPER: set max_margin_multiplier=1 and no_shorting=true (safety-tightening only), then check
 */

const {
  inTradingWindow, etClock, reportDue, reviewDue, reportExistsToday, reviewedToday, scheduledReviewAttempts,
} = require('./src/schedule-window');

/* eslint-disable global-require */
/**
 * @description Loads the trading modules on first use. They are not required at the top of this file so that
 *   `serve` (the read-only app server) never pulls src/broker.js into its process.
 * @returns {Object} trading module exports
 */
function trading() {
  return {
    ...require('./src/monitor'),
    ...require('./src/report'),
    ...require('./src/review'),
    ...require('./src/limits'),
    ...require('./src/broker'),
    ...require('./src/credentials'),
    ...require('./src/limits-cli'),
    ...require('./src/journal'),
    ...require('./src/account-guard'),
  };
}
/* eslint-enable global-require */

/**
 * @description Read-only health check.
 */
async function check() {
  const mods = trading();
  const {loadLimits, loadAnthropicKeyFromKeychain, loadAlpacaPaperCredentials} = mods;
  const {PaperBroker, enforceAccountConfig, checkAccount} = mods;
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
  const positional = rest.filter(a => !a.startsWith('--'));
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const known = new Set(['--in-window', '--scheduled', '--dry-run', '--llm', '--simulate-open', '--offline', '--no-notify',
    '--allow-loopback-for-test']);
  for(const f of flags) {
    if(!known.has(f)) {
      throw new Error(`unknown flag ${f}`);
    }
  }
  if(cmd !== 'limits' && positional.length) {
    throw new Error(`unexpected argument ${positional[0]}`);
  }
  if(cmd === 'serve') {
    if([...flags].some(f => f !== '--allow-loopback-for-test')) {
      throw new Error('serve accepts only --allow-loopback-for-test');
    }
    // Read-only app server; loads server/index.js only, never the trading modules.
    const {runServe} = require('./server/index'); // eslint-disable-line global-require
    await runServe({allowLoopback: flags.has('--allow-loopback-for-test')});
    return;
  }
  if(flags.has('--allow-loopback-for-test')) {
    throw new Error('--allow-loopback-for-test is only for serve');
  }
  if(flags.has('--in-window')) {
    if(cmd !== 'monitor') {
      throw new Error('--in-window is only for monitor');
    }
    // Gate first: outside the window do nothing else (no lock, no network, no monitor run).
    const now = new Date();
    if(!inTradingWindow(now)) {
      const {weekday, time} = etClock(now);
      const {Journal: WindowJournal} = require('./src/journal'); // eslint-disable-line global-require
      new WindowJournal({cycleId: 'cli-monitor-window'}).write('monitor_skipped_outside_window', {etWeekday: weekday, etTime: time});
      return;
    }
  }
  if(flags.has('--scheduled')) {
    if(cmd !== 'review' && cmd !== 'report') {
      throw new Error('--scheduled is only for review and report');
    }
    // Gate first: nothing else (trading modules, lock, network) is touched unless the job is due.
    const now = new Date();
    const verdict = cmd === 'report' ? reportDue(now, reportExistsToday(now)) : reviewDue(now, reviewedToday(now), scheduledReviewAttempts(now));
    if(!verdict.due) {
      const {weekday, time} = etClock(now);
      const {Journal: GateJournal} = require('./src/journal'); // eslint-disable-line global-require
      new GateJournal({cycleId: `cli-${cmd}-schedule`}).write(`${cmd}_skipped_schedule`, {reason: verdict.reason, etWeekday: weekday, etTime: time});
      return;
    }
    if(cmd === 'review') {
      // Marker before the run (and before any lock/trading module) so crashed attempts still count toward the cap.
      const {Journal: GateJournal} = require('./src/journal'); // eslint-disable-line global-require
      new GateJournal({cycleId: 'cli-review-schedule'}).write('review_scheduled_attempt', {attempt: scheduledReviewAttempts(now) + 1});
    }
  }
  const mods = trading();
  const {applyPreset, readlineConfirm, Journal, resumeBuying, runMonitor, runWeeklyReview, runReport} = mods;
  const {loadAlpacaPaperCredentials, enforceAccountConfig, PaperBroker} = mods;
  if(cmd === 'limits') {
    if(positional[0] !== 'use' || positional.length !== 2) {
      throw new Error('usage: limits use <preset>');
    }
    const res = await applyPreset({presetName: positional[1], isTTY: !!process.stdin.isTTY, confirm: readlineConfirm});
    const entry = {preset: positional[1], changed: res.changed, oldSha256: res.previousSha256, newSha256: res.sha256};
    new Journal({cycleId: 'cli-limits'}).write('limits_changed', entry);
    console.log(res.changed ? `limits updated: sha256 ${res.sha256}` : 'limits already match this preset; no change');
  } else if(cmd === 'resume') {
    const res = resumeBuying();
    new Journal({cycleId: 'cli-resume'}).write('buying_resumed', {haltCleared: res.cleared});
    console.log(res.cleared ? 'drawdown halt cleared; equity high-water mark reset' : 'no drawdown halt was active; equity high-water mark reset');
  } else if(cmd === 'cycle') {
    console.log('cycle was replaced by monitor');
    process.exitCode = 2;
  } else if(cmd === 'monitor') {
    const dryRun = flags.has('--dry-run');
    if(flags.has('--llm')) {
      throw new Error('--llm is not supported by monitor');
    }
    if(!dryRun && (flags.has('--simulate-open') || flags.has('--offline'))) {
      throw new Error('--simulate-open and --offline require --dry-run');
    }
    const deps = flags.has('--no-notify') ? {notify: () => ({sent: false, reason: '--no-notify'})} : {};
    const summary = await runMonitor({dryRun, simulateOpen: flags.has('--simulate-open'), offline: flags.has('--offline'), deps});
    console.log(`\nSUMMARY ${JSON.stringify(summary)}`);
  } else if(cmd === 'review') {
    const dryRun = flags.has('--dry-run');
    if(flags.has('--simulate-open')) {
      throw new Error('--simulate-open is not supported by review');
    }
    if(!dryRun && (flags.has('--llm') || flags.has('--offline'))) {
      throw new Error('--llm and --offline require --dry-run');
    }
    const deps = flags.has('--no-notify') ? {notify: () => ({sent: false, reason: '--no-notify'})} : {};
    const summary = await runWeeklyReview({dryRun, useLlm: flags.has('--llm'), offline: flags.has('--offline'), deps});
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
    console.log('usage: node agentic-trader/cli.js monitor [--in-window] [--dry-run [--simulate-open] [--offline]] [--no-notify] '
      + '| review [--scheduled] [--dry-run [--llm] [--offline]] [--no-notify] | report [--scheduled] [--no-notify] | check | limits use <preset> '
      + '| resume | enforce-account | serve [--allow-loopback-for-test]');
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
