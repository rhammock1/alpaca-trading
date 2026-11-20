# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

- **Run the application**: `node index.js [strategy_number]`
- **Run with strategy selection**: `node index.js` (interactive menu)
- **Test mode**: `NODE_ENV=testing node index.js 1`
- **Linting**: `npx eslint .` (uses Airbnb style guide)
- **Help**: `node index.js --help` or `node index.js -h`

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
- **Trading Mode**: Paper only. The legacy strategies hardcode `paper: true` and the paper `baseUrl`, and refuse live (`AK`) keys; `NODE_ENV` no longer selects live. The agentic trader is paper-only (see below).

### Code Style

- ESLint with Airbnb base configuration
- Custom rules: no-console allowed, single quotes, 120 char line limit
- JSDoc comments for all functions
- Camelcase disabled for API compatibility

## Agentic trader (`agentic-trader/`, paper only)

See `agentic-trader/README.md`. Invariants to preserve when editing:
- Every order goes through `src/risk-gate.js`. `src/broker.js` only submits gate-approved objects, and only to the hardcoded paper URL.
- `agentic-trader/risk-limits.json` stays chmod 444. Don't make limits configurable from `config.json` or env.
- The Anthropic key is read from the macOS Keychain (`anthropic-api-key`). Never export `ANTHROPIC_API_KEY` or edit shell rc files.
- Live trading is intentionally unimplemented. Run `npm run agent:test` after any change to the gate, limits, broker or account guard.
