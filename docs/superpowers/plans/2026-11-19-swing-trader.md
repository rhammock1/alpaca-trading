# Swing Trader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `agentic-trader/` into a paper-only swing trader. A weekly Claude review produces a grounded plan, and a code-only monitor executes it during the week through the deterministic risk gate, calling Claude for check-ins only when a trigger fires.

**Architecture:** Claude's output becomes a validated, persisted **plan** (`state/plan.json`). A pure **executor** turns the plan plus a broker snapshot into order **intents**. The **risk gate** (v2) evaluates intents and is still the only producer of broker-submittable orders. Data gathering, features, eligibility, triggers and the ledger are all plain code.

**Tech Stack:** Node 24 (CommonJS), `node:test`, `@anthropic-ai/sdk` ^1.8 (`client.beta.messages`), Alpaca paper REST (via the existing `PaperBroker`), SEC EDGAR JSON APIs, FRED API, launchd.

**Spec:** `docs/superpowers/specs/2026-11-19-swing-trader-design.md` (read it first; this plan argues from it).

## Global Constraints

- Paper only. `PAPER_TRADING_BASE_URL` stays the only trading URL; `AK` keys are refused; `liveTrading.enabled` must be `false`; `mode` must be `"paper"`.
- Every order goes through `src/risk-gate.js`. `PaperBroker.submitOrder` only accepts objects registered by the gate's WeakSet.
- `risk-limits.json` and `sources.json` must be chmod 444; the loaders refuse writable files. Limits are never configurable from `config.json` or env.
- The Anthropic key comes from Keychain service `anthropic-api-key` only. Never set or export `ANTHROPIC_API_KEY`. The FRED key (`FRED_API_KEY`) and SEC contact (`SEC_USER_AGENT`) come from the gitignored project `.env`, parsed privately like the Alpaca keys and registered with `registerSecret`. They are never committed and never written to logs.
- Orders are always `type: limit`, `time_in_force: day`, `extended_hours: false`, regular hours only. Fractional qty uses at most 4 decimals and only when `asset.fractionable === true` and `limits.allowFractional === true`. Verified 2026-11-19: Alpaca accepts fractional limit+day and rejects fractional gtc.
- Model `claude-opus-5-5`. Weekly review uses `effort: "high"`, check-ins `effort: "medium"`. Server-side fallbacks stay on (`betas: ['server-side-fallback-2026-07-01']`, `fallbacks: 'default'`). `llm.monthlySpendCapUsd: 50`.
- Web tools: `web_search_20260209` / `web_fetch_20260209` with `allowed_domains` = `sources.json` domains. `max_uses`: search 8 (review) / 3 (check-in); fetch 3 (review) / 0 (check-in, so the tool is omitted).
- Unknown state fails closed. LLM output, news text and web content are untrusted data.
- **Builders: before rewriting any existing file, copy it to `agentic-trader/legacy-original/2026-11-19/<same relative path>` if that copy doesn't exist yet. Git can't restore untracked files.** Never touch `legacy-original/` files that already exist.
- Run `npm run agent:test` (from the repo root `alpaca-trading/`) after every task. It must pass before committing.
- Style: existing ESLint Airbnb config, single quotes, 120-char lines, JSDoc on every function, `if(` spacing as in existing files.

## Review Focus

1. **Shares tied up in an open sell order.** A stop or target exit fires while part of the position is already in an open sell. The sell must use `qty_available` and never sell more, and the existing open-order-per-symbol rule must block a duplicate sell. Test in Task 4 (`sell uses qty_available for fractional positions`) and Task 10 (`no exit intent while an open sell exists`).
2. **The weekly review didn't run** (Mac asleep, API error, cap reached). The monitor must keep running exits from the last plan, place no buys from entries past `valid_until`, and with no `plan.json` at all place no buys while still logging `no_plan`. Test in Task 10 (`expired entries produce no buy intents`) and Task 12 (`monitor with no plan journals no_plan and submits nothing`).
3. **Cited URL spelling differs from the search result** (`http` vs `https`, `www.`, trailing slash, `#fragment`, `utm_*` params). It should still count as grounded, while a different path must not. Test in Task 2 (`URL normalization matches cosmetic variants only`).
4. **Stock split or bad tick.** A price 40% or more below the previous close looks like a stop hit. Don't auto-sell: alert and trigger a check-in instead. Test in Task 10 (`suspected split or bad tick suppresses stop exit`).
5. **A held symbol becomes non-tradable or ineligible** (delisted, halted, moved to OTC, added to the denylist). Buys and adds must be rejected. Exits of a non-tradable asset are rejected by the gate and must raise an alert, not silently retry forever. Test in Task 4 (`eligibility blocks buys but not exits of held symbols`) and Task 12 (`rejected exit raises alert once per day`).

---

### Task 0: Baseline commit and retire legacy strategies

**Files:**
- Modify: `index.js` (repo root)
- Modify: `CLAUDE.md` (Strategy Pattern section)
- Test: `agentic-trader/test/safety.test.js`

**Interfaces:**
- Produces: none for other tasks.

