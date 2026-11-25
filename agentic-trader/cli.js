#!/usr/bin/env node
/*
 * Agentic trader CLI (PAPER ONLY).
 *
 *   node agentic-trader/cli.js monitor [--in-window] [--dry-run [--simulate-open] [--offline]] [--no-notify]
 *   node agentic-trader/cli.js review [--scheduled] [--dry-run [--llm] [--offline]] [--no-notify]
 *   node agentic-trader/cli.js report [--agent swing|day] [--scheduled] [--no-notify]
 *   node agentic-trader/cli.js day-run [--in-window] [--dry-run [--offline]] [--no-notify]
 *   node agentic-trader/cli.js day-session [--dry-run [--offline]] [--no-notify]
 *   node agentic-trader/cli.js day-session --rehearse [--off-hours]
 *   node agentic-trader/cli.js check [--agent swing|day]
 *   node agentic-trader/cli.js limits use <conservative|standard|aggressive>
 *   node agentic-trader/cli.js limits show [--agent swing|day]
 *   node agentic-trader/cli.js resume [--agent swing|day]
 *   node agentic-trader/cli.js ledger check|adjust|drop-held-back|release-order|settle-double|migrate ... [--agent swing|day]
 *   node agentic-trader/cli.js history sync
 *   node agentic-trader/cli.js history trades [--agent swing|day] [--since YYYY-MM-DD] [--symbol S]
 *   node agentic-trader/cli.js history summary [--agent swing|day] [--since YYYY-MM-DD]
 *   node agentic-trader/cli.js serve [--allow-loopback-for-test]
 *
 * --agent          which agent (default swing); for monitor, review, report, check, limits, resume and ledger. The day agent
 *                  has no monitor and no review (day-run and day-session are its own), so those refuse it
 * monitor          one monitor pass: executes state/plan.json through the risk gate and submits gate-approved
 *                  limit orders to Alpaca PAPER; a trigger may fire one capped Claude check-in
 *   --in-window    scheduled runs: do nothing (journal monitor_skipped_outside_window, exit 0) unless Mon-Fri 09:40-15:40 ET
 *   --dry-run      everything except order submission, account-config changes and trading-state writes; stub engine
 *   --simulate-open (dry-run only) pretend the market is open with fresh quotes, to exercise approvals
 *   --offline      (dry-run only) use built-in fixture data instead of Alpaca
 * cycle            retired: prints "cycle was replaced by monitor" and exits 2
 * --scheduled     (review, report) launchd runs: do nothing (journal review_/report_skipped_schedule, exit 0) unless in the
 *                  window (review Sun 18:00-23:59 ET and no plan saved today; report Mon-Fri 16:20-23:59 ET and today's sleeve
 *                  close not on record yet, at most 4 times). Each agent's report has its own attempts, close and journal
 * review           weekly review: gathers data, asks Claude for a plan, validates and saves state/plan.json.
 *                  Places NO orders. --dry-run validates but does not save (stub engine unless --llm);
 *                  --offline (dry-run only) uses fixture data and skips EDGAR/FRED
 * report           end-of-day report + phone summary; after the session it records the sleeve's close. --agent day: the day
 *                  agent's, in agents/day/reports (src/day-report.js)
 * day-run          one trading pass of the day agent (sandbox only): its exits and entries, through the risk gate, to Alpaca
 *                  PAPER; then starts the planning session that is due, if one is, as a process of its own (day-session)
 *   --in-window    scheduled runs: do nothing at all (exit 0) unless Mon-Fri 09:28-16:02 ET, on a day with a session, and not
 *                  more than 2 minutes after its close (as far as a calendar was read today); the journal is not printed
 *   --dry-run      read the account and print the intents, cancels and orders it would make; writes, sends and cancels nothing,
 *                  and takes no lock
 *   --offline      (dry-run only) use built-in fixture data instead of Alpaca
 * day-session      the planning session that is due, if one is: one Claude call, then one trading pass. Started by day-run;
 *                  --dry-run asks the stub and saves nothing
 *   --rehearse     a real Claude call on real data, which costs and counts as one (monthly cap, calls of the day); prints what it
 *                  proposes and saves nothing else: no plan, marks, orders or alerts. Refused while a kill switch is on and
 *                  outside market hours
 *   --off-hours    (with --rehearse) also outside market hours
 * check            read-only: validate limits, credentials, account configuration and state
 * limits use      interactive (TTY) only: replace risk-limits.json with a preset after typing its name. The day agent has no
 *                  presets, so it refuses it
 * limits show     read-only: an agent's limits, as a run would load them
 * resume          clear the drawdown buy halt and reset the equity high-water mark
 * ledger          the agents' books (src/ledger-cli.js; README "Ledger repair"). check is read-only and exits 1 when something is
 *                  wrong; migrate is dry without --apply; the others are for a terminal, and ask for a typed confirmation
 * serve           read-only app server for the iPhone app, bound to server.bindAddress (WireGuard) from config.json
 *   --allow-loopback-for-test  permit a 127.0.0.1 bind for local checks (never in config or the launchd plist)
 * enforce-account  PAPER: set max_margin_multiplier=1 and no_shorting=true (safety-tightening only), then check
 */

