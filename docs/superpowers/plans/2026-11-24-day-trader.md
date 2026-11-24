# Day Trader on a Shared Account Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two agents (swing and day) trade one Alpaca paper account with separately proven ownership, and the day agent trades many small positions that code sells within two trading days.

**Architecture:** An `AgentView` wraps the broker so each agent sees only its own tagged orders, fills and positions; existing snapshot, ledger, sleeve, gate, monitor and report code reads through it. A shared account lock, an account check and a narrow cancel capability make two agents safe together. The day agent adds its own limits, planning sessions, a 5-minute runner and code-forced exits. Postgres receives a copy of the history and is never needed for trading.

**Tech Stack:** Node 24 CommonJS, `node:test`, existing modules, `@anthropic-ai/sdk`, `pg` (Task 12 only), launchd.

**Spec:** `docs/superpowers/specs/2026-11-24-day-trader-design.md`

## Global Constraints

- Paper only. Every order and every cancel needs an object issued by `src/risk-gate.js`; only the hardcoded paper URL; `AK` keys refused.
- Neither agent may ever sell shares the other bought. Order prefixes: `swg-` and `day-`. An order with neither prefix is *unattributed* and is never cancelled, sold or adopted.
- Unknown state fails closed for buys. Sells are blocked only by: kill switch, unsafe account, stale snapshot, closed market, or a *short* disputed symbol (Alpaca holds fewer shares than the agents own).
- Quantities compare within 1e-6; sells up to 9 decimals, buys up to 4.
- Swing's existing files and paths don't move. Day lives in `agentic-trader/agents/day/{risk-limits.json (444), config.json (gitignored), state, logs, reports}` (state, logs and reports gitignored).
- Trading never requires Postgres. `pg` is required only by history code; no trading module may import it (test).
- The swing suite passes unchanged except tests that asserted account-wide behavior; list each in the report.
- No network, Keychain, `.env`, real `state/`, real `notify` or launchctl in tests or by builders. Builders never run a non-dry monitor, review, report or runner.
- Snapshot existing files to `agentic-trader/legacy-original/2026-11-24c/<path>` before modifying.
- Airbnb style, 120 columns, JSDoc, `if(` spacing. Commit messages end with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Work in the worktree on branch `day-trader`. The main checkout is live.

## Review Focus

1. **Network drops mid-run** (happened twice on 2026-11-24). Reads retry; a submit is never blindly retried. Test in Task 1.
2. **An order submitted but the response lost.** The next run finds it by client order id and doesn't place it twice. Test in Task 4.
3. **The owner buys or sells the same stock by hand.** Extra shares ignored; a shortage freezes that symbol. Test in Task 3.
4. **A half day, holiday or weekend between purchase and deadline.** Test in Task 7 with Thanksgiving week 2026 (Nov 26 closed, Nov 27 closes 13:00 ET).
5. **A stock halts before its deadline.** Alert, keep trying, sell first thing next session; no new buys in that symbol. Test in Task 7.

---

### Task 1: Broker read retries and the cancel capability

**Files:** Modify `src/broker.js`, `src/risk-gate.js`, `src/fixture-broker.js`; test `test/broker-cancel.test.js`.

**Interfaces — Produces:**
- `PaperBroker` GETs retry up to 2 more times on a thrown fetch error, 429, 502, 503 or 504, waiting 500 ms then 1500 ms (injectable `sleep`). POST, PATCH and DELETE never retry.
- `approveCancel({order, reason, openOrders}) -> {cancel: FrozenCancel|null, reasons: string[]}` in `risk-gate.js`. Approves only when the order is in `openOrders`, its `client_order_id` starts with `swg-` or `day-`, its status is open, and `reason` is one of `wash_conflict`, `entry_expired`, `reprice_exit`. `wash_conflict` is allowed only for buys.
- `broker.cancelOrder(cancel) -> Promise<order>`: refuses anything not issued by `approveCancel`; `DELETE /v2/orders/<uuid>` with a module-private capability; then polls `getOrder` (up to 5 times, 400 ms apart) and returns the re-read order.

- [ ] Write failing tests: `get retries then succeeds`; `get gives up after 3`; `post never retries`; `cancel refuses non-gate object and clones`; `cancel refuses untagged order`; `wash_conflict refuses a sell`; `cancel path is a uuid only`; `cancel returns re-read order, including one that filled first`.
- [ ] Run `npm run agent:test` (new tests FAIL), implement, run again (PASS), commit `"Broker: read retries and gate-approved cancels"`.

### Task 2: Agent profiles