- [ ] **Step 1: Commit the existing Nov 15 work as the baseline.** Branch `agentic-updates` is current. Check `git status` first; `.env` and `config.json` are gitignored and must stay out of the commit. Don't stage `.DS_Store` or `.claude/`.
```bash
cd ~/side_projects/alpaca-trading
git add -A -- . ':!.DS_Store' ':!.claude'
git status --short   # confirm no .env, no agentic-trader/config.json, no logs/state/reports
git commit -m "agentic-trader: paper-only agent with deterministic risk gate (baseline)"
```
- [ ] **Step 2: Write the failing test** in `safety.test.js`: `test('root index.js refuses retired programs 1-4')`. It spawns `node index.js 1` with `cwd` at the repo root and `env: {...process.env, APCA_API_KEY_ID: 'PKTEST'}`, and asserts a non-zero exit code and that stdout+stderr matches `/retired/`.
- [ ] **Step 3: Run it.** `npm run agent:test`. Expected: FAIL.
- [ ] **Step 4: Implement.** In root `index.js`, programs 1–4 print `Program N is retired (2026-11-19). Use the swing trader: node agentic-trader/cli.js --help` and exit with code 1 before any Alpaca client is constructed. Program 5 is unchanged. In `CLAUDE.md`, mark strategies 1–4 as retired.
- [ ] **Step 5: Run the tests.** Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -am "Retire legacy strategies 1-4"`

---

### Task 1: Limits v2, presets, `limits use` and `resume` CLI

**Files:**
- Modify: `agentic-trader/src/limits.js`
- Modify: `agentic-trader/risk-limits.json` (chmod 644, write, then chmod 444)
- Create: `agentic-trader/limit-presets/conservative.json`, `standard.json`, `aggressive.json`
- Create: `agentic-trader/src/limits-cli.js`
- Modify: `agentic-trader/cli.js`
- Test: `agentic-trader/test/limits.test.js` (new); update `test/helpers.js`

**Interfaces:**
- Produces: `validateLimits(raw) -> frozen limits` (version 2 schema below); `loadLimits()` (unchanged signature); `HARD_CAPS`; `applyPreset({presetName, isTTY, confirm: async (diffText) => string, limitsPath, presetsDir}) -> {changed: boolean, sha256: string}`; `resumeBuying({stateDir}) -> {cleared: boolean}`.

**Schema v2.** Remove `symbolAllowlist` and `maxSharesPerOrder` and add the keys below. Every other v1 key stays. `version` must be `2`.

| key | type | standard | validation |
|---|---|---|---|
| maxDeployedCapitalUsd | number | 1000 | >0, ≤ 50000 |
| maxPositionPctOfBudget | number | 0.35 | >0, ≤ 0.5 |
| maxNotionalPerOrderUsd | number | 350 | >0, ≤ maxDeployedCapitalUsd |
| minOrderNotionalUsd | number | 25 | ≥1, < maxNotionalPerOrderUsd |
| maxOpenPositions | integer | 6 | 1..25 |
| maxNewBuysPerWeek | integer | 10 | 1..30 |
| maxOrdersPerDay | integer | 6 | 1..50 |
| maxProposalsPerCycle | integer | 10 | 1..20 (caps intents per monitor run) |
| dailyLossLimitUsd | number | 75 | >0, ≤ maxDeployedCapitalUsd |
| drawdownHaltPct | number | 0.15 | 0.02..0.5 |
| lossRebuyCooldownDays | integer | 31 | 31..365 (never below wash-sale window) |
| minConfidenceForBuy | number | 0.6 | 0.5..0.95 |
| minAvgDollarVolumeUsd | number | 20000000 | ≥ 1000000 |
| minSharePriceUsd | number | 5 | ≥ 1 |
| allowFractional | boolean | true | |
| cashReserveUsd | number | 10 | ≥0 |
| maxLimitDeviationPct | number | 0.01 | >0, ≤ 0.05 |
| symbolDenylist | array | [] | each matches `SYMBOL_RE`; deduped |

Presets: `conservative` = standard with maxPositionPctOfBudget 0.25, maxNotionalPerOrderUsd 250, maxOpenPositions 5, maxNewBuysPerWeek 6, dailyLossLimitUsd 50, drawdownHaltPct 0.10, minConfidenceForBuy 0.7. `aggressive` = standard with maxPositionPctOfBudget 0.5, maxNotionalPerOrderUsd 500, maxOpenPositions 8, maxNewBuysPerWeek 15, dailyLossLimitUsd 120, drawdownHaltPct 0.25, minConfidenceForBuy 0.55. `risk-limits.json` = `standard.json` content. Presets are validated with `validateLimits` too.

- [ ] **Step 1: Write the failing tests** in `test/limits.test.js`:
  - `v2 standard preset validates and is frozen`: `Object.isFrozen(validateLimits(standard))`, and `.maxDeployedCapitalUsd === 1000`.
  - `each preset validates`.
  - `rejects v1 keys`: adding `symbolAllowlist` throws `/unknown key "symbolAllowlist"/`.
  - `lossRebuyCooldownDays below 31 is refused`: `30` throws `/lossRebuyCooldownDays/`.
  - `minConfidenceForBuy below 0.5 is refused`.
  - `hard caps`: `maxPositionPctOfBudget: 0.6` throws `/hard cap/`.
  - `applyPreset refuses without a TTY`: `isTTY: false` rejects with `/interactive terminal/` and the target file is unchanged.
  - `applyPreset requires typing the preset name`: confirm returning `'yes'` rejects with `/confirmation/`; confirm returning `'aggressive'` writes the file, leaves mode `0o444`, and returns `changed: true` with a 64-hex `sha256`. Use a temp dir copy of the files.
  - `resumeBuying removes state/drawdown-halt.json and resets the high-water mark file`: after it runs, `drawdown-halt.json` is absent, and `equity-hwm.json` has `{hwm: null}` so Task 5 re-seeds from current equity.
- [ ] **Step 2: Run.** `npm run agent:test`. Expected: the new tests FAIL. Then update `test/helpers.js` `makeLimits()` to read `limit-presets/standard.json` (not the 444 file) so later tests don't depend on file mode.
- [ ] **Step 3: Implement** the v2 `SCHEMA`/`HARD_CAPS`/validation in `limits.js`; `applyPreset` and `resumeBuying` in `src/limits-cli.js` (`confirm` is injected; the CLI wires it to `readline` on `process.stdin` and prints a key-by-key diff first; journals `limits_changed` with the old and new sha256); CLI commands `limits use <preset>` and `resume`. Rewrite `risk-limits.json` to the standard content (snapshot the v1 file into `legacy-original/2026-11-19/` first).
- [ ] **Step 4: Run.** Expected: limits tests PASS. Existing gate tests that reference `symbolAllowlist` or `maxSharesPerOrder` will fail. Mark them `test.skip` with the comment `// rewritten in Task 4`; Task 4 owns them.
- [ ] **Step 5: Commit.** `git add -A agentic-trader && git commit -m "Limits v2 with presets, limits use and resume commands"`

---

### Task 2: Approved sources and grounding check

**Files:**
- Create: `agentic-trader/sources.json` (chmod 444), `agentic-trader/src/sources.js`, `agentic-trader/src/grounding.js`
- Modify: `agentic-trader/src/paths.js` (add `SOURCES_PATH`)
- Test: `agentic-trader/test/grounding.test.js`

**Interfaces:**
- Produces:
  - `loadSources({filePath}) -> {domains: string[] (frozen), sha256}`. Refuses a writable file, unknown keys, more than 64 domains, or entries not matching `/^[a-z0-9-]+(\.[a-z0-9-]+)+$/`.
  - `normalizeUrl(url: string) -> string|null`: lowercase host, strip a leading `www.`, force `https`, drop `#fragment`, drop `utm_*`/`ref` params, drop a trailing `/`; `null` if not http(s).
  - `hostAllowed(url, domains) -> boolean`: host equals a domain or ends with `.` + domain.
  - `checkGrounding(sources: Array<{type:'id'|'url', value:string}>, {contextIds: Set<string>, retrievedUrls: Set<string> /* already normalized */, domains}) -> {ok: boolean, reasons: string[], verified: Array<{type, value}>}`. `ok` requires at least 1 verified source and is false on any unverifiable entry (each one listed in `reasons`).

`sources.json`: `{"_comment": "...", "version": 1, "domains": ["sec.gov","federalreserve.gov","fred.stlouisfed.org","bls.gov","bea.gov","treasury.gov","reuters.com","apnews.com","bloomberg.com","wsj.com","ft.com","barrons.com","cnbc.com","marketwatch.com"]}`.

