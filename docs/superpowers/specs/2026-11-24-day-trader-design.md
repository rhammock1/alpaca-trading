# Day trader on the shared paper account: design

Date: 2026-11-24. Status: approved by owner 2026-11-24.
Builds on `2026-11-19-swing-trader-design.md` and `2026-11-20-sleeve-design.md`.

## Intent and why

The owner wants more activity on the account and wants to see how an agent handles short-term trades. A second agent
("day") runs next to the swing trader ("swing") on the same Alpaca paper account, with its own $1,000 sleeve and
nearly free rein. It holds many stocks at once, and sells each the same day or within two trading days of buying it.
The owner also wants a precise record of which agent bought what, and a history of trades and reviews.

**The day trader never goes live.** Sandbox only.

## What the owner decided

- One shared paper account; every trade is attributed to an agent.
- Both agents may own the same stock. The amounts each bought are recorded and kept separate, like a ledger.
- The day trader has its own $1,000 sleeve and may reuse sale proceeds the same day.
- Same approved sources, grounding and confidence rules as the swing trader.
- Exits the same day or within two trading days.
- Many stocks, shorter time frame, several Claude calls a day. $30 a month cap for this agent.
- Changing the swing trader is fine while both are sandboxed.
- A small database for trade and review history is welcome. Use Postgres.app, which is already installed (version 18).
- Candidates: no Musk companies, Meta, Palantir or defense companies; Anthropic (ANT) pinned, with an exception from the
  20-day volume rule. Both agents inherit it.

## Goals

- Every fill belongs to exactly one agent, proven from Alpaca's own records.
- The two agents' sleeves, limits, halts, plans, spend and reports are independent.
- A fault in one agent never stops the other from selling.
- The day trader's two-trading-day exit is enforced by code, not by Claude.
- Queryable history of reviews, recommendations (accepted and rejected), orders, fills and lots.

## Non-goals

- Live trading for the day agent. Its code path refuses any limits file with live enabled, as today.
- Shorting, options, crypto, margin, extended hours. All still rejected.
- Broker-side bracket or stop orders. Exits stay code-driven limit orders through the gate.
- Day-trader screens in the iPhone app. That is a follow-up once this works; the server keeps serving swing.

## Anti-goals

- Either agent selling shares the other bought.
- A database outage stopping or delaying an exit.
- A sleeve figure that mixes the two agents.
- Runaway Claude spend or order loops.

## Approaches considered

1. Second paper account. Simplest, and Claude's recommendation. The owner preferred one account.
2. **Shared account, orders tagged by agent, per-agent ledger. Chosen.**
3. Shared account with separate stock lists. Rejected: limits both agents, and both may own the same stock.

For the ledger's storage:

- **Per-agent files drive trading; Postgres holds the history (proposed).** The existing file ledger is atomic, tested
  and needs no service. Postgres receives a copy and catches up if it was down.
- Postgres as the source of truth. Rejected: an unapproved Postgres.app permission prompt, an app update or a
  stopped server would block exits. (On 2026-11-24 this Mac's Postgres.app refused a command-line connection until
  someone approves a prompt on screen.)

## Design

### 1. Agent profiles

A profile is `{id, orderPrefix, dirs, limitsPath, configPath}`, defined as constants in code.

| | swing | day |
|---|---|---|
| Order prefix | `swg-` (as today) | `day-` |
| State, logs, reports | unchanged paths | `agentic-trader/agents/day/{state,logs,reports}` |
| Limits | `risk-limits.json` | `agents/day/risk-limits.json`, chmod 444 |
| Config | `config.json` | `agents/day/config.json` |

Shared: `sources.json`, Keychain keys, the Alpaca keys, and `KILL_SWITCH` (stops both). Each agent also gets its own
switch: `KILL_SWITCH_swing`, `KILL_SWITCH_day`. CLI commands take `--agent swing|day`, defaulting to swing.

### 2. Attribution: the agent's view of the account

A read wrapper, `AgentView`, sits between the broker and all existing code. Through it an agent sees only itself:

- **Orders and open orders:** only those whose `client_order_id` starts with its prefix.
- **Fills:** only those whose `order_id` belongs to one of its orders. Each fill's order is looked up once and cached
  on disk. A fill whose order can't be looked up is not applied; it is retried on the next run.
- **Positions:** built from the agent's own fills since its sleeve started: quantity, average cost, and market value at
  the current price. Sellable quantity is the smaller of its own unreserved quantity and Alpaca's available quantity.
- **Account:** cash, margin and shorting checks still read the whole account. Day P&L is the agent's own sleeve equity
  now minus its sleeve equity at the previous close (stored per day), not the account's.

Because the existing snapshot, ledger, sleeve, gate, monitor and report read through this view, they stay largely as
they are. `clientOrderId` in the gate takes the profile's prefix.