**Files:** Create `src/agents.js`; modify `src/paths.js`, `src/risk-gate.js` (prefix), `src/ledger.js` (kind parsing), `server/activity-text.js` (kind parsing), `cli.js`, `.gitignore`; test `test/agents.test.js`.

**Interfaces — Produces:**
- `getAgent(id) -> frozen {id: 'swing'|'day', prefix: 'swg-'|'day-', sandboxOnly: boolean, limitsPath, configPath, stateDir, logDir, reportDir, killSwitchPaths: string[]}`. Swing's values equal today's constants. `killSwitchPaths` = shared `KILL_SWITCH` plus `KILL_SWITCH_<id>`. Unknown id throws.
- `agentOfClientOrderId(id) -> 'swing'|'day'|null`.
- `evaluate(..., {agent})` builds `<prefix><cycle>-<kind>-<n>` (≤ 48 chars); default swing. Kind parsing accepts both prefixes.
- CLI: `--agent swing|day` on `monitor|review|report|check|limits|resume`; default swing; anything else throws.
- `sandboxOnly` profiles are refused if limits have `liveTrading.enabled` or `mode !== 'paper'`.

- [ ] Failing tests: `swing paths unchanged`; `prefix in client order id`; `kind parsed for both prefixes`; `kill switch: shared stops both, own stops one`; `unknown agent throws`; `sandboxOnly refuses live`.
- [ ] Implement, full suite PASS, commit `"Agent profiles"`.

### Task 3: AgentView, ledger and account check

**Files:** Create `src/agent-view.js`, `src/lots.js`, `src/account-check.js`; modify `src/fixture-broker.js`; test `test/agent-view.test.js`, `test/lots.test.js`, `test/account-check.test.js`.

**Interfaces — Produces:**
- `createAgentView({broker, agent, stateDir, journal, now}) -> view` with the broker's read methods. `getOpenOrders`, `getOrdersSince`, `getFillActivitiesSince` return only this agent's; `getPositions` returns positions built from `ledger.jsonl` (symbol, qty, avg_entry_price, current_price, market_value, qty_available, side 'long', asset_class); everything else passes through. `submitOrder` and `cancelOrder` pass through.
- Order→agent cache `state/order-agent.json`: `{[orderId]: 'swing'|'day'|'none'}`, atomic. A failed lookup isn't cached and its fill is held back.
- `lots.js`: `appendFill(stateDir, fill)`, `readLedger(stateDir) -> Fill[]`, `matchLots(fills) -> {open: Lot[], closed: ClosedLot[]}` FIFO. Ledger line: `{v:1, fillId, orderId, clientOrderId, agent, symbol, side, qty: string, price: string, time, planEntryId|null, kind|null}`. Quantities are held as integers of 1e-9 shares (BigInt) so sums are exact. Duplicate `fillId` is ignored. A truncated last line is ignored and journaled; any other bad line throws.
- `qty_available` = min(own qty − own open sell qty, Alpaca `qty_available`), never below 0.
- `checkAccount({alpacaPositions, books: {swing, day}, unattributed}) -> {ok, symbols: [{symbol, swing, day, unattributed, alpaca, status: 'ok'|'extra'|'short'}]}`. `short` when Alpaca < swing + day, or unattributed < 0.
- `migrateSwing({broker, stateDir})`: builds swing's `ledger.jsonl` from its own orders' fills since the sleeve start, and refuses to write unless the result equals `cost-basis.json`'s book.

- [ ] Failing tests: both agents hold SPY with separate qty, cost and P&L; partial fills; duplicate activities; failed order lookup holds the fill back then applies it; manual buy is `extra`; manual sell is `short`; sellable qty never includes the other agent's shares; 9-decimal sums exact; truncated last line; migration matches and mismatch refuses.
- [ ] Implement, suite PASS, commit `"Agent view, fill ledger and account check"`.

### Task 4: Run both agents safely: wire swing through the view

**Files:** Modify `src/cycle.js`, `src/ledger.js`, `src/sleeve.js` (callers only), `src/monitor.js`, `src/review.js`, `src/report.js`, `src/risk-gate.js`, `src/account-guard.js`, `src/lock.js` (wait helper), `server/state-read.js` and routes, `src/notify.js` titles; create `src/account-lock.js`, `src/watchdog.js`, `src/conflicts.js`; tests alongside.