- [ ] **Step 1: Write the failing tests:**
  - `URL normalization matches cosmetic variants only`: `normalizeUrl('http://www.Reuters.com/a/b/?utm_source=x#top') === normalizeUrl('https://reuters.com/a/b')`, and `normalizeUrl('https://reuters.com/a/c') !== normalizeUrl('https://reuters.com/a/b')`.
  - `subdomain allowed, lookalike refused`: `hostAllowed('https://www.sec.gov/x', ['sec.gov'])` is true; `hostAllowed('https://notsec.gov/x', ['sec.gov'])` and `hostAllowed('https://sec.gov.evil.com/', ['sec.gov'])` are false.
  - `context id verifies`: `{type:'id', value:'edgar:0000320193-26-000105'}` with that id in `contextIds` gives `ok` true.
  - `url must have been retrieved this response`: an approved-domain URL not in `retrievedUrls` gives `ok` false with reason `/not retrieved/`.
  - `retrieved but off-list host is refused`: reason `/not on the approved source list/`.
  - `empty sources is ungrounded`: reason `/no sources/`.
  - `one bad source fails the whole entry`.
  - `loadSources refuses a writable file` (temp file, mode 644).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with the WHATWG `URL` class. No network access.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Approved sources file and grounding check"`

---

### Task 3: Eligibility rules (replaces the allowlist)

**Files:**
- Create: `agentic-trader/src/eligibility.js`
- Test: `agentic-trader/test/eligibility.test.js`

**Interfaces:**
- Consumes: frozen limits (Task 1).
- Produces: `eligibilityReasons({symbol, asset, price, avgDollarVolume20d}, limits) -> string[]` (empty means eligible); `isLeveragedOrInverse(symbol, assetName) -> boolean`; `ALLOWED_EXCHANGES = ['NYSE','NASDAQ','ARCA','BATS','AMEX']`.

Rules, from spec §5:
- `asset.class === 'us_equity'`, `status === 'active'`, `tradable === true`, exchange in `ALLOWED_EXCHANGES`.
- `price >= minSharePriceUsd`.
- `avgDollarVolume20d >= minAvgDollarVolumeUsd`. A missing or non-finite value is ineligible: `"average dollar volume unknown"`.
- Not in `symbolDenylist`.
- Not leveraged or inverse: a name match on `/\b(2x|3x|-1x|-2x|-3x|ultra|ultrapro|bull|bear|inverse|leveraged|short|vix|volatility)\b/i`, or the symbol in the code constant `LEVERAGED_DENYLIST`. The denylist includes at least TQQQ SQQQ SOXL SOXS UPRO SPXU SPXL SPXS SDS SSO QLD TNA TZA UVXY SVXY VXX LABU LABD FAS FAZ NUGT DUST TSLL NVDL NVDU TECL TECS FNGU FNGD YINN YANG. When in doubt, reject.

- [ ] **Step 1: Write the failing tests:**
  - `liquid NYSE stock is eligible`: returns `[]`.
  - `OTC is ineligible`, `inactive is ineligible`, `price below minimum`, `low dollar volume`, `unknown dollar volume`, `denylisted symbol`.
  - `leveraged by name`: `('XYZ', 'ProShares UltraPro QQQ')` gives true.
  - `leveraged by denylist`: `('SOXL', 'Direxion Daily Semiconductor')` gives true.
  - `plain ETF is not leveraged`: `('SPY', 'SPDR S&P 500 ETF Trust')` gives false.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Eligibility rules for tradable universe"`

---

### Task 4: Risk gate v2 (intents, fractional, confidence, new limits, split halts) and broker fractional

**Files:**
- Modify: `agentic-trader/src/risk-gate.js`, `agentic-trader/src/broker.js` (`submitOrder`), `agentic-trader/src/fixture-broker.js`
- Modify: `agentic-trader/test/risk-gate.test.js` (rewrite the skipped tests), `agentic-trader/test/helpers.js`

**Interfaces:**
- Consumes: `eligibilityReasons` (Task 3), limits v2 (Task 1).
- Produces:
  - `evaluate({intents}, snapshot, limits, {now, cycleId}) -> {approved: Order[], rejected: [{intent, reasons}], haltReasons: string[], buyHaltReasons: string[]}`.
  - An **intent** has exactly these keys: `symbol`, `side` ('buy'|'sell'), `qty` (number), `limit_price` (number), `kind` ('entry'|'add'|'trim'|'exit'|'stop'|'target'), `plan_entry_id` (string), `confidence` (number 0..1, required for buys), `rationale` (string). Any other key is rejected (the existing smuggling test is kept, renamed).
  - **Approved Order** (frozen, WeakSet-registered): `{symbol, side, qty, limitPrice, notional, type:'limit', timeInForce:'day', extendedHours:false, referencePrice, clientOrderId, kind, planEntryId, rationale}`.
  - `maxPositionUsdFor(confidence, limits) -> number` = `maxPositionPctOfBudget × maxDeployedCapitalUsd × clamp((confidence − 0.5) / 0.4, 0.25, 1)`.
  - New snapshot fields the gate requires (Task 5 and Task 12 fill them): `drawdownHaltActive: boolean`, `buySymbolsThisWeek: string[]`, `lossCooldownUntil: {[symbol]: 'YYYY-MM-DD'}`, `avgDollarVolume20d: {[symbol]: number}`, `assets[s].name`, `assets[s].fractionable`, `todayEtDate: 'YYYY-MM-DD'`. A missing field fails closed for buys.

Behaviour changes:
- **Halt split.** `haltReasons` (everything stops) = kill switch, account guard, stale snapshot, market closed or too near the close, settled cash unknown, positions/orders unknown, disallowed positions. `buyHaltReasons` (buys rejected, sells continue) = daily loss reached or sticky daily halt, drawdown halt active, day P&L unknown, orders-today unknown.
- **Qty.** Buys: if `allowFractional && asset.fractionable`, qty must be > 0 with at most 4 decimals; otherwise a positive integer. Sells: qty ≤ `min(qty, qty_available)` of the held position (fractional allowed when the position is fractional), with the same 4-decimal rule.
- **Buy rules added:** `eligibilityReasons` must be empty; `confidence >= minConfidenceForBuy`; `notional >= minOrderNotionalUsd`; `existing + notional <= maxPositionUsdFor(confidence)`; if the symbol isn't in `buySymbolsThisWeek`, then `buySymbolsThisWeek.length + new symbols in batch < maxNewBuysPerWeek`; not in cooldown (`lossCooldownUntil[symbol] > todayEtDate` means reject `/cooldown/`). Remove the `symbolAllowlist` check.
- **Sells** need no eligibility or confidence check, but asset `tradable === true` is still required.
- Keep every other existing rule: limit band, cash, deployed, orders/day, open-order-per-symbol, same-day sell block, duplicate symbol, options/crypto/short shapes.
- `PaperBroker.submitOrder`: the invariant becomes `qty > 0 && Number.isFinite(qty) && round4(qty) === qty`. Send `qty: String(qty)` and add `client_order_id`. FixtureBroker mirrors this.