**Ledger detail.** Each agent keeps an append-only `ledger.jsonl`: one line per fill (fill id, order id, time, symbol,
side, quantity to 9 decimals, price, plan entry id) and lots matched first-in-first-out, so every sale shows which
purchase it closed, its profit or loss, and how long it was held. `cost-basis.json` stays the atomic operational state;
a check proves it agrees with the ledger.

**Account check (every run, both agents).** For each symbol: swing quantity + day quantity + unattributed quantity =
Alpaca's quantity, within 1e-6. Unattributed means orders with neither prefix, such as the owner's manual trades.

- If it doesn't balance, or the unattributed quantity is negative, that symbol is *disputed*: neither agent may buy it
  and an urgent alert goes out. Other symbols keep trading.
- If Alpaca holds **fewer** shares than the two agents own (the owner sold by hand, or a reverse split), both agents'
  sells in that symbol freeze too, including time exits, because any sale could take the other agent's shares. The
  owner settles it with `cli.js ledger adjust`, which records who lost what and asks for typed confirmation. Until
  then the disputed holding makes its owner's sleeve unknown, so that agent's buys stop, as today.
- If Alpaca holds more than the books, sells continue, capped at the agent's own quantity.
- Extra shares bought by hand are never adopted or sold by either agent. Splits and other corporate actions are frozen
  and alerted in this version, not handled automatically.

### 3. Two agents, one account

- **One lock.** Both agents use the same lock around snapshot → gate → submit, so neither acts on a stale picture. A
  run waits up to 90 s for it instead of skipping. Claude calls happen outside the lock; the fresh snapshot, gate and
  submission happen inside it.
- **Hung runs.** A watchdog ends any process that has held the lock for 3 minutes; the existing dead-process rule then
  frees it. Dying mid-submit is safe: order ids are unique, so Alpaca rejects a repeat, and fills are re-read from
  Alpaca. The rule "never break a live process's lock" doesn't change.
- **Day-trade flags.** Alpaca has retired the pattern-day-trader rule, and the flags are account-wide, so in paper mode
  both agents ignore them with a warning. Any live mode keeps today's strict behavior.
- **Wash-trade protection.** Alpaca can reject a sell while a buy in the same stock is open anywhere in the account.
  Before an exit, the runner cancels open *buy* orders in that symbol from either agent, then submits the sell.
- **Cancel capability (new broker write).** It can cancel only orders tagged `swg-` or `day-`, and only through a
  gate-issued token. It is used for: the case above, expired day entries, and repricing an unfilled exit. A cancelled
  order is always re-read before acting on it. It can never cancel untagged orders.
- **When one agent cancels the other's buy:** the entry stays active and is resubmitted at its agent's next run, once
  no sell in that symbol is open. Cancelled, unfilled buys don't count toward daily order limits. This applies even if
  the other agent's kill switch is on, since cancelling a buy only reduces risk. A buy is skipped while the other agent
  has a sell open in that symbol.

### 4. The day trader

**Schedule (ET, trading days).** launchd StartInterval with code gates, as the other jobs now use.

| Job | When | Claude |
|---|---|---|
| Runner | Every 5 minutes, 9:30 to the close | No. Stops, targets, time exits, entries, reconcile |
| Planning session | 9:45, 11:00, 12:15, 13:30, 14:45 | Yes, one call each |
| Daily report | After the close | No |

On half days, session and exit times are measured back from that day's close, using Alpaca's calendar.

