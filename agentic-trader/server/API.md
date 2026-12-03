# App server: API contract

Read-only JSON API for the web app (`server/web/`, served by the same server) and the older Swing Trader iOS app (superseded,
still answered). Served by `node agentic-trader/cli.js serve` on the Mac's WireGuard address. This file covers the swing
state endpoints (overview, holdings, symbol detail, plan, activity), the status of both agents (`/v1/status`), the day
trader's endpoints (`/v1/day/*`), the market-data endpoints (bars, quotes, sparklines), device registration, the browser sign-in and the
static files.

**Auth, in short.** The iOS app and `curl` send `Authorization: Bearer <token>`. A browser signs in once with
`POST /v1/session {"token"}` and from then on sends the `trader_session` cookie (`HttpOnly; SameSite=Strict`, 30 days, an
HMAC derived from the token: a new token signs every browser out); `POST /v1/session/logout` clears it in that browser only
(it does not revoke a copied cookie: rotate the token for that). See [Conventions](#conventions) and
[Browser sign-in](#browser-sign-in).

| Endpoint | Auth | For |
|---|---|---|
| `GET /v1/health` | none | liveness |
| `GET /`, `GET /index.html`, `GET /assets/<name>` | none | [the web app's files](#static-files) |
| `POST /v1/session`, `POST /v1/session/logout` | the token in the body / none | [browser sign-in](#browser-sign-in) |
| `GET /v1/overview`, `/v1/holdings`, `/v1/symbols/:symbol`, `/v1/plan` | Bearer or cookie | swing |
| `GET /v1/activity?days=&kind=&agent=` | Bearer or cookie | swing (default), `day` or `all` |
| `GET /v1/status` | Bearer or cookie | [both agents, alerts, coming up](#get-v1status) |
| `GET /v1/day/overview`, `/v1/day/holdings`, `/v1/day/trades?date=`, `/v1/day/sessions?date=`, `/v1/day/symbols/:symbol` | Bearer or cookie | [the day trader](#the-day-trader) |
| `GET /v1/bars/:symbol?range=`, `GET /v1/quotes?symbols=`, `GET /v1/sparklines?symbols=&range=` | Bearer or cookie | market data |
| `POST /v1/devices` | Bearer only | iOS push registration |

The recorded responses in [`fixtures/`](fixtures/) are the iOS decoding contract (and the web app's: `test/web-fields.json`
lists every field it reads, each checked against them). They're generated from the real
handlers over invented sample state (`test/server-state-fixture.js`). Never edit them by hand. To re-record them, run:

```sh
node agentic-trader/test/record-server-fixtures.js
```

The test `fixtures match handler output` (in `test/server-state.test.js`) fails when the fixtures and the handlers
disagree.

| Fixture | Request | Sample state |
|---|---|---|
| `overview.json` | `GET /v1/overview` | normal |
| `overview-unknown.json` | `GET /v1/overview` | sleeve unknown (XLE has no cost basis) |
| `overview-no-baseline.json` | `GET /v1/overview` | no `state/baseline.json` yet |
| `overview-daily-loss.json` | `GET /v1/overview` | normal, plus today's daily-loss halt file |
| `holdings.json` | `GET /v1/holdings` | normal |
| `symbol-MSFT.json` | `GET /v1/symbols/MSFT` | normal |
| `plan.json` | `GET /v1/plan` | normal |
| `activity.json` | `GET /v1/activity?days=7` | normal |
| `bars-MSFT-1M.json` | `GET /v1/bars/MSFT?range=1M` | normal (Wednesday 10:47 ET, so IEX) |
| `bars-MSFT-1D.json` | `GET /v1/bars/MSFT?range=1D` | normal |
| `quotes.json` | `GET /v1/quotes?symbols=MSFT,NVDA,SPY,ZZZZ` | normal; `ZZZZ` has no snapshot, so its numbers are `null` |
| `quotes-both.json` | `GET /v1/quotes?symbols=COST,KO,MSFT,NVDA,SPY,XLE,XLV` | day sample: every holding of both agents, as the web app asks |
| `quotes-stale.json` | the same | day sample; Alpaca failed a minute after the first read, so the cached quotes, `stale` |
| `sparklines-1D.json` | `GET /v1/sparklines?symbols=NVDA,KO,SPY,XLV,ZZZZ&range=1D` | day sample; `ZZZZ` has no bars |
| `sparklines-1M.json` | `GET /v1/sparklines?symbols=XLE,COST,SPY,MSFT,NVDA,ZZZZ&range=1M` | normal |
| `day-overview.json` | `GET /v1/day/overview` | normal, with the day agent's sample (`writeDayState`) |
| `day-overview-not-started.json` | `GET /v1/day/overview` | the day agent has no state yet |
| `day-holdings.json` | `GET /v1/day/holdings` | day sample |
| `day-trades.json` | `GET /v1/day/trades` | day sample |
| `day-sessions.json` | `GET /v1/day/sessions` | day sample (10:47 ET: one session done, the next at 11:00) |
| `day-sessions-2026-11-27.json` | `GET /v1/day/sessions?date=2026-11-27` | day sample (a half day) |
| `day-symbol-NVDA.json` | `GET /v1/day/symbols/NVDA` | day sample (NVDA's exit failing) |
| `day-symbol-XOM.json` | `GET /v1/day/symbols/XOM` | day sample (XOM sold today at its stop: a lot closed today) |
| `status.json` | `GET /v1/status` | day sample (both running; NVDA's exits failing) |
| `status-not-started.json` | `GET /v1/status` | the day agent has no state yet |
| `overview-booking.json`, `holdings-booking.json`, `day-overview-booking.json`, `day-holdings-booking.json` | `GET /v1/overview`, `/v1/holdings`, `/v1/day/overview`, `/v1/day/holdings` | day sample; each agent bought MU a minute ago, after its last run (`withFreshFills`): `booking` |
| `status-alerts.json` | `GET /v1/status` | day sample plus a day alert not sent yet, a day run whose sync failed and a failed swing report (urgent first) |
| `activity-day.json` | `GET /v1/activity?days=7&agent=day` | day sample |
| `activity-all.json` | `GET /v1/activity?days=7&agent=all` | day sample (both agents merged) |
| `activity-all-alerts.json` | `GET /v1/activity?days=7&agent=all&kind=alerts` | day sample |

## Conventions

- **Auth.** Every `/v1/*` request needs `Authorization: Bearer <token>` or a valid browser session cookie (see
  [Browser sign-in](#browser-sign-in)). `POST /v1/devices` takes the Bearer header only. The exceptions are
  `GET /v1/health`, the sign-in routes and the [static files](#static-files).
- **Host.** Every request (health included) must carry exactly `Host: <a bind address>:<server.port>` (each of
  `server.bindAddresses`, or `server.bindAddress`; an IPv6 address in brackets) or `Host: <a server.hostNames
  entry>:<server.port>` (e.g. `trader.home.arpa:8787`); no port when it is 80. Anything else is 421
  `{"error": "misdirected"}`. This shuts out DNS rebinding: only the configured IPs and names are answered.
- **Methods.** `GET` and `HEAD` for every read and the static files; `POST` only on `/v1/devices`, `/v1/session` and
  `/v1/session/logout`. Anything else is 405 with an `Allow` header.
- **Headers.** Every response (JSON, static files, errors, health) carries
  `Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src
  'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()` and `X-Frame-Options: DENY`. JSON and HTML are
  `Cache-Control: no-store`.
- **Errors.** These are always `{"error": "<code>"}`:
  - `400 bad_request`: a bad symbol, `days`, `kind`, `range` or `symbols`, or a bad device registration.
  - `401 unauthorized`.
  - `403 forbidden`: a sign-in or logout from another origin.
  - `421 misdirected`: a `Host` header other than one of the server's addresses or host names with its port.
  - `404 not_found`.
  - `405 method_not_allowed`.
  - `415 unsupported_media_type`: a sign-in or logout that is not `application/json`.
  - `429 rate_limited`: from one address, over 300 API requests a minute with the token or a valid session cookie, over
    60 a minute without either (sign-in and failed attempts included; health and static files excepted), over 600
    static-file requests a minute, or over 10 sign-in attempts an hour. `Retry-After` says in how many seconds; the web app
    says it in words with the time it can try again.
  - `413 too_large`: a request body over the limit (1 KB for `POST /v1/devices`).
  - `500 internal`.
  - `502 upstream`: Alpaca failed and nothing is cached yet (state endpoints).
  - `503 {"error": "market data unavailable"}`: bars, quotes or sparklines, when Alpaca failed and nothing is cached yet.
  - `503 {"error": "busy"}`: `POST /v1/devices` could not get the devices-file lock within 2 s, or a read needed an
    Alpaca call over the server's budget of the minute with nothing cached (`Retry-After: 30`). Retry later.
- **Money** fields end in `Usd` (or are prices). They're plain numbers in dollars, rounded to cents.
- **Percent** fields end in `Pct`. They're in percent units, rounded to 2 decimals: `0.64` means +0.64%.
- **Dates** are ET calendar dates, `YYYY-MM-DD`. **Times** are ISO-8601 UTC strings.
- **Nullable fields.** Any number can be `null` when it's unknown. The app shows a dash or the state message. It never
  shows 0.
- **`asOf`** is the server's clock when it built the response.
- **`stale: true`** means Alpaca failed (or the server's Alpaca budget of the minute was spent) and the response uses the
  last good Alpaca data the server cached. Only then the response also has **`staleAsOf`**: when the oldest cached value
  it used was fetched (the web app says "prices as of 11:58 ET").
- **Swing only** (every endpoint but `/v1/day/*`, which is the day trader's only: see [The day trader](#the-day-trader);
  `/v1/status` and `/v1/activity?agent=day|all`, which show each agent's from its own files, side by side).
  The paper account is shared: the day agent and the owner trade it too. Every figure here is the swing
  trader's, from the files its runs write (`state/ledger.jsonl`, `cost-basis.json`, `sleeve-close.json`,
  `order-agent.json`, `conflict-cancels.json`, the journal, the daily reports' JSON) and its own open orders (client order
  ids starting with `swg-`). Alpaca's positions supply prices only. Nobody else's shares, orders or symbols appear. Between
  runs the figures are those of the last run: the server never asks Alpaca about fills and never syncs the ledger. The one
  exception is `overview.paperAccountEquity`, the raw paper-account equity, which appears only on the Settings "Paper
  account" line.
- **Unknown figures.** When `ledger.jsonl` is missing, unreadable or disagrees with `cost-basis.json`, the figures that
  depend on them are `null` (a list that can't be known is `[]`), never 0 and never the account's. `unknownReason` (optional
  string, `null` when everything is known) says why: in `overview`'s `sleeve`, `today`, `invested` and `buysThisWeek`, and at
  the top level of `holdings` and `symbols`. The sleeve is also unknown while one of its orders has filled, or may have, and
  the fills aren't in the ledger yet (until the next run, at most 30 minutes).
- **Redaction.** Every body passes through the journal's `redact()`. Registered secret values become `[REDACTED]`,
  and keys that look like secrets are replaced. No response key matches `token`, `key_id` or `secret`. Responses never
  include `config.json` notify paths or raw journal lines.
- **Read-only.** No endpoint writes, creates or locks anything under `state/`, `logs/` or `reports/`. The server's
  only write is the APNs devices file (`POST /v1/devices`).
  - State-file reads are cached by mtime. Journal days are kept in a 64-day least-recently-used cache.
  - Alpaca reads go through one cache for every endpoint, and are cached as follows:
    - SPY daily bars: 1 h
    - latest trades: 30 s
    - asset names: 1 h
    - news headlines: 1 h
    - quotes: 10 s (the web app polls them every 15 s while the market is open); intraday bars (1D, 1W) and 1D
      sparklines: 2 min; daily bars (1M, 3M, 1Y) and 1M sparklines: 1 h
    - account, positions and open orders: 15 s (one read serves every screen's requests)
  - Concurrent reads of one thing share one call. The server makes at most 20 Alpaca requests in any minute (both agents
    share 200), asset names and headlines at most 15 of them. Every HTTP request counts: each further page of bars and
    the IEX retry of a refused SIP request take a slot of their own, and are not sent when none is left. Over that, a read serves its cached copy as stale; with
    none, asset names and headlines are left out, and any other read makes the endpoint answer 503 `{error: "busy"}`
    with `Retry-After: 30` (the web app says the server is sparing Alpaca for the traders).
  - Cached Alpaca entries older than 1 h (the largest TTL) are pruned whenever a new entry is stored, so the stale
    fallback reaches back at most an hour.

## `GET /v1/overview`

| Field | Meaning |
|---|---|
| `sleeve.state` | `ok` or `unknown`. |
| `sleeve.reasons[]`, `sleeve.message` | Why the sleeve is unknown. `message` is `"Sleeve unknown (<reasons>)"`, or `null` when the state is `ok`. |
| `sleeve.equityUsd` | **Sleeve value (hero number).** Sleeve equity = sleeve cash + open buys + market value of held positions. `null` when unknown. |
| `sleeve.startingCapitalUsd` | `sleeveStartingCapitalUsd` from the risk limits. |
| `sleeve.cashUsd`, `sleeve.investedUsd`, `sleeve.openBuyUsd` | The sleeve's parts. `investedUsd` is the market value of the positions. `openBuyUsd` counts swing's own open buys only. |
| `sleeve.unknownReason` | Optional. Why the sleeve is unknown (the books' problem, else its reasons), or `null`. |
| `today.changeUsd`, `today.changePct` | **Day line.** The sleeve's equity now − its equity at the last close before today (`state/sleeve-close.json`, at most 5 days old; on the sleeve's first day, its starting capital): the risk gate's rule. The % is of that close. Both are `null`, with `today.unknownReason`, when the sleeve or the close is unknown. |
| `sinceStart.state` | One of: <ul><li>`ok`</li><li>`unknown`: sleeve unknown; `message` says why.</li><li>`pending`: there's no usable baseline yet; `message` is `"Starts after the first daily report"`.</li></ul>`state/baseline.json` is used only when it's the sleeve's: its `date` equals the sleeve's `startDate` and its `equity` equals the sleeve's `startingCapitalUsd` (the same test as `ensureSleeveBaseline` in `src/report.js`). An older, account-sized baseline, or any baseline before the sleeve has started, reads as `pending`. |
| `sinceStart.startDate` | Baseline date (`state/baseline.json` `date`). `null` when `pending`. |
| `sinceStart.spyPriceApprox` | `true` when the baseline SPY price is still the approximate latest price, not the start date's close (the daily report refines it). |
| `sinceStart.traderPct` | Sleeve equity ÷ baseline equity − 1. |
| `sinceStart.spyPct` | Latest SPY price ÷ baseline `spyPrice` − 1. |
| `series[]` | **Chart.** `{date, traderPct, spyPct}`, one point per trading day from the baseline date, oldest first. The first point is 0/0. Either value can be `null` on a day only one source has.<ul><li>Trader: the sleeve equity each daily report recorded (`reports/<date>.json`), or that day's recorded close, as % of starting capital; today's point is the sleeve now, once SPY has traded today. The baseline date is 0. `null` on a day without a report.</li><li>SPY: daily closes (IEX feed) vs `spyPrice`, with today's point from the latest trade.</li></ul>`[]` when `pending`. |
| `status.mode` | `paper` (from the risk limits). |
| `status.killSwitch` | Swing's. `true` when `agentic-trader/KILL_SWITCH` (stops both agents) or `agentic-trader/KILL_SWITCH_swing` exists. |
| `status.halts[]` | `{kind, since, reason}`, in this order:<ul><li>`kill_switch`</li><li>`daily_loss` (`state/halt-<today ET>.json`)</li><li>`drawdown` (`state/drawdown-halt.json`)</li></ul>`[]` means "No halts". |
| `status.sleeveStopsBuys` | Whether the sleeve being unknown stops swing's buys: `false` when it is known, or when all it lacks are fills being booked (see `booking`). |
| `status.lastMonitorRun` | The latest `monitor_end` in the last 7 days: `{at, mode, ok, halted, error, submitted}`, or `null`. |
| `invested` | `{valueUsd, positions, maxPositions, unknownReason}`. Example: "$905 · 5 positions · max 6". |
| `cash` | `{sleeveCashUsd, reserveUsd, availableUsd}`. `availableUsd` = max(sleeve cash − reserve, 0). Example: "$137 · after $10 reserve". |
| `spend` | `{month, spentUsd, capUsd, unreadable}`. This ET month's Claude spend and the cap from `config.json` `llm.monthlySpendCapUsd`. `unreadable: true` means the usage file is corrupt; the trader treats that as cap reached. |
| `buysThisWeek` | `{count, cap, symbols, weekStart, unknownReason}`. Distinct symbols swing set out to buy since Monday 00:00 ET, as the gate counts them, against `maxNewBuysPerWeek`: its buy orders (journal `order_submitted`) and fills (ledger), without buys that were cancelled unfilled for a sell (`conflict-cancels.json`). `count` is `null` while the books have a problem. |
| `allocation[]` | `{label, kind: position\|cash, valueUsd, pct}`. Positions largest first, then `Cash` (sleeve equity − positions). `pct` is of sleeve equity. `[]` when the sleeve is unknown. The app colors the slots in order with the five series colors, and cash with `#4a4a46`. |
| `paperAccountEquity` | Raw paper-account equity, for Settings only. |
| `disputedSymbols` | Optional. Symbols swing holds, held or plans that the account check of the last real run found in dispute (Alpaca's shares don't add up with both agents' books), sorted. `[]`: none. `null`: no run of the last 7 days says. |
| `heldBackFills` | Optional. Number of fills swing's last sync could not attribute and keeps trying. `null` when unknown. |
| `killSwitches` | Optional. `{swing, day}`: whether each agent is stopped, by the shared switch or its own. |
| `booking` | `{symbols, since, expectedBy}` while fills of swing's orders are not in its ledger yet and its next run books them (see [Fills being booked](#fills-being-booked)); else `null`. |

## `GET /v1/holdings`

`{asOf, stale, sortedBy: "unrealizedPct", positions[], pending[], unknownReason, booking}`. `booking` as the overview's; while
it is set, a symbol it bought that the ledger does not hold yet is listed with Alpaca's price and every other figure `null`.

- **`positions[]`** are swing's, from its ledger, sorted by `unrealizedPct`, losers first. While the books have a problem,
  every symbol that the ledger or the cost basis has is listed with its price and plan, and `null` figures. Each row has:
  - `symbol`
  - `name`: the Alpaca asset name, or `null`.
  - `qty`
  - `avgCost`
  - `price`
  - `valueUsd`
  - `costUsd`
  - `unrealizedUsd`
  - `unrealizedPct`
  - `dayChangeUsd`: shares held since before today count from the previous close, shares bought today from their price.
  - `dayChangePct`: the symbol's change today.
  - `plan`: `null` when no plan entry covers the symbol. Otherwise:
    - `entryId`
    - `action`
    - `origin` (`review` or `checkin`)
    - `stop`
    - `target`
    - `reviewBy`
    - `thesis`
    - `confidence`
    - `sources[]` (see [Sources](#sources))
  - `range`: `{stop, target, price, position}`. `position` is where the price sits between the stop (0) and the target
    (1), clamped. It's `null` without a stop and target.
- **`pending[]`** lists active buy or add entries that aren't held yet and whose `validUntil` is today or later. Each
  has:
  - `entryId`
  - `symbol`
  - `name`
  - `action`
  - `limitPrice`
  - `validUntil`
  - `targetUsd`
  - `price`: the latest trade.
  - `status`: one of
    - `waiting`: the price is above the limit.
    - `at_limit`: the price is at or below the limit.
    - `no_price`
  - `confidence`
  - `thesis`

A symbol's plan entry is its active or filled entry, preferring one with an exit plan, then the newest. Superseded
entries are never used.

## `GET /v1/symbols/:symbol`

The symbol must match the trader's symbol rule (`^[A-Z]{1,5}(\.[A-Z])?$`); otherwise the server returns 400. A symbol
that's neither held nor in the plan still returns 200, with `position: null`, `plan: null`, `fills: []` and
`sources: []`.

`{asOf, stale, symbol, name, position, plan, fills[], sources[], unknownReason}`

- **`position`** has the same fields as a holdings row, without `plan` and `range`.
- **`plan`** is the full plan entry:
  - `entryId`
  - `symbol`
  - `action`
  - `status`
  - `origin`
  - `createdAt`
  - `targetUsd`
  - `confidence`
  - `thesis`
  - `entry`: `{limitPrice, validUntil}` or `null`.
  - `exitPlan`: `{stop, target, reviewBy}` or `null`.
  - `sources[]`
- **`fills[]`** come from the journal's `fill` events of swing's own orders, oldest first, for the chart markers. The scan covers the last 366
  days, but never days before the sleeve's start date, because earlier fills aren't the sleeve's. Each fill has:
  - `time`
  - `side` (`buy` or `sell`)
  - `qty`
  - `price`
  - `kind`: from the client order id, e.g. `entry` or `stop`. It can be `null`.
  - `orderId`

  A partially filled order keeps only its latest record.
- **`sources[]`** is the same list as `plan.sources`.

## `GET /v1/plan`

`{asOf, state, message, review, marketView, notes, researchNext[], actions[], rejected[]}`

- **`state`** is one of:
  - `ok`
  - `none`: there's no `state/plan.json` yet.
  - `unreadable`: the file is corrupt.

  For `none` and `unreadable`, `message` explains, `review` and `marketView` are `null`, and the lists are empty.
- **`review`** is `{id, createdAt, date, costUsd}`. `costUsd` comes from that review's `review_end` journal event, or
  its `llm_decision` cost. It's `null` when neither is found.
- **`actions[]`** are the plan's active and filled entries, in the same shape as `symbols.plan`. Check-in entries
  merged into the plan have `origin: "checkin"`.
- **`rejected[]`** are the review's `plan_rejected` journal events, found by `cycleId` = review id on the review's ET
  date and the next day. Each is `{symbol, action, confidence, targetUsd, reasons[]}`. The action came from Claude, so
  every field except `reasons` can be `null`.

## `GET /v1/activity?days=7&kind=&agent=`

- **`days`** is 1–30. The default is 7, meaning the last 7 ET dates including today.
- **`kind`** is one of `order`, `alert`, `checkin`, `rejected` or `info`. If it's empty or missing, all kinds are
  returned.
- **`agent`** is optional; see [Both agents](#both-agents-agent). Without it the feed is swing's, exactly as below (the
  iOS contract: `activity.json` is unchanged).
- Any other value for any parameter returns 400.

The response is `{asOf, days, kind, items[]}`. Each item is `{id, time, kind, title, body}`.

- Items are newest first.
- Swing's journal also says what concerned its runs of the day agent's and the owner's orders. Records about an order that
  isn't swing's are left out, and so are disputes, unknown costs and unusable fills of symbols that aren't in swing's ledger,
  cost basis or plan. Other records
  don't name such a symbol.
- `id` is `<ET date>-<line index>`. It's stable while the journal file only grows.
- `plan_event` records repeat on every monitor run. Records with the same type and symbol collapse to the latest one
  per day.
- **One item per trade.**
  - A `fill` that's journaled again as it grows collapses to its latest record for that order.
  - The fill item carries the order's limit price, from its `order_submitted` record.
  - An `order_submitted` with a `fill` for the same order on the same day is hidden. Only unfilled orders show as
    "Order placed".
  - A sell fill absorbs that order's `realized_loss` or `realized_pnl` from the same day. For example, the title
    "Sold XLE · stop · −$9.84" and the body "1.4 sh at $86.10 · avg cost $93.13 · −7.0% · no buying back until Jan 2".
    It's `alert` for a loss and `order` for a gain or break-even. The cooldown date comes from
    `state/loss-sales.json`.
  - A realized record whose fill isn't journaled that day stands alone, as shown below.

| Kind | Meaning | App chip |
|---|---|---|
| `order` | Order placed, fill, or realized gain | Orders |
| `alert` | Realized loss, halt, failed sell, run failure, and everything that also pushes an alert | Alerts |
| `checkin` | Claude runs: a check-in (built from the run's `trigger`, `llm_decision` and `plan_accepted` records) or a weekly review | Check-ins |
| `rejected` | Risk-gate rejections and plan actions the code rejected | Rejected |
| `info` | Everything else that's shown | All only |

### Shown events

The titles below are for a sample record with symbol `SYM`. The text is built in `server/activity-text.js`.

| Event | Kind | Title |
|---|---|---|
| `fill` | order, or alert for a losing sell | Bought SYM · entry / Sold SYM · stop · −$9.84 |
| `order_submitted` | order | Order placed · buy SYM (only while unfilled) |
| `realized_pnl` | order | Gain: SYM +$x (+y%) · kind. Only when there's no same-day sell fill. A loss returns nothing, because `realized_loss` shows it. |
| `realized_loss` | alert | Loss: SYM −$x (−y%) · kind. Only when there's no same-day sell fill. The body names the rebuy cooldown date. |
| `order_error` | alert | Order failed · sell SYM |
| `dry_run_not_submitted` | info | Dry run · would buy SYM |
| `gate_rejected` | rejected | Gate rejected · SYM buy |
| `plan_rejected` | rejected | Plan rejected · SYM buy (Check-in rejected · … for check-ins) |
| `llm_decision` | checkin | Check-in · SYM. Only for check-ins; a review's decision returns nothing, because `review_end` shows it. |
| `review_end` | checkin, or alert on error | Weekly review / Weekly review failed / Weekly review stopped |
| `checkin_deferred` | info | Check-in deferred · SYM |
| `checkin_skipped_no_key` | info | Check-in skipped · SYM |
| `checkin_no_output` | alert | Check-in returned nothing usable |
| `checkin_error` | alert | Check-in failed |
| `halt` | alert | Trading halted |
| `daily_halt` | alert | Daily loss halt |
| `drawdown_halt` | alert | Drawdown halt |
| `buying_resumed` | info | Buying resumed |
| `abort` | alert | Run stopped |
| `monitor_error` | alert | Monitor failed |
| `report_error` | alert | Daily report failed |
| `deadline_exceeded` | alert | Run hit its deadline |
| `degrade_to_dry_run` | alert | Review ran as a dry run |
| `anthropic_key_missing` | alert | Check-ins disabled |
| `no_plan` | alert | No plan |
| `position_unprotected` | alert | SYM has no stop or target |
| `plan_unreadable` | alert | Plan unreadable |
| `plan_save_failed` | alert | Plan not saved |
| `plan_merge_failed` | alert | Check-in plan merge failed |
| `plan_mark_failed` | alert | Plan update failed |
| `notify_failed` | alert | Notification failed |
| `alert_given_up` | alert | An alert was not delivered (never what it said) |
| `reconcile_error` | alert | Fill reconcile failed |
| `cost_basis_unknown` | alert | Cost basis unknown · SYM |
| `sell_exceeds_book` | alert | Sell larger than the book · SYM |
| `fill_invalid` | alert | Unusable fill · SYM |
| `fill_held_back` | alert | Fill held back · SYM (no symbol when it isn't swing's) |
| `fill_held_back_dropped` | info | Held-back fill dropped · SYM |
| `ledger_adjusted` | info | Ledger adjusted · SYM (body: the owner's reason) |
| `sleeve_close_seeded` | info | Sleeve close recorded |
| `ledger_order_released` | info | Order released · SYM (body: the owner's reason) |
| `fill_covered_by_adjustment` | info | Late fill already adjusted · SYM |
| `adjustment_mismatch` | alert | Adjustment ignored for its order · SYM |
| `ledger_double_settled` | info | Possible double count settled · SYM |
| `possible_double_count` | alert | Possible double count · SYM (a late fill is held back) |
| `fills_missing` | alert | Fills missing · SYM |
| `history_unread` | info | Older history could not be read |
| `fill_conflict` | alert | Fill changed after it was counted |
| `ledger_oversell` | alert | Sell larger than the lots · SYM |
| `ledger_truncated_line` | info | Ledger has an unfinished line |
| `ledger_incomplete` | alert | Ledger lost lines |
| `ledger_line_repaired` | info | Ledger repaired |
| `ledger_migrated` | info | Ledger created |
| `order_agent_cache_unreadable` | info | Order owner list unreadable |
| `order_malformed` | info | Unusable order from Alpaca |
| `order_refresh_failed` | info | Order could not be re-read |
| `position_malformed` | info | Unusable position from Alpaca |
| `position_price_missing` | info | No Alpaca price · SYM |
| `attribution_sync_failed` | alert | Fills could not be attributed (once a day; body: whether sells can go on) |
| `account_disputed` | alert | Disputed shares · SYM (once a day per status; body: what is wrong, and swing's quantity. Swing's symbols only) |
| `account_unreadable` | alert | Account check incomplete (once a day) |
| `other_agent_unreadable` | alert | The other agent's ledger is unreadable |
| `cost_basis_disagrees` | alert | Cost basis and ledger disagree |
| `sale_waits_for_purchase` | alert | Sale not booked yet · SYMBOL (once a day each; its purchase is not published) |
| `day_pnl_unknown` | alert | Day P&L unknown (once a day) |
| `sleeve_close_failed` | alert | Sleeve close not saved |
| `realized_restated` | alert | Realized P&L restated · SYM |
| `order_cancelled` | order | Buy cancelled · SYM (swing's own, before a sell) |
| `order_cancel_failed` | alert | Buy not cancelled · SYM |
| `conflict_cancel_dry_run` | info | Dry run · would cancel a buy of SYM |
| `sell_withheld_conflict` | alert | Sell held back · SYM |
| `skipped_other_agent_sell` | info | Buy skipped · SYM |
| `conflict_cancel_capped` | alert | Sell sent beside a buy · SYM |
| `conflict_log_unreadable` | info | Conflict record unreadable |
| `conflict_log_write_failed` | info | Conflict record not saved |
| `settled_cash_unknown` | alert | Settled cash unknown |
| `order_plan_unreadable` | info | Order notes unreadable |
| `order_plan_write_failed` | info | Order note not saved |
| `hwm_unreadable` | alert | High-water mark unreadable |
| `spend_file_unreadable` | alert | Claude spend file unreadable |
| `loss_sales_unreadable` | alert | Loss cooldowns unreadable |
| `limits_changed` | alert | Risk limits changed |
| `report` | info | Daily report |
| `baseline_replaced_for_sleeve` | info | Performance start reset |
| `hwm_skipped_sleeve_unknown` | info | Drawdown check skipped |
| `hwm_unknown_equity` | info | Drawdown check skipped |
| `second_quote_failed` | info | Second price check unavailable |
| `second_look_same_trade` | info | Second price check saw the same trade · SYM (body: what decided) |
| `buy_held_no_news` | info | Buy held back · SYM |
| `hwm_update_failed` | alert | High-water mark not saved |
| `watchdog_expired` | alert | Hung run stopped |
| `review_skipped_busy` | info | Weekly review skipped |
| `checkin_skipped_busy` | info | Check-in skipped (body: reason) |
| `checkin_discarded` | info | Check-in result dropped · SYM (body: reason) |
| `order_skipped_recent` | info | Order held back · SYM |
| `account_guard_warning` | info | Account warning (body: the warning; once a day) |
| `skip_locked` | info | Run skipped |
| `exits_blocked_by_lock` | info | Exits blocked |
| `reconcile_skipped_locked` | info | Fill reconcile skipped |
| `stale_lock_removed` | info | Stale lock removed |
| `offline_fallback` | info | Ran offline |
| `alert_state_unreadable` | info | Alert state unreadable |
| `alert_state_write_failed` | info | Alert state not saved |
| `triggers_seen_unreadable` | info | Trigger state unreadable |
| `edgar_seen_unreadable` | info | Filing state unreadable |
| `edgar_error` | info | SEC data unavailable · SYM |
| `fred_series_failed` | info | FRED data unavailable · SERIES |
| `screener_failed` | info | Stock screener unavailable · source |
| `screener_empty` | info | Stock screener returned nothing · source |
| `pinned_ineligible` | info | Pinned symbol not eligible · SYM (body: reasons) |
| `news_error` | info | News unavailable |
| `context_error` | info | Data unavailable · source |
| `owner_guidance_invalid` | info | Owner guidance ignored |
| `asset_lookup_failed` | info | Asset lookup failed · SYM |
| `order_not_sent_near_close` | alert | Not sent, too near the close · sell SYM (body: reason) |
| `sell_without_asset_data` | info | Sold without asset data · SYM |
| `unparseable_line` | info | Unreadable journal line |
| `plan_event` | by type | See below |

`plan_event` types (from `src/executor.js`):

| Type | Kind | Title |
|---|---|---|
| `entry_not_reached` | info | SYM entry not reached |
| `entry_expired` | info | SYM entry expired |
| `below_min_order` | info | SYM order too small |
| `older_remainder_too_small` | info | SYM: too little to sell today (once a day) |
| `buy_skipped_sell_pending` | info | SYM buy skipped |
| `zero_qty_skipped` | info | SYM order skipped |
| `no_quote` | info | SYM: no price |
| `stop_hit` | info | SYM hit its stop |
| `target_hit` | info | SYM reached its target |
| `review_due` | info | SYM review due |
| `stop_suppressed_open_order` | alert | SYM stop not acted on |
| `suspected_split_or_bad_tick` | alert | SYM: price looks wrong |

**Unknown events** are never dropped. An event name in neither table becomes an `info` item. Its title is the raw
event name and its body is `Journal event <name>`. A test greps every producer (`src/`, `cli.js`,
`decision-engine.js`, `data-sources/`) and fails if a new event name is in neither table.

### Filtered events (never shown)

| Event | Why |
|---|---|
| `account_lock_reacquired` | Run bookkeeping (account lock taken again after a Claude call). |
| `account_config` | Account configuration check. A failing check surfaces as `abort`. |
| `account_snapshot` | Per-run raw account snapshot. Raw account figures are never shown. |
| `alpaca_clock_contradicted`, `clock_offset` | Which clock a run went by. Nothing traded or halted. |
| `attribution` | Per-run note: counts by agent, held back, lagging and disputed. |
| `alert_dry_run` | A dry-run alert that wasn't sent. |
| `candidates`, `candidate_skipped`, `candidate_cap_exceeded_by_held`, `context` | Weekly review research bookkeeping. |
| `edgar_seeded`, `edgar_skipped`, `fred_skipped` | Data-source bookkeeping. |
| `at_risk_unknown`, `day_assets_not_kept`, `exits_at_risk`, `exits_failed`, `denylists_differ`, `denylists_unread`, `held_past_deadline`, `sells_left_for_next_run`, `buys_left_for_next_run`, `cancel_refused`, `day_calendar_unread`, `day_cancel_dry_run`, `day_config_unreadable`, `day_event`, `day_run_end`, `day_run_error`, `day_run_expired`, `day_run_skipped`, `day_run_start`, `day_run_unreadable`, `day_run_write_failed`, `day_session_end`, `day_session_spawn_failed`, `day_session_started`, `exit_needs_no_replacement`, `exit_not_replaced`, `loss_alert_failed`, `loss_alert_sent`, `reprice_skipped`, `resell_failed`, `tighten_failed` | The day agent's own runs; swing only here. |
| `day_session_skipped`, `day_session_failed`, `day_marks_unreadable` | The day agent's planning sessions; swing only here. |
| `fill_pre_sleeve_ignored` | A fill from before the sleeve started. It isn't the trader's activity. |
| `gate_approved` | Always followed by `order_submitted` (or `dry_run_not_submitted`). |
| `monitor_start`, `review_start` | Run bookkeeping. |
| `monitor_skipped_outside_window` | A scheduled monitor tick outside the 9:40-15:40 ET weekday window. Nothing ran. |
| `report_skipped_schedule`, `review_skipped_schedule` | A scheduled report/review tick outside its window (report Mon-Fri 16:20-23:59 ET, review Sunday 18:00-23:59 ET) or already done today. Nothing ran. |
| `report_scheduled_attempt` | Marker written before each scheduled report (max 4 per ET day). |
| `review_scheduled_attempt` | Marker written before each scheduled review run (max 2 per ET day; later ticks journal `review_skipped_schedule` with reason `attempts_exhausted`). |
| `monitor_end` | Run bookkeeping. The latest one feeds `overview.status.lastMonitorRun`. |
| `review_error`, `review_no_output`, `review_malformed_output`, `review_not_saved` | The `review_end` item carries the same error. |
| `notify` | A push delivery record for an item that's already in the feed. |
| `notify_flags_unsupported` | A notify CLI capability note. |
| `plan_accepted` | Accepted entries are on the Plan tab and in the weekly review or check-in item. |
| `plan_dry_run`, `plan_merge_dry_run` | Dry-run bookkeeping. |
| `plan_entry_marked` | Plan bookkeeping. The Plan tab shows the entry as it is. |
| `plan_merged` | Summarized by the check-in item. |
| `plan_saved` | Summarized by the weekly review item. |
| `plan_recomputed` | An internal re-run after a check-in. |
| `reconcile_skipped` | Dry runs write no ledger state. |
| `trigger` | Shown inside the check-in item for the same run. |
| `trigger_suppressed` | The symbol was already checked in today. |

The server's own events (`server_listening`, `server_bind_waiting` and `server_error`) go to `logs/app-server/`. The
Activity endpoint never reads that folder.

### Both agents (`agent=`)

`agent=swing|day|all` returns `{asOf, agent, days, kind, items[], truncated, nextBefore}`: swing's items (as above), the
day trader's (from its own journal, `agents/day/logs/`), or both merged newest first. Each item gains `agent` (`swing` or
`day`) and its `id` becomes `<agent>-<ET date>-<line index>`. With `agent`, `kind=alerts` is accepted too and means `alert`
(the response says `kind: "alert"`); without `agent`, `alerts` is still a 400, as it always was. A day trader that has not
started has no items.

- **Repeats.** An agent's items of one day with the same `kind` and `title` (what every pass journals again: an order
  placed again, a refused stop) are one item, the newest, with `count` (how many) and `firstTime` (the first one's time).
  Fills and realized P&L are never merged. Items that are no repeat have neither field.
- **At most 200 items**, the newest. `truncated: true` says there are more; `nextBefore` (`<time>~<id>` of the last item,
  else `null`) passed as `before=` gives the items after it, 200 at a time, with the same filters. A malformed `before` is 400.
- Without `agent` none of this applies (the iOS contract: `activity.json` is byte for byte as before).

In the day trader's feed, records about an order that is not the day trader's (prefix `day-`) are left out, and disputes,
unknown costs and unusable fills of symbols not in its ledger, cost basis or plan (`agents/day/state/plan.json`) are too. Its failing exits
(`exits_failed`, journaled by every run while they fail) collapse to the latest record per day and set of symbols. Its
`day_event` records are journaled once a day each.

### The day trader's events

The text is in `server/activity-text.js`: the day trader's own events (`DAY_EVENT_TEXT`, `DAY_EVENT_TYPE_TEXT`) come first;
any other event is shown or filtered as swing's (the tables above: orders, fills, realized P&L, gate and plan rejections,
halts, sync and account problems...). A test greps the day agent's modules (`src/day-*.js`, `loss-alerts.js`) and the
executor's `day_event` types, and fails if one of its events would only be filtered as "the day agent's own" or a type has
no words. Titles for a sample record with symbol `SYM`:

| Event | Kind | Title |
|---|---|---|
| `llm_decision` (a planning session) | `checkin` | `Planning session 09:45 · $0.31`; body `5 accepted, 1 rejected: AMZN (confidence 0.5 below minimum 0.6)`. A rehearsal is `info` `Rehearsal planning call · $0.25`; no usable output is `alert` |
| `exits_failed` | `alert` | `Can't sell SYM yet`; body the reasons and `The next run tries again in 5 minutes` (`Nothing is sold while a kill switch is on` when a reason is the kill switch) |
| `exits_at_risk` | `alert` | `No exits could be sent · SYM` |
| `held_past_deadline` | `alert` | `Held past the deadline · SYM`; body `Sold from the next open, unless a kill switch is on` |
| `sells_left_for_next_run` / `buys_left_for_next_run` | `alert` / `info` | `Sells left for the next run · SYM` / `Buys left ...` |
| `cancel_refused`, `exit_not_replaced`, `resell_failed`, `tighten_failed` | `alert` | `Cancel refused · SYM`, `Sell not replaced · SYM`, `Sell could not be sent again`, `Exit not tightened · SYM` |
| `reprice_skipped`, `exit_needs_no_replacement`, `day_cancel_dry_run` | `info` | `Sell not repriced · SYM`, `Sell kept · SYM`, `Dry run · would cancel an order of SYM` |
| `at_risk_unknown`, `loss_alert_failed`, `denylists_differ`, `denylists_unread` | `alert` | `What is due could not be read`, `Loss alert not sent`, `The denylists differ`, `Swing's denylists unreadable` |
| `day_calendar_unread`, `day_config_unreadable`, `day_run_error`, `day_run_expired`, `day_run_unreadable`, `day_run_write_failed` | `alert` | `Trading calendar not read`, `Day config unusable`, `Run failed`, `Run stopped at its time limit`, `Run record unreadable`, `Run record not saved` |
| `day_run_skipped`, `day_assets_not_kept` | `info` | `Run skipped`, `Asset notes not saved` |
| `day_session_skipped` | `info` | `Planning session 11:45 skipped`; body the reason in words (`Too little time left before the next session`, ...) |
| `day_session_failed`, `day_session_spawn_failed`, `day_marks_unreadable` | `alert` | `Planning session 11:45 failed`, `Planning session not started`, `Session marks unreadable` |
| `account_disputed` | `alert` | `Disputed shares · SYM`, with the day trader's own count only |
| `report` | `info` | `Daily report · Dec 2`; body whether the sleeve's close is on record |
| `day_event` | by type | `stop_hit` `SYM fell to its stop ($174.50)` (info), `target_hit` `SYM reached its target ($...)` (info), `exit_blocked` `Can't sell SYM yet` (alert), `exit_repriced` `SYM sell repriced` (order), `entry_blocked` `SYM buy blocked` (rejected), `no_exit_record` `SYM has no exit record` (alert), `calendar_unreadable` / `exit_records_unread` / `suspected_split_or_bad_tick` / `holding_overdue` (alert); `add_ignored`, `below_min_order`, `dust`, `entry_expired`, `entry_invalid`, `entry_not_reached`, `entry_order_expired`, `entry_past_exit`, `exit_resting`, `exit_stale`, `exit_waiting`, `holding_tightened`, `looser_ignored`, `market_closed`, `no_quote`, `trim_ignored`, `deadline_reached`, `horizon_shortened` (info) |

Never shown in the day trader's feed (`DAY_FILTERED_EVENTS`), besides swing's filtered events that are not the day agent's
own (`attribution`, `notify`, `plan_accepted`, `plan_saved`, `context`, ...):

| Event | Why |
|---|---|
| `day_run_start` | Run bookkeeping; `/v1/status` shows the last and next run. |
| `day_run_end` | Run bookkeeping; what went wrong in a run has its own item. |
| `day_session_started` | The planning-session item covers it. |
| `day_session_end` | The planning-session item, or its skip or failure, covers it. |
| `plan_rejected` | Listed in the planning-session item. |
| `loss_alert_sent` | A push delivery record for losses already in the feed. |

## `GET /v1/status`

Both agents at a glance, for the web app's Overview. Each agent's part comes from its own files (swing's `state/` and
`logs/`, the day trader's `agents/day/state` and `agents/day/logs`) and Alpaca's positions and open orders (prices, and each
agent's own orders). Kill switch files are only looked for (`stat`), never written. If Alpaca cannot be reached and nothing
is cached, the answer is still 200: the sums are `null` with the reason, and the agents, alerts and coming-up items are
there.

```
{asOf, stale,
 agents: {swing: Agent, day: Agent},
 combined: {agents: ["swing","day"], startingCapitalUsd, equityUsd, todayUsd, todayPct, unknownReason},
 alerts: [Alert] (at most 10, urgent first, then newest first), alertsTotal,
 comingUp: [Item] (soonest first), comingUpUnknownReason}
```

**Agent**: `{started, state, stateReason, killSwitch, haltReasons[], lastRunAt, nextRunAt, nextRunIsEstimate: true,
nextRunBasis, nextRunUnknownReason, everyMinutes, alerts}`.

- `state`, the first that holds: `not_started` (no ledger or cost basis), `kill_switch` (one of its kill switch files is
  present), `halted` (a halt file: today's daily-loss halt or the drawdown halt, `haltReasons` and `stateReason` say which,
  sells go on; or its books can't be read or don't agree, readAgent's problem, which `stateReason` names and
  `haltReasons` does not, and no buys until they are fixed), `stale`, `running`.
- `stale`: while its run window is open, it has been open for two intervals and no run was seen in the last two; outside a
  window, the most recent one that ended (today's after it, else that of the last trading day before) saw no run in its
  last two intervals (one seen since counts). A started agent with no run on record in the last 7 days is `stale`, never
  `running`. `stateReason` says "no run since 10:45 ET" (with the date when that was not today), "no run since Dec 2
  15:55 ET, none on Dec 3" when the judged window had none, or "no run in the last week".
- `lastRunAt`: the end of its last scheduled run of the last 7 days (swing `monitor_end`, the day trader's runner
  `day_run_end` with `job: "run"`, as `src/day-runner.js` writes it; planning sessions, daily reports, rehearsals and dry
  runs left out). A run that found the lock taken (`skip_locked`, `day_run_skipped`) also counts for
  `stale`.
- `nextRunAt` is an **estimate**. launchd starts swing's monitor every 30 minutes (StartInterval 1800) and the day runner every
  5 (300) from when they were loaded; a run does something only inside its gate: swing Mon–Fri 09:40–15:40 ET, the day
  runner Mon–Fri 09:28–16:02 ET and not past 2 minutes after the close. Both gates count the last minute whole. Neither runs
  on a day without a session, and on a half day the window ends at the close (swing) or 2 minutes after it (day), by the
  calendar the day runner keeps (`agents/day/state/day-calendar.json`; a day it does not cover is taken as a weekday with the
  full hours). With a run on record the ticks keep its phase (the start of the run that ended last, or a later start) and
  `nextRunAt` is the first tick inside a window (`nextRunBasis: "last_run"`); without one it is the next window's opening
  (`"window_opens"`), or `null` with `nextRunUnknownReason` inside an open window. The basis ends in `_holidays_unknown`
  when the calendar did not cover a day up to that run (weekdays were assumed). (The day holdings' `nextRunAt` uses
  today's runs only, so it is `null` before the first run of a day, where this one carries yesterday's phase over.)
- `alerts`: how many of `alerts` (all of them, not only the 10 shown) are this agent's.

**combined**: both sleeves (swing's and, once started, the day trader's) added up: equity, starting capital, and today's
change (each sleeve's equity against its previous recorded close). Any part unknown makes the sum `null`, and
`unknownReason` names the agent and why. `todayPct` is the change over yesterday's combined close.

**Alert**: `{agent, severity: "urgent"|"warning", kind, title, detail, since, count, symbol?}`: what the owner must look at
now, only from files. The journal read is the agent's of **every day from the previous trading day through today** (by the
day runner's calendar; the previous weekday when it does not say; weekends and holidays in between included), in order, and every rule below holds across both (`held_past_deadline`
looks back 5 days). Records of a **dry run** (any record of its cycle has `mode: "dry-run"`) neither raise nor clear
anything. **Repeats** are one alert per agent, kind and symbol: `since` is the first record since it was last over, `title` and
`detail` are the newest record's, `count` is how many records (runs) raised it. Sorted urgent before warning, then newest
`since` first (so the cap of 10 never drops an urgent alert behind newer warnings); `alertsTotal` counts them all; an alert without
`since` comes last.

| `kind` | Agent | From | Severity | Over when |
|---|---|---|---|---|
| `alert_not_delivered` | both | an alert in `state/pending-alerts.jsonl` with no `done` line, that failed at least once or is 2 minutes old (younger, it is still on its way) | `urgent` for a high-priority alert, else `warning` | a `done` line says it was sent, or it is given up (then `alert_never_delivered`) |
| `alert_never_delivered` | both | an alert given up: 12 failed sends that count (one per 30 minutes) or 3 days old, still in the pending file or journaled as `alert_given_up` | `urgent` | shown for the rest of that day and the next trading day (the journal window) |
| `exits_failing` | day | `exits_failed` naming the symbol | `urgent` | an own (`day-`) sell of it was sent (`order_submitted`) or filled later, or it is not held any more |
| `exits_not_sent` | day | `exits_at_risk` (a run could send no exits); one per symbol, or one for "what is held" | `urgent` | a later **runner** run (`day_run_end` whose job is not `planning session`, `daily report` or `rehearsal`) ended without a halt, or an own sell of the symbol was sent or filled later, or it is not held any more |
| `held_past_deadline` | day | `held_past_deadline` of the last 5 days | `urgent` | an own sell of the symbol was sent or filled later, or it is not held any more |
| `dispute_short` | both | `account_disputed` with status `short`, of a symbol the agent itself holds | `urgent` | a later account check of the agent (`attribution`) does not list the symbol as short |
| `sync_failed` | both | state: the newest finished run of the agent that got as far as its sync (its end has no `halted`, or a halt for the sync) started after the last successful sync (`order-agent.json` `lastSyncAt`). Without `lastSyncAt` (the trader drops it after a good sync with a fill conflict, and on a ledger rebuild): only a run halted for the sync, or an `attribution_sync_failed` in the window, unless a later runner run started after it and finished without a halt. The newest `attribution_sync_failed` gives the words | `urgent` when no sells were possible, else `warning` | a sync succeeds after that run's start |
| `lock_stuck` | both | `exits_blocked_by_lock`; `detail` gives the lock's age as of that run's time | `urgent` | a later run of the agent took the lock and checked the account (`attribution`) |
| `report_failed` | both | `report_error` | `warning` | a later `report` record with `closeRecorded: true`, or a close of that day or later is on record (`sleeve-close.json`) |
| `day_pnl_unknown` | both | state: the agent has started and no previous close is on record (`since` is today's `day_pnl_unknown`, else `null`) | `warning` | a previous close is on record |
| `kill_switch_holding` | both | state: one of the agent's kill switch files is present while it holds shares (the day trader's dust left out: by price, or, without one, by its value at cost under $1.05); `since` is the file's mtime | `urgent` | the file is gone, or nothing is held |
| `agent_stale` | both | state: as `state: "stale"` (in the window open now, or outside one by the last that ended), whatever the halts; the detail says it in the same words | `urgent` | a run is seen |
| `fills_not_booked` | both | state: fills of the agent's orders are not in its ledger and its next run is not just about to book them: one is from before the start of its last finished run (or of no known time), or no run has finished in the last two intervals (see [Fills being booked](#fills-being-booked)); the detail says which | `warning` | they are booked, or they are being booked |
| `books_unreadable` | both | state: the agent has started and its ledger or `cost-basis.json` can't be read, or they disagree (readAgent's problem, which the detail names; the title says "its books disagree" or "its books can't be read") | `urgent` | the books read and agree |

A run of swing is its monitor (`monitor_start` / `monitor_end`); of the day trader, its runner (`day_run_start` /
`day_run_end` with `job: "run"`, i.e. not `planning session`, `daily report` or `rehearsal`). "Not held": the agent's own
ledger has no shares of it; if its ledger cannot be read, a holding counts as still held. With a kill switch on, the texts of
`exits_failing`, `exits_not_sent` and `held_past_deadline` say "Nothing is sold while a kill switch is on." A
`dispute_short` shows no share counts, and `lock_stuck` no lock path or pid. Texts from the journal or the pending file are
redacted and clipped to 200 characters. The pending rule is `src/pending-alerts.js`'s with the request's clock (a test
compares the two on random files).

**Item** (coming up): `{agent, kind, title, detail, at}`:

| `kind` | What | `at` |
|---|---|---|
| `same_day_sells` | the day trader's holdings to be sold today (not dust), with `count` and `symbols` | the earliest `sellFrom` (15:30 ET on a full day) |
| `swing_review` | the weekly review, with `state`: `due` (the next one, `detail` "plan for the week of Dec 7"), or, on a Sunday 30 minutes past 18:00 without a plan saved today, `failed` (a `review_end` with an error or halt today; `detail` says it) or `missed` | Sunday 18:00 ET (today's, when `failed` or `missed`) |
| `day_session` | the day trader's next planning session (from its calendar), `detail` "the 11:00 session" | its start; `null` with the reason in `detail` when the calendar does not say |

The day trader's items appear once it has started. Without Alpaca, `same_day_sells` is left out and
`comingUpUnknownReason` says so.

## The day trader

`GET /v1/day/overview`, `/v1/day/holdings`, `/v1/day/trades`, `/v1/day/sessions` and `/v1/day/symbols/:symbol` show the day
trader (the sandbox agent) only. Their figures come from its own files under `agents/day/`: `state/ledger.jsonl`,
`cost-basis.json`, `sleeve-close.json`, `order-agent.json`, `order-plan.json`, `plan.json`, `day-calendar.json`,
`day-sessions.json`, `day-rehearsals.json`, `anthropic-usage-<month>.json`, the halt files, its journal (`logs/`), its daily
reports' JSON (`reports/`) and its `config.json` (only `llm.monthlySpendCapUsd` and `llm.maxCallsPerDay`). Alpaca supplies
prices, and the open orders whose client order id starts with `day-`. Nothing of swing's or the owner's appears, and swing's
endpoints show nothing of the day trader's. The conventions above hold (money `Usd`, `Pct`, ET dates, ISO times, `asOf`,
`stale`, `null` + `unknownReason`, redaction, read-only); the raw account's equity never appears here.

The server does not load the day agent's trading, planning or reporting code (`day-session.js`, `day-executor.js`,
`day-report.js`, ...): the few rules these endpoints need are restated in `server/day-state.js`. It makes no Alpaca call
besides positions, open orders, SPY's daily bars and latest trade, asset names and news headlines.

**Not started.** While the day agent has neither `ledger.jsonl` nor `cost-basis.json`, every endpoint answers 200 with
`unknownReason: "the day trader has not started: it has no ledger or cost basis yet"`, and asks Alpaca nothing. The
overview then has `started: false` and every block `null` (`series: []`); lists are `[]`.

**Unknown.** As for swing: an unreadable ledger or cost basis, or a disagreement between them, or fills of its orders that
the ledger does not have yet (until its next run), make the sleeve unknown; its figures are `null` with the reason. As in
the day report, the `unknownReason` of holdings, trades and symbol detail then says which fills are missing ("fills of KO
are missing ..."); a holding whose fills may be missing has `flags.lagging`, and figures that may lack a sale (today's
realized P&L, a day's trade summary from the day of the last sync on) are `null`.

<a id="fills-being-booked"></a>**Fills being booked** (both agents, `server/booking.js`). Every run syncs new fills into the ledger before it decides
anything. Fills its ledger does not have yet are being booked when each came after the start of the agent's last finished
run (an open order's last update, a sent order's sending, an order open at the last sync: that sync), none of them is one
the last sync already knew had filled beyond the ledger (final then, or with more filled than the ledger has: older than
that sync), and its runs come (one in the last two intervals of its window, 5 minutes for the day runner, 30 for swing's
monitor; outside a window, and in the first two intervals of one before its first run, by the last one that ended). The
agent's open orders must have been read (a resting buy that filled nothing is never booking); without them `booking` is
`null` and no gap is reported. Then `booking` is `{symbols, since (the earliest the fills can be from), expectedBy (a minute
after the start of the first run after the latest fill, or null; the app says "overdue since" once it has passed)}` on the
overview, holdings and (the day trader's) trades; the figures that need
them stay `null` with their reasons, but they stop no buys: `buys` judges the sleeve, the day P&L and the drawdown state
as of the last run (the books without them), and swing's `status.sleeveStopsBuys` is `false`. Otherwise it is a real gap:
`booking` is `null`, buys stop as for any unknown sleeve, and `/v1/status` has a `fills_not_booked` alert.

**Restated rules.** The few rules of the day agent's own code these endpoints restate (facts without a record and as later
plans and the last run tightened them, when a holding is sold from, calls a day, config caps, dust, session outcomes and
buy counts, the drawdown state) are compared with the originals on random inputs by `test/server-day-parity.test.js`, which
loads the originals in a child process only.

### `GET /v1/day/overview`

| Field | Meaning |
|---|---|
| `started` | `false` until the day agent has state (see above). |
| `sleeve` | `{state, reasons, message, startDate, startingCapitalUsd, equityUsd, cashUsd, investedUsd, openBuyUsd, unknownReason}`, as swing's overview `sleeve`, plus `startDate` (from its `cost-basis.json`). `openBuyUsd` counts its own open buys. |
| `today.changeUsd`, `today.changePct` | The sleeve's equity now − its last close before today (`state/sleeve-close.json`, the day report records it; at most 5 days old; on its first day, its starting capital). |
| `today.realizedUsd` | P&L of the FIFO lots it sold today. Adjustments are in no figure. `null` when the ledger cannot be read. |
| `sinceStart` | `{state: ok\|unknown\|pending, message, startDate, traderPct, spyPct, spyPriceApprox}`. Measured from the sleeve's start date and starting capital; SPY from its daily close (IEX) on that date to its latest trade. `spyPriceApprox` is `true` on the start date itself (its bar is not final). `pending` (all `null`) before the sleeve has a start. |
| `series[]` | `{date, traderPct, spyPct}` from the start date (0/0), as swing's: the day reports' `sleeveEquityUsd` and the recorded closes, and today's point once SPY has traded. |
| `positions` | `{count, dust, max, unknownReason}`. `count` is every holding, dust included (the day report's count of open positions leaves dust out); `dust` those worth less than Alpaca's smallest order ($1.05) at a price over 60% of their cost; `max` its `maxOpenPositions` (25). |
| `buys.allowed`, `buys.reasons[]` | Whether the gate (`risk-gate.js buyHaltReasonsFor`) would refuse every buy, by what the files can say, erring toward not allowed: a kill switch (`KILL_SWITCH` or `KILL_SWITCH_day`); today's daily-loss halt file, or a day P&L at or under −`dailyLossLimitUsd` before the run writes it; a day P&L that is unknown (no close on record, an unknown sleeve); the drawdown halt file ("drawdown halt active"), or a high-water mark (`equity-hwm.json`) that cannot be read or an unknown equity ("drawdown state unknown (...)" with which), or equity at or under it by `drawdownHaltPct` (`cycle.js readDrawdownState`); within `noNewBuysMinutesBeforeClose` of today's close; a calendar that does not cover today; an unknown sleeve; no account check of a real run in the last week; a position without a market value; unreadable limits. What only a run knows (its order counts, cooldowns, volume data, the account guard) is not judged here. |
| `buys.killSwitch`, `buys.halts[]` | As swing's `status.killSwitch` and `status.halts[]`, of the day agent's files. |
| `buys.dailyLoss` | `{usedUsd, limitUsd, halted, unknownReason}`: today's loss so far (max(0, −`today.changeUsd`)) of `dailyLossLimitUsd` ($75), and whether buying is halted for it (today's halt file, or the loss at the limit). |
| `buys.calendar` | `{known, fetchedOn}`: whether `state/day-calendar.json` (Alpaca's calendar as the day runner saved it) covers today. |
| `buys.disputedSymbols` | Its symbols that the last real run's account check found in dispute, sorted. `null`: no run of the last 7 days says. |
| `booking` | See [Fills being booked](#fills-being-booked); `null` when nothing is being booked. |
| `lastRun` | The latest `day_run_end` of the last 7 days: `{at, job (runner, planning session, ...), mode, ok, halted, error (the first of its errors), submitted}`, or `null`. |
| `nextSession` | `{id, at, unknownReason}`: the next planning session (its New York time, e.g. `"11:00"`, and the instant), by the calendar on record and the session rule (75 to 375 minutes before the close, none before 9:45). `id` and `at` are `null`, with the reason, when the calendar is not on record. |
| `claude` | `{month, todayUsd, monthUsd, capUsd, unreadable, callsToday, maxCallsPerDay, unknownReason}`; `unknownReason` says which file could not be read when a figure is `null`. `todayUsd`: its journal's `llm_decision` costs today plus today's rehearsals. `monthUsd`: its usage file (`null` and `unreadable: true` when that is corrupt: it treats that as the cap reached). `capUsd` and `maxCallsPerDay`: its config's, at most $30 and 5. `callsToday`: the calls its marks and rehearsals count (`null` when they cannot be read). |

### `GET /v1/day/holdings`

`{asOf, stale, sortedBy: "sellFrom", positions[], unknownReason, factsUnknownReason, nextRunAt, nextRunUnknownReason, booking}`
(`booking` as the overview's; while it is set, a symbol it bought that the ledger does not hold yet is listed with Alpaca's
price, every other figure and fact `null` and `flags.lagging`),
soonest deadline first. `nextRunAt` is when the day runner next runs: launchd starts it every 5 minutes, in the phase of its
last start today, and it acts on a trading day from 09:28 to 16:02 ET and at most 2 minutes past the close; `null`, with the
reason, before its first run of the day or without the calendar. Each row has
the fields of a swing holdings row without `plan` (`symbol`, `name`, `qty`, `avgCost`, `price`, `valueUsd`, `costUsd`,
`unrealizedUsd`, `unrealizedPct`, `dayChangeUsd`, `dayChangePct`), and:

- `horizon` (`same_day` or `two_day`), `stop`, `target`: the facts that hold now, as the executor has them: those recorded at
  its buys (`order-plan.json`), tightened by what the last run kept (`day-run.json`) and by the plan's holds and trims made
  after it was bought. `factsRecorded: false` when a buy has no readable record: then, as the day agent does, it is
  `same_day` (two days for an older one while the records cannot be read) with a stop 5% under its cost (or a higher one on
  record) and the recorded target, if any.
- `boughtAt`: its first fill. `sellFrom`: when it is to be sold from, 30 minutes before the close of its last day (a
  shortened horizon counts from when it was shortened). `sellFromAssumed: true` when the calendar does not say, so it is the
  earliest it could be.
- `entryId`: the plan entry of its first fill, or `null`.
- `range`: `{stop, target, price, position}` as swing's, or `null` without a target.
- `flags`: `belowStop` (price at or under the stop), `exitResting` (one of its own sell orders is open), `exitFailing` (the last
  real run could not send its exit), `exitBlocked` (an exit was refused today and nothing has happened since: no own sell of
  it was sent or filled after it, and none rests), `dust`, `due` (past `sellFrom`), `overdue` (30 minutes past it), `lagging`
  (fills of the symbol may be missing from the ledger).
- `exitFailingReason`, `exitFailingSince` (the first failure of the unbroken run of today's real runs that failed it) and
  `exitFailingCount` (how many runs; 0 when it is not failing).
- `exitBlockedAt`: when an exit was last refused today (after it was bought), current or not; `exitBlockedReason` only
  while it is.

While the books have a problem every symbol of its ledger or cost basis is listed with `null` figures. `factsUnknownReason`
says when `order-plan.json` cannot be read.

### `GET /v1/day/trades?date=YYYY-MM-DD`

`date` defaults to today (ET); anything but a real date is 400. `{asOf, date, lots[], summary, unknownReason, booking}`
(`booking` as the overview's):

- `lots[]`: the FIFO lots it closed that day, by the time of the sale: `{symbol, qty, buyPrice, sellPrice, boughtAt, soldAt,
  heldMinutes, pnlUsd, pnlPct, exitReason (overdue, deadline, stop, target, plan_exit, horizon_shortened, or null), kind}`.
  What an adjustment bought or sold is no lot here and in no figure.
- `summary`: `{lots, finished, wins, losses, even, winRatePct, realizedUsd}`. While fills are missing from the ledger
  (`unknownReason` names them), the figures of the day of the last sync and later are `null`. `finished` counts the holdings sold out that day
  (as the day report does); `wins`, `losses`, `even` and `winRatePct` are of those (`winRatePct` `null` when none). `realizedUsd`
  is the lots' P&L.

When the ledger cannot be read, `lots` is `[]` and the summary's figures are `null`.

### `GET /v1/day/sessions?date=YYYY-MM-DD`

`date` defaults to today. `{asOf, date, tradingDay, halfDay, close, sessions[], calls, maxCalls, rehearsals,
previousTradingDay, unknownReason, noSessionsReason}`:

- `noSessionsReason`: for a date before the day sleeve's start (`cost-basis.json` `startDate`), `sessions` is `[]` and this
  says so ("the day sleeve started on Nov 25; it had no sessions before"); otherwise `null`.

- `tradingDay`: `true`, `false` (the calendar on record has no session that day) or `null` (it does not cover the day, with
  `unknownReason`). `halfDay`: it closes before 16:00. `close`: the instant. `previousTradingDay`: the last one before `date`.
- `sessions[]`: the day's five planning sessions by the calendar (fewer on a half day), and any other its marks or journal
  name: `{id, at, state, reason, accepted, rejected, acceptedBuys, rejectedBuys, actions[], costUsd}`. What became of each is
  the day report's outcome (`day-report.js sessionFacts`): a mark begun without an outcome, then `day_session_failed`
  (it wins over a mark's outcome), then the mark's outcome, then `day_session_skipped`. On a day the marks are not of, the
  session's `day_session_end` stands in for the mark. One known difference from the day report: a mark of exactly
  `skipped` with no `day_session_skipped` (the kill switch appeared while Claude answered, so the call was made) is
  `skipped` with `reason` `kill_switch` and that call's `costUsd`; the day report calls it "not held". `state` is one of:
  - `done`: the plan was saved (or, while the marks cannot be read, Claude was asked: `reason` says so).
  - `failed`: `reason` says why; one that began and whose process ended without an answer is failed too.
  - `skipped`: `reason` is the day agent's (`no_time`, `monthly_cap`, `pacing`, `kill_switch`, ...).
  - `missed`: not begun within 20 minutes of its start. (The web app calls `missed` and `skipped` "not held", as the day
    report does, with the reason on the line below.)
  - `running`: begun, no answer yet (until the next session's start).
  - `next`: today's next to come (or due now); `planned`: later ones, and every session of a later day.

  Today's outcome comes from `state/day-sessions.json`, other days' from the journal (`day_session_end`,
  `day_session_failed`, `day_session_skipped`). `accepted`, `rejected` and `actions[]` (`{symbol, action}`) are the plan
  entries its call gave, by the call's `llm_decision`; `acceptedBuys` and `rejectedBuys` count the buys among them as the day
  report does; `costUsd` is that call's cost. A session in which Claude was not asked
  has 0; one that may have asked without a record (`running`, `failed`) has `null`.
- `calls`: the calls of the day as the day report counts them: today its marks and rehearsals; another day, or while the
  marks cannot be read, the `llm_decision` records that name a session. `maxCalls`: its config's
  (at most 5). `rehearsals`: `{calls, costUsd}` of today's rehearsals, which are no sessions; `null` for other days.
- `unknownReason`: today, when `day-sessions.json` or `day-rehearsals.json` cannot be read (either makes the marks
  unreadable, as the day agent reads them), names the file(s) and says the outcomes are from the journal.

### `GET /v1/day/symbols/:symbol`

The symbol must match `SYMBOL_RE`, else 400. `{asOf, stale, symbol, name, position, plan, orders[], lotsToday[], sources[],
nextRunAt, nextRunUnknownReason, unknownReason}`; for a symbol it neither holds, plans nor traded, `position` and `plan` are `null` and the lists `[]`.

- `position`: its holdings row (above), or `null`.
- `plan`: the symbol's entry in its plan, in the shape of swing's `symbols.plan`, plus `horizon` and `session` (the planning
  session that gave it, e.g. `"09:45"`, from the entry id). `thesis`, `confidence` and `sources[]` say why Claude bought it.
- `lotsToday[]`: the symbol's FIFO lots it closed today, as in `/v1/day/trades`.
- `nextRunAt`: as in holdings.
- `orders[]`: its own orders of the symbol from its journal (the last 31 days, never before its sleeve's start), oldest
  first: `{orderId, kind, side, qty, limitPrice, submittedAt, status, filledQty, filledAvgPrice, filledAt, error}`. `status`:
  `submitted`, `open` (Alpaca lists it open now), `filled`, `partially_filled`, `cancelled`, `refused` (Alpaca refused it:
  `error`; `orderId` `null`) or `unknown` (its answer was lost).

## `GET /v1/bars/:symbol?range=1D|1W|1M|3M|1Y`

`range` defaults to `1D`; any other value is 400. The symbol must match `SYMBOL_RE` (`MSFT`, `BRK.B`).

| Field | Meaning |
|---|---|
| `symbol`, `range` | As requested. |
| `timeframe` | `5Min` for 1D, `30Min` for 1W, `1Day` for 1M, 3M and 1Y. |
| `feed` | `sip` or `iex`: the feed the bars came from (see below). |
| `feedFallback` | `true` when SIP was refused (HTTP 403) and the bars are IEX instead. |
| `stale` | `true` when Alpaca failed and these are the last cached bars. |
| `bars[]` | `{t, o, h, l, c, v}`, oldest first. `t` is the bar's start time (ISO UTC). Malformed bars are dropped. |

Windows. The window ends at the latest time market data can exist: now on a weekday between 04:00 and 20:00 ET
(Alpaca's extended hours), otherwise the last weekday 20:00 ET. Exchange holidays are not modelled.

- **1D**: 5-minute bars of one session: the newest ET date that has bars in the last 6 calendar days. That's today
  once trading has started, otherwise the last session. Extended-hours bars are included.
- **1W**: 30-minute bars over the 7 calendar days before the window end.
- **1M, 3M, 1Y**: daily bars from ET midnight 31, 92 or 366 calendar days before the window end. A daily bar's `t` is
  ET midnight of its date. During the session the newest daily bar is today's partial bar.

Feed. SIP when the window ended more than 15 minutes ago (nights, weekends), IEX otherwise. If Alpaca answers 403 to a
SIP request, it's repeated once on IEX and `feedFallback` is `true`.

## `GET /v1/quotes?symbols=A,B`

`symbols` is a comma-separated list of 1 to 40 symbols, each matching `SYMBOL_RE`, with no spaces. Duplicates are
dropped; the order is kept. Anything else is 400. The data is Alpaca snapshots; the feed follows the same rule as bars.

| Field | Meaning |
|---|---|
| `feed`, `feedFallback`, `stale` | As for bars. |
| `quotes[]` | One per requested symbol, in request order. |
| `quotes[].price` | Latest trade price. |
| `quotes[].prevClose` | The previous session's close: the snapshot's previous daily bar. Before the open, when the latest trade is from a newer ET day than the daily bar, it's the daily bar's own close. |
| `quotes[].dayChangeUsd`, `quotes[].dayChangePct` | `price − prevClose`, and that as % of `prevClose`. |
| `quotes[].t` | Time of the latest trade (ISO UTC). |

A symbol Alpaca has no snapshot for gets `null` for every number and for `t`.

Cached 10 s per symbol set (in any order). The web app asks for one set, every holding of both agents (sorted), on each
screen that shows prices (6 swing and 25 day holdings and SPY fit one set; past 40 it asks in sorted chunks of 40, each a
request of its own, and merges them), and polls it every 15 s while a screen is visible and the market is open: at most one call in
10 s, 4 to 6 a minute of the 20.

## `GET /v1/sparklines?symbols=A,B&range=1D|1M`

Small close-price series for the holding rows. `symbols` as for quotes (1 to 40, `SYMBOL_RE`, duplicates dropped, order
kept; anything else is 400). `range` is `1D` (the default) or `1M`; anything else, an empty one included, is 400. Every
symbol comes from **one** multi-symbol Alpaca bars request, with the feed, fallback and stale rules of
[bars](#get-v1barssymbolrange1d1w1m3m1y). Alpaca pages a large answer by 10,000 bars; each page is a request of the
budget (as is the IEX retry). 1D asks for one day only, at most 193 bars a symbol, so 40 symbols are one page (7,720 bars); 1M is 22
or so a symbol. Cached per range and symbol set (in any order): 2 min for 1D, 1 h for 1M.

| Field | Meaning |
|---|---|
| `range`, `timeframe` | As requested; `5Min` for 1D, `1Day` for 1M. |
| `feed`, `feedFallback`, `stale` (`staleAsOf`) | As for bars. |
| `series[]` | One per requested symbol, in request order. |
| `series[].symbol` | The symbol. |
| `series[].points[]` | `{t, c}`: the bar's start (ISO UTC) and close, oldest first. `[]` when Alpaca has no bars of it. |
| `series[].date` | 1D only: the ET date of the bars (the window's last day), or `null` without bars. |

- **1D**: the 5-minute closes from 04:00 ET of the window's last day to its end (today once the window is open, else the
  last weekday; extended hours included): the session `/v1/bars 1D` shows once that day has bars. On a holiday there are
  none. There is no previous close here: the web app draws the quote's (`/v1/quotes` `prevClose`, the official one).
- **1M**: the daily closes of `/v1/bars 1M` (31 calendar days); no `date`.

## `POST /v1/devices`

Registers the phone for push notifications. Body (at most 1 KB, else 413):

```json
{"token": "<APNs device token, 64-200 hex characters>", "environment": "sandbox"}
```

`environment` is `sandbox` (Debug builds) or `production` (Release). A bad body, token or environment is 400.

The device is upserted into the APNs devices file that the `notify` CLI reads. Its path is `APNS_DEVICES_FILE` from the
notify config (`~/.config/notify/config`, or `$NOTIFY_CONFIG`), else `~/.config/notify/apns-devices.json`. Only that
one line of the notify config is read.

- File shape: `{"devices": [{"token", "environment", "addedAt", "lastOkAt"}]}`. Unknown fields are kept.
- The token is stored lower-case. A new token gets `addedAt` = now and `lastOkAt` = `null`. A known token keeps
  `addedAt`; if its environment changed, the environment is updated and `lastOkAt` reset to `null`. A repeat of the
  same registration writes nothing.
- Locking: an exclusive `flock` on `<devices file>.lock` (mode 600), the same lock notify takes with Python's
  `fcntl.flock`. The server holds it through `/usr/bin/lockf`, waiting up to 2 s; otherwise 503 `{"error": "busy"}`.
- Writes are atomic: a temp file in the same directory, fsync, chmod 600, rename.
- A devices file that isn't valid JSON with a `devices` list is never overwritten: the answer is 500.

Response: `{"ok": true}`. The token is never echoed.

## Browser sign-in

For the web app. The server speaks plain HTTP over WireGuard, so the cookie is not `Secure` (a browser would not send a
`Secure` cookie over HTTP); WireGuard encrypts the link and the server binds only to its address.

- `POST /v1/session` with `Content-Type: application/json` and `{"token": "<the app token>"}` (at most 1 KB, else 413; a
  body without a string `token` is 400). The right token: 204 and
  `Set-Cookie: trader_session=<value>; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`. A wrong one: 401, always
  400 ms after the request came in, whatever its length (both sides are hashed and compared in constant time). At most 10
  attempts an hour per address (429), on top of the 60 a minute of requests without the token or a valid cookie.
- A request that reads with a valid cookie that has less than 10 days left gets a new one with the response (the same
  `Set-Cookie` as at sign-in), so a phone in use stays signed in.
- `POST /v1/session/logout` with `Content-Type: application/json`: 204 and
  `Set-Cookie: trader_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`. No auth needed.
- Both refuse (403) an `Origin` header other than the server's own (`http://` plus any host the Host check allows) and a
  `Sec-Fetch-Site` other than `same-origin`; requests without either (not a browser) pass. With `SameSite=Strict` and the
  JSON content type this is defence in depth against cross-site requests.
- The cookie value is `v1.<expiry, epoch seconds>.<base64url HMAC-SHA256(key, "web-session|v1|" + expiry)>`, with
  key = HMAC-SHA256(token, `"trader-web-cookie-key"`). Nothing is stored: a restart keeps every cookie, a new token logs
  every browser out. Cookies last 30 days; a tampered, expired, malformed or other-version cookie is 401. When a request carries several
  `trader_session` cookies (an old one of another path), it is let in if any of the first 4 is valid. Neither the token
  nor the cookie is ever journaled or sent back: bodies and journaled errors drop keys naming a cookie and anything shaped
  like the cookie value.

## Static files

The web app, from `server/web/`, listed and read into memory once at startup. No auth: without a session, the app shows
its sign-in when `/v1/status` answers 401.

- `GET /` and `GET /index.html`: the shell (`index.html`), `text/html`, `no-store`.
- **References (for the web app's code).** In `index.html` and in every css, js and webmanifest file, write each reference
  to another file as `{{asset:<name>}}`, e.g. `import {fmt} from '{{asset:lib/format.js}}';` or
  `<link rel="stylesheet" href="{{asset:app.css}}">`. At startup the server replaces it with
  `/assets/<name>?v=<version>`, so every module, stylesheet and icon is fetched with its current version and cached for a
  day; nothing inline, so the CSP stays as it is. Never write a bare relative import (`./views/x.js`): it works but is
  fetched again on every load (`no-store`). A placeholder naming a file that is not served, or a cycle of placeholders
  (modules importing each other), stops the server from starting. Files with placeholders cannot be imported by Node
  directly, so keep `lib/*` free of imports (pure, unit-testable) or test them through `loadWebFiles`.
- `GET /assets/<name>`: only the files of the allowlist: regular files (no symlinks) directly in `server/web/` or in its
  `views/` and `lib/` folders (no deeper), with a plain name and one of the types html, css, js (`text/javascript`), svg,
  webmanifest (`application/manifest+json`) and png. The path is looked up as sent, never joined to a folder or decoded:
  anything else under `/assets` is 404.
- `ETag` is the sha256 of the file as served (placeholders filled in); `If-None-Match` with it gives 304. The version is
  its first 16 hex digits, so a file's version changes with every file it names.
  `?v=<the current version>` is cached `public, max-age=86400, immutable`; without it, or with another, `no-store`.
- Static requests have their own limit, 600 a minute per address; they do not count toward the API's 300 (or 60).

## Sources

Plan sources become `{id, type, label, title, url}`:

| Plan source | `type` | `label` | `url` |
|---|---|---|---|
| `{type: "url"}` | `web` | Host without `www.` | The URL itself (http and https only) |
| `edgar:<accession>` | `sec` | `SEC filing <accession>` | `https://www.sec.gov/Archives/edgar/data/<CIK>/<accession without dashes>/<accession>-index.htm`. The CIK comes from the EDGAR ticker cache `state/cache/company_tickers.json`. Without a cached CIK, the URL is the EDGAR company page for the ticker. |
| `edgar:facts:SYM@date` | `sec` | `SEC company facts (Nov 29)` | EDGAR company page (`browse-edgar?action=getcompany&CIK=…`) |
| `edgar:form4:SYM@date` | `sec` | `SEC insider trades, Form 4 (Nov 29)` | EDGAR company page with `&type=4` |
| `fred:SERIES@date` | `fred` | `FRED SERIES (Nov 27)` | `https://fred.stlouisfed.org/series/SERIES` |
| `news:<id>` | `news` | `News` | `null`. The source carries only a headline, in `title`. The headline is looked up in Alpaca news for the 8 days before the entry was created. `title` is `null` when the lookup finds nothing. |
| anything else | `other` | The id | `null` |
