# Swing trader: design

Date: 2026-11-19. Status: approved by owner 2026-11-19.
Builds on `agentic-trader/` (see its README). Everything stays **paper only** in this phase.

## Intent

Turn the agentic trader into a swing trader that holds positions for days to months, finds its own
securities, and grounds every recommendation in reputable sources. It starts with a $1,000 budget.

Why: the owner would like it to make money, and it's an interesting use of the $100 a month of
Anthropic credits they have. If paper results hold up, the plan is to give it $1,000 of real money in a
cash account later.

The core rule stays the same: **Claude only recommends; code decides and places orders.** Claude's
structured output tells the code what to trade. A deterministic gate checks every order.

## Goals

- Swing trading over days to months. Same-day round trips stay blocked.
- Claude helps find securities beyond the current 14-symbol allowlist. Eligibility is decided by code rules.
- Fractional shares wherever the symbol supports them, so a $1,000 budget can diversify.
- Every recommendation carries a confidence level, a written reason, and at least one source from an
  owner-approved list. The code verifies the sources and logs every recommendation, whether approved or rejected.
- Claude gets a limited web search, restricted to the approved source domains.
- Code does as much of the work as possible (screening, indicators, data gathering, triggers) so Claude reads
  compact summaries and tokens stretch further.
- Claude spend is capped at $50/month, inside the owner's $100/month of credits.
- The owner can loosen limits deliberately. Claude and the automation can never loosen them.
- The owner hears about every loss.

## Non-goals

- Live trading. It stays unimplemented. The "Path to live" section of the README still applies, updated below.
- Day trading, intraday strategies, extended-hours trading.
- Options, shorting, margin, crypto. These stay rejected.
- Deleting the legacy strategy code. The owner decided (2026-11-19) to **retire** the legacy strategies (`politician-tracking/`, `examples/`, root `index.js` programs 1–4): the root `index.js` refuses to run them with a message pointing to the swing trader, and the files stay in place for reference. The swing trader then owns every position in the paper account.

## Anti-goals (failure even if it "works")

- Claude places an order, edits limits, or influences any file the gate reads.
- Churn: lots of small trades or frequent reversals that burn money on spreads.
- Trades justified by sources that are unverifiable, off-list, or made up.
- A negative cash balance, or spending unsettled cash.
- Anthropic spend over the cap, including web-search fees.
- A loss happens and the owner isn't told.

## Constraints

- Existing invariants in `CLAUDE.md` hold: every order goes through `src/risk-gate.js`; the broker only
  submits gate-approved objects to the hardcoded paper URL; `risk-limits.json` stays chmod 444 and is never
  made configurable from `config.json` or env; the Anthropic key comes from Keychain only; run
  `npm run agent:test` after gate, limits, broker or account-guard changes.
- Cash-account semantics even on paper: buys only from estimated settled cash; the existing settled-cash estimate stays.
- No Anthropic key is in Keychain yet. Without one, everything runs with the stub engine. The owner adds the key when ready.
- Phone alerts go through the existing `notify` CLI, which the trader already calls. The owner chose **iMessage** (AppleScript via Messages, the same way `~/scripts/bin/text` and `myngrok` send to `$PHONE`). `notify` already has an `imessage` channel; it needs `notify --init` and `IMESSAGE_HANDLE` set. Known caveat from the notify README: a message to your own Apple ID may arrive silently; ntfy can be added later as a second channel. Until notify is configured, alerts go to the journal and the daily report only.

## Approaches considered (when Claude is called)

1. **Weekly review plus event-triggered check-ins** (chosen). A deep weekly review sets the plan. On trading days,
   code monitors for free and calls Claude only when a trigger fires. This fits swing trading, keeps cost low,
   and leaves room for the strongest model.
2. One review after each trading day closes. Predictable, but pays for Claude every day, and mid-day events wait until evening.
3. Several calls a day (the current setup). Most responsive, most expensive, built for day trading.

The owner picked 1 and added: Claude may do some web searching of its own, restricted to approved domains.

## Design

### 1. Schedule

