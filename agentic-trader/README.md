# Agentic trader (PAPER ONLY)

Claude proposes trades. A deterministic risk gate written in plain code decides. Only approved limit
orders reach Alpaca's **paper** API. Live trading is not implemented (see [Path to live](#path-to-live)).

## Architecture

```
launchd (weekdays) ─► cli.js cycle
  1. risk-limits.json   load; refuse if writable, unknown keys, above hard caps, or live flag set
  2. KILL_SWITCH        if the file exists: stop before any network call
  3. credentials        Alpaca paper keys (.env / env); Anthropic key from macOS Keychain
                        no Anthropic key => whole cycle degrades to --dry-run
  4. account guard      PATCH /v2/account/configurations -> max_margin_multiplier=1, no_shorting=true
                        refuse on multiplier>1, shorting, negative cash, PDT flag, margin buying power...
  5. snapshot (code)    clock, account, positions, open orders, today's orders, fills, assets, quotes
  6. context            watchlist bars + snapshots, Alpaca news, politician signals (stub source)
  7. Claude             structured output {market_view, proposals[]}, no tools, $30/month cap
  8. FRESH snapshot     re-read after the LLM call, then
  9. risk gate          src/risk-gate.js, pure function of (proposals, snapshot, frozen limits)
 10. paper broker       submits only gate-approved objects (WeakSet token), always limit/day/RTH
 11. journal            logs/<ET-date>.jsonl: every decision, rejection, order, fill
cli.js report (16:20)  ─► reports/<date>.md + 3-line phone summary via notify (skipped if missing)
```

### What the gate allows
- **Buy**: allowlisted, active, tradable `us_equity`; whole shares; limit price within
  `maxLimitDeviationPct` of the latest trade; regular hours, not within `noNewOrdersMinutesBeforeClose`
  of the close. Paid only from **estimated settled cash**:
  `min(cash − open-buy notional, buying_power, non_marginable_buying_power) − sell proceeds from the last
  unsettledLookbackDays − pending transfers out − cashReserveUsd`. That figure is reduced cumulatively
  across the batch. Any open order whose side isn't exactly `sell` counts as a buy. Fill activities
  are fully paginated, and if there are too many to page through, the cycle halts rather than use a
  truncated list. The gate receives this figure already net of open buys.
- **Sell**: only a symbol held long, at most `floor(min(qty, qty_available))` shares, and not a symbol
  bought today (no day trades). "Bought today" comes from today's buy fill activities, plus today's
  orders with any filled quantity. Quotes timestamped in the future are rejected. Duplicate or
  malformed position and order rows halt the batch.

### What it rejects
Shorting (any short side, or a sell of an unheld or over-held symbol), options (OCC symbols, non-equity
asset class), crypto, margin (account multiplier ≠ 1, or buying power above cash), fractional or notional
orders, market orders (the LLM cannot set order type; the broker always sends `limit`), extended hours,
unknown or extra fields, non-numeric, negative, NaN or huge values, malformed output, stale data, unknown
state, duplicate symbols, symbols with an open order, and anything over the per-order, total-budget,
position %, open-position, orders-per-day or proposals-per-cycle limits. The daily loss limit
(`equity − last_equity ≤ −dailyLossLimitUsd`) halts the rest of the ET day through a sticky
`state/halt-<date>.json`.

Unknown state always fails closed. For example, if the kill-switch state is unknown, the gate treats the
kill switch as on.

### Why the LLM has no path around the gate
- The model gets no tools. It returns JSON, and that JSON is parsed as untrusted data. Nothing it
  outputs is executed or written to the limits file.