const {
  inTradingWindow, etClock, reportDue, reviewDue, closeRecordedToday, reviewedToday, scheduledReviewAttempts,
  scheduledReportAttempts, dayRunDue,
} = require('./src/schedule-window');
const {getAgent} = require('./src/agents');

const AGENT_COMMANDS = new Set(['monitor', 'review', 'report', 'check', 'limits', 'resume', 'ledger']);
// Commands that only the swing agent has. They run swing's code on swing's paths, so any other agent is refused.
const SWING_ONLY_COMMANDS = new Set(['monitor', 'review']);
// The day agent's own commands. They end their process: the next scheduled run must not wait for what a read left behind.
const DAY_COMMANDS = new Set(['day-run', 'day-session']);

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
    ...require('./src/notify'),
    ...require('./src/account-guard'),
  };
}
/* eslint-enable global-require */

/**
 * @description Takes `--agent <id>` out of a command's arguments. Throws unless the agent exists and has the command.
 * @param {string} cmd Command.
 * @param {string[]} args The command's arguments.
 * @returns {{agent: Object, rest: string[]}} profile (default swing), and the arguments without --agent
 */
function takeAgent(cmd, args) {
  const at = args.indexOf('--agent');
  if(at === -1) {
    return {agent: getAgent('swing'), rest: args};
  }
  if(!AGENT_COMMANDS.has(cmd)) {
    throw new Error(`--agent is only for ${[...AGENT_COMMANDS].join(', ')}`);
  }
  if(args.lastIndexOf('--agent') !== at) {
    throw new Error('--agent given more than once');
  }
  const id = args[at + 1];
  if(id === undefined || id.startsWith('--')) {
    throw new Error('--agent needs swing or day');
  }
  const agent = getAgent(id);
  if(agent !== getAgent('swing') && SWING_ONLY_COMMANDS.has(cmd)) {
    throw new Error(`the ${agent.id} agent has no ${cmd} yet`);
  }
  return {agent, rest: [...args.slice(0, at), ...args.slice(at + 2)]};
}

/**
 * @description Makes the day agent's directories. Swing's are made by whatever writes in them.
 * @param {Object} agent Profile from getAgent.
 */
function makeDirs(agent) {
  if(agent === getAgent('day')) {
    require('./src/day-dirs').ensureDirs(agent); // eslint-disable-line global-require
  }
}

/**
 * @description Read-only health check.
 * @param {Object} agent Profile from getAgent (whose limits to check; the account and keys are shared).
 */
