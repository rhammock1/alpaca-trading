# Agentic traders (PAPER ONLY): swing and day

Claude writes a weekly plan. Plain code executes it. A deterministic risk gate decides every order. Only
gate-approved limit orders reach Alpaca's **paper** API. Live trading is not implemented (see
[Path to live](#path-to-live)).

Two agents share the account: **swing** (a weekly plan, days to weeks) and **day** (a paper sandbox that never goes live: several
plans a day, everything sold the same day or within two trading days). What they share is in
[Two agents, one account](#two-agents-one-account); the day agent has [its own chapter](#the-day-trader). Unless it says
otherwise, this file is about the swing trader.

Swing acts on a **$1,000 sleeve** of the paper account (see [The sleeve](#the-sleeve)), holding a handful of
positions for days to weeks. Claude is called once a week, plus a few capped check-ins when a trigger fires.

## Architecture

| Job | When (ET) | Calls Claude? | What it does |
|---|---|---|---|
| `cli.js review` | Sunday 18:00-23:59 ET (launchd `StartInterval` 1800 with `--scheduled`; runs once, skipped if a plan was already saved today) | Yes (deep, `effort: high`) | Gathers data, asks Claude for a plan, validates it in code, saves `state/plan.json`. Places no orders. Writes `reports/review-<date>.md` and a 3-line phone summary. |
| `cli.js monitor` | every 30 min (launchd `StartInterval` 1800); `--in-window` skips outside Mon-Fri 9:40-15:40 ET | Only on a trigger | Executes the plan in code through the gate and submits approved limit orders. May fire one capped check-in. |
| `cli.js report` | Mon-Fri 16:20-23:59 ET (`StartInterval` 1800 with `--scheduled`; until today's sleeve close is on record, at most 4 attempts, the last alerts if there is still none; nothing on a day without a session in Alpaca's calendar) | No | `reports/<date>.md` plus a 3-line phone summary. |

```
cli.js monitor
  1. (locking)          steps 5-9 and 11-15 each hold the account lock (state/cycle.lock, shared by both agents; a
                        monitor waits up to 200 s for it). EDGAR and news for the triggers are read before it. The
                        check-in runs without it, under state/review.lock, for at most 5 minutes
  2. risk-limits.json   load; refuse if writable, unknown keys, above hard caps, or live flag set
     sources.json       load; refuse if writable
  3. KILL_SWITCH        if it or KILL_SWITCH_swing exists: stop before any network call
  4. credentials        Alpaca paper keys (.env); Anthropic key from the macOS Keychain
                        no Anthropic key => code-only entries and exits still run, check-ins are skipped
  5. account guard      PATCH /v2/account/configurations -> max_margin_multiplier=1, no_shorting=true
                        (the orders are read meanwhile; nothing comes of that before the configuration is there)
  6. ledger, snapshot   fills first (step 7), then the snapshot (code): clock, account, positions, open orders, fills, assets, quotes,
                        read together; what only buys need (average volumes) is read once the sells are out
  7. ledger             swing's own fills -> state/ledger.jsonl -> state/cost-basis.json; realized P&L; loss alerts and
                        re-buy cooldowns. Alpaca's positions are compared with both agents' books (a disputed
                        symbol is not bought; one that is short is not sold either)
  8. plan execution     state/plan.json -> intents: entries (price at or under limitPriceMax),
                        stop / target / review_by exits, trims
                        SELLS are gated and sent here, before Claude is asked; a stop or target first gets a
                        second look at its price (back on the safe side of its trigger and more than 1% away:
                        not sold; no second price: sold on the first). With no check-in to make, buys go too, and the run
                        ends (steps 12-15) without releasing the lock. A buy whose news could not be read waits
  9. triggers           code-only: -8% from entry, -5% on the day, new EDGAR 8-K/10-Q/10-K, earnings
                        within 2 trading days, review_by reached, entry price reached with fresh news
 10. check-in (maybe)   narrow Claude call about the triggering symbols; its plan changes are validated
 11. FRESH snapshot     only after a check-in: kill switch, limits, account, fills and plan re-read, then, for what
                        was not ordered yet,
 12. risk gate          evaluate() in src/risk-gate.js: pure function of (intents, snapshot, frozen limits)
 13. conflicts          before a sell, an open buy of it by either agent (its own too) is cancelled (if that can't be confirmed, the
                        sell waits for the next run; after 2 cancels since Alpaca refused its sell it goes out beside the buy); a buy is skipped while the other agent sells the symbol
 14. paper broker       submits only gate-approved objects (WeakSet token): limit / day / regular hours
 15. journal            logs/<ET-date>.jsonl
```

Exits are executed by code from the stops and targets Claude chose in advance. A price can gap through a stop
between monitor runs or overnight; the sell happens at the next run. Sells still pass the gate (held shares
only, no same-day sells).

### What the gate allows
- **Buy**: an eligible (not OTC, not leveraged/inverse, enough dollar volume and price, not excluded by symbol or name),
  active, tradable US equity or ETF; limit order only; regular hours, not within
  `noNewBuysMinutesBeforeClose` of the close (by Alpaca's clock, so a half day's is earlier). Quantity is fractional (4 decimals) only when
  `allowFractional` is on and the asset is fractionable, otherwise whole shares. Position size is scaled by
  the plan's confidence, and a buy needs at least `minConfidenceForBuy`. Paid only from **estimated settled
  cash**: `min(cash − open-buy notional, buying_power, non_marginable_buying_power) − sell proceeds from the
  last `unsettledLookbackDays` − pending transfers out − `cashReserveUsd`, reduced cumulatively across a batch.
  Limits on the notional per order, minimum order size, total deployed capital, open positions, new buys per
  week, orders per day (swing's count its sells; the day agent's only its buys) and buy intents per run all apply. Open
  positions (`maxOpenPositions`) are those held plus the symbols not held that the agent has an open buy of. A symbol sold
  at a loss is blocked from re-buying for `lossRebuyCooldownDays`, and for `rebuyCooldownMinutes` from the loss's fill if that is set.
- **Sell**: only a symbol held long, at most `min(qty, qty_available)`, at most `maxSellDeviationPct` under the last price, until
  `noSellsMinutesBeforeClose` before the close, on a price at most `maxSellQuoteAgeSeconds` old (buys: `maxQuoteAgeSeconds`). Both
  are judged by Alpaca's clock, or by the Mac's when trades show Alpaca's answer to be old (`src/alpaca-clock.js`), so a Mac whose clock
  is off refuses no sell. It is
  refused for its asset only when Alpaca says that is not tradable. With `blockSameDaySells`, shares bought today stay:
  at most that less the quantity bought today (from the fill ledger, exactly) may be sold, and the rest the next day; where
  that quantity is unknown, nothing of the symbol. When an exit is due but all of it was bought today, the trader's own open
  buy of the symbol is cancelled, so it doesn't keep buying at its stop. An own open sell blocks a second sell. No eligibility or confidence check: a held position can always be exited.

### What it rejects
Shorting, options, crypto, margin, notional orders, market orders (Claude cannot set an order type; the broker
always sends `limit`), extended hours, unknown or extra fields, non-numeric or out-of-range values, malformed
output, stale data, unknown state, duplicate symbols and symbols with an open order. Unknown state fails closed
(for example an unknown kill-switch state counts as on).

Halts come in two kinds. A **full halt** (kill switch, failed account checks, stale snapshot, market closed,
settled cash or positions unknown) stops everything. A **buy halt** (daily loss limit, sticky
`state/halt-<date>.json`, drawdown halt, unknown day P&L) rejects buys but lets sells and exits continue.
The drawdown halt triggers when equity falls `drawdownHaltPct` below the high-water mark and stays until you run
`resume`.

### Why Claude has no path around the gate
- Claude gets no tools that touch the broker. Its output is JSON parsed as untrusted data: every field is
  checked in `src/plan.js` with no coercion, and sources are grounded against the data code supplied and the
  domains in `sources.json`. Nothing it outputs is executed or written to the limits file.
- Plans become **intents** in code, and intents only reach the broker through `evaluate()`.
- Limits live in `risk-limits.json`. The path is hardcoded in `src/paths.js`, the parsed object is deep-frozen,
  and `src/limits.js` holds hard caps that override it. The file must be mode 444. That only guards against
  **accidental** writes: the agent runs as the file's owner and could chmod it back. Making the file
  root-owned is a **requirement before live**. `sources.json` has the same protection.
- Only one run touches the account at a time: `state/cycle.lock` is created with O_EXCL and shared by both
  agents. It is held for snapshot, reconcile, gate and submit, never during a Claude call; a run waits for
  it (90 s; the monitor 200 s, longer than the watchdog), then skips (`skip_locked`). A lock whose pid is alive is never broken; a lock with a dead pid, or
  with no readable pid and over 15 minutes old, is, and so is one over 5 minutes old whose pid now belongs to a process
  that started (by `ps`) more than a minute after the lock was taken (`stale_lock_removed` with `pidReused`). A monitor that
  can't get a lock over 5 minutes old alerts, once a day and durably: "exits are not being sent: <lock> held by pid N". A run that holds it for 3 minutes is ended (exit 70,
  `watchdog_expired`, one alert), which frees it. Alerts raised under the lock are sent once it is released;
  losses, halts and failed exits are first written to `state/pending-alerts.jsonl`, and a later run sends what a
  crash or a Wi-Fi drop left there (several in one message). Every run tries; of the failures within 30 minutes one counts, and an
  alert is given up after 12 that count or after three days (`alert_given_up` in the journal). It is marked as said only once
  it was sent, so a condition that lasts raises it again. A send that timed out may have arrived: after three of those it
  is tried every half hour only, and by the report.
- Only one planning call at a time per agent: `state/review.lock` is held from before a review's or check-in's
  Claude call until its result is saved. A second review, or a check-in, is skipped (`review_skipped_busy`,
  `checkin_skipped_busy`). Same dead-process rule; a hung planning process blocks planning (not trading) until it
  is stopped. Calls are abandoned after 5 minutes (check-in) or 15 (review), counted at their worst-case cost.
- `PaperBroker` can make three writes only: `POST /v2/orders` with a gate-approved object, `DELETE /v2/orders/<id>` with a
  cancel that `approveCancel` in the gate issued (for `swg-` and `day-` orders only), and a PATCH to the account
  configuration that can only tighten it. Each is sent once; only a sell order that Alpaca answered with a 429 is
  sent once more, after 2 s and with the same client order id, so it can never be there twice. The trading URL is the constant
  `https://paper-api.alpaca.markets`, and keys starting with `AK` (live) are refused.

## Files

| Path | Purpose |
|---|---|
| `cli.js` | `monitor`, `review`, `report`, `day-run`, `day-session`, `check`, `limits use`, `limits show`, `resume`, `ledger`, `history`, `enforce-account`, `serve` (`cycle` is retired and exits 2) |
| `risk-limits.json` | all risk limits (chmod 444) |
| `agents/day/risk-limits.json` | the day agent's risk limits (chmod 444) |
| `agents/day/config.json` | its non-safety settings (gitignored; copy `config.example.json`) |
| `agents/day/state`, `logs`, `reports` | its runtime output (gitignored) |
| `limit-presets/` | swing's `conservative`, `standard`, `aggressive`; applied with `limits use` |
| `sources.json` | approved domains Claude may cite and search (chmod 444) |
| `config.json` | non-safety settings: model, effort, token limits, spend cap, check-in caps, trigger thresholds, universe size, notify paths |
| `src/risk-gate.js`, `src/eligibility.js` | the gate and the security eligibility rules |
| `src/limits.js`, `src/limits-cli.js`, `src/day-denylists.js` | limits loading, validation, hard caps; swing's denylists for the day agent; `limits use`, `limits show` and `resume` |
| `src/account-guard.js`, `src/broker.js` | account config enforcement and settled-cash estimate; paper-only Alpaca client |
| `src/monitor.js`, `src/monitor-stages.js`, `src/check-in.js`, `src/executor.js`, `src/triggers.js` | monitor run, plan to intents, trigger detection and check-ins |
| `src/review.js`, `src/plan.js`, `src/grounding.js`, `src/universe.js`, `src/features.js` | weekly review, plan validation and storage, source grounding, candidate selection, indicators |
| `src/ledger.js` | fills to cost basis, realized P&L, loss alerts, cooldowns, high-water mark |
| `src/agent-view.js`, `src/lots.js`, `src/order-plan.js` | one agent's orders, fills and positions on the shared account; its fill ledger and lots; which plan entry an order is for |
| `src/ledger-cli.js`, `src/ledger-drops.js`, `src/ledger-agreement.js`, `src/jsonl.js` | the ledger commands; what the owner dropped or released; whether ledger and cost basis agree; append-only files |
| `src/account-session.js`, `src/account-check.js`, `src/conflicts.js` | a run's synced view and what the account check means for it; the check; wash-trade conflicts between agents |
| `src/sleeve.js`, `src/sleeve-close.js` | sleeve cash and equity; the day P&L from the last close |
| `src/cycle.js`, `src/lock.js` | snapshot building and order submission helpers; exclusive lock |
| `src/account-lock.js`, `src/account-phase.js`, `src/review-lock.js` | the shared account lock; a stretch of work under it; one planning call per agent |
| `src/watchdog.js`, `src/deadline.js`, `src/start-all.js` | ends a run that holds the account lock too long; bounds planning calls; reads started together |
| `src/alert-queue.js`, `src/pending-alerts.js` | alerts held back until the lock is free; those that must survive a crash |
| `decision-engine.js`, `data-sources/` | Claude calls (and the offline stub engine); EDGAR, FRED and news clients |
| `src/spend.js` | Anthropic usage to USD (tokens and web-search fees), monthly cap |
| `src/report.js`, `src/notify.js` | daily report and phone summary |
| `src/journal.js` | JSONL journal with secret redaction |
| `src/alpaca-clock.js` | Alpaca's time for both agents, whatever the Mac's clock says |
| `src/day-runner.js`, `src/day-pass.js`, `src/day-run.js`, `src/day-cancels.js`, `src/run-account.js`, `src/run-orders.js`, `src/run-lock.js` | the day runner: one trading pass; its set-up, its cancels; what it shares with the monitor |
| `src/day-planning.js`, `src/day-session.js`, `src/day-rehearsal.js`, `src/intraday.js` | the day agent's planning sessions: their own process, the call, its rehearsal, the indicators |
| `src/day-executor.js`, `src/holdings.js`, `src/market-calendar.js` | its plan and holdings to intents; exits and deadlines; trading days and closes |
| `src/day-state.js`, `src/day-dirs.js`, `src/day-events.js`, `src/day-failures.js`, `src/day-overdue.js`, `src/group-alerts.js`, `src/loss-alerts.js` | what it keeps between runs, its directories, its alerts |
| `src/day-report.js`, `src/day-report-text.js`, `src/day-trades.js` | its daily report; the trades in its ledger |
| `server/` | read-only app server (`cli.js serve`): the phone web app (`server/web/`) and its JSON API, each agent's figures from its own files (`swing-state.js`, `day-state.js`); contract in `server/API.md` |
| `history/` | the trade history in Postgres (`cli.js history`, see [Trade history](#trade-history)); nothing that trades loads it |
| `history-state/` | when the history last told the phone something (gitignored) |
| `launchd/*.plist` | `review`, `monitor` and `report` schedules, the `app-server` job, the day agent's `runner` and `report`, and `history-sync` (never auto-loaded) |
| `legacy-original/` | pre-change copies of every existing file this work rewrote or edited |
| `test/` | `npm run agent:test` |
| `logs/`, `state/`, `reports/` | runtime output (gitignored) |

Key state files: `state/plan.json` (the plan), `state/cost-basis.json` (per-symbol quantity and average
cost), `state/anthropic-usage-<YYYY-MM>.json` (spend), `state/checkins-<ISO week>.json` (check-in counts),
`state/halt-<date>.json` and the drawdown halt and high-water-mark files, `state/baseline.json` (the sleeve's start
and SPY's price then, for the benchmark).

## Setup

1. `npm install`, then create your config and edit its `notify.paths` to point at your `notify` CLI:
   ```sh
   cp agentic-trader/config.example.json agentic-trader/config.json
   ```
2. **No reset needed: the trader uses a $1,000 sleeve of the paper account.** The first non-dry `monitor`,
   `review` or `report` run reconciles fills and starts the sleeve (`state/cost-basis.json` records its start
   date and $1,000 starting capital, from `risk-limits.json` `sleeveStartingCapitalUsd`). Until then, buys fail
   closed with "sleeve not started", including in dry runs on a fresh state directory. If
   `state/equity-hwm.json` ever holds an account-sized value (for example from an older build that measured the
   whole account), run `npm run agent:resume` before trading so the high-water mark restarts on the sleeve.
   An older `state/baseline.json` that holds the account's equity is replaced by the sleeve's on the next report
   (the old one is kept as `state/baseline.account-<date>.json`).

   **Why the paper account isn't reset:** Alpaca only lets you delete the paper account and create a new one
   (new keys, a fresh balance of your choosing), and the old paper history goes with it. A $1,000 sleeve
   avoids that churn and keeps the history; the cost is that the trader must never see or use the rest of the
   account's money, which the code enforces (see [The sleeve](#the-sleeve)). If you do recreate the account
   later, delete `state/equity-hwm.json`, `state/baseline.json`, `state/drawdown-halt.json`,
   `state/cost-basis.json`, `state/ledger.jsonl`, `state/ledger-drops.jsonl`, `state/order-agent.json` and
   `state/sleeve-close.json` (whichever exist), update the keys in `.env`, and run `npm run agent:resume`.
3. **Lower the paper account's options level to 0** in the dashboard. The configurations API has no field for
   it, and the gate rejects options regardless.
4. Alpaca **paper** keys go in the project `.env` as `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`.
5. Anthropic key, stored in the login Keychain only. Don't export it or put it in a shell rc file:
   ```sh
   security add-generic-password -U -a "$USER" -s anthropic-api-key -w
   ```
   (`-w` with no value prompts for it, so the key never lands in shell history.) Without the key, the monitor
   still runs code-only entries and exits, but never checks in; the review degrades to a dry run (no plan saved).
6. Add two more lines to `.env`:
   ```
   FRED_API_KEY=<free key from fred.stlouisfed.org>
   SEC_USER_AGENT=Your Name you@example.com
   ```
   `SEC_USER_AGENT` is the "Name email" string SEC EDGAR requires. Without them the review and monitor skip
   FRED and EDGAR (journaled as `fred_skipped` / `edgar_skipped`).
7. Phone notifications go through the separate `notify` project (default paths are in `config.json`
   `notify.paths`). Run `notify --init`, set `IMESSAGE_HANDLE` as that tool describes, then `notify --check`
   and send a test message. Without it, notifications are skipped, never an error.
8. Review `sources.json` and the `standard` limits (`risk-limits.json`). To change sources:
   ```sh
   chmod 644 agentic-trader/sources.json   # edit, then
   chmod 444 agentic-trader/sources.json
   ```
   The sha256 of both files is journaled on every run.
9. `npm run agent:check` (read-only health check), then `node agentic-trader/cli.js enforce-account` to set
   multiplier 1 and no shorting.
10. Dry runs, in this order:
    - `npm run agent:test`
    - `npm run agent:review:dry` (validates a plan, saves nothing; add `-- --llm` for a real Claude call,
      `-- --offline` for fixture data)
    - `npm run agent:monitor:dry` (`--dry-run --simulate-open`: everything except submitting orders, with the
      market treated as open)
    - during market hours, once a plan exists: `npm run agent:monitor`, then check `logs/<date>.jsonl` and the
      Alpaca paper dashboard. Confirm that a fractional limit order actually fills.
    - `npm run agent:report -- --no-notify`
11. Scheduling, only once the dry runs look right. The plists are not loaded for you:
    ```sh
    cp agentic-trader/launchd/com.alpaca-trading.agentic-trader.*.plist ~/Library/LaunchAgents/
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.review.plist
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.monitor.plist
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.report.plist
    ```
    Times are local; this Mac runs US Eastern. Monitor runs every 30 minutes and skips
    (journals `monitor_skipped_outside_window`) outside 9:40-15:40 ET on weekdays; market holidays are left to the gate. Review and report also tick every 30 minutes with `--scheduled`: review runs only Sunday 18:00-23:59 ET and only if `state/plan.json` was not already saved today (ET), report only Mon-Fri 16:20-23:59 ET and only until today's sleeve close is on record (at most 4 attempts, counted by `report_scheduled_attempt` markers); otherwise they journal `review_skipped_schedule` / `report_skipped_schedule` and exit. (A review that fails to save a plan is retried on the next tick, at most 2 scheduled attempts per ET day, counted by `review_scheduled_attempt` journal markers; after that it journals `review_skipped_schedule` with reason `attempts_exhausted`.) A manual `report` during the session records no close, so the scheduled one still runs after it; the phone gets one report a day, and one more if the first lacked the close. If the Mac sleeps through Sunday 18:00-23:59 ET, that week's review is skipped: run `npm run agent:review` by hand. The plists pin the Volta node binary
    `~/.volta/tools/image/node/24.21.0/bin/node`; update them if Node changes. To unload:
    `launchctl bootout gui/$(id -u)/com.alpaca-trading.agentic-trader.monitor` (and `.review`, `.report`).
    To reload a job after editing its plist (repeat for `monitor`, `report`, `review`):
    ```sh
    launchctl bootout gui/$(id -u)/com.alpaca-trading.agentic-trader.report
    cp agentic-trader/launchd/com.alpaca-trading.agentic-trader.report.plist ~/Library/LaunchAgents/
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.report.plist
    # same three commands with .review
    ```

## The sleeve

The paper account holds about $418k, but the trader behaves as if it had a $1,000 account of its own. The sleeve
is computed from the cost-basis ledger and the broker's positions and open orders, never from account equity:

- **Cash** = starting capital + realized P&L - cost of held positions - open buy orders. **Equity** = cash +
  open buys + market value of positions.
- Buys are capped by sleeve cash (and by settled cash, whichever is lower), by the $1,000 deployment budget
  and by the other gate limits. The drawdown halt measures sleeve equity.
- If the sleeve can't be computed (a position with no cost basis, a corrupt ledger, an unknown realized P&L),
  it is "unknown": every buy is rejected and the daily report shows `Sleeve: unknown (<reason>)` under Halts and
  alerts. Sells still work.
- Claude's contexts carry the sleeve's equity, available cash and starting capital, never the account's.
- The daily report's Performance section shows the sleeve against SPY since its start date, plus a separate
  line for the paper account ("not the trader's money"). `state/baseline.json` is the sleeve's start: its date,
  $1,000, and SPY's close that day (`spyPriceApprox: true` until that close is available).
- The sleeve starts on the first paper (non-dry) run. On that run, fills dated before the start day are marked
  as seen and journaled as `fill_pre_sleeve_ignored`; they never touch the ledger, P&L or cooldowns.
- `sleeveStartingCapitalUsd` is read only when the sleeve starts. Changing it afterwards has no effect on the
  stored sleeve (`sleeve.startingCapitalUsd` in `state/cost-basis.json`).

### Repairing an unknown sleeve

1. **Read the reason.** The daily report shows `Sleeve: unknown (<reason>)` under Halts and alerts and in
   Performance. `node agentic-trader/cli.js ledger check` compares the books with each other and with Alpaca, writes
   nothing, and lists what is wrong with the keys and order ids the repair commands take.
2. **Fills missing, shares gone, rows held back:** use the [ledger commands](#ledger-repair).
3. **`realized P&L is unknown`** (a sale with no cost basis, `cost_basis_unknown` or `sell_exceeds_book` in the journal)
   never clears by itself, also after the ledger was adjusted. Unload the monitor, review and report with
   `launchctl bootout` (see Setup; `KILL_SWITCH` doesn't stop the report), make sure no `state/cycle.lock` is present,
   copy `state/cost-basis.json` aside, and set in it `sleeve.realizedPnlUsd` to the ledger's realized P&L (`ledger check`
   prints both) and `sleeve.realizedUnknown` to `false`. Leave the rest alone: the ledger is the record,
   and a run halts buys while the two files disagree. Then `ledger check`, and bootstrap the schedules again.

## Two agents, one account

The paper account is shared by the **swing** trader, the **day** agent (a paper sandbox that never goes live) and the owner.
Both agents may hold the same stock.

- **Who owns what.** An order belongs to the agent whose prefix its client order id has (`swg-`, `day-`); anything else is
  the owner's and is never sold, adopted or cancelled. Each agent keeps every fill of its own orders in its
  `state/ledger.jsonl` (append-only), and its positions come from that ledger. Alpaca supplies prices, and a cap on what can
  be sold. `cost-basis.json` is the state a run works with; every run checks that the two agree, and buys halt while they
  don't.
- **Account check, every run.** Per symbol, swing + day must equal what Alpaca holds. *Extra* shares at Alpaca (yours, as a rule): no buys of
  that symbol, sells go on; swing says so once and again only when their number changes (and a second run still sees it), the
  day agent only journals it until then. *Fewer* than the agents own: neither agent buys or sells it, and an urgent alert goes out, until
  the owner settles it with `ledger adjust`. Fills that Alpaca has not published yet are neither. A fill whose order can't be
  read is held back: not counted, and its symbol isn't bought.
- **One lock** (`state/cycle.lock`) for both agents, never held during a Claude call or while a command waits for typing.
- **Exits come first.** Sells are gated and sent at the start of a run, before Claude is asked anything. Only buys wait for a
  check-in.
- **Stops and resting buys.** Alpaca can refuse a sell while a buy of the same stock is open. Before a sell, an open buy of it
  by either agent (its own too) is cancelled, and the sell goes out once that is certain.
- **Cancelling** is the broker's third write: `DELETE /v2/orders/<id>` with a cancel issued by `approveCancel` in
  `src/risk-gate.js`, for orders tagged `swg-` or `day-` only, for three reasons only: a buy in the way of a sell (either
  agent's), and the day agent's expired entries and exits to reprice. A cancelled order is always read again before anything
  acts on it. The swing trader never cancels a sell.
- **Same-day rule.** With `blockSameDaySells`, only shares bought today stay (adjustments dated today count as bought):
  older shares of the symbol may be sold, unless what is older is worth less than Alpaca's $1 minimum (journaled once a day as
  `older_remainder_too_small`).
- **Day P&L** is the agent's sleeve equity less its equity at the last close (`state/sleeve-close.json`, written by the daily
  report). Without a close of the last 5 days it is unknown and buys halt.
- **Holidays** come from Alpaca's calendar. A weekday is one only if the calendar lacks it and SPY has no bar of that day.

### Ledger repair

`node agentic-trader/cli.js ledger <command> [--agent swing|day]` (default swing). None of these places or cancels an order.
Everything but `check` and a dry `migrate` needs a terminal and asks you to type what you are about to change; nothing is
written when the books changed while you were typing. The account lock isn't held meanwhile.

| Command | What it does |
|---|---|
| `ledger check` | Read-only. Per symbol: swing, day, lagging, Alpaca, status. Held-back rows with their keys, unsettled orders with their ids, and whether each `ledger.jsonl` agrees with its `cost-basis.json`. Exits 1 when anything is wrong. (An order that filled seconds ago also shows as unsettled: run it again.) |
| `ledger adjust --symbol S --side buy\|sell --qty Q --price P [--order-id ID \| --none-of-these] --reason "..."` | Records shares the books miss or have too many of, at a price (0 to write off), as a line in `ledger.jsonl`, and books it into `cost-basis.json` like a fill (P&L, cooldown and loss alert included). Copies both files to `state/backups/` first. `--order-id` is required while an order or row of that symbol is unsettled (they are listed): the adjustment then stands for that order's missing shares, is dated when it filled, and a late fill of it isn't counted again. When only dropped fills and released orders are open, `--none-of-these` says it stands for none of them: should one fill after all, its fill is held back, buys of the symbol stop and you are alerted (possible double count). Refused when a quantity would become negative, and while an earlier adjustment is not booked yet. |
| `ledger drop-held-back --key KEY --reason "..."` | Drops one held-back fill for good (`state/ledger-drops.jsonl`): it is never counted and blocks nothing any more. If it was the agent's after all, its order shows as unsettled until `adjust --order-id`. |
| `ledger release-order --order-id ID --reason "..."` | For an own order that Alpaca no longer has (404), or that is finished with an unreadable filled quantity: it no longer reserves shares. Refused for anything Alpaca still lists as open, or can say the filled quantity of. |
| `ledger settle-double --order-id ID --adjustment ID [--not-double] --reason "..."` | Ends a possible double count (or the lag of a finished order whose shares an adjustment of the symbol and side, with shares left, already stands for). They are the same shares: the adjustment stands for as many of the order's shares as it has left, and those book nothing. If the order filled more, the rest stays unsettled and the command says what to do next: `settle-double` with another adjustment that has shares left, or, only when there is none (one you said is other shares doesn't count), `adjust --order-id` to book the rest: a fill that is covered only in part is booked by nothing else. If the adjustment has shares left over, more that the order fills later is held back and asked about again. With `--not-double` the rest are others: the order's fills are booked from then on, except one that an earlier answer covers in part, whose rest needs that `adjust` (refused if a quantity would become negative). It never says "settled" without having changed something. |
| `ledger migrate [--apply]` | Swing only, once: see [Migration](#migration). |

When a share is missing (status `short`): find out whose it was (the owner sold by hand, a reverse split), then
`ledger adjust --agent <whose> --symbol S --side sell ...` for each agent that lost some. After a crash between the two
files, `adjust` says so: the next run books the line, so don't repeat the command.

A **possible double count**: an order filled that an adjustment was said not to be for (or more than the adjustments for it
cover). Its fill isn't booked, buys of the symbol stop, and you are alerted; the sleeve stays known. A sell of it counts as sold
in the account check, and the shares it may have taken stay reserved; a buy counts nowhere. Until it is settled, no bought
shares of the symbol are adjusted into either agent's books (except for an order of the agent's that is in doubt itself, up to
what is missing of it). `ledger check` prints the `settle-double` (or `adjust --order-id`) command for it. Decide whether the order and the adjustment are the same shares. One answer may settle
only a part: an order that fills in several fills, or that several adjustments stand for, is asked about once for
each, and `ledger check` prints the next command until nothing is left. Settle doubts before trading that symbol by
hand, because an unbooked manual trade during a doubt can hide a shortage.

What no check can tell: an adjustment for one agent of shares that are really the other's. If `check` says a symbol is `short`,
find out from Alpaca's order history whose shares are gone before adjusting either book. An adjustment of the wrong agent's book
makes the numbers add up, so nothing is flagged any more, and the agent with too many on its book can sell the other's shares.
The refusal above only helps once an order is in doubt: it can't see a false adjustment made before that.

While Alpaca doesn't find an order (404), nobody can tell whose its fill is, so it is held back in both agents' views: each
needs its own `drop-held-back --agent swing` and `--agent day` (or the order's return).

### Migration

Swing's `ledger.jsonl` is built once from Alpaca's own fills since the sleeve started, before the first run of this version
(without it a run halts, sells included, with an alert).

The dry commands and `check` only read, and anybody may run them. The owner runs everything with `--apply` (it needs a
terminal and typing) and every `launchctl` command.

1. Rehearse on a fresh copy each time, outside any checkout:
   ```sh
   REHEARSAL=$(mktemp -d)
   cp -Rp agentic-trader/state/. "$REHEARSAL"/
   rm -f "$REHEARSAL/cycle.lock"
   node agentic-trader/cli.js ledger migrate --state-dir "$REHEARSAL"           # dry: prints the proof
   node agentic-trader/cli.js ledger migrate --state-dir "$REHEARSAL" --apply   # owner; writes only inside the copy
   node agentic-trader/cli.js ledger check --state-dir "$REHEARSAL"
   ```
2. Owner, after the market's close: unload the schedules **before** checking out (or merging) this version, so that no run of
   it happens on books that are not migrated; then migrate, check, and load them again.
   ```sh
   for job in monitor review report; do launchctl bootout gui/$(id -u)/com.alpaca-trading.agentic-trader.$job; done
   # now check out this version
   node agentic-trader/cli.js ledger migrate
   node agentic-trader/cli.js ledger migrate --apply
   node agentic-trader/cli.js ledger check
   for job in monitor review report; do
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.$job.plist
   done
   ```
   (Should a run happen all the same, it halts and alerts, and a report fails without touching the day's report file, which
   the close is seeded from.)
3. To go back (owner): unload the schedules as above, check out the previous version, load the schedules. **Restore nothing.**
   The previous version runs on the state as it is: `cost-basis.json` is its own file, kept up to date, and it ignores the new
   ones. An older `cost-basis.json` would make it book the last 5 days' fills again and lose those before. Coming back to this
   version later needs no second migration: it reads what was traded meanwhile from Alpaca.

   `KILL_SWITCH_swing` (and `KILL_SWITCH_day`) mean nothing to the previous version: to stop it, use `KILL_SWITCH`.
4. Only to undo a migration after which **no run of this version has happened yet** (no monitor, review or report; none can
   while the schedules are unloaded), with the schedules unloaded:
   ```sh
   ls agentic-trader/state/backups/                          # pick the migrate.<time> directory
   rm -f agentic-trader/state/ledger.jsonl agentic-trader/state/order-agent.json
   rm -f agentic-trader/state/sleeve-close.json              # only if the migration said it seeded it
   cp -p agentic-trader/state/backups/migrate.<time>/* agentic-trader/state/
   ```
   Then check out the previous version, and load the schedules.

It refuses unless the fills give exactly what `cost-basis.json` has (quantities to 1e-9, average costs to 1e-6, realized P&L to
the cent) and never more was sold than bought. `--apply` copies the state directory's files to `state/backups/` first and
seeds `sleeve-close.json` from the newest daily report, if that was made after the close of its own day (it prints when; a report
of a day without a session is passed over for the one before it, up to 5 days back); if not, it says so, and buys wait for the next daily report.

## Operating

- **Kill switch**: `touch agentic-trader/KILL_SWITCH` stops the monitor and the review before any network call.
  Remove the file to resume. Open orders are left alone; cancel them in the Alpaca dashboard if needed.
  (The other agent may still cancel a stopped agent's open buy that is in the way of its own sell: that only reduces risk.)
  `KILL_SWITCH` stops both agents; `KILL_SWITCH_swing` and `KILL_SWITCH_day` each stop one.
- **Agents**: `report`, `check`, `limits`, `resume` and `ledger` take `--agent swing|day` (default swing). The day agent has no
  monitor and no review: `day-run` and `day-session` are its own (see [The day trader](#the-day-trader)).
- **Changing limits**: `npm run agent:limits -- <conservative|standard|aggressive>` (same as
  `node agentic-trader/cli.js limits use <preset>`). It works only at an interactive terminal, asks you to type
  the preset name, and replaces `risk-limits.json` with the preset (chmod 444). The change is journaled.
  Editing by hand still works: `chmod 644`, edit, `chmod 444`. A checkout or a merge that writes the file leaves it writable,
  and then nothing runs until `chmod 444`.
- **Near the close** the gate stops buys and sells by the two `...MinutesBeforeClose` limits, and each order is checked again just
  before it is sent, by Alpaca's clock plus the time passed. One that comes too late is journaled (`order_not_sent_near_close`) and
  alerted, and no buy is cancelled for a sell that can't go. Nothing is submitted after the close. (`noSellsMinutesBeforeClose` is
  at least 1, as a sell can take 42 s to reach Alpaca.)
- **Whose limits**: limits are good only for the agent they were loaded for, and so is a snapshot. The gate, the executor and
  the rest refuse the other agent's.
- **The day agent's limits** (`agents/day/risk-limits.json`) have no presets: `limits use --agent day` is refused. To see an
  agent's: `limits show [--agent day]`. Only an agent marked `sandboxOnly` in `src/agents.js`, which can never run live, may have
  `lossRebuyCooldownDays` under 31, `blockSameDaySells` false or no weekly cap (`maxNewBuysPerWeek` null): the loader and the
  gate refuse them for swing. Its denylists and `newListingSymbols` must be swing's (a test compares them), so change both files. At
  load it adds swing's denylists to its own; a difference is journaled and alerted once a day (`denylists_differ`), and while
  swing's file cannot be read (missing, writable, not valid: `denylists_unread`) the day agent buys nothing.
  What Alpaca says about an asset that can be traded is kept for the ET day (`day-assets.json`), so for a buy it can be as old
  as the day: one that Alpaca stops meanwhile is refused by Alpaca, not by the gate. No sell depends on it.
- **Exclusions and new listings** (in every preset, so `limits use` keeps them; buys only, a held symbol can always be
  sold):
  - `symbolDenylist`: tickers never bought (Musk companies, Meta, Palantir, companies that mainly serve defense contracts
    or make weapons, and funds built on them). Every share class of a listed company is denied (`MOG.A` covers `MOG.B`).
  - `nameDenylist`: up to 60 terms (2-40 letters, digits, spaces, `&` or `-`). An asset whose name contains a term as a
    whole word or phrase, in any case, is rejected: "T3 Defense Inc." matches `defense`, "Consumer Defensive" doesn't.
    Spaces and hyphens in a term are interchangeable. A buy also needs a known, non-blank asset name.
    Plan validation rejects buys and adds of excluded symbols and names and drops them from `researchNext`.
    Excluded symbols and names are kept out of Claude's candidates, open orders, cooldowns and check-ins unless held.
  - `newListingSymbols`: up to 10 tickers (`ANT`) whose dollar volume may be averaged over the bars since their first
    trade (at least 3 with trades; days without count as 0) until they have 20. They still need `minAvgDollarVolumeUsd` and every other rule, and the denylists win.
- **Resume after a halt**: the drawdown halt keeps buying off until `npm run agent:resume`
  (`cli.js resume`), which clears the halt and resets the equity high-water mark (to the sleeve's equity). Review what happened first.
  The daily-loss halt clears itself the next ET day.
- **Owner guidance**: `config.json` `llm.ownerGuidance` (optional string, up to 1000 characters) is a note passed to
  Claude in every weekly review and check-in. Claude follows it only where it doesn't conflict with the prompt rules,
  grounding or limits; the risk gate still decides. Empty or missing means none; an invalid value is ignored and
  journaled as `owner_guidance_invalid`.
- **Spend**: `config.json` `llm.monthlySpendCapUsd` is $50 a month, tracked in
  `state/anthropic-usage-<YYYY-MM>.json` (tokens and web-search fees). Every call is pre-checked against its
  worst-case cost. When the cap is near, check-ins stop first; code-executed exits keep running. Server-side
  refusal fallbacks are on (`llm.useServerSideFallbacks`).
- **Check-ins and triggers**: at most `checkIns.maxPerDay` (2) and `checkIns.maxPerWeek` (6) check-ins. Each
  trigger (type and symbol, or filing) fires at most once per ET day. Over the cap, the trigger is journaled
  (`checkin_deferred`, `trigger_suppressed`) and left for the next weekly review. Thresholds are in
  `config.json` `triggers`.
- **Alerts**: every realized loss, a drawdown or daily-loss halt, an unreadable fill, a missing Anthropic key
  and suspected bad ticks go to the phone immediately. The weekly review sends 3 lines, and the daily report
  sends 3 lines (day P&L and losses first). The full text is in `reports/`. Every alert is redacted (keys,
  tokens and the SEC User-Agent never reach the phone or the journal). Also:
  - Titles name the agent (`Swing trader alert`). Sent every time: a failed sell order (`Trader: stop sell of MSFT failed: ...`, also for target, exit and
    trim), and each sale whose cost basis is unknown (`Trader: sold MSFT with unknown cost basis — check the
    dashboard for P&L`, once per fill).
  - Once per ET day (deduped in `state/alerts-<date>.json`): a monitor or review run that stopped trading
    (`Trader: monitor stopped: ...` / `Trader: weekly review stopped: ...` for missing credentials, a failed
    account-config check, a failed snapshot or pre-gate snapshot, or a `risk-limits.json` / `sources.json` that
    is writable or invalid), no plan (`Trader: no plan ...`), a run skipped because `state/cycle.lock` is held,
    a failed fill reconcile (monitor, review or report), a failed check-in, an unreadable equity high-water mark
    (`Trader: equity high-water mark unreadable — buys halted; run resume after checking`), a held symbol with
    no stop or target in the plan (`Trader: MSFT has no stop/target in the plan`), and a stop or target that
    could not be sent because a sell of the symbol is already resting (the swing trader never cancels a sell;
    cancel it in the dashboard. An open buy in the way is cancelled).
  - A failed daily report sends `Daily report failed: ...` and the command exits non-zero.
  Dry runs journal these as `alert_dry_run` instead of sending them.
- **Exit pricing and order cap**: stop and target sells are both limit orders at the quote less
  `maxSellDeviationPct`, so they fill rather than rest. Sells are exempt from `maxOrdersPerDay`. Swing's still
  count toward it, so later buys can hit the cap; the day agent's don't.
- **Stops survive holds and trims**: a `hold` with no `exit_plan`, or a `trim`, keeps the previous stop and
  target for that symbol (a trim can also set its own). The report takes `state/cycle.lock` while it reconciles
  fills; if the lock stays held for 90 s it skips the reconcile (journaled `reconcile_skipped_locked`) and still renders.
- **Spend file**: an unreadable `state/anthropic-usage-<YYYY-MM>.json` counts as the cap reached (no Claude
  calls) until you repair it (deleting it resets the month's tally to $0); it is journaled as
  `spend_file_unreadable`.
- **Daily report** (`reports/<date>.md`): positions with losers first (quantity, average cost, price,
  unrealized P&L, stop, target, thesis, review_by), realized P&L, orders and top rejection reasons, plan
  status, check-ins, halts and alerts, spend, and the benchmark against SPY since the first report. Symbols
  whose cost basis is unknown (for example a position that predates the ledger) are flagged; selling them
  realizes no P&L until the basis is known.
- **PDT note**: Alpaca's paper account API no longer returns `pattern_day_trader` or `daytrade_count`, and the
  flags are account-wide. In paper mode they only warn (`account_guard_warning`, once a day); same-day selling is
  governed by each agent's `blockSameDaySells`. In any other mode the guard refuses on an explicit flag, and when
  the field is absent it proceeds only if `blockSameDaySells` is true.

## The day trader

A paper sandbox (`sandboxOnly` in `src/agents.js`: limits with live trading in them are refused everywhere). It has its own
$1,000 sleeve, limits, config, plan, spend, halts and reports in `agents/day/`, and its orders are tagged `day-`. It never
touches swing's files, except that it shares `state/cycle.lock` and reads swing's ledger for the account check, its denylists
from its `risk-limits.json` (and its last close, for the report). Neither agent's failure stops the other from selling.

| Job | When (ET, days with a session) | Claude? | What it does |
|---|---|---|---|
| `day-run` (runner) | every 5 minutes, 9:28-16:02 (launchd `StartInterval` 300 with `--in-window`; on a half day until 2 minutes after the close) | No | One pass under the account lock: exits that are due, entries of the plan, through the gate. Then it starts the planning session that is due, as a process of its own. |
| `day-session` (planning) | 9:45, 11:00, 12:15, 13:30, 14:45; on a half day as long before its close, none before 9:45. One missed by more than 20 minutes is skipped | Yes, one call | Candidates, news and filings, one call of at most 4 minutes without the account lock, the answer validated in code, `plan.json` saved, then one trading pass. The runner starts it; you need not. |
| `report --agent day` | Mon-Fri 16:20-23:59 (`StartInterval` 1800 with `--scheduled`), like swing's and independent of it: own attempts (4), own close, own journal | No | `agents/day/reports/<date>.md` and `.json`, the sleeve's close, pending alerts and losses, one line to the phone. |

**Exits are code's, not Claude's.** A holding's horizon, stop and target are recorded when it is bought and only ever tightened:
`same_day` is sold from 30 minutes before the close, `two_day` from 30 minutes before the close of the second trading day after
the purchase; a stop, a target or Claude's exit sells earlier. A sell goes 1% under the last price (2% in the last 10 minutes);
one that does not fill is cancelled and priced again by the next run, only when its successor is sure to be taken. Entries end
when the next session begins, after 90 minutes at most. Nothing held is added to; a symbol sold at a loss waits 30 minutes.

### Setting it up (owner)

0. **Deploying this version** (it changes swing, too). It rewrites the keys of `risk-limits.json` (`noNewOrdersMinutesBeforeClose` became
   `noNewBuysMinutesBeforeClose` and `noSellsMinutesBeforeClose`, and four are new), and the loader refuses missing and unknown keys: the
   code and the file must land together, in one checkout or merge, with every job unloaded (`launchctl bootout`) and no run
   going on. Git leaves the files it writes at mode 644, and then **nothing runs, exits included**. So, before any job runs again:
   ```sh
   chmod 444 agentic-trader/risk-limits.json agentic-trader/agents/day/risk-limits.json agentic-trader/sources.json
   node agentic-trader/cli.js check && node agentic-trader/cli.js check --agent day
   ```
   Your own changes to `risk-limits.json` (a preset other than the one committed) must be made again in the new file, or with
   `limits use`. To go back to the version before: see [Rolling it back](#rolling-it-back); the old code needs its old
   `risk-limits.json`, and `chmod 444` again.
1. Config: `cp agentic-trader/agents/day/config.example.json agentic-trader/agents/day/config.json`, and set `notify.paths` to the
   real `notify` CLI. Without a file the defaults hold and alerts use the default paths; with one that cannot be read there are
   no planning sessions (exits go on).
2. Limits: `chmod 444 agentic-trader/agents/day/risk-limits.json` (a checkout leaves it writable, and then nothing runs, exits
   included). Look at them with `node agentic-trader/cli.js limits show --agent day`.
3. Directories: `mkdir -p agentic-trader/agents/day/state agentic-trader/agents/day/logs agentic-trader/agents/day/reports`
   **before** loading the schedules, and after the first `ledger check` (supervised start): launchd does not create the
   directory of its log files. (A day command that writes makes those that are missing, mode 755.)
4. Keys are shared: Alpaca's paper keys in `.env`, Anthropic's in the Keychain, `sources.json`. `npm run agent:check -- --agent day`.
5. The schedules, only after the [supervised start](#supervised-start):
   ```sh
   cp agentic-trader/launchd/com.alpaca-trading.day-trader.*.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.day-trader.runner.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.day-trader.report.plist
   ```
   To stop them: `launchctl bootout gui/$(id -u)/com.alpaca-trading.day-trader.runner` (and `.report`). Load both or neither: without
   the report there is no close, and from the second day on every buy halts. A plist in `~/Library/LaunchAgents` is loaded at
   the next login, so remove the file, too, to keep a job off. Only the owner runs `launchctl`.

The sleeve starts with the first non-dry `day-run`, `day-session` or `report --agent day`.

### Commands

| Command | What it does |
|---|---|
| `node agentic-trader/cli.js day-run [--dry-run [--offline]] [--no-notify]` (`npm run agent:day`, `agent:day:dry`) | One trading pass. `--dry-run` reads the account and prints the intents, cancels and orders it would make: no lock, nothing written, sent, cancelled or ordered. |
| `... day-run --in-window` | What launchd runs: nothing outside the schedule. |
| `... day-session [--dry-run [--offline]] [--no-notify]` | The planning session that is due, if one is. `--dry-run` asks the stub engine and saves nothing. |
| `... day-session --rehearse [--off-hours]` | A real Claude call on real data that prints what it proposes (accepted and rejected), the size of the context, tokens, cost and time, and saves nothing but what it cost and that it was a call: it counts toward the month's cap and the 5 calls of the day, so it can cost the day a session. Refused while a kill switch is on, without Alpaca's keys, and outside market hours unless `--off-hours`. What halts buys is printed and not shown to Claude. |
| `... report --agent day [--scheduled] [--no-notify]` | The report. By hand at any time; the close is recorded only once the session has ended, and only once a day. |
| `... check --agent day`, `limits show --agent day` | Read-only. (`limits use --agent day` is refused: there are no presets. Edit the file.) |
| `... resume --agent day` | Ends its drawdown halt and restarts its high-water mark. |
| `... ledger check --agent day`, and the owner's `ledger` commands with `--agent day` | Its books, see [Ledger repair](#ledger-repair). |

### The report

Positions (losers first, when bought, horizon, when it must be sold from, stop, target), the day's trades, win rate, average hold,
best and worst, P&L by exit reason, the planning sessions, Claude's cost against the P&L (day and month), the account check, both
sleeves (swing's from its files, at its last close), halts, alerts, orders. Trades and P&L are the **first-in-first-out lots of the
ledger**, so they differ per sale from the average-cost P&L of the loss alerts; the total is the same once everything is sold.
A trade is one holding, from its first share to its last; the win rate counts what was sold out that day, "Realized" what was sold
that day. Adjustments of the books are in no figure and are listed apart. What cannot be read (ledger, exit records, spend, marks,
swing's files) is said to be unknown and the rest is reported; only Alpaca out of reach fails the report, and it is tried again.
While fills are missing from the books (published late, or their sync failed) nothing that depends on them is stated: figures are
unknown or "as of the last sync", the JSON has `complete: false`. Dust is labelled and is no open position. The close is recorded
after the files are written. The phone's line begins with a kill switch that is on and with what is held past its deadline
(`KILL_SWITCH_day is on, 2 overdue (NVDA, XOM), sleeve $...`).

### What it costs

`llm.monthlySpendCapUsd` in its config, at most **$30 a month** whatever the config says, tracked apart from swing's $50 in
`agents/day/state/anthropic-usage-<YYYY-MM>.json`. Every call's worst case is charged before it is sent and settled after it; a process that dies
leaves it charged. At most 5 calls a day, failed ones included, `effort: medium`, at most 2 web searches. **Pacing**: month-to-date
may not exceed the share of the month's trading days that have come, so a session is skipped (`pacing`, journaled, no alert) rather than
the cap being spent in the first weeks. Expect $0.20-0.30 a call, $20-29 a month. A session with nothing to decide makes no call. A session
skipped for a reason that lasts (no key, pacing, cap, nothing to decide, no time, stub) is not tried again; one skipped for halted buys, a
kill switch or an unsafe account is, for 20 minutes.

### What its alerts mean

All start with "Day trader" and survive a crash, a Wi-Fi drop or a sleeping phone until they are sent
(`agents/day/state/pending-alerts.jsonl`): every run tries, several go out in one message (`N alerts that could not be sent before`, each
with when it was raised), and one is given up after 12 failures at least 30 minutes apart, or three days (`alert_given_up` in the
journal and the report). A send that ran out of the little time a run has may have arrived, so it may reach you more than once.

| Alert | Meaning, and what to do |
|---|---|
| `Loss: ...` / `Losses: ...` | Realized losses, at most one message in 30 minutes; the report sends what is left. Under a dollar together at normal priority. Nothing to do. |
| `exits failing: ...`, `exits still failing, 15 minutes before the close` | Sells that Alpaca refused, or that could not be sent or replaced, with the reason. The next run (5 minutes) tries again. If it is still there after the close, the holding is sold at the next open. A dispute or a halted stock needs you. |
| `no exits could be sent for ...` | A whole run could not trade (lock, snapshot, sync, configuration, limits, keys) while something was due. At most every 30 minutes. Look at the reason; `ledger check` and `check --agent day` help. |
| `the session of ... is over, and held past its deadline: ...` | After the close, once per holding and session, from the first run or the report: the Mac slept, Wi-Fi was gone, a halt, a kill switch. It is sold from the next open on (not while a kill switch is on). `as of the last sync`: Alpaca could not be asked, so a sale may be missing. |
| `past the deadline, being sold now` | A holding outlived its deadline (the Mac slept, a halt). Nothing to do. |
| `exits are not being sent: ... held by pid N` | A process holds the account lock for more than 5 minutes. Stop it. |
| `... is disputed: Alpaca holds more shares ..., and the number has changed` | Shares that neither agent bought, as a rule yours: the symbol is not bought, sells go on. Swing says it when it first sees them, the day trader only when their number changes. |
| `the denylists differ`, `swing's risk-limits.json could not be read` | The two limits files exclude different things: both lists are used, make them the same. In the second case no buys; see that the file is there, valid and mode 444. |
| `... shares ... short` (account check, urgent) | Alpaca holds fewer shares than the two agents own: that symbol is frozen for both. [Ledger repair](#ledger-repair). |
| `No buys: ...`, `fill reconcile failed`, `cost-basis.json and ledger.jsonl disagree` | Buys stop, sells go on. `ledger check --agent day`. |
| `Daily loss halt` | No buys until tomorrow. |
| Drawdown halt | No buys until `resume --agent day`. Look at the reports first. |
| `no recent close`, `no close was recorded today` | The report has not recorded a close (see its reason), so the day's P&L is, or will be, unknown and buys halt. Run `report --agent day` by hand the same evening. |
| `the planning session ... failed`, `planning session skipped`, `no Anthropic key`, `could not be started` | No new plan this time, at most one such alert a day. Exits go on. |
| `the run failed`, `the run could not start` | An unforeseen error; the second also means no exits until it can. Read `logs/<date>.jsonl` and `launchd-runner.err.log`. |
| `order-plan.json was damaged`, `exit records could not be read`, `X has no exit record` | Exit plans are missing: such a holding is sold the day it was bought, with a stop 5% under cost (while the file cannot be *read*, older ones keep two days). |
| `day-run.json ...`, `plan.json unreadable`, `config.json cannot be used` | That file could not be used. Exits go on; the first is rebuilt, the second is replaced by the next session, the third you repair. |
| `the trading calendar could not be read` | No buys; holdings are sold by the earliest time they could be due. |
| `price ... far below previous close (split or bad tick?)` | Its stop and target are suspended, its time exit is not. Look at it. |
| `what is left of X ... It stays.` | Dust worth under $1.05 cannot be sold. X is not bought again. |
| `the Mac's clock is N s behind/ahead` | Exits go by Alpaca's time all the same. Set the Mac's clock (buys need it within 5 s). |
| `Alpaca's clock answer looked old` | Trades of two symbols (or of the only one) are newer than Alpaca's clock said; the Mac's is used in such a run. If it repeats, check the Mac's time. |
| `daily report failed` | See the reason; the schedule tries again, 4 times in all. |

### Stopping it

- **`touch agentic-trader/KILL_SWITCH_day`** stops its runner and planning at once, before any network call. **It stops its sells, too**:
  stops, targets and deadlines of what it holds are not executed while the file is there (the report names the holdings, and swing
  may still cancel a day buy that is in the way of its own sell). `KILL_SWITCH` stops both agents in the same way. Decide what becomes of the positions:
  - *Leave them*: after the file is removed, the next run sells everything that is due or overdue, stops and targets first.
  - *Sell by hand*: cancel its open orders in the Alpaca dashboard, sell exactly the day agent's quantities there (the report
    lists them; swing may hold the same stock), then record each: `ledger adjust --agent day --symbol S --side sell --qty Q --price P
    --reason "sold by hand"` (the price it really sold at), and `ledger check`. Until then the symbol is *short* and frozen for
    both agents.
- **To wind it down without a switch**: set `llm.maxCallsPerDay` to `0` in its config. There are no more sessions, so no new
  entries after 90 minutes at most, and the runner sells what is held by its deadlines: everything within two trading days.
- **`.env`, the Keychain key and `sources.json` are shared**: taking one away stops swing, too.

### Rolling it back

1. Wind it down (above), or put `KILL_SWITCH_day` there if it must stop now.
2. `launchctl bootout` the runner **after** it holds nothing (`report --agent day`, or `ledger check --agent day`), then the report; remove
   both plists from `~/Library/LaunchAgents`. With the jobs stopped nothing sells by itself: what is left is sold by hand (above) or
   by a final `npm run agent:day` in the last 30 minutes of its last day (it sells only what is due, so repeat it on the next
   day for a two-day holding; `maxCallsPerDay: 0` first, or that run may start a planning session).
3. Keep `agents/day/state`. Swing's account check needs its ledger while it holds anything, and it is the history of who
   bought what. Without the directory its shares look like the owner's: swing does not buy those symbols.
4. Going back to the version before this one also needs that version's `risk-limits.json` (this one's has other keys, and the
   old code refuses them): check out code and file together with every job unloaded, then
   `chmod 444 agentic-trader/risk-limits.json agentic-trader/sources.json` before any job runs.
5. Swing needs no change: it runs the same without the day agent. **Never check out a version from before the two-agent ledger
   while the day agent holds anything**: that code takes every share in the account for swing's, and could sell them. A
   version that knows both agents rebuilds `state/order-agent.json` once (a journal line).

### Supervised start

The controller does 1-3 and the owner decides; nothing is loaded before 5. **Only for the first start: a Monday to Friday with a full
session** (no half day, no holiday after it before you can look), with the Mac **awake and online from 9:25 to 16:30**: what it
buys is sold only by runs.

1. `npm run agent:test` (one known failure), both limits files and `sources.json` mode 444, `config.json` copied. No state
   directory yet.
2. `ledger check` for both agents: everything adds up (the day agent has `no state`; with an empty directory it is `not started`, which is
   the same). `check --agent day`. Then make the directories (above).
3. In market hours, against real data, with no orders. Before the first real run its sleeve has not started, so these say
   `day P&L unknown` and `sleeve unknown: sleeve not started` and it would buy nothing; that is expected, any other halt is not.
   - `npm run agent:day:dry`: the account check balanced, no intents.
   - within 20 minutes of a session's time, `day-session --dry-run`: `skipped`, reason `buys_halted`, for that same reason.
   - `day-session --rehearse`: the real look at a plan, as if the sleeve had started: one Claude call, its proposals and its cost
     looked at. It counts toward the day's 5 calls.
4. Owner, about 9:35: `npm run agent:day` by hand. Expect `halted` absent, no intents, the sleeve started at $1,000. **Again after
   9:45**: that starts the planning session (`planning` in its summary; `logs/day-session.out.log`). From the moment anything is
   held nothing sells it but runs: **load the jobs at once** (5), or repeat `npm run agent:day` every 5 minutes until it holds nothing.
5. Load both day jobs at once, the runner and the report (above), and watch: a run in `agents/day/logs/<date>.jsonl` every
   5 minutes (`day_run_end` without `halted`), the first entries (`order_submitted`, `day-` in the dashboard), swing's monitor runs beside
   it without `skip_locked`.
6. After 15:30: every `same_day` holding is sold by the close (if one is not, an alert after the close names it). Nothing of
   swing's moved (`ledger check`).
7. 16:20 or later: the report is there, `agents/day/state/sleeve-close.json` has today's date, the phone got one line.
8. The next morning at 9:35: no `day P&L unknown` in `buyHaltReasons`.

## App

`node agentic-trader/cli.js serve` is the app server: a read-only web app for the phone, and the JSON API under it, on
the Mac's WireGuard address and (optionally) its home-LAN address. Open `http://trader.home.arpa:8787/` in the phone's
browser (at home on Wi-Fi, or anywhere with WireGuard on), sign in once with the app token, and add it to the home screen. The API contract is [`server/API.md`](server/API.md).

What it shows (paper only; every figure from the agent's own files and Alpaca's prices):

- **Overview**: a strip of every holding of both agents (symbol, S or D, price, today's change; tap to open it), both
  sleeves (value, today, since start against SPY), each agent's state (running, halted, kill switch,
  not started, stale), its last and next run, what is coming up (same-day sells from 15:30, the next planning session,
  swing's weekly review) and Claude's spend this month. An alert banner on every screen lists what needs a look now
  (exits failing or not sent, holdings past their deadline, sync failures, a stuck lock, alerts not delivered).
- **Swing**: the swing sleeve, its holdings with a month's sparkline, the live price and the stop/target bar, waiting buys,
  this week's plan, rejected actions.
- **Day**: the day sleeve, whether buys are allowed (and why not), today's loss against its $75 stop, holdings soonest
  deadline first (today's sparkline over the previous close, the live price, sell-from countdown, below stop, sell refused or resting), today's closed trades and the planning
  sessions of today and the previous trading day.
- **Holding**: a chart in 1D, 1W, 1M, 3M or 1Y (the last range kept per agent while the page is open) with the cost,
  stop, target and sell-from lines, buys and refused sells, the facts, why Claude bought it, sources, and the agent's own
  orders.
- **Activity**: both journals in plain words, filterable by agent or alerts.

Every screen loads again once a minute while it is visible. Prices on the Overview, Swing and Day screens are also polled
every 15 s while the screen is visible and the session is open ("Live"); a row's price, gain, value and stop/target ring
follow the quote, and only rows that changed are redrawn. Otherwise the line says "Closed · last price 16:00"; "Stale ·
prices as of ..." when the server fell back to cached quotes or the polls stopped bringing quotes; "Stale · last trade
..." when no holding traded for 15 minutes ("Quiet · last trade ..." on a weekday the day trader's calendar does not
cover: maybe a holiday). A focused or tapped row keeps its link while its figures change. A day's sparkline ends at the live price, over the quote's previous close. A
changed price is highlighted briefly (without motion when the phone asks for reduced motion). The server caches quotes
10 s and makes at most 20 Alpaca requests a minute for every screen together (each page of bars counts).

Unknown figures show a dash and the reason, never 0. The raw account's equity, cash and buying power never appear. The day
agent's figures never include swing's or the owner's shares, and swing's never the day agent's or the owner's.

- **Read-only.** There are no controls: nothing in the app or the server can trade, cancel, change limits, plans, configs
  or kill switches. Its module graph never loads `src/broker.js`, `src/agent-view.js`, the ledger commands, the day agent's
  trading, planning or report code, `history/` or `pg`, and it never writes or locks anything under an agent's `state/`,
  `logs/` or `reports/` (tests enforce all of this). Its only writes are its own journal (`logs/app-server/`) and the APNs
  devices file that `notify` reads (`~/.config/notify/apns-devices.json`), when the old iOS app registers for push.
- **Network.** It binds only to the IPs in `server.bindAddresses` (the Mac's WireGuard IP and, optionally, its home-LAN
  IP; the older single `server.bindAddress` string still works) on `server.port` (default 8787) from `config.json`, and
  refuses `0.0.0.0`, `::`, host names and loopback. Each address gets its own listener, sharing one app and one set of
  rate limits. An address that isn't up (WireGuard down, the Mac away from home) is logged (then once an hour) and
  retried every 30 s on its own: the other addresses keep serving, and the missing one starts listening again when it
  comes back. Plain HTTP: WireGuard encrypts the VPN path; on the home LAN it travels over the home Wi-Fi as plain HTTP
  (anyone on that network can reach the port, but still needs the token). Give the Mac's LAN IP a DHCP reservation on
  the home router so it never changes. The server only checks that the IP is on some interface, not which network: if
  the Mac joins another network that hands it the same IP (e.g. another `192.168.1.x` Wi-Fi), the LAN listener binds
  there too and anyone on that network can reach the port (the token is still required).
- **One name, home and away.** `server.hostNames` lists DNS names (plain lower-case names such as `trader.home.arpa`; no
  wildcards, ports or IPs) that are also accepted. Honeybee's split DNS answers `trader.home.arpa` with the LAN IP
  (`192.168.1.208`) at home and the WireGuard IP (`10.0.0.100`) over the VPN, so `http://trader.home.arpa:8787/` works
  in both places. A request whose `Host` is not exactly one of the bind IPs or host names with the port is refused
  (421); a sign-in's `Origin` must be `http://` plus one of those same hosts (403 otherwise). That shuts out DNS
  rebinding: any other name pointing at the Mac is refused.
- **Sign-in.** The phone's browser posts the token once (`POST /v1/session`); the server answers with a cookie
  (`HttpOnly; SameSite=Strict`, 30 days, renewed while in use in its last 10 days) holding an HMAC derived from the
  token. Nothing is stored on the server: a restart keeps you signed in, and a new token signs every browser out. Wrong
  tokens are answered slowly and at most 10 times an hour. Requests are limited per address: 300 a minute signed in, 60
  without the token or cookie. The token itself (at least 32 characters) lives in the Keychain service
  `trader-app-token`; the server refuses to start without it. The API also takes `Authorization: Bearer <token>` (the iOS
  app, `curl`).
- **Headers.** Every response carries a strict CSP (no inline scripts or styles, nothing from elsewhere), `nosniff`,
  `no-referrer`, `X-Frame-Options: DENY` and `no-store` on API and HTML. Static files come only from a list made at
  startup from `server/web/`.

### Setting it up (owner)

1. **The token.** Skip this if `security find-generic-password -s trader-app-token` already finds one. Otherwise:
   ```sh
   openssl rand -hex 32 | pbcopy
   security add-generic-password -U -a "$USER" -s trader-app-token -w   # -w last: prompts; paste twice
   ```
2. **The addresses.** In `agentic-trader/config.json`, set `server.bindAddresses` to the Mac's WireGuard address and
   home-LAN address, `server.hostNames` to the name Honeybee's DNS gives them, and `server.port`:
   ```json
   "server": {"bindAddresses": ["10.0.0.100", "192.168.1.208"], "hostNames": ["trader.home.arpa"], "port": 8787}
   ```
   The LAN address must be stable (a DHCP reservation for the Mac), or the listener waits for an address that never
   comes. `{"bindAddress": "10.0.0.100", "port": 8787}` (WireGuard only, by IP) still works.
3. **The service.** Copy and load the plist (it isn't loaded for you):
   ```sh
   cp agentic-trader/launchd/com.alpaca-trading.agentic-trader.app-server.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.app-server.plist
   ```
   It starts at login and restarts if it exits. If it was already loaded (for the iOS app), restart it to serve the new
   code: `launchctl kickstart -k gui/$(id -u)/com.alpaca-trading.agentic-trader.app-server`. Check it with
   `curl http://trader.home.arpa:8787/v1/health` (or by IP: `http://10.0.0.100:8787/v1/health`). Startup refusals go to
   `logs/launchd-app-server.err.log`; the server's own events go to `logs/app-server/`. To stop it:
   `launchctl bootout gui/$(id -u)/com.alpaca-trading.agentic-trader.app-server`.
4. **The phone.** At home, or anywhere with WireGuard on, open `http://trader.home.arpa:8787/` in Safari and paste
   the token (get it on the Mac with `security find-generic-password -s trader-app-token -w`). Then Share → **Add to Home
   Screen**. The home-screen app keeps its own cookies apart from Safari's, so it may ask for the token again the first
   time it opens (and after 30 days unused): paste it there too.

Notes:

- **Cookies are not port-scoped.** A browser sends the session cookie to every port of the host it was set for. Don't run
  other services you open in a browser on the bind addresses or `trader.home.arpa`.
- **Cookies follow the name.** A sign-in at `http://trader.home.arpa:8787/` and one at `http://10.0.0.100:8787/` are
  separate cookies; use the name everywhere so one sign-in works at home and away.
- **Signing out doesn't revoke.** "Sign out of this browser" only deletes that browser's cookie; a copied cookie stays
  valid until it expires. To cut off every browser (a lost phone), rotate the token: repeat step 1 (with `-U` it
  replaces the old one) and restart the service.
- **The iOS app is superseded.** The code stays in `ios/SwingTrader/` and the server still answers it (Bearer token,
  swing only, push through `notify`'s `apns` channel, APNs key in the Keychain service `apns-auth-key`). Its base URL
  must be the exact `http://<bind IP or host name>:<port>`, or the Host check refuses it. See
  [`ios/SwingTrader/README.md`](../ios/SwingTrader/README.md).
- `npm run agent:test` covers the server and the web app's helpers; `test/web-render.js` (not in the suite) drives the
  pages in a headless browser over sample state.

## Trade history

`history sync` copies what both agents did into a Postgres database on this Mac (`trader_history`), and `history trades` and
`history summary` print common answers from it. **Trading never needs it**: no module that trades, plans, reports or serves loads
`history/` or `pg` (a test walks every one of them), and the sync only reads the agents' files and takes none of their locks.
The files stay the record; the database can be deleted and filled again from them.

### Setting it up (owner, once)

1. Postgres.app running. `npm install` in the project (it adds `pg`, the standard Node client).
2. Create the database, and allow it on the Mac's screen when Postgres.app asks (it asks once for each program, here for
   `createdb`; choose that the Terminal may connect without a password):
   ```sh
   /Applications/Postgres.app/Contents/Versions/latest/bin/createdb -h 127.0.0.1 -p 5432 trader_history
   ```
3. `node agentic-trader/cli.js history sync` by hand. Postgres.app asks again, for `node`: allow it, and run it once more (the first
   try gives up after 3 seconds). It prints `history: N files changed, N rows, ...`. The first sync reads everything there is.
   Ask `psql` something once, too, so that its prompt is out of the way:
   `/Applications/Postgres.app/Contents/Versions/latest/bin/psql -h 127.0.0.1 trader_history -c 'SELECT count(*) FROM fills'`.
4. Load the job, every 15 minutes (it isn't loaded for you):
   ```sh
   cp agentic-trader/launchd/com.alpaca-trading.history-sync.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.history-sync.plist
   ```
   Started by launchd it may be asked about once more. Its log: `logs/launchd-history-sync.out.log` (and `.err.log`).

Smoke check, once, before step 4 (nothing here was ever run against a real Postgres by the tests):

1. The first `history sync` exits 0 and prints no `history:` error line. A second one right after prints `0 files changed, 0 rows`.
2. `history trades` and `history summary` agree with the last daily reports (the day agent's trades, win rate and P&L exactly).
3. `psql ... trader_history -c '\d lots'`: amounts are `numeric`, times `timestamp with time zone`.
4. Nothing that shouldn't be there: `pg_dump -h 127.0.0.1 trader_history | grep -cE 'sk-ant-|[PA]K[A-Z0-9]{16}|@[a-z0-9-]+\.(com|net|org)'`
   prints 0, and neither your paper account's equity nor its cash (from the dashboard) is found by the same `grep`.
5. Quit Postgres.app: `history sync` exits 0 with `the database cannot be reached`, the phone gets one message, a second run sends
   none. Start Postgres.app again: the next sync catches up.
6. `npm run agent:monitor:dry` and `npm run agent:day:dry` run the same with Postgres.app quit.

It connects to `127.0.0.1:5432` as the user it runs as and stores no password; host, port and database are constants in
`history/db.js`, and nothing in the environment (`PG*`), `~/.pgpass` or a config file changes them.

### What it stores

| Table | Rows | Key |
|---|---|---|
| `agents` | swing and day, and their sleeve's start | agent |
| `reviews` | weekly reviews, check-ins, day sessions, rehearsals (one row a day): model, cost, market view, what was offered | `<agent>:<file>:<offset>` |
| `recommendations` | what Claude proposed: size, prices, confidence, thesis, sources; accepted, or rejected and why; `plan_status` | `<agent>:<file>:<offset>` |
| `orders` | every order and its newest status; `plan_entry_id` is its recommendation's `entry_id` | Alpaca's order id |
| `fills` | the ledgers' lines. `line_type` is `fill` or `adjustment` (the owner's correction of the books, with its reason) | agent, fill id, type |
| `lots` | which buy each sale closed, first in first out: cost, proceeds, P&L, time held, why; `trade_id` is the holding | agent, buy fill id, sell fill id |
| `sleeve_daily` | the daily reports' figures; what a report doesn't have is null (today: cash and unrealized P&L) | agent, day |
| `events` | halts, errors, alerts, check-ins, rejections, what the owner decided; not what every run says | `<agent>:<file>:<offset>` |
| `sync_state` | how far each file was read | agent, file |

- Money and quantities are `numeric` (exact), times `timestamptz`. Nothing is about the Alpaca account: fields with its equity, cash or
  buying power are left out, and in text an amount after such a word reads `[AMOUNT]` (also where it was the sleeve's, or a
  company's: a text doesn't tell).
- **Every string is redacted**: as the journal does it, and by what keys look like (`history/redact.js`: Alpaca key ids and secrets
  beside or after a key-like name, `sk-ant-`, bearer tokens, e-mail addresses, also inside of JSON text and URLs). A bare secret with
  no such name or key id beside it can't be recognized. The history knows no key itself: it reads neither
  `.env` nor the Keychain (a test proves it), and the files were redacted when they were written. Payloads are cut at 20 kB.
- It may run any number of times: rows have natural keys and are upserted. It goes on where it stopped, a half-written last line
  waits for the next run, and a file that was cut or replaced is read again from its start (rows of lines that are gone stay). A line
  that can't be read is counted and kept as a `sync_malformed_line` event without its text. A ledger with such a line makes no new
  lots until it is mended; `summary` says so.
- One transaction per file, one sync at a time. Without a database it exits 0 with a line in its log and at most one
  notification a day, and catches up by itself. What won't mend by waiting exits 1 and says what it is (also at most one
  notification a day): a missing `pg`, a permission, a file that the database refuses (the other files are stored).

### Asking it

```sh
node agentic-trader/cli.js history trades  [--agent swing|day] [--since 2026-11-24] [--symbol AAPL]
node agentic-trader/cli.js history summary [--agent swing|day] [--since 2026-11-24]
```

`trades`: one line per holding (from its first fill until nothing is left), then the adjustments, which are no trades. `summary`,
by agent: trades, win rate, average hold, best and worst, P&L by why it was sold, and what Claude cost against it (the cost of the
calls that were journaled; one whose answer never came isn't in it). `--since` counts sales from that day on, New York time. Both
read in a read-only transaction. For anything else use `psql`; for example, what came of the recommendations by confidence:

```sql
SELECT round(r.confidence, 1) AS confidence, count(*), sum(l.pnl_usd)
FROM recommendations r JOIN lots l ON l.agent = r.agent AND l.plan_entry_id = r.entry_id
WHERE r.is_accepted AND NOT r.is_dry AND NOT l.is_adjustment GROUP BY 1 ORDER BY 1;
```

### Deleting it all

```sh
launchctl bootout gui/$(id -u)/com.alpaca-trading.history-sync
rm ~/Library/LaunchAgents/com.alpaca-trading.history-sync.plist
/Applications/Postgres.app/Contents/Versions/latest/bin/dropdb -h 127.0.0.1 -p 5432 trader_history
rm -r agentic-trader/history-state
```

## Path to live

Not implemented, deliberately. Before even writing that code, all of the following should be true:

1. Weeks of paper journals reviewed: the gate rejection mix makes sense, there are no `order_error`
   surprises, realized losses and stops behaved as planned, and the daily reports beat or knowingly trail SPY.
2. An external review of `src/risk-gate.js`, `src/broker.js` and `src/account-guard.js`.
3. `risk-limits.json` and `sources.json` owned by root (`sudo chown root:wheel`, mode 444), so the agent user
   cannot chmod them back.
4. A **live** brokerage account that is a **cash account** (not margin), funded with **$1,000** (the size
   this system is designed and tuned for), so the broker itself cannot extend credit. Options and shorting
   disabled at the broker, and no other strategies trading it.
5. **Fractional limit orders verified on the live account.** Fractional support, order types and
   time-in-force rules were confirmed on paper only; place and fill a small fractional day limit order live
   before trusting the sizing.
6. The live gate must use **broker-reported settled cash**, not the estimate in `src/account-guard.js`, and
   verify that unsettled funds are never spent.
7. Code that requires all three of: `liveTrading.enabled: true` plus `mode: "live"` in the root-owned limits
   file; a separate live key in its own Keychain item (never in `.env`); and an interactive typed confirmation
   at the start of each session. The live jobs would not be schedulable without it.
8. The retired strategies (`index.js` programs 1-4, which used market orders and shorting) are removed before
   any live key exists on this machine.