**A planning session** gives Claude: its holdings with entry time, horizon and P&L; candidates with intraday numbers
(gap, change today, distance from today's average price, relative volume, 5-minute trend) plus the existing daily
features; today's news and filings; its own trades today with results; and sleeve cash. Model `claude-opus-5-5`,
effort `medium`, up to 3 web searches on approved sites. The output is the same validated plan shape, plus
`horizon: same_day | two_day` on each buy.

**Entries** are valid for the session only (until the next planning session, at most 90 minutes), then cancelled.

**Exits, all by code, through the gate:**
- Stop or target reached: sell at the next 5-minute check.
- `same_day`: sell starting 30 minutes before the close.
- `two_day`: sell starting 30 minutes before the close of the second trading day after purchase. Claude can shorten a
  horizon but never extend it past this.
- An unfilled exit is repriced every check: 1% under the last price, then 2% in the last 10 minutes. If it still
  can't be sold (a halt, for example), alert, and try again at the next open before anything else.
- **Deadlines belong to the holding.** The day agent can't add to a stock it already holds, so each holding has one
  purchase time and one deadline. After selling out completely it may buy the stock again, with a new clock. Partial
  fills of one entry share the first fill's deadline.

### 5. Day limits (`agents/day/risk-limits.json`, owner-controlled like today's)

| Limit | Day | Swing today | Why |
|---|---|---|---|
| Sleeve | $1,000 | $1,000 | |
| Max position | $100 (10%), scaled by confidence | $350 | Many stocks at once |
| Min order | $20 | $25 | Confidence 0.6 gives $25 positions |
| Open positions | 25 | 6 | |
| Orders per day | 50 buys; sells unlimited | 6 | Existing hard cap |
| New buys per week | Not used; 50 a day applies | 10 | |
| Same-day sells | Allowed | Blocked | |
| Rebuy after a loss | 30 minutes | 31 days | Wash sales defer tax deductions, which don't matter in a sandbox |
| Daily loss stop (buys) | $75 | $75 | |
| Drawdown stop (buys, until `resume`) | 25% | 15% | More room in a sandbox |
| No new buys | Last 60 minutes | Last 15 | |
| Sells allowed until | 1 minute before close | 15 minutes | Exits must finish |
| Sell price band | 2% (new, sells only); buys stay 1% | 1% | Repricing exits |
| Batch cap per run | Buys only; sells exempt | 10, both | 25 positions may exit together |
| Max quote age | 5 minutes | 15 minutes | |
| Price, volume, exchange, denylist, leveraged-fund rules | Same | Same | |
| Minimum confidence, grounding | Same (0.6) | Same | |

- The account guard's "no day trades" rule becomes a per-agent limit, allowed only in `paper` mode.
- The per-agent floor for the rebuy rule (31 days) stays for swing and is lifted only for a profile marked
  `sandboxOnly`. A `sandboxOnly` profile can never be run live.
- Sale proceeds return to the sleeve immediately, so the same dollars can be used again that day.

### 6. Claude spend

Separate tracking file and a $30 a month cap. Pre-checked per call like today. At most 5 calls a day, counting
failures. Expected about $21 a month (5 × $0.20 × 21 days). Swing keeps its $50 cap; together $80 of the $100 credits.

### 7. History in Postgres

Database `trader_history` on the local Postgres.app server. One writer: a sync job every 15 minutes that replays each
agent's append-only files (journal, ledger, plans) and is safe to run twice.

| Table | Holds |
|---|---|
| `agents` | swing, day, sleeve start |
| `reviews` | id, agent, time, kind, model, cost, market view, candidates offered |
| `recommendations` | review, symbol, action, size, entry/stop/target, confidence, thesis, sources, accepted or rejection reasons |
| `orders`, `fills` | every order and fill with its recommendation |
| `lots` | buy fill to sell fill, quantity, cost, proceeds, P&L, hold time, exit reason |
| `sleeve_daily` | per agent per day: equity, cash, realized, unrealized, SPY |
| `events` | halts, alerts, check-ins, errors |

- It holds no secrets: rows pass through the same redaction as the journal.
- If Postgres is down or not approved, trading is unaffected. Sync alerts once a day and catches up later.
- `cli.js history` prints common answers: trades by agent, win rate, average hold, P&L by exit reason.
- New dependency: `pg` (the standard Node client).
- Owner step: approve Postgres.app's permission prompt for `node` and `psql` once, on the Mac's screen.

### 8. Reports and alerts

Each agent has its own daily report and phone summary, prefixed `Swing` or `Day`. The day report adds: trades, win rate,
average hold, best and worst, P&L by exit reason, and Claude cost against P&L. Loss alerts for the day trader are
grouped into at most one message per 30 minutes, since small losses are routine; halts, failed exits and disputes
alert at once. The report shows a combined line for both sleeves and the account check result.

The app server reads swing through the same `AgentView`, so the app stays right once both agents trade.

### 9. Rollout

1. Shared-account foundation (profiles, view, ledger, account check, lock, cancel) with swing as its only user.
   Deployed after the close, with a backup of `state/`, and proven against the existing SPY position.
2. Day trader, offline and in dry runs against real data.
3. Day trader on paper: one supervised session, then its schedule is loaded.
4. History database and `history` command.

### 10. Testing

- Two agents holding the same stock: independent quantities, costs, P&L; neither can sell the other's shares.
- Fill with unknown order, manual trade, partial fills, cancel-then-fill race, duplicate activities, crash replay.
- Account check: balanced, disputed, recovers on the next run.
- Lock waiting; a Claude call in one agent doesn't delay the other's exits.
- Time exits across weekends, holidays (Thanksgiving) and half days; a horizon can't be extended.
- The swing suite passes unchanged except where a test asserted account-wide behavior; list those.
- History sync: run twice gives identical rows; Postgres down; partial last line in a journal.
- A `sandboxOnly` profile is refused by anything live.

## Left to the builder

File layout, the plan schema's exact `horizon` encoding, intraday indicator formulas, SQL types and indexes, and how
the order-to-agent cache is stored.
