# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

The active program is the swing trader in `agentic-trader/` (paper only). See `agentic-trader/README.md`.

- **Tests**: `npm run agent:test` (also what `npm test` runs)
- **Health check**: `npm run agent:check`
- **Weekly review**: `npm run agent:review` (dry run: `npm run agent:review:dry`)
- **Monitor**: `npm run agent:monitor` (dry run: `npm run agent:monitor:dry`)
- **Daily report**: `npm run agent:report`
- **Limits / resume**: `npm run agent:limits -- <conservative|standard|aggressive>` (TTY only), `npm run agent:resume`
- **Ledger**: `node agentic-trader/cli.js ledger check` (read-only); `adjust`, `drop-held-back`, `release-order`, `settle-double` and
  `migrate --apply` are the owner's, at a terminal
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
- The app server shows swing only, from swing's own files, and writes nothing: it must not load the broker, the view or the
  ledger commands (tests enforce this).
- The trader acts on a sleeve, not the account. Buys are capped by sleeve cash (`src/sleeve.js`, min with settled cash), and
  `sleeveStartingCapitalUsd` lives in `risk-limits.json`. Never send account equity or cash to Claude or to the gate's
  budget math; an unknown sleeve rejects every buy.
- `agentic-trader/risk-limits.json` stays chmod 444. Don't make limits configurable from `config.json` or env.
- `agentic-trader/sources.json` (the domain allowlist for Claude's web search and grounding) stays chmod 444. Claude's output never edits it.
- Never auto-load the launchd jobs. `agentic-trader/launchd/*.plist` are templates the owner copies and loads by hand; no script, hook or agent runs `launchctl` or copies them into `~/Library/LaunchAgents`.
- The Anthropic key is read from the macOS Keychain (`anthropic-api-key`). Never export `ANTHROPIC_API_KEY` or edit shell rc files.
- Live trading is intentionally unimplemented. Run `npm run agent:test` after any change to the gate, limits, broker or account guard.