| Job | When (ET) | Calls Claude? |
|---|---|---|
| Weekly review | Sunday 18:00 | Yes. Deep review, `effort: high` |
| Monitor | Trading days, 9:45 then every 30 min until 15:30 | No. Code only. May trigger a check-in |
| Check-in | Fired by the monitor | Yes. Narrow, about the triggering symbol(s), `effort: medium` |
| Daily report | Trading days 16:20 | No |

The weekly review runs while the market is closed. Its plan executes from Monday's first monitor run, using fresh quotes.
launchd plists are updated but **not loaded**; the owner loads them.

### 2. What the weekly review produces (Claude's structured output)

- `market_view`: a short paragraph.
- `actions[]`, one per symbol:
  - `symbol`, `action` (`buy` | `add` | `trim` | `exit` | `hold`)
  - `target_usd`: the desired position size in dollars (for buy/add/trim)
  - `entry`: `limit_price_max` (buy no higher than this) and `valid_until` (date; stops trying after it)
  - `exit_plan`: `stop_price`, `target_price`, `review_by` (date)
  - `thesis`: a few sentences
  - `confidence` (0 to 1)
  - `sources[]` (see section 4)
- `research_next[]`: up to 5 symbols Claude wants data on next time, each with one line of reason.
- `notes_for_next_review`: a short memo, at most about 300 words, given back next week for continuity. This
  is cheaper than resending history.

Check-ins return the same shape, limited to the affected symbols.

### 3. How code turns the plan into orders

- Buys: `target_usd` minus the current position equals the dollars to buy. If the asset is `fractionable`, qty is
  fractional (round down to 4 decimals); otherwise round down to whole shares. Skip if under the minimum order size.
- Limit price = min(`limit_price_max`, latest trade × (1 + `maxLimitDeviationPct`)). If the market is already
  above `limit_price_max`, don't chase; log `entry_not_reached`.
- Orders are `limit`, `day`, regular hours. Each monitor run re-checks pending plan entries until filled or `valid_until` passes.
- **Exits are executed by code from Claude's plan.** If the latest price is at or below `stop_price`, or at or above
  `target_price`, the monitor creates a sell for the position. These still go through the gate (no same-day sells,
  held qty only). Claude chose the levels in advance, so this is still Claude's output telling code what to trade.
  Note that a price can gap through a stop between monitor runs or overnight; the sell happens at the next run.
- `review_by` reached without a fresh plan for that symbol triggers a check-in.
- All existing gate checks still apply to every order.

### 4. Sources and grounding

**Code-gathered (free, every run):**
- Alpaca news feed (Benzinga) for holdings and candidates.
- SEC EDGAR (free, official): recent filings (8-K, 10-Q, 10-K) for holdings and top candidates, as title, date and URL plus a short excerpt; Form 4 insider buys and sells summarized by code; and XBRL `companyfacts` fundamentals, from which code computes compact metrics (revenue and EPS growth, margins, debt, cash) for each candidate. Requests must send a User-Agent with contact details and stay under SEC's rate limit (10 requests a second). The owner chose a name plus a Gmail `+sec` alias; it is stored as `SEC_USER_AGENT` in the gitignored project `.env` (never committed, sent only to sec.gov). If it is missing, EDGAR features are skipped and logged.
- FRED: a small fixed set of macro series (fed funds rate, 10-year yield, CPI, unemployment). Needs a free FRED key.

Each code-gathered item gets a stable id (e.g. `edgar:<accession>`, `news:<id>`, `fred:<series>@<date>`) that Claude can cite.

**Claude's web search:** the `web_search` server tool with `allowed_domains` set to the approved list, and
`max_uses` of 8 on the weekly review and 3 on a check-in. The `web_fetch` tool is also allowed on the same
domains, with `max_uses` of 3 on the weekly review and 0 on check-ins.

**Approved source list:** `agentic-trader/sources.json`, owner-edited, chmod 444, loaded and validated like the limits file.
Proposed starting list (my call; owner to edit):
sec.gov, federalreserve.gov, fred.stlouisfed.org, bls.gov, bea.gov, treasury.gov, reuters.com, apnews.com,
bloomberg.com, wsj.com, ft.com, barrons.com, cnbc.com, marketwatch.com.
Paywalled sites may return only partial content; that's acceptable.