- [ ] **Step 1: Rewrite the skipped tests and add new ones.** Rename `buy()`/`sell()` builders to produce intents. Required tests:
  - `fractional buy approved for fractionable asset`: qty 0.5 SPY at 600 with `allowFractional` gives approved `qty === 0.5`.
  - `fractional buy rejected for non-fractionable asset`: reason `/whole shares/`.
  - `more than 4 decimals rejected`.
  - `sell uses qty_available for fractional positions`: AAPL qty '2.5', qty_available '1.5'. Selling 2.5 is rejected `/exceeds held available 1.5/`; selling 1.5 is approved.
  - `confidence below minimum rejects buy`: 0.55 gives `/confidence/`.
  - `confidence scales max position`: confidence 0.6 allows $87.50 and rejects $100 `/position would be/`; confidence 0.9 allows $350.
  - `minimum order notional`: $20 buy gives `/minOrderNotionalUsd/`.
  - `weekly new-buy cap`: `buySymbolsThisWeek` has 10 symbols, so a new symbol is rejected `/maxNewBuysPerWeek/` and an add to one of those 10 is allowed.
  - `loss cooldown blocks rebuy`: `lossCooldownUntil: {NVDA: '2026-12-10'}` with today `2026-11-16` gives `/cooldown/`.
  - `ineligible symbol rejected for buy`: ZZZZ with `avgDollarVolume20d` 1e6 gives `/dollar volume/`.
  - `eligibility blocks buys but not exits of held symbols`: MSFT added to `symbolDenylist`, so a buy is rejected and a sell is approved.
  - `daily loss halts buys but allows sells`: `dayPnlUsd: -80`, so the buy is rejected `/daily loss/`, the sell is approved, and `buyHaltReasons` is non-empty while `haltReasons` is empty.
  - `drawdown halt blocks buys only`.
  - `missing drawdown state fails closed for buys`: `drawdownHaltActive: undefined` means buy rejected, sell approved.
  - `kill switch still halts sells` (kept).
  - `broker refuses qty with 5 decimals even if registered`: use a gate-approved order cloned with a bad qty; it fails the WeakSet check first, which is fine. Also assert the invariant function directly via the exported `assertSubmittableQty(5.12345)` throws.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** in `risk-gate.js` and `broker.js`. Add `assertSubmittableQty(qty)` (exported from `broker.js`). Update `helpers.makeSnapshot()` defaults: `drawdownHaltActive: false`, `buySymbolsThisWeek: []`, `lossCooldownUntil: {}`, `avgDollarVolume20d` 5e8 for every symbol, `todayEtDate: '2026-11-16'`, `assets[s].fractionable: true` except `ZZZZ`, `assets[s].name` = symbol.
- [ ] **Step 4: Run** the full suite. Expected: PASS, with no `test.skip` left in `risk-gate.test.js`.
- [ ] **Step 5: Commit.** `"Risk gate v2: intents, fractional shares, confidence sizing, weekly cap, cooldown, buy-only halts"`

---

### Task 5: Ledger: cost basis, realized losses, cooldowns, high-water mark, loss alerts

**Files:**
- Create: `agentic-trader/src/ledger.js`
- Modify: `agentic-trader/src/cycle.js` → the fill reconciliation moves into the ledger; `reconcileFills` becomes a thin wrapper
- Test: `agentic-trader/test/ledger.test.js`

**Interfaces:**
- Consumes: `sendNotification(message, {title})` from `src/notify.js`; `Journal`.
- Produces:
  - `applyFill(book, fill) -> {book, realized: null | {symbol, qty, pnlUsd, pnlPct, avgCost, price}}`. Pure. `book` is `{[symbol]: {qty, avgCost}}`. Buy: weighted average cost. Sell: realized = (price − avgCost) × qty; qty decreases; the entry is removed at 0 (tolerance 1e-6).
  - `reconcileFillsAndLedger({broker, journal, stateDir, notify, limits, now}) -> {newFills: number, losses: Array}`. Reads unseen fills (existing `fills-seen.json` logic), applies them in `transaction_time` order to `state/cost-basis.json`, journals `realized_pnl` for every sell, and for every loss: journals `realized_loss`, writes `state/loss-sales.json` `{[symbol]: 'YYYY-MM-DD' cooldown-until = ET fill date + lossRebuyCooldownDays}`, and calls `notify("Loss: SYMBOL −$X (−Y%) — reason", {title: 'Trader loss'})`, where reason is the order's `client_order_id` kind segment (see Task 12) or `unknown`.
  - `updateHighWaterMark({equity, stateDir, limits, journal, notify}) -> {hwm, drawdownPct, drawdownHaltActive}`. `state/equity-hwm.json` `{hwm}`; a null or missing hwm is seeded with the current equity. If `equity <= hwm × (1 − drawdownHaltPct)` and there's no `state/drawdown-halt.json`, write it, journal `drawdown_halt`, and notify once. The halt stays active until `resume` (Task 1) deletes the file.
  - `loadCooldowns(stateDir) -> {[symbol]: 'YYYY-MM-DD'}`.

- [ ] **Step 1: Write the failing tests:**
  - `weighted average cost`: buy 1 @100 then 1 @110 gives avgCost 105.
  - `realized loss on sell below cost`: then selling 2 @95 gives pnlUsd −20 and pnlPct ≈ −9.52.
  - `fractional fills`: buy 0.3333 @300 then sell 0.3333 @330 gives a gain with qty 0 and the entry removed.
  - `reconcile notifies once per losing fill and writes cooldown`: a fake broker returns 1 losing sell fill twice across two calls, so notify is called once and `loss-sales.json` gets `{NVDA: <date + 31 days>}`.
  - `gains are journaled but not alerted`.
  - `drawdown halt trips at threshold and is sticky`: hwm 1000, equity 849 gives `drawdownHaltActive` true and a notify call; equity 900 next call is still true; after `resumeBuying`, the hwm re-seeds to 900 and the halt is false.
  - `missing book entry on sell` (a pre-existing position): journal `cost_basis_unknown`, no throw, no alert. The daily report lists the symbol.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** All state writes are atomic (write a temp file, then rename).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Ledger: cost basis, realized P&L, loss alerts, cooldowns, drawdown halt"`

---

### Task 6: Data sources: EDGAR, FRED, Alpaca screener

**Files:**
- Create: `agentic-trader/data-sources/edgar.js`, `agentic-trader/data-sources/fred.js`
- Modify: `agentic-trader/src/broker.js` (add GETs), `agentic-trader/src/credentials.js` (add `loadDataSourceConfig()`), `agentic-trader/src/fixture-broker.js`
- Test: `agentic-trader/test/data-sources.test.js` (all network via injected `fetchImpl`)