async function check(agent) {
  const mods = trading();
  const {loadLimits, loadAnthropicKeyFromKeychain, loadAlpacaPaperCredentials} = mods;
  const {PaperBroker, enforceAccountConfig, checkAccount, isPaperMode} = mods;
  const out = {agent: agent.id};
  const {limits, sha256} = loadLimits({agent});
  out.limits = {ok: true, sha256, maxNotionalPerOrderUsd: limits.maxNotionalPerOrderUsd, maxDeployedCapitalUsd: limits.maxDeployedCapitalUsd};
  out.anthropicKeyInKeychain = !!loadAnthropicKeyFromKeychain();
  const creds = loadAlpacaPaperCredentials();
  out.alpacaPaperCredentials = !!creds;
  if(creds) {
    const broker = new PaperBroker(creds);
    const cfg = await enforceAccountConfig(broker, {readOnly: true});
    const account = await broker.getAccount();
    const acct = checkAccount(account, {blockSameDaySells: limits.blockSameDaySells, paper: isPaperMode(limits)});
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
 * @description Rehearses a planning session of the day agent.
 * @param {Set<string>} flags Its flags.
 */
async function rehearseCommand(flags) {
  const extra = [...flags].filter(f => !['--rehearse', '--off-hours'].includes(f));
  if(extra.length) {
    throw new Error(`${extra[0]} is not supported by --rehearse`);
  }
  const {runRehearsal} = require('./src/day-rehearsal'); // eslint-disable-line global-require
  console.log(JSON.stringify(await runRehearsal({offHours: flags.has('--off-hours')}), null, 2));
}

/**
 * @description Runs one of the day agent's commands.
 * @param {string} cmd day-run or day-session.
 * @param {Set<string>} flags Its flags.
 */
async function dayCommand(cmd, flags) {
  if(flags.has('--rehearse')) {
    await rehearseCommand(flags);
    return;
  }
  const extra = [...flags].filter(f => !['--in-window', '--dry-run', '--offline', '--no-notify'].includes(f));
  if(extra.length) {
    throw new Error(`${extra[0]} is not supported by ${cmd}`);
  }
  const [dryRun, offline] = [flags.has('--dry-run'), flags.has('--offline')];
  if(offline && !dryRun) {
    throw new Error('--offline requires --dry-run');
  }
  // Gate first: outside the window do nothing else (no journal, no lock, no network, no trading module).
  const inWindow = flags.has('--in-window');
  if(inWindow && !dayRunDue(new Date(), getAgent('day').stateDir).due) {
    return;
  }
  /* eslint-disable global-require */
  const {NO_NOTIFY} = require('./src/notify');
  const deps = flags.has('--no-notify') ? {notify: () => NO_NOTIFY, isMuted: true} : {};
  const {run} = cmd === 'day-run' ? {run: require('./src/day-runner').runDay}
    : {run: require('./src/day-planning').runDayPlanning};
  /* eslint-enable global-require */
  console.log(`\nSUMMARY ${JSON.stringify(await run({dryRun, offline, inWindow, deps}))}`);
}

/**
 * @description Entry point.
 * @param {string[]} argv
 */
async function main(argv) {
  const [cmd, ...args] = argv;
  if(cmd === 'history') {
    // Its own arguments. The one place that loads history/ (test/history-guard.test.js): nothing that trades may need it.
    const {runHistory} = require('./history/cli'); // eslint-disable-line global-require
    process.exitCode = await runHistory({args});
    return;
  }
  // First, so that nothing (not even a schedule gate's journal entry) runs for the wrong agent.
  const {agent, rest} = takeAgent(cmd, args);
  if(cmd === 'ledger') {
    // Its own arguments, and a broker that can only read.
    const {runLedger} = require('./src/ledger-cli'); // eslint-disable-line global-require
    process.exitCode = await runLedger({agent, args: rest, isTTY: !!process.stdin.isTTY});
    return;
  }
  const positional = rest.filter(a => !a.startsWith('--'));
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const known = new Set(['--in-window', '--scheduled', '--dry-run', '--llm', '--simulate-open', '--offline', '--no-notify',
    '--allow-loopback-for-test', '--rehearse', '--off-hours']);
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
  if(flags.has('--in-window') && cmd !== 'monitor' && cmd !== 'day-run') {
    throw new Error('--in-window is only for monitor and day-run');
  }
  if(flags.has('--rehearse') && cmd !== 'day-session') {
    throw new Error('--rehearse is only for day-session');
  }
  if(flags.has('--off-hours') && !flags.has('--rehearse')) {
    throw new Error('--off-hours is only for day-session --rehearse');
  }
  if(DAY_COMMANDS.has(cmd)) {
    await dayCommand(cmd, flags);
    return;
  }
  if(flags.has('--in-window')) {
    // Gate first: outside the window do nothing else (no lock, no network, no monitor run).
    const now = new Date();
    if(!inTradingWindow(now)) {
      const {weekday, time} = etClock(now);
      const {Journal: WindowJournal} = require('./src/journal'); // eslint-disable-line global-require
      new WindowJournal({cycleId: 'cli-monitor-window'}).write('monitor_skipped_outside_window', {etWeekday: weekday, etTime: time});
      return;
    }
  }
  let attempt = 1;
  if(flags.has('--scheduled')) {
    if(cmd !== 'review' && cmd !== 'report') {
      throw new Error('--scheduled is only for review and report');
    }
    // Gate first: nothing else (trading modules, lock, network) is touched unless the job is due.
    const now = new Date();
    const {stateDir, logDir: dir} = agent;
    const attempts = cmd === 'report' ? scheduledReportAttempts(now, dir) : scheduledReviewAttempts(now);
    const verdict = cmd === 'report' ? reportDue(now, closeRecordedToday(now, stateDir), attempts)
      : reviewDue(now, reviewedToday(now), attempts);
    makeDirs(agent);
    if(!verdict.due) {
      const {weekday, time} = etClock(now);
      const {Journal: GateJournal} = require('./src/journal'); // eslint-disable-line global-require
      new GateJournal({cycleId: `cli-${cmd}-schedule`, dir}).write(`${cmd}_skipped_schedule`, {reason: verdict.reason, etWeekday: weekday, etTime: time});
      return;
    }
    // Marker before the run (and before any lock/trading module) so crashed attempts still count toward the cap.
    const {Journal: GateJournal} = require('./src/journal'); // eslint-disable-line global-require
    const marker = new GateJournal({cycleId: `cli-${cmd}-schedule`, dir});
    attempt = attempts + 1;
    if(cmd === 'review') {
      marker.write('review_scheduled_attempt', {attempt});
    } else {
      marker.write('report_scheduled_attempt', {attempt});
    }
  }
  const mods = trading();
  const {applyPreset, showLimits, readlineConfirm, resumeBuying} = mods;
  const {Journal, runMonitor, runWeeklyReview, runReport} = mods;
  const {loadAlpacaPaperCredentials, enforceAccountConfig, loadLimits, PaperBroker, NO_NOTIFY} = mods;
  if(cmd === 'limits') {
    if(positional[0] === 'show' && positional.length === 1) {
      console.log(JSON.stringify(showLimits(agent), null, 2));
      return;
    }
    if(positional[0] !== 'use' || positional.length !== 2) {
      throw new Error('usage: limits use <preset> | limits show');
    }
    const isTTY = !!process.stdin.isTTY;
    const res = await applyPreset({presetName: positional[1], isTTY, confirm: readlineConfirm, agent});
    const entry = {preset: positional[1], changed: res.changed, oldSha256: res.previousSha256, newSha256: res.sha256};
    new Journal({cycleId: 'cli-limits', dir: agent.logDir}).write('limits_changed', entry);
    console.log(res.changed ? `limits updated: sha256 ${res.sha256}` : 'limits already match this preset; no change');
  } else if(cmd === 'resume') {
    if(agent !== getAgent('swing')) {
      // Not set up (or not safely) yet: fail here rather than create state for it.
      loadLimits({agent});
      makeDirs(agent);
    }
    const res = resumeBuying({stateDir: agent.stateDir});
    new Journal({cycleId: 'cli-resume', dir: agent.logDir}).write('buying_resumed', {haltCleared: res.cleared});
    const halt = res.cleared ? 'drawdown halt cleared' : 'no drawdown halt was active';
    console.log(`${agent.id}: ${halt}; equity high-water mark reset`);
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
    const deps = flags.has('--no-notify') ? {notify: () => NO_NOTIFY} : {};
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
    const deps = flags.has('--no-notify') ? {notify: () => NO_NOTIFY} : {};
    const summary = await runWeeklyReview({
      dryRun,
      useLlm: flags.has('--llm'),
      offline: flags.has('--offline'),
      scheduled: flags.has('--scheduled'),
      deps,
    });
    console.log(`\nSUMMARY ${JSON.stringify(summary)}`);
  } else if(cmd === 'report') {
    // eslint-disable-next-line global-require
    const run = agent === getAgent('day') ? require('./src/day-report').runDayReport : runReport;
    const res = await run({notify: !flags.has('--no-notify'), scheduled: flags.has('--scheduled'), attempt});
    console.log(res.skipped ? `report skipped: ${res.skipped}` : res.md);
    console.log(`notify: ${JSON.stringify(res.notified)}`);
  } else if(cmd === 'check') {
    await check(agent);
  } else if(cmd === 'enforce-account') {
    const creds = loadAlpacaPaperCredentials();
    if(!creds) {
      throw new Error('Alpaca paper credentials not found');
    }
    const res = await enforceAccountConfig(new PaperBroker(creds), {readOnly: false});
    console.log(JSON.stringify({ok: res.ok, reasons: res.reasons, changed: res.changed}, null, 2));
    await check(agent);
  } else {
    console.log('usage: node agentic-trader/cli.js monitor [--in-window] [--dry-run [--simulate-open] [--offline]] [--no-notify] '
      + '| day-run [--in-window] [--dry-run [--offline]] [--no-notify] | day-session [--dry-run [--offline]] [--no-notify] | day-session --rehearse [--off-hours] '
      + '| review [--scheduled] [--dry-run [--llm] [--offline]] [--no-notify] | report [--agent swing|day] [--scheduled] [--no-notify] | check [--agent swing|day] '
      + '| limits use <preset> | limits show [--agent swing|day] | resume [--agent swing|day] '
      + '| ledger check|adjust|drop-held-back|release-order|settle-double|migrate | history sync|trades|summary | enforce-account | serve [--allow-loopback-for-test]');
    process.exitCode = 2;
  }
}

if(require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`agentic-trader: ${err.message}`);
    process.exitCode = 1;
  }).then(() => DAY_COMMANDS.has(process.argv[2]) && process.exit());
}

module.exports = {main};
