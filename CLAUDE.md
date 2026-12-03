# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

The active program is `agentic-trader/` (paper only): the swing trader and the day trader, a sandbox. See `agentic-trader/README.md`.

- **Tests**: `npm run agent:test` (also what `npm test` runs)
- **Health check**: `npm run agent:check`
- **Weekly review**: `npm run agent:review` (dry run: `npm run agent:review:dry`)
- **Monitor**: `npm run agent:monitor` (dry run: `npm run agent:monitor:dry`)
- **Daily report**: `npm run agent:report` (the day agent's: `npm run agent:report -- --agent day`)
- **Day trader**: `npm run agent:day` (dry run, which writes and sends nothing: `npm run agent:day:dry`)
- **Limits / resume**: `npm run agent:limits -- <conservative|standard|aggressive>` (TTY only), `npm run agent:resume`
- **Ledger**: `node agentic-trader/cli.js ledger check` (read-only); `adjust`, `drop-held-back`, `release-order`, `settle-double` and
  `migrate --apply` are the owner's, at a terminal
- **Trade history**: `node agentic-trader/cli.js history sync|trades|summary` (Postgres on this Mac; optional)
- **CLI help**: `node agentic-trader/cli.js --help`
- **Linting**: `npx eslint .` (uses Airbnb style guide)
- Legacy `node index.js 1`-`4` are retired and exit with an error; `node index.js 5` starts the agentic trader module.

## Architecture Overview

This is a Node.js trading application that implements multiple trading strategies using the Alpaca Trading API.

### Core Components

- **Main Entry Point** (`index.js`): Strategy selector and execution orchestrator
- **Trading Strategies** (`examples/`): Pluggable trading algorithm implementations
- **Utilities** (`utils/`): Shared trading functions (order submission, market timing, logging)
- **Configuration**: Stock symbols and settings via `config.json`

### Strategy Pattern

Each trading strategy is a self-contained module that exports:
- `run()`: Main execution function
- `name()`: Human-readable strategy name

Strategies 1-4 are RETIRED (2026-11-19); `node index.js 1`-`4` exits with an error before any Alpaca client is built. Use the swing trader (`node agentic-trader/cli.js --help`).
1. Long-Short Equity (retired)
2. Mean Revision (retired)
3. Politician Tracking (retired)
4. Crypto Trading (retired)
5. Agentic Trader (active)

### Key Shared Utilities

- **Order Management**: `submitOrder()`, `cancelExistingOrders()` 
- **Market Timing**: `awaitMarketOpen()`, `getMarketClose()`, `spin()`
- **Alpaca Integration**: Cached instance pattern via `cacheAlpacaInstance()`
- **Logging**: Structured logging with configurable levels

### Configuration Management

- **Environment**: Uses dotenv for API credentials (`APCA_API_KEY_ID`, `APCA_API_SECRET_KEY`)
- **Stock Lists**: Defined in `config.json` with example in `example_config.json`
- **Trading Mode**: Paper only. Strategies 1-4 are retired and exit before any Alpaca client is built. The swing
  trader hardcodes the paper URL and refuses live (`AK`) keys; `NODE_ENV` does not select live.

### Code Style

- ESLint with Airbnb base configuration
- Custom rules: no-console allowed, single quotes, 120 char line limit
- JSDoc comments for all functions
- Camelcase disabled for API compatibility

## Agentic trader (`agentic-trader/`, paper only)

See `agentic-trader/README.md`. Invariants to preserve when editing:
- Every order goes through `src/risk-gate.js`. `src/broker.js` only submits gate-approved objects, and only to the hardcoded paper URL.
- Intents (from plan execution, exits or check-ins) only reach the broker through `evaluate()` in `src/risk-gate.js`. Never call the broker's order method with anything else.
- Orders are cancelled only through `approveCancel()` in `src/risk-gate.js` (it issues the only objects `broker.cancelOrder`
  takes): only `swg-` and `day-` orders, for its listed reasons. Nothing else may delete an order.
- Two agents (`swing`, `day`) and the owner share the account. An order is the agent's whose prefix its client order id has;
  neither agent may ever sell, adopt or cancel what isn't (except the cancels above). Positions come from each agent's own
  `state/ledger.jsonl` through `src/agent-view.js`, never from Alpaca's quantities, costs or P&L; unknown state stops buys.
- `ledger.jsonl` and `ledger-drops.jsonl` are append-only and fsynced; `cost-basis.json` must agree with the ledger. Change
  books only through the reconcile or the `ledger` commands (the README has the one exception), and never from Claude's
  output. Those commands have no order methods, need a TTY and typed confirmation, and hold the account lock only while they
  read or write.
- The app server shows each agent only from that agent's own files (and Alpaca's prices): swing's figures never include the
  day agent's or the owner's shares, orders or P&L, and the day agent's never swing's or the owner's; an unknown figure is
  `null` with its reason, never 0. It writes nothing of the agents' (no state, logs, reports or locks; its only writes are
  its own journal and the APNs devices file), and it must not load the broker, the view, the ledger commands, the day
  agent's trading, planning or report code, `history/` or `pg` (tests enforce this).