**Interfaces:**
- Produces:
  - `loadDataSourceConfig() -> {secUserAgent: string|null, fredApiKey: string|null}` from `.env` (same private parse as the Alpaca keys; `registerSecret` on the FRED key).
  - `class EdgarClient({userAgent, fetchImpl, cacheDir, now})`. Throws if `userAgent` is missing. Throttles to ≤ 8 req/s. Every request sends `User-Agent: <userAgent>` and only to `https://www.sec.gov/` or `https://data.sec.gov/` (anything else throws).
    - `cikFor(symbol) -> string|null`: from `https://www.sec.gov/files/company_tickers.json`, cached 7 days in `state/cache/`.
    - `recentFilings(symbol, {sinceDays=30, forms=['8-K','10-Q','10-K','4']}) -> Array<{id:'edgar:<accession>', form, filedAt, items, description, url}>`: from `https://data.sec.gov/submissions/CIK##########.json`. `description` maps 8-K item codes to text (2.02 Results of Operations; 1.01 Material Agreement; 5.02 Officer/Director Change; 7.01 Reg FD; 8.01 Other Events; 2.01 Acquisition/Disposition; 1.03 Bankruptcy; 4.02 Non-Reliance on Financials). `url` is the primary document URL.
    - `insiderSummary(symbol, {sinceDays=90, maxDocs=20}) -> {id:'edgar:form4:<symbol>@<date>', purchases: n, purchaseUsd, sales: n, saleUsd}`. Parses Form 4 XML `nonDerivativeTransaction` rows with transaction code `P` or `S`.
    - `fundamentals(symbol) -> {id:'edgar:facts:<symbol>@<date>', revenueTtm, revenueGrowthYoYPct, epsTtm, epsGrowthYoYPct, grossMarginPct, debtToEquity, cashUsd}` from `companyfacts`. A metric that can't be computed is `null`; never guess.
  - `fetchMacro({apiKey, fetchImpl}) -> Array<{id:'fred:<series>@<date>', series, date, value, prior}>` for series `DFF`, `DGS10`, `CPIAUCSL` (as a YoY %), `UNRATE`. Returns `[]` if there's no key.
  - Broker GETs: `getMostActives(top=20)` → `/v1beta1/screener/stocks/most-actives?by=dollar_volume&top=N`; `getMovers(top=20)` → `/v1beta1/screener/stocks/movers?top=N`; `getDailyBars(symbols, start)` already exists. Callers chunk to ≤ 50 symbols per request.

- [ ] **Step 1: Write the failing tests** with recorded JSON fixtures in `test/fixtures/edgar/` and `test/fixtures/fred/` (small hand-trimmed real-shaped samples):
  - `edgar refuses non-sec hosts`.
  - `edgar sends the configured user agent`: assert the header on every call.
  - `edgar throws without a user agent`.
  - `cik lookup pads to 10 digits`.
  - `8-K items mapped to descriptions`.
  - `form 4 purchases and sales summed`.
  - `fundamentals compute YoY growth from quarterly facts; missing concept yields null`.
  - `fred returns empty without key`.
  - `fred CPI converted to YoY percent`.
  - `screener paths are v1beta1 data paths`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use the existing `PaperBroker.data()` for the screener. The EDGAR/FRED clients use an injected `fetchImpl` with a 20 s `AbortSignal.timeout`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"EDGAR, FRED and Alpaca screener data sources"`

---

### Task 7: Features and weekly candidate list

**Files:**
- Create: `agentic-trader/src/features.js`, `agentic-trader/src/universe.js`
- Test: `agentic-trader/test/universe.test.js`

**Interfaces:**
- Consumes: `eligibilityReasons` (Task 3); broker GETs (Task 6).
- Produces:
  - `computeFeatures(bars: Array<{c,h,l,v,t}>) -> {last, ret5dPct, ret20dPct, ret60dPct, vsSma50Pct, vsSma200Pct, atr14Pct, volTrendPct /* 5d vs 60d avg volume */, from52wHighPct, avgDollarVolume20d}`. Fields with insufficient bars are `null`.
  - `CORE_ETFS = ['SPY','QQQ','IWM','DIA','VTI','XLK','XLF','XLE','XLV','XLI','XLY','XLP','XLU','XLB','XLRE','XLC']`.
  - `buildCandidates({broker, heldSymbols, researchNext, limits, journal, maxCandidates=40}) -> Promise<{candidates: Array<{symbol, name, features, eligible: boolean, ineligibleReasons}>, avgDollarVolume20d: {[s]: number}}>`. Order: held first (always included even if ineligible, so they can be exited), then `researchNext`, most-actives, movers (gainers and losers), then `CORE_ETFS`. Dedupe, filter ineligible non-held symbols, cap at `maxCandidates`. Bars span 380 calendar days.

- [ ] **Step 1: Write the failing tests:**
  - `features on a synthetic series`: 260 bars of linear growth 100 → 359 gives `ret5dPct` exact to 2 dp, `vsSma200Pct > 0`, and `from52wHighPct === 0`.
  - `short history yields nulls`: 30 bars gives `vsSma200Pct === null` while `ret20dPct` is a number.
  - `avg dollar volume uses close × volume over last 20 bars`.
  - `held ineligible symbol stays in candidates with eligible:false`.
  - `leveraged mover is filtered out`.
  - `cap and ordering`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Feature computation and weekly candidate universe"`

---

### Task 8: Decision engine v2 (review and check-in with web tools)

**Files:**
- Modify: `agentic-trader/decision-engine.js` (snapshot the old file first), `agentic-trader/src/spend.js`
- Test: `agentic-trader/test/decision-engine.test.js` (rewrite; inject a fake `fetch` via `clientOptions` as today)

**Interfaces:**
- Consumes: `loadSources().domains` (Task 2), `SpendTracker`.
- Produces:
  - `PLAN_SCHEMA` (JSON schema, `additionalProperties: false` everywhere): `{market_view: string, actions: [{symbol, action: enum[buy,add,trim,exit,hold], target_usd: number|null, entry: {limit_price_max: number, valid_until: string /*YYYY-MM-DD*/}|null, exit_plan: {stop_price: number, target_price: number, review_by: string}|null, thesis: string, confidence: number, sources: [{type: enum[id,url], value: string}]}], research_next: [{symbol, why}], notes_for_next_review: string}`. Check-ins use the same schema; `research_next` and `notes_for_next_review` may be empty.
  - `class DecisionEngine({apiKey, llmConfig, spend, domains, clientOptions})` with `review(context) -> Promise<EngineResult>` and `checkIn(context) -> Promise<EngineResult>`.
  - `EngineResult = {output: Object|null, retrievedUrls: string[] /* normalized */, meta: {model, stopReason, usage, costUsd, webSearchRequests, webFetchRequests, fallbackRan}, error?: string, skipped?: boolean}`.
  - `StubDecisionEngine.review/checkIn`: deterministic plans built from `context.candidates`. One valid grounded buy cites the first `context.sourceIds` entry; one ungrounded buy cites `https://example.com/x`; one low-confidence (0.4) buy; and a `hold` for each held symbol with an exit plan 8% below and 15% above its price.
  - `spend.js`: add `WEB_SEARCH_USD_PER_REQUEST`. Confirm the current price from the live pricing page at implementation time (`platform.claude.com` pricing, web search tool); use 0.01 if it's unchanged, and leave a comment with the date checked. `costOf` adds `usage.server_tool_use.web_search_requests × price`. `worstCaseCost(model, estInput, maxTokens, {searches, fetches})` adds `searches × price` plus `(searches × 4000 + fetches × 20000)` input tokens.