**Interfaces — Produces:**
- `withAccountLock({waitMs: 90000, label}, fn)`: one lock file shared by both agents (the existing `state/cycle.lock`). Held for snapshot → gate → submit only; released during Claude calls; a fresh snapshot is taken after re-acquiring.
- `startWatchdog({ms: 180000, onExpire})`: ends the process if the lock is held 3 minutes; journals and alerts first.
- `snapshot.disputed: {[symbol]: 'extra'|'short'}`; gate: no buys in any disputed symbol; no sells in `short` ones (reason `account check: symbol short`).
- `snapshot.dayPnlUsd` = sleeve equity now − `state/sleeve-close.json` `{date, equityUsd}` (written by the daily report; if missing, use the sleeve's starting capital on its first day, else buys halt as today for unknown P&L).
- `resolveConflicts({intents, allOpenOrders, broker, agent})`: before a sell, cancels open buys in that symbol from either agent (`wash_conflict`) and waits for the re-read; skips a buy while the other agent has an open sell in the symbol (`skipped_other_agent_sell`). Cancelled unfilled buys don't count toward daily order limits.
- Account guard: in paper mode, `pattern_day_trader` and `daytrade_count` are warnings for both agents; any other mode keeps today's refusals. Same-day selling is decided by the agent's `blockSameDaySells` only.
- Server: swing figures come through the view; unattributed and day shares never appear in swing's overview, holdings or allocation.
- `cli.js ledger check` (read-only) and `cli.js ledger adjust --agent <id> --symbol S --qty Q --reason "..."` (TTY, typed confirmation, appends an adjustment line, journals, backs up first).

- [ ] Failing tests: swing unaffected by day fills, positions, losses and orders; a `short` symbol freezes both agents' sells and buys, others trade; lock waits then runs; Claude call doesn't hold the lock; watchdog fires; lost submit response isn't duplicated; buy cancelled before the other agent's sell; cancel-then-filled race re-reads; day P&L from the sleeve; server excludes day shares; adjust refuses without a TTY.
- [ ] Implement, full suite PASS, commit in logical pieces ending `"Swing runs through the agent view"`.

### Task 5: Foundation verification and deployment (controller)

- [ ] Whole-foundation review (Tasks 1–4) by a fresh reviewer; fixes.
- [ ] After the close: back up `agentic-trader/state`, run `migrateSwing` in a copy of `state/` with a read-only broker and confirm it reproduces 0.1205 SPY at $720.48, sleeve cash and equity to the cent.
- [ ] Ask the owner before deploying; merge between runs; chmod 444 limits and sources; watch the next runs.

### Task 6: Day limits

**Files:** Modify `src/limits.js`; create `agents/day/risk-limits.json` (444), `agents/day/config.example.json`; test `test/day-limits.test.js`.

**Interfaces — Produces:** `loadLimits({agent})`. New keys, required for both agents with swing values equal to today's behavior: `maxSellDeviationPct` (swing 0.01, day 0.02), `noNewBuysMinutesBeforeClose` (15 / 60), `noSellsMinutesBeforeClose` (15 / 1), `maxNewBuysPerWeek` may be `null` only for day, `rebuyCooldownMinutes` (null / 30), `maxHoldTradingDays` (null / 2). Day: sleeve and deployed 1000, position 0.10, order 100, minimum order 20, positions 25, orders per day 50 (buys), daily loss 75, drawdown 0.25, confidence 0.6, quote age 300 s, `blockSameDaySells` false, `lossRebuyCooldownDays` 0. Values below swing's floors (`lossRebuyCooldownDays` < 31, `blockSameDaySells` false, null weekly cap) are accepted only for a `sandboxOnly` profile. Batch cap applies to buys only for both agents. Denylists and `newListingSymbols` must equal swing's (test), so the owner's exclusions can't drift.

- [ ] Failing tests for each key and each "refused for swing" rule; minute-based cooldown; sells allowed until 1 minute before close for day and 15 for swing; sell band 2% while buys stay 1%. Implement, PASS, commit `"Day agent limits"`.

### Task 7: Calendar, horizons and the day executor

**Files:** Create `src/market-calendar.js`, `src/day-executor.js`; modify `src/broker.js` (`getCalendar(start, end)` GET); test both.

**Interfaces — Produces:**
- `tradingDays(calendar)`, `closeOf(date)`, `deadlineFor(firstFillTime, horizon, calendar) -> Date` = 30 minutes before the close of the purchase day (`same_day`) or of the second trading day after it (`two_day`).
- `dayIntents({plan, snapshot, limits, openLots, calendar, now}) -> {intents, cancels, events}`, pure. Priority: overdue → deadline → stop → target → Claude exit → entries. Entries expire after the session (next session start, at most 90 minutes) and are cancelled. No adding to a held symbol. Unfilled exits older than one check are cancelled and repriced: 1% under last, 2% in the last 10 minutes. A missing calendar means no buys, and deadlines assume the earliest possible close (13:00 ET).

- [ ] Failing tests: same-day and two-day deadlines across a weekend, Thanksgiving 2026 and a half day; horizon can't be extended by a later plan; partial fills use the first fill's time; overdue sells first next session; halted stock keeps retrying and alerts; buy then full exit then rebuy gets a new clock; split/bad-tick guard still applies to stops but not to deadlines. Implement, PASS, commit `"Day executor with forced exits"`.

### Task 8: Intraday candidates

**Files:** Create `src/intraday.js`; modify `src/universe.js`; test `test/intraday.test.js`.

**Interfaces — Produces:** `intradayFeatures(bars5m, prevClose, adv) -> {gapPct, dayChangePct, vsVwapPct, relVolume, trend30mPct, range10dPct}` (null when not computable) and `buildDayCandidates(...)`: held, pinned, actives, gainers, losers, then up to 5 core ETFs; cap 40; the same eligibility rules. 5-minute bars are fetched in chunks of 50.

- [ ] Failing tests with synthetic bars, thin and missing data, dedupe and cap. Implement, PASS, commit `"Intraday features and day candidates"`.

### Task 9: Day planning sessions

**Files:** Create `src/day-session.js`; modify `decision-engine.js` (`planDay(context)`), `src/plan.js` (horizon), `src/spend.js` usage file per agent; test.

**Interfaces — Produces:** five sessions (9:45, 11:00, 12:15, 13:30, 14:45 ET; shifted by the same offset before the close on half days, skipping any before 9:45), each run at most once, at most 5 Claude calls a day including failures. Effort `medium`, 3 searches, no fetch, $30 cap. Output is the plan schema plus `horizon`; a check rejects day buys without one. No Claude call when buys are halted and nothing is held. The stub engine gains `planDay`; stub output never becomes a paper plan.

- [ ] Failing tests: session due/once/limits/half-day; grounding and confidence as swing; horizon required; `add` rejected; cap skip; malformed output keeps the old plan; lock not held during the call. Implement, PASS, commit `"Day planning sessions"`.

### Task 10: Day runner, CLI and schedule

**Files:** Create `src/day-runner.js`, `launchd/com.alpaca-trading.day-trader.{runner,report}.plist`; modify `cli.js` (`day-run [--dry-run] [--offline] [--in-window]`), `src/schedule-window.js`, `server/activity-text.js`, `package.json`; test.

**Interfaces — Produces:** `runDay({dryRun, offline, dirs, deps})`: kill switches → limits → credentials → lock → view snapshot → reconcile → account check → sleeve and stops → executor → conflicts → gate → cancels and submits → release; then, if a session is due, plan outside the lock and run the executor once more. Runner plist: `StartInterval` 300 with `--in-window` (weekdays 9:28–16:02 ET). Failed-exit, dispute and halt alerts immediate; loss alerts grouped, at most one per 30 minutes. Templates only: never loaded by a builder.

- [ ] Failing tests end to end with two agents on one fixture account: buy, stop, deadline, dispute, kill switch, drawdown, dry run writes nothing, grouped alerts. Implement, PASS, `plutil -lint`, commit `"Day runner"`.

### Task 11: Day report and docs

**Files:** Modify `src/report.js`; README, root `CLAUDE.md`; test.

- [ ] Day report sections from the spec (trades, win rate, average hold, best/worst, P&L by exit reason, Claude cost vs P&L, account check, both sleeves), `Swing`/`Day` prefixes, and per-agent `sleeve-close.json`. README: two agents, ledger repair, schedules the owner loads. Failing tests first; PASS; commit `"Day report and docs"`.

### Task 12: History in Postgres

**Files:** Create `history/{schema.sql, sync.js, queries.js}`; modify `cli.js` (`history sync|trades|summary`), `package.json` (`pg`); test `test/history.test.js`.

**Interfaces — Produces:** `syncHistory({files, db})` idempotent by natural keys (fill id; order id; `<agent>:<journal file>:<line>`), every row redacted, per-table upserts in one transaction per file, resumable byte offsets. Connection: local socket/127.0.0.1, database `trader_history`, 3 s timeouts, no password stored. Tests use a fake `db`; a guard test proves no trading module loads `pg`.

- [ ] Failing tests: run twice identical; partial last line; database down leaves offsets unchanged; redaction; queries. Implement, PASS, commit `"Trade history in Postgres"`.

### Task 13: Final review and supervised start (controller and owner)

- [ ] Whole-branch review; one fix wave; re-review.
- [ ] Dry runs against real data (no orders): account check balanced, candidates sensible, one real Claude session that saves nothing.
- [ ] Owner approves; owner loads the schedules; first session watched.