**Grounding check (in the gate, code):** every `buy`/`add` must cite at least one source, and each source must be either
- an id the code supplied in this call's context, or
- a URL that appeared in this response's web search or fetch results **and** whose host is on the approved list.

Anything else is rejected (`ungrounded`) and logged. `exit`/`trim` need a reason; sources are optional, because selling reduces risk.

**Confidence:** buys need `confidence` at or above `minConfidenceForBuy` (proposed 0.6). Position size is scaled by confidence:
the allowed size = max position × clamp((confidence − 0.5) / 0.4, 0.25, 1). At 0.9 or above, Claude can use the full
position limit; at 0.6, about a quarter of it. This is how "take risks when confident" becomes a code rule.

### 5. Finding securities (universe)

Code decides what's *eligible*; Claude chooses among eligible symbols and can ask for more.

**Eligibility rules** (checked in the gate with fresh asset data, replacing the static allowlist):
- `us_equity`, active, tradable, listed on NYSE, NASDAQ, NYSE Arca, BATS/Cboe or NYSE American; no OTC.
- Price at least `minSharePriceUsd` ($5).
- 20-day average dollar volume at least `minAvgDollarVolumeUsd` (proposed $20M).
- Not a leveraged or inverse ETF. Detection is up to the builder, e.g. name patterns (2x, 3x, Ultra, Bull/Bear, Inverse)
  plus a code-maintained denylist. When in doubt, reject.
- Not in `symbolDenylist` (new, owner-controlled, in the limits file).

**Weekly candidate list** (about 30 to 40 symbols, built by code): current holdings, last week's `research_next`, Alpaca's
most-actives and top movers that pass eligibility, and a stable core of broad ETFs (SPY, QQQ, IWM, DIA, VTI plus sector ETFs).
For each, code computes compact features: 5/20/60-day returns, position versus 50- and 200-day averages, ATR%, volume trend,
distance from 52-week high, and next earnings date if available. Claude sees these numbers, not raw bars.

### 6. Limits (risk-limits.json v2)

This assumes the paper account is reset to $1,000 (see Setup), so the account's own cash is the real budget, as it would be live.

| Limit | Proposed | Notes |
|---|---|---|
| `maxDeployedCapitalUsd` | 1000 | |
| `maxPositionPctOfBudget` | 0.35 | $350, before confidence scaling |
| `minOrderNotionalUsd` | 25 | new |
| `maxNotionalPerOrderUsd` | 350 | |
| `maxOpenPositions` | 6 | |
| `maxNewBuysPerWeek` | 10 | new, counts buy/add orders submitted Mon to Fri |
| `maxOrdersPerDay` | 6 | |
| `dailyLossLimitUsd` | 75 | existing sticky same-day halt, changed to halt **buys** only; exits keep running (my call: selling reduces risk, and a bad day is when stops fire). The gate's batch halt splits into halt-buys and halt-everything; the kill switch and unknown/unsafe account state still halt everything |
| `drawdownHaltPct` | 0.15 | new. Equity 15% below its high-water mark halts **buys** until the owner runs `cli.js resume`. Exits still run |
| `lossRebuyCooldownDays` | 31 | new. No buying a symbol within 31 calendar days of selling it at a loss (wash-sale rule, and anti-chasing) |
| `minConfidenceForBuy` | 0.6 | new |
| `minAvgDollarVolumeUsd` | 20000000 | new |
| `allowFractional` | true | new |
| `cashReserveUsd` | 10 | |
| `blockSameDaySells` | true | unchanged |
| `symbolAllowlist` | removed | replaced by eligibility rules plus `symbolDenylist` |

`HARD_CAPS` in `src/limits.js` are updated to bound the new keys. They're compiled into code, and the presets can't exceed them.

**Loosening limits (owner only):** `agentic-trader/limit-presets/{conservative,standard,aggressive}.json`. The values above
are `standard`. The new command `cli.js limits use <preset>`:
- refuses unless stdin is an interactive terminal;
- shows a diff of the changes;
- requires typing the preset name to confirm;
- then does the chmod 644, write, chmod 444 sequence and journals the change with its SHA-256.

Hand-editing as today still works. Nothing Claude outputs can reach this path.