- Limits live in `risk-limits.json`. The path is hardcoded in `src/paths.js`, the parsed object is
  deep-frozen, and `src/limits.js` holds hard caps that override it. The file must be mode 444, but
  that only guards against **accidental** writes. The agent runs as the file's owner, so this process
  (or anything else running as the user) could chmod it back. Making the file root-owned is a
  **requirement before live** (see [Path to live](#path-to-live)).
- Only one cycle runs at a time: `state/cycle.lock` is created with O_EXCL. Without the lock,
  overlapping cycles could each spend the same cash or sell the same shares.
  - A lock whose pid is alive is **never** broken, however old it is.
  - A lock is broken if its pid is dead, or if it has no readable pid and is more than 15 minutes old.
  - Breaking is serialized by a second O_EXCL lock (`cycle.lock.break`) and only proceeds if the file is
    unchanged (same inode, same content).
  - Any cycle running longer than 12 minutes submits nothing (`deadline_exceeded`). This also covers a
    hung holder, or a reused pid making a dead holder look alive. If a lock is left by a hung process,
    remove `state/cycle.lock` by hand.
- `PaperBroker` can only make two writes: `POST /v2/orders`, with a gate-approved object, and a PATCH
  to account configurations that can only tighten them. Both are guarded by module-private capability
  symbols.
- The trading URL is the constant `https://paper-api.alpaca.markets`. Keys starting with `AK` (live)
  are refused.

## Changes to existing files

- `agentic-trader/index.js`, `decision-engine.js`, `config.json` and `README.md` were rewritten. The
  originals (Oct 7) are preserved byte-for-byte in `legacy-original/`, verified by SHA-256 against the
  backup at `~/backup/Desktop/Hammock/side_projects/alpaca-trading/agentic-trader/`.
- `package.json`: `@anthropic-ai/sdk` went from `^0.65.0` to `^1.8.0` (required for structured
  outputs and current models). Added scripts `agent:test`, `agent:check`, `agent:dry-run`,
  `agent:cycle` and `agent:report`. `package-lock.json` was updated by `npm install`.
- Legacy strategies fenced to paper (copies of the pre-edit working files are in `legacy-original/`):
  - `politician-tracking/index.js`, `examples/long-short-example.js` and
    `examples/mean-revision-example.js` hardcode `paper: true` at both the call site and the
    constructor. They also pass `baseUrl: 'https://paper-api.alpaca.markets'` explicitly, because the
    Alpaca SDK otherwise lets `APCA_API_BASE_URL` override `paper: true`. The constructors refuse `AK`
    (live) keys, so calling `run()` directly is fenced too. Before this, they went live under `NODE_ENV=production`; politician-tracking went
    live unless `NODE_ENV=development`.
  - The root `index.js` refuses to run programs 1–4 when `APCA_API_KEY_ID` starts with `AK` (a live key).
  - **Long-short no longer works on this paper account.** It shorts, and the account now has
    `no_shorting=true` and multiplier 1, so its short orders will be rejected by Alpaca.
- `.gitignore` adds runtime dirs. `CLAUDE.md` gains an invariants section.

## Files

| Path | Purpose |
|---|---|
| `cli.js` | `cycle`, `report`, `check`, `enforce-account` |
| `risk-limits.json` | all risk limits (chmod 444) |
| `config.json` | non-safety settings: watchlist, model/effort/max tokens, spend cap, data sources, notify paths |
| `src/risk-gate.js` | the gate |
| `src/limits.js` | limits loading, validation, hard caps |
| `src/account-guard.js` | account config enforcement, account checks, settled-cash estimate |
| `src/broker.js` | paper-only Alpaca REST client |
| `src/cycle.js` | orchestration |
| `src/lock.js` | exclusive cycle lock |
| `legacy-original/` | pre-change copies of every existing file this work rewrote or edited |
| `decision-engine.js` | Claude call (structured outputs) and dry-run stub |
| `src/spend.js` | Anthropic usage → USD, monthly cap |
| `src/report.js`, `src/notify.js` | end-of-day report and phone summary |
| `src/journal.js` | JSONL journal with secret redaction |
| `launchd/*.plist` | schedules (not installed) |
| `test/` | `npm run agent:test` |
| `logs/`, `state/`, `reports/` | runtime output (gitignored) |

## Setup

1. `npm install` (`@anthropic-ai/sdk` ^1.8.0).
2. Alpaca **paper** keys go in the project `.env` as `APCA_API_KEY_ID` / `APCA_API_SECRET_KEY`.
3. Anthropic key, stored in the login Keychain only. Don't export it or put it in a shell rc file:
   ```sh
   security add-generic-password -U -a "$USER" -s anthropic-api-key -w
   ```
   (`-w` with no value prompts for it, so the key never lands in shell history.) Without the key,
   every cycle runs as a dry run.
4. `npm run agent:check`: read-only health check.
5. `node agentic-trader/cli.js enforce-account`: sets the paper account to multiplier 1 and no shorting.
6. Test by hand:
   - `npm run agent:test`
   - `npm run agent:dry-run -- --simulate-open` (stub LLM, real paper data, nothing submitted)
   - `npm run agent:dry-run -- --llm` (real Claude call, nothing submitted)
   - during market hours: `npm run agent:cycle`, then check `logs/<date>.jsonl` and the Alpaca paper
     dashboard
   - `npm run agent:report -- --no-notify`
7. Scheduling (only after step 6 looks right):
   ```sh
   cp agentic-trader/launchd/*.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.cycle.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.alpaca-trading.agentic-trader.report.plist
   ```
   The cycle runs Mon–Fri at 10:00, 11:30, 13:00, 14:30 and 15:30 local (US Eastern) time, and the
   report at 16:20. The plists pin the Volta node binary
   `~/.volta/tools/image/node/24.21.0/bin/node`; update them if Node changes. To unload, use
   `launchctl bootout gui/$(id -u)/com.alpaca-trading.agentic-trader.cycle`.

## Operating

- **Kill switch**: `touch agentic-trader/KILL_SWITCH` stops all cycles. Remove the file to resume.
  Open orders are left alone; cancel them in the Alpaca dashboard if needed.
- **Changing limits**: `chmod 644 agentic-trader/risk-limits.json`, edit, then
  `chmod 444 agentic-trader/risk-limits.json`. The SHA-256 of the file is journaled every cycle.
- **Spend**: `state/anthropic-usage-<YYYY-MM>.json`. The cap comes from `config.json`
  `llm.monthlySpendCapUsd` (default $30), and each call is pre-checked against a worst-case cost.
  Server-side refusal fallbacks (`fallbacks: "default"`) are on. To turn them off, set
  `llm.useServerSideFallbacks` to false.
- **PDT note**: Alpaca's paper account API (as of 2026-11) no longer returns `pattern_day_trader` or
  `daytrade_count`. The guard refuses on an explicit flag. When the field is absent, the guard only
  proceeds if `blockSameDaySells` is true, so the agent can never make a day trade.
- **Options level**: the paper account reports `options_trading_level: 3`, and the configurations API
  exposes no field to lower it. **Lower it to 0 in the Alpaca dashboard.** The gate rejects every
  options proposal regardless.

## Path to live

Not implemented, deliberately. Before even writing that code, all of the following should be true:

1. Weeks of paper journals reviewed: the gate rejection mix makes sense, there are zero `order_error`
   surprises, and the end-of-day reports beat or knowingly trail SPY.
2. An external review of `src/risk-gate.js`, `src/broker.js` and `src/account-guard.js`.
3. `risk-limits.json` owned by root (`sudo chown root:wheel`, mode 444), so the agent user cannot
   chmod it back, with small limits such as $100/order and $500 total.
4. A **live** brokerage account that is a **cash account** (not margin), so the broker itself cannot
   extend credit. Options and shorting disabled at the broker, and no other strategies trading it.
5. Code that requires all three of: `liveTrading.enabled: true` plus `mode: "live"` in the root-owned
   limits file; a separate live key in its own Keychain item (never in `.env`); and an interactive typed
   confirmation at the start of each session. The live job would not be schedulable without it.
6. A real settled-cash source. For a cash account, use Alpaca's settled-cash figures, not this
   estimate, and verify that unsettled funds are never used.
7. The older strategies don't go through this gate. They are now fenced to paper (hardcoded
   `paper: true`, plus an AK-key refusal in the root `index.js`; see "Changes to existing files"), but
   they still use market orders and the long-short one shorts. Remove them before any live key exists
   on this machine.