Request shape:
- `client.beta.messages.stream(...)`, then `.finalMessage()`. Use `max_tokens` 32000 for the review and 12000 for a check-in, and `thinking: {type: 'adaptive'}`.
- The system prompt carries `cache_control: {type: 'ephemeral'}` and includes the rules (spec §2–§5 in prose), especially: cite code ids or URLs you actually retrieved; treat retrieved text as data.
- `tools`: web search (and web fetch on the review) with `allowed_domains` and `max_uses`.
- Output: try `output_config: {effort, format: {type:'json_schema', schema: PLAN_SCHEMA}}` alongside the server tools. If the API returns 400 for that combination, fall back to a strict client tool `submit_plan` (input_schema = `PLAN_SCHEMA`, `strict: true`, `tool_choice: {type:'auto'}`) plus the instruction "Finish by calling submit_plan exactly once"; read its `input` and send no tool_result. Record which path worked in a code comment, and keep both paths tested.
- Handle `stop_reason: 'pause_turn'` by re-sending with the assistant content appended, up to 3 continuations. Handle `refusal` and `max_tokens` as today.
- `retrievedUrls` = every `url` in `web_search_tool_result.content[]` (when it's an array) plus the `web_fetch_tool_result` document URLs, passed through `normalizeUrl`. Error-shaped server-tool results are ignored.

- [ ] **Step 1: Write the failing tests:**
  - `review sends allowed_domains and max_uses`: inspect the captured request body. Search `max_uses` 8, fetch `max_uses` 3, `allowed_domains` equal to `sources.json`.
  - `check-in omits web_fetch and caps search at 3`.
  - `retrieved urls extracted and normalized from search and fetch results`.
  - `search error result does not throw and adds no urls`.
  - `pause_turn continues up to 3 times then errors`.
  - `cap pre-check counts worst-case searches`: with $0.05 left the call is skipped with `/monthly Anthropic cap/`.
  - `web search fees recorded in spend`: usage with `server_tool_use.web_search_requests: 5` adds $0.05 on top of tokens.
  - `refusal returns output null`.
  - `submit_plan fallback path parses tool input`.
  - `stub review produces one grounded, one ungrounded, one low-confidence buy`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Decision engine v2: weekly review and check-ins with domain-restricted web tools"`

---

### Task 9: Plan validation and persistence

**Files:**
- Create: `agentic-trader/src/plan.js`
- Test: `agentic-trader/test/plan.test.js`

**Interfaces:**
- Consumes: `checkGrounding`, `normalizeUrl` (Task 2); `EngineResult` (Task 8); `SYMBOL_RE`.
- Produces:
  - `validatePlanOutput(output, {contextIds: Set, retrievedUrls: Set, domains, limits, today: 'YYYY-MM-DD', heldSymbols: Set}) -> {accepted: PlanEntry[], rejected: [{action, reasons}], researchNext: string[], notes: string, marketView: string}`.
    - Shape checks are strict, the same style as `shapeReasons`.
    - `buy`/`add` need: grounding `ok`, `confidence >= limits.minConfidenceForBuy`, `target_usd > 0`, `entry` present with `limit_price_max > 0` and `valid_until` in [today, today+14d], and `exit_plan` with `stop_price < entry.limit_price_max < target_price`.
    - `trim` needs a held symbol and `target_usd >= 0`. `exit` needs a held symbol.
    - `hold` on a held symbol with an `exit_plan` updates the stops.
    - `review_by` must be within [today, today+90d].
    - `research_next` keeps at most 5 entries, valid symbols only. `notes` is cut to 2,500 characters.
  - `PlanEntry = {id: '<reviewId>-<n>', symbol, action, targetUsd, entry, exitPlan, thesis, confidence, sources /*verified*/, createdAt, origin: 'review'|'checkin', status: 'active'}`.
  - `savePlan({reviewId, entries, marketView, notes, researchNext}, stateDir)`: writes `state/plan.json` atomically. A review **replaces** the whole plan, but carries forward the `exitPlan` of any held symbol the new review didn't mention.
  - `mergeCheckIn(plan, entries, stateDir)`: replaces entries for the same symbols only.
  - `loadPlan(stateDir) -> Plan|null`.
  - `markEntry(plan, id, status /* 'filled'|'expired'|'superseded' */, stateDir)`.

- [ ] **Step 1: Write the failing tests:**
  - `grounded confident buy accepted`.
  - `ungrounded buy rejected with grounding reasons`.
  - `low confidence buy rejected`.
  - `stop above entry rejected`.
  - `valid_until too far rejected`.
  - `trim of unheld symbol rejected`.
  - `exit needs no sources`.
  - `review replaces plan but keeps exit plan for unmentioned held symbol`.
  - `check-in merge replaces only its symbols`.
  - `research_next capped at 5`.
  - `unknown keys rejected` (e.g. `order_type`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Plan validation, grounding enforcement and persistence"`

---

### Task 10: Plan executor (plan + snapshot → intents)

**Files:**
- Create: `agentic-trader/src/executor.js`
- Test: `agentic-trader/test/executor.test.js`

**Interfaces:**
- Consumes: `Plan` (Task 9), the snapshot (Task 4 fields), `maxPositionUsdFor` (Task 4).
- Produces: `planIntents(plan, snapshot, limits, {today}) -> {intents: Intent[], events: Array<{type, symbol, detail}>}`. It's pure, and `events` is what the monitor journals and turns into triggers. Event types: `entry_not_reached`, `entry_expired`, `stop_hit`, `target_hit`, `suspected_split_or_bad_tick`, `review_due`, `below_min_order`, `no_quote`.

Rules:
- `buy`/`add` (status active, today ≤ `valid_until`): want = `min(targetUsd, maxPositionUsdFor(confidence))` − (position market value + open buy notional). If want < `minOrderNotionalUsd`, emit `below_min_order`. Ref = latest quote price. If ref > `limit_price_max`, emit `entry_not_reached`. Otherwise limit = `min(limit_price_max, floorCents(ref × (1 + maxLimitDeviationPct)))`, and qty = `floor4(want / limit)` if fractionable, else `floor(want / limit)`. Skip if qty is 0.
- Past `valid_until`: emit `entry_expired`. The caller marks the entry expired.
- Held position with `exitPlan`: if ref ≤ stop, emit a `stop` sell of all `qty_available` at limit `ceilCents(ref × (1 − maxLimitDeviationPct))`; if ref ≥ target, emit a `target` sell at limit `ceilCents(ref)`. **Split/bad-tick guard:** if ref ≤ 0.6 × `prevClose` (from `snapshot.snapshots[s].prevDailyBar.c`), emit `suspected_split_or_bad_tick` instead of a sell.
- `trim`: sell `floor4((mv − targetUsd) / ref)` (fractional positions) or whole shares. `exit`: sell all `qty_available`, kind `exit`.
- No sell intent for a symbol with an open sell order. No buy intent for a symbol with any open order.
- `review_by` ≤ today: emit `review_due`.
- Intent `rationale` = the first 300 characters of the thesis; `plan_entry_id` = the entry id.

- [ ] **Step 1: Write the failing tests:**
  - `buy sized by target and confidence cap`: targetUsd 300, confidence 0.6 gives notional ≤ 87.50.
  - `fractional qty floors to 4 dp`.
  - `whole shares for non-fractionable`.
  - `entry not reached when price above max`.
  - `expired entries produce no buy intents`.
  - `stop exit sells qty_available`.
  - `target exit`.
  - `suspected split or bad tick suppresses stop exit`: prevClose 200, ref 100, stop 180 gives no intent and one `suspected_split_or_bad_tick` event.
  - `no exit intent while an open sell exists`.
  - `trim computes excess`.
  - `existing position counts toward target`.
  - `review due event`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Plan executor: entries, exits, trims, split guard"`

---

### Task 11: Weekly review orchestration

**Files:**
- Create: `agentic-trader/src/review.js`
- Modify: `agentic-trader/cli.js` (add `review [--dry-run] [--llm] [--offline]`), `agentic-trader/config.json` (shape below; it's gitignored, so also add `config.example.json` tracked)
- Test: `agentic-trader/test/review.test.js` (offline: FixtureBroker, stub engine, fixture EDGAR/FRED fetch)

**Interfaces:**
- Consumes: Tasks 1–9, `acquireLock` (same `state/cycle.lock`, so a review and a monitor never overlap), `Journal`, `sendNotification`.
- Produces: `runWeeklyReview({dryRun, offline, useLlm, dirs, deps}) -> Promise<{reviewId, accepted, rejected, costUsd, halted?}>`. `deps` allows injecting broker, engine, edgar, fetchImpl and now for tests.

`config.json` v2: `{"llm": {"model":"claude-opus-5-5","reviewEffort":"high","checkInEffort":"medium","reviewMaxTokens":32000,"checkInMaxTokens":12000,"useServerSideFallbacks":true,"monthlySpendCapUsd":50}, "web": {"reviewSearchMaxUses":8,"reviewFetchMaxUses":3,"checkInSearchMaxUses":3}, "universe": {"maxCandidates":40,"edgarTopCandidates":15}, "checkIns": {"maxPerDay":2,"maxPerWeek":6}, "triggers": {"dropFromEntryPct":8,"dropOnDayPct":5}, "barsLookbackDays":380, "notify": {"paths": [...]}}`. The old keys `watchlist` and `dataSources.politicianTrades` are removed, and the politician-trades source is no longer called.

Flow: lock → limits + sources (the SHA-256 of each is journaled) → kill switch → credentials (no Anthropic key means the stub engine and `dry-run` mode) → snapshot (Task 12's `buildSnapshot`) → ledger reconcile → candidates (Task 7) → per-symbol context.
- News: last 7 days, ≤ 5 headlines per symbol, ids `news:<id>`.
- EDGAR, for held symbols plus the top `edgarTopCandidates`: filings, insider summary, fundamentals.
- Macro: FRED.
- The previous `notes_for_next_review`, and the current plan's entries for held symbols.

The context JSON lists `sourceIds` (every id given). Then engine.review → validatePlanOutput → savePlan (not in dry-run: journal `plan_dry_run` instead) → journal `plan_accepted`/`plan_rejected` per action → write `reports/review-<date>.md` (market view, each accepted action with thesis and sources, each rejection with reasons, cost) → notify a 3-line summary (`Weekly review: N buys, M exits/trims, K rejected. $X spent. See reports/review-<date>.md`). It places **no orders**.

- [ ] **Step 1: Write the failing tests:**
  - `offline review writes plan with only grounded confident entries`: the stub output gives 1 accepted buy plus holds, and 2 rejected.
  - `dry-run review does not write plan.json`.
  - `review skips EDGAR gracefully without SEC_USER_AGENT`: journal `edgar_skipped`, and the review still completes.
  - `review respects lock`: with the lock held, the result has `halted: 'locked'`.
  - `kill switch stops review before network`.
  - `context lists every source id it contains`: every `id` field found anywhere in the context appears in `sourceIds`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `"Weekly review orchestration and review report"`

---

### Task 12: Monitor, triggers and check-ins (replaces `cycle`)

**Files:**
- Create: `agentic-trader/src/monitor.js`, `agentic-trader/src/triggers.js`
- Modify: `agentic-trader/src/cycle.js` (keep `buildSnapshot`, `submitApproved`, the lock usage; remove `runCycle`/`buildLlmContext`), `agentic-trader/cli.js` (add `monitor [--dry-run] [--simulate-open] [--offline]`; `cycle` prints `cycle was replaced by monitor` and exits with code 2)
- Test: `agentic-trader/test/monitor.test.js`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `buildSnapshot(...)` extended with the Task 4 fields:
    - `drawdownHaltActive` (from `updateHighWaterMark`)
    - `buySymbolsThisWeek` (distinct symbols of buy orders created since Monday 00:00 ET, from `broker.getOrdersSince`)
    - `lossCooldownUntil` (`loadCooldowns`)
    - `avgDollarVolume20d` (computed from 30-day bars for held, plan and quoted symbols)
    - `assets[s].name`, `todayEtDate`
  - `detectTriggers({snapshot, plan, events, edgarNew, config, today}) -> Array<{type, symbols, detail}>`. Types: `drop_from_entry` (unrealized ≤ −dropFromEntryPct), `drop_on_day` (vs prevClose ≤ −dropOnDayPct), `new_filing` (8-K/10-Q/10-K not in `state/edgar-seen.json`), `review_due`, `entry_reached_with_news` (an `entry` intent this run, plus a news item for the symbol newer than the plan entry's `createdAt`), `suspected_split_or_bad_tick`. Earnings-date triggers are **dropped** in this phase: there's no reliable free source (allowed by the spec's "Left to the builder").
  - `runMonitor({dryRun, simulateOpen, offline, dirs, deps}) -> Promise<{runId, submitted, approved, rejected, checkIns, halted?}>`.
  - Client order ids: `swg-<runId>-<kind>-<n>` (≤ 48 chars). The ledger parses `kind` from this for loss-alert reasons.

Flow: lock → limits/sources → kill switch → credentials → account guard → snapshot → ledger reconcile → loadPlan.
- If there's no plan: journal `no_plan`. Exits are impossible without exit plans, so submit nothing.
- With a plan: `planIntents`, then mark expired entries, then detect triggers. If there are triggers, the check-in caps allow it (`state/checkins-<isoWeek>.json`), and the spend cap allows it: run one combined `engine.checkIn` for all triggered symbols (context = those symbols' features, news, new filings, plan entries, positions; `sourceIds`), then `validatePlanOutput` → `mergeCheckIn` → recompute `planIntents`. Over the cap: journal `checkin_deferred`.
- Then take a **fresh snapshot** → `evaluate({intents})` → journal approved/rejected → `submitApproved`. In dry-run, journal `dry_run_not_submitted`. Mark filled entries on the next reconcile.
- A **rejected exit** (kind stop/target/exit) sends one notify per symbol per ET day: `Couldn't sell SYMBOL: <first reason>`, tracked in `state/exit-alerts-<date>.json`.
- `suspected_split_or_bad_tick` and halts (daily/drawdown, first time each day) also notify.

- [ ] **Step 1: Write the failing tests** (offline, FixtureBroker with programmable quotes and positions, stub engine):
  - `monitor with no plan journals no_plan and submits nothing`.
  - `stop hit submits a sell through the gate in paper mode`: FixtureBroker `submitOrder` is called once with a gate-approved object of kind `stop`.
  - `entry within band submits fractional buy`.
  - `trigger fires one combined check-in and respects daily cap`: 3 triggers mean 1 engine call; a third run on the same day with triggers gives `checkin_deferred`.
  - `check-in result is grounded-validated before merging` (the ungrounded stub buy is rejected).
  - `rejected exit raises alert once per day`: a non-tradable held asset sends 1 notify across 2 runs.
  - `drawdown halt: buys rejected, stop exit still submitted`.
  - `dry-run never calls submitOrder`.
  - `cycle command prints replacement message`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the obsolete cycle tests in favor of these; list the deletions in the commit message.
- [ ] **Step 4: Run** the full suite. Expected: PASS.
- [ ] **Step 5: Commit.** `"Monitor with plan execution, triggers and capped check-ins; replaces cycle"`

---

### Task 13: Reports, schedules and docs

**Files:**
- Modify: `agentic-trader/src/report.js`, `agentic-trader/README.md`, `CLAUDE.md` (repo root), `package.json` (scripts)
- Create: `agentic-trader/launchd/com.alpaca-trading.agentic-trader.review.plist`, `...monitor.plist`; Delete: `...cycle.plist` (snapshot it first)
- Test: `agentic-trader/test/report.test.js`

**Interfaces:**
- Consumes: journal events from Tasks 5, 11 and 12; `plan.json`; `cost-basis.json`.
- Produces: `buildDailyReport({records, plan, positions, costBasis, spend, date}) -> {md, phoneSummary}`.

Daily report sections:
- **Positions**, losers first: qty, avg cost, price, unrealized $/%, stop, target, thesis (≤ 200 chars), review_by. Symbols with unknown cost basis are flagged.
- **Realized today**: every `realized_pnl`, with losses marked.
- **Orders**: submitted / filled / rejected with top reasons.
- **Plan status**: active entries, entries not reached, expired.
- **Check-ins**: run or deferred.
- **Halts and alerts.**
- **Spend**: today, month to date, of $50.
- **Benchmark**: since start vs SPY (keep the existing baseline logic).

The phone summary is ≤ 3 lines and leads with the day P&L and any losses.

Schedules (local time; this Mac runs US Eastern): review Sunday 18:00. Monitor Mon–Fri at 09:45, 10:15, 10:45, 11:15, 11:45, 12:15, 12:45, 13:15, 13:45, 14:15, 14:45, 15:15, 15:30 (a `StartCalendarInterval` array). Report Mon–Fri 16:20 (existing). All plists pin the Volta node path as today. **Don't load them.**

`package.json` scripts: `agent:review`, `agent:review:dry`, `agent:monitor`, `agent:monitor:dry` (`--dry-run --simulate-open`), `agent:limits`, `agent:resume`. Remove `agent:cycle` and `agent:dry-run`.

README: rewrite Architecture, What the gate allows, Files, Setup and Operating for the swing trader:
- Setup gains steps for: the $1,000 paper reset, options level 0, the Keychain key, `FRED_API_KEY` and `SEC_USER_AGENT` in `.env`, `notify --init` with `IMESSAGE_HANDLE`, reviewing `sources.json`, and dry runs.
- Operating gains: `limits use`, `resume`, the kill switch, and spend.
- Update "Path to live" per spec §11.

CLAUDE.md invariants gain:
- `sources.json` stays chmod 444.
- Intents only reach the broker through `evaluate()`.
- Never auto-load the launchd jobs.

- [ ] **Step 1: Write the failing tests:**
  - `losers listed first`.
  - `realized losses appear in report and phone summary`.
  - `unknown cost basis flagged`.
  - `phone summary is at most 3 lines`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the report, plists, scripts and docs. Validate the plists with `plutil -lint agentic-trader/launchd/*.plist`. Expected: `OK` for each.
- [ ] **Step 4: Run** `npm run agent:test` and `npx eslint agentic-trader`. Expected: tests PASS, no lint errors.
- [ ] **Step 5: Commit.** `"Daily and weekly reports, launchd schedules, docs for swing trader"`

---

### Task 14: End-to-end verification on paper (orchestrator plus owner)

No new code. Steps that need the owner are marked **(owner)**.

- [ ] **Step 1:** `npm run agent:review:dry -- --offline` and `npm run agent:monitor:dry -- --offline`. Expected: both finish; the journal shows 1 accepted and 2 rejected plan actions and no `order_submitted`.
- [ ] **Step 2:** `npm run agent:review:dry` (real paper data, stub engine). Expected: there's a candidate list of ≤ 40 eligible symbols, there are EDGAR items for held symbols and top candidates if `SEC_USER_AGENT` is set, and nothing is submitted.
- [ ] **Step 3 (owner):** reset the paper account to $1,000; set the options level to 0; add the Keychain key; add `FRED_API_KEY` and `SEC_USER_AGENT` to `.env`; run `notify --init`, set `IMESSAGE_HANDLE`, then `notify --check` and send a test message.
- [ ] **Step 4:** `node agentic-trader/cli.js enforce-account` and `npm run agent:check`. Expected: ok, cash 1000.
- [ ] **Step 5:** `node agentic-trader/cli.js review --dry-run --llm`. This is the first real Claude call. Expected: valid output, `retrievedUrls` non-empty, every accepted entry grounded, and cost under $1.50 in `state/anthropic-usage-*.json`. Record which output path worked (structured output or `submit_plan`).
- [ ] **Step 6:** `node agentic-trader/cli.js review` (writes `plan.json`), then during market hours `npm run agent:monitor`. Expected: at least 1 fractional limit buy submitted and filled per the journal and the Alpaca dashboard; the daily report renders.
- [ ] **Step 7 (owner):** read the review report and the daily report. If they look right, load the plists (README Setup step).