### 7. Monitor triggers (code-only, then maybe a check-in)

- Held position down 8% or more from entry, or down 5% or more on the day.
- New EDGAR filing (8-K, 10-Q, 10-K) for a held symbol.
- Earnings within the next 2 trading days for a held symbol.
- A position's `review_by` date reached.
- A planned entry's price reached, but there's news for that symbol since the plan was made.

Caps: at most 2 check-ins per day and 6 per week. If it's over the cap, the monitor logs the trigger and leaves it for the next weekly review.

### 8. Notifications and reporting

- **Every realized loss** (a sell filled below average cost): an immediate alert through `notify` with symbol, loss in dollars and percent,
  and the reason (stop, Claude exit, and so on). Also journaled.
- **Drawdown halt or daily-loss halt:** an immediate alert.
- **Daily report** (existing, extended): each position's thesis, stop and target, unrealized P&L (losers listed first), orders,
  rejections by reason, and spend to date.
- **Weekly summary** after the review: what changed and why, in 3 lines to the phone, with the full version in `reports/`.

### 9. Claude spend

- Model: `claude-opus-5-5` for both call types. Weekly reviews use `effort: high`; check-ins use `effort: medium`. Server-side fallbacks stay on.
- `llm.monthlySpendCapUsd`: 50.
- Spend tracking adds web-search fees (`usage.server_tool_use.web_search_requests` × per-search price, which the builder confirms from
  current pricing docs) and web-fetch content tokens. The worst-case pre-check includes `max_uses` searches.
- The stable system prompt and schema are cached (prompt caching).
- Rough estimate: weekly reviews under $1.50 each and check-ins under $0.40, about $5 to $20 a month in total. That leaves headroom under $50.
  If the cap is reached, check-ins stop first and code-executed exits keep running.

### 10. Testing

- Unit tests for every new gate rule: grounding (code ids, URL in results, off-list host, URL not in results), confidence scaling,
  fractional sizing and rounding, minimum order size, weekly buy cap, drawdown halt and resume, loss-rebuy cooldown, eligibility
  (OTC, leveraged ETF, low volume, denylist).
- Plan-execution tests with the fixture broker: entry not reached, entry valid-until expiry, stop and target exits, same-day exit blocked.
- The stub engine gains a weekly-review stub, including deliberately bad proposals (ungrounded, low confidence).
- `limits use` refuses without a TTY.
- A recorded real Claude response replays offline through the pipeline.
- Before scheduling: a manual paper run of review, monitor and report during market hours.
- Verified 2026-11-19 on the paper account (orders placed far below market, then cancelled, nothing filled): a fractional-qty limit
  order with `time_in_force: day` is accepted; a notional limit/day order is accepted; fractional with `gtc` is rejected
  ("fractional orders must be DAY orders"). So fractional orders are limit + day, which matches the design. Confirming an
  actual fill during market hours is part of the manual run.

### 11. Path to live (README update)

The README's checklist stays, with these changes: the target is **$1,000** in a cash account, fractional limit orders must be verified on
the live account, and the live gate must use broker-reported settled cash rather than the estimate.

## Setup the owner does

1. Reset the Alpaca paper account to $1,000 in the dashboard. This erases paper history; the legacy strategies are retired, so
   nothing else uses the account.
2. Lower the options level to 0 in the dashboard (carried over).
3. Add the Anthropic key to Keychain (`anthropic-api-key`).
4. Get a free FRED API key.
5. Configure `notify` for iMessage (`notify --init`, set `IMESSAGE_HANDLE`), then `notify --check` and send a test.
6. Review `sources.json` and the `standard` limits.
7. Load the launchd jobs when the dry runs look right.

## Left to the builder

- File and module layout, including how monitor, review and check-in share the cycle and lock code.
- Indicator implementation details and the exact trigger thresholds' code shape.
- Whether structured outputs (`output_config.format`) combine with server web tools on this model; if not, use a strict tool or a
  validated JSON text block. Either way the output stays untrusted input to the gate.
- Leveraged/inverse ETF detection method and the earnings-date source (or dropping that feature if no free source is reliable).
- Migration from `risk-limits.json` v1 to v2, and keeping existing tests passing or updating them deliberately.