- The web app (`agentic-trader/server/web/`) is read-only: no trading, cancel, limit, plan, config or kill-switch controls,
  and no `POST` besides `/v1/devices`, `/v1/session` and `/v1/session/logout`. Every request but health, sign-in and the
  static files needs the token (Bearer) or the session cookie (`HttpOnly; SameSite=Strict`, an HMAC derived from the token).
  Keep the CSP and security headers on every response, no inline scripts or styles, static files only from the startup
  allowlist (never a path joined from the URL), the `Host` allowlist (only the bind IPs and `server.hostNames`, each with the
  port), and the bind to the explicit IPs in `server.bindAddresses`: the Mac's WireGuard IP 10.0.0.100 and home-LAN IP
  192.168.1.208, never 0.0.0.0. Phones use `http://trader.home.arpa:8787`; Honeybee's split DNS gives the right IP. Account equity, cash and buying power never appear (except swing's existing
  `paperAccountEquity`); every body goes through `redact()`.
- The trader acts on a sleeve, not the account. Buys are capped by sleeve cash (`src/sleeve.js`, min with settled cash), and
  `sleeveStartingCapitalUsd` lives in `risk-limits.json`. Never send account equity or cash to Claude or to the gate's
  budget math; an unknown sleeve rejects every buy.
- `agentic-trader/risk-limits.json` stays chmod 444. Don't make limits configurable from `config.json` or env.
- `agentic-trader/sources.json` (the domain allowlist for Claude's web search and grounding) stays chmod 444. Claude's output never edits it.
- Never auto-load the launchd jobs. `agentic-trader/launchd/*.plist` are templates the owner copies and loads by hand; no script, hook or agent runs `launchctl` or copies them into `~/Library/LaunchAgents`.
- The Anthropic key is read from the macOS Keychain (`anthropic-api-key`). Never export `ANTHROPIC_API_KEY` or edit shell rc files.
- Live trading is intentionally unimplemented. Run `npm run agent:test` after any change to the gate, limits, broker or account guard.
- How old prices are and how long there is to the close go by Alpaca's clock (`src/alpaca-clock.js`), for both agents; how long a run
  may go on by the Mac's. No trade's time ever moves either. Never loosen the age limits to work around a clock.

- Trading never needs Postgres: only `agentic-trader/history/` may use a database, only `history/db.js` names `pg`, and nothing that
  trades, plans, reports or serves may load either (`test/history-guard.test.js`). The history only reads the agents' files, takes
  no lock of theirs, reads no key (`.env`, Keychain), redacts every string, and stores nothing of the account's equity, cash or
  buying power (`history/redact.js` masks amounts in text). Where it connects is constant.

### The day agent (`agentic-trader/agents/day/`, paper sandbox)

See the README's "The day trader". What holds for swing above holds for it, and:
- It is `sandboxOnly` and never runs live. Its profile in `src/agents.js` is the only place that says so; nothing else may lift a rule
  for it. Its limits file stays chmod 444 and has swing's denylists.
- Everything of its own is under `agents/day/` (by its profile). It writes nothing of swing's but the shared account lock, and of
  swing's files reads only the books for the account check, `risk-limits.json` for its denylists (the day agent obeys both agents';
  without swing's it buys nothing) and, in its report, the last close (`day-isolation.test.js`).
- Exits come first and are code's: a holding's horizon, stop and target are recorded at the buy (`order-plan.json`) and only ever
  tightened; Claude can shorten a horizon, never extend it. A missing record means same day with a stop 5% under cost. The pending
  exits are in `day-run.json` before any exit is cancelled, and no exit is cancelled whose successor is not sure to be taken.
- The runner never waits for Claude: a planning session is a detached process of its own, its call is made without the account lock,
  at most 5 a day, at most $30 a month, paced over the month. Skips that last mark their session; the rest may be tried again.
- A pass must end before the watchdog (180 s): keep the time limits in `day-pass.js` and `day-cancels.js`, and the request budget (both
  agents share 200 requests a minute).
- Unknown state stops buys, not sells. A run that cannot trade while something is due must say so (`day-failures.js`). Alerts are
  durable, start with "Day trader", and may never hold up exits; losses are grouped (`loss-alerts.js`). For both agents: an alert
  is marked as said only once it was sent, and given up (journaled) only after 12 failures that count, one in 30 minutes, or 3 days.
- The report (`day-report.js`) places and cancels nothing, records the sleeve's close by swing's rules and only after the session, and
  says "unknown" rather than a number it cannot prove. Trades and P&L there are FIFO lots; adjustments are in no figure.
- A dry run writes, sends, cancels and orders nothing, and takes no lock. A rehearsal (`day-session --rehearse`) is one that really asks
  Claude: it writes its cost and that it was a call, and nothing else.
