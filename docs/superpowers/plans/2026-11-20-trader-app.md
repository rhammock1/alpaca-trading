# Swing Trader iOS App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a read-only SwiftUI iPhone app (six mockup screens) backed by a read-only Node server on the Mac, which is reachable only over WireGuard. Push alerts go out through a new APNs channel in `notify`. A hazelnut-style release script ships the app to TestFlight.

**Architecture:** `agentic-trader/server/` is a `node:http` server.
- It binds only to the Mac's WireGuard IP and requires a bearer token.
- It reads trader state with the existing modules and fetches Alpaca market data through a new GET-only client.
- `server/API.md` and recorded `server/fixtures/*.json` are the contract between server and app; the iOS tests decode those fixtures.

`ios/SwingTrader/` is a SwiftUI app (xcodegen, Swift Charts). `~/side_projects/notify` gains an `apns` channel built on `curl --http2` and `openssl`.

**Tech Stack:**
- Server: Node 24 `node:http` and `node:test`.
- App: Swift 6 / SwiftUI / Swift Charts, iOS 26.0 (matching hazelnut), xcodegen, XCTest.
- notify: Python 3 stdlib plus `/usr/bin/curl` and `/usr/bin/openssl`.

**Spec:** `docs/superpowers/specs/2026-11-20-trader-app-design.md`. Also read `docs/superpowers/specs/2026-11-20-sleeve-design.md`: all money shown is sleeve money. The approved look is `docs/design/trader-app-mockup.html`.

## Global Constraints

- **Read-only.** Nothing in the server or app places orders, changes limits, edits plan or ledger state, or takes `state/cycle.lock`. The server's module graph must never include `src/broker.js`. It writes exactly one file: the APNs devices file.
- **No secrets outside the Mac.** Alpaca, Anthropic, FRED and SEC values, and the APNs `.p8`, never appear in responses, the app bundle, fixtures, logs or commits.
  - The server token lives in Keychain service `trader-app-token` on the Mac and in the iOS Keychain on the phone.
  - The APNs key lives in Keychain service `apns-auth-key`.
- **Network.** The server binds to `server.bindAddress` (owner-set WireGuard IP) and `server.port` (default 8787) from gitignored `config.json`.
  - It refuses `0.0.0.0` and `::`.
  - If the address isn't up yet, it logs and retries every 30 s.
  - Plain HTTP is used; WireGuard encrypts the traffic. iOS ATS uses `NSAllowsLocalNetworking: true` and no other ATS keys, the same approach hazelnut uses for LAN IPs.
- **Sleeve money only.** Account value, day change, since-start return vs SPY, cash and drawdown come from the sleeve: `computeSleeve` / `snapshot.sleeve`, `state/baseline.json`, and the sleeve day P&L rule (the account's dollar day change). The raw account equity appears only as the Settings "Paper account" line.
- **iOS app identity.**
  - Bundle ID `com.smokeybear.swingtrader`; team `2BXP3VP48P`; display name "Swing Trader".
  - Dark appearance only, portrait only.
  - `aps-environment` is development for Debug and production for Release.
  - `ITSAppUsesNonExemptEncryption = NO`. This is truthful: the app has no custom cryptography, only OS networking.
- **Colors (from the mockup).**
  - Trader/price series `#3987e5`, SPY `#d95926`.
  - Allocation slots `#3987e5, #d95926, #199e70, #c98500, #d55181`, plus cash `#4a4a46`.
  - Good `#0ca30c`, critical `#d03b3b`, warning `#fab219`.
  - Surfaces `#0d0d0d` (page) and `#1a1a19` (card).
  - Text never uses a series color; a status color always comes with an icon or label.
- **Push routing.**
  - `NOTIFY_CHANNELS=apns imessage ntfy` in fallback mode. APNs succeeds if at least one device returns 2xx.
  - Each device record carries its own environment.
  - `--priority high|normal` maps to apns-priority 10 or 5. `--thread <id>` maps to `thread-id`.
- **Builders** snapshot an existing file before rewriting it:
  - trader files → `agentic-trader/legacy-original/2026-11-20/<path>`
  - notify files → `~/side_projects/notify/backup-2026-11-20/<file>`, because notify is not a git repo
- **Commands that must pass.**
  - `npm run agent:test` after every trader or server task.
  - `python3 -m unittest discover -s ~/side_projects/notify/tests` after every notify task.
  - `xcodegen generate && xcodebuild test -scheme SwingTrader -destination 'platform=iOS Simulator,name=iPhone 18 Pro'` from `ios/SwingTrader` after every iOS task.
- **Style.**
  - JS: Airbnb, 120-char lines, JSDoc.
  - Swift: Swift 6 strict concurrency, no force-unwraps outside tests.
  - Python: stdlib only.
- **Commits.** Each message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. The trader repo is on branch `agentic-updates`. Don't run `launchctl` and don't load plists.

## Review Focus

1. **Mac asleep, or the phone off the VPN.** The app shows the last data with an "can't reach the trader" banner, never a blank screen or an error alert loop. Test in Task 6 (`offline state keeps last data and shows banner`).
2. **Token rotation, or a fresh install while off the VPN.** Registration retries on each foreground and doesn't spam. Push falls back to iMessage when no device is registered. Tests in Task 8 (`device post retries until success, once per launch`) and Task 1 (`no devices counts as channel failure`).
3. **Expired or 410 device tokens.** They're pruned; pushes don't keep failing. Test in Task 1 (`410 prunes the device`).
4. **Unknown sleeve, or no baseline yet (first trading day).** Overview shows "Sleeve unknown (reason)" or "Starts after the first daily report", never $418k or NaN. Tests in Task 4 (`overview with unknown sleeve`, `overview before baseline`) and Task 6 (UI state tests on those fixtures).
5. **A secret planted in journal text or config.** It never appears in any server response or push. Tests in Task 3 (`responses are redacted`) and Task 1 (`push body passes through as given; secrets are the caller's job`, plus a trader-side test in Task 2 that `src/notify.js` redacts before calling).

---

### Task 1: `notify` APNs channel and `--priority` / `--thread` flags

**Files:**
- Modify: `~/side_projects/notify/notify` (back it up to `~/side_projects/notify/backup-2026-11-20/notify`), `~/side_projects/notify/README.md`
- Create: `~/side_projects/notify/tests/test_apns.py`, `~/side_projects/notify/tests/fakebin/{curl,openssl}` (fake executables for tests)

**Interfaces:**
- Produces (CLI): `notify [--title T] [--priority high|normal] [--thread ID] "message"`. Existing callers are unaffected.
- Produces (config keys): `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, `APNS_DEVICES_FILE` (default `~/.config/notify/apns-devices.json`). The `.p8` comes from `security find-generic-password -s apns-auth-key -w`.
- Produces (devices file, consumed by the Task 5 server): `{"devices": [{"token": "<hex>", "environment": "sandbox"|"production", "addedAt": "<iso>", "lastOkAt": "<iso>"|null}]}`, mode 600, written atomically.
- Produces (functions, testable): `der_to_raw_sig(der: bytes) -> bytes` (64 bytes); `make_jwt(key_id, team_id, p8_pem, now) -> str`, which caches for 50 min in the process; `send_apns(cfg, title, message, priority, thread, timeout) -> (ok: bool, detail: str)`.
  - The host is `api.push.apple.com` for production and `api.sandbox.push.apple.com` for sandbox.
  - POST `/3/device/<token>` via `/usr/bin/curl --http2 -sS -w '%{http_code}'` with headers `authorization: bearer <jwt>`, `apns-topic: <bundle>`, `apns-push-type: alert`, and `apns-priority: 10|5`.
  - Body: `{"aps":{"alert":{"title":T,"body":M},"sound":"default","thread-id":<thread or title>}}`.
  - A 410, or a 400 with `BadDeviceToken`, removes that device.

- [ ] **Step 1: Write the failing tests** in `tests/test_apns.py`:
  - `test_der_to_raw_sig_known_vector`: a fixed DER (r and s with leading 0x00 padding) gives the expected 64 bytes.
  - `test_jwt_header_and_claims`: header `{"alg":"ES256","kid":KEY}`; claims `{"iss":TEAM,"iat":now}`. Use the fake openssl from PATH.
  - `test_request_line_and_headers`: the fake curl records its argv; assert the host per environment, the path, the four headers and `--http2`.
  - `test_priority_and_thread_flags`: `--priority high` gives `apns-priority: 10`; `--thread loss` gives `thread-id` "loss"; with no thread, `thread-id` is the title.
  - `test_410_prunes_the_device`.
  - `test_no_devices_counts_as_channel_failure`: fallback then reaches the next channel.
  - `test_any_device_2xx_is_success`.
  - `test_check_reports_apns_readiness`: missing key, missing IDs, and no devices each produce a distinct line.
  - `test_push_body_passes_through_as_given`.
- [ ] **Step 2: Run** `python3 -m unittest discover -s ~/side_projects/notify/tests`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pin `/usr/bin/curl` and `/usr/bin/openssl`. Tests override them with an env var, e.g. `NOTIFY_BIN_DIR`, that only the tests set. Add `--setup` text covering the Apple steps: App ID with Push, APNs key, and the Keychain command.
- [ ] **Step 4: Run** the tests, then `~/side_projects/notify/notify --check`. Expected: PASS, and `--check` prints an APNs line (not ready) without crashing.
- [ ] **Step 5:** There's no git repo here, so instead record a summary of the changed lines and the test output in the report.

### Task 2: Trader passes priority and thread to `notify`

**Files:**
- Modify: `agentic-trader/src/notify.js`, plus its call sites (grep for `sendNotification(` and `notify(`)
- Test: `agentic-trader/test/notify.test.js`

**Interfaces:**
- Produces: `sendNotification(message, {title, paths, priority = 'normal', thread})`.
  - It passes `--priority` and `--thread`, and redacts the full message before any length limit, as today.
  - Kinds map to threads: `loss`, `halt`, `checkin`, `review`, `ops`, `report`.
  - `priority: 'high'` applies to losses, halts (daily, drawdown, hwm_unreadable), failed sells, no-protection alerts and stop-suppressed alerts.
- Consumes: the Task 1 CLI flags. If the notify binary is an old version without the flags, it exits non-zero on an unknown flag. Detect that once per process, retry without the flags, and journal `notify_flags_unsupported`.

- [ ] **Step 1: Failing tests:**
  - `loss alert passes --priority high --thread loss` (fake notify CLI in a temp dir records argv)
  - `review summary passes --thread review, normal priority`
  - `old notify without flags falls back once`
  - `message is redacted before flags/clip`
- [ ] **Step 2: Run** `npm run agent:test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `"Trader alerts carry priority and thread for push"`.

### Task 3: Server skeleton: bind, auth, limits, GET-only Alpaca client, launchd plist

**Files:**
- Create: `agentic-trader/server/index.js` (entry), `server/app.js` (router and middleware), `server/config.js`, `server/alpaca-read.js`, `server/redact.js` (wraps the journal `redact`)
- Create: `agentic-trader/launchd/com.alpaca-trading.agentic-trader.app-server.plist`
- Modify: `agentic-trader/config.example.json` (adds `server: {bindAddress: "10.0.0.X", port: 8787}`), `agentic-trader/cli.js` (`serve` command), `package.json` (`agent:serve`)
- Test: `agentic-trader/test/server-core.test.js`

**Interfaces:**
- Produces:
  - `createApp({stateDir, logDir, reportsDir, limits, config, alpaca, token, now, devicesFile}) -> http.RequestListener`. Everything is injected for tests.
  - `startServer({bindAddress, port, ...deps}) -> Promise<{close()}>`. It refuses `0.0.0.0` and `::`; for an address not on any interface it retries every 30 s with a journal line.
    - Loopback (`127.0.0.1`) is accepted only with the CLI flag `serve --allow-loopback-for-test`. That flag is for local checks; it's never in config and never in the plist.
  - Middleware order:
    1. `/v1/health` → `{ok:true}`, no auth
    2. Methods other than GET return 405, except `POST /v1/devices`
    3. `Authorization: Bearer` compared with `crypto.timingSafeEqual`; wrong or missing returns 401 `{error:"unauthorized"}`
    4. Per-IP 60 req/min returns 429
    5. Routes
    6. Every JSON body passes through `redact()`
    7. Errors return 500 `{error:"internal"}` with the detail only in the journal
  - `createAlpacaRead({keyId, secretKey, fetchImpl}) -> {getAccount, getPositions, getOpenOrders, getPortfolioHistory(params), getActivities(params), getBars(symbols, {timeframe, start, end, feed}), getLatestTrades(symbols), getSnapshots(symbols)}`.
    - GET-only, fixed to the paper trading base URL and the data URL.
    - Keys come via `loadAlpacaPaperCredentials()`; AK keys are refused.
    - No method other than GET exists.
  - Token: from Keychain `trader-app-token` via `security find-generic-password -s trader-app-token -w`. If it's missing, the server refuses to start with a clear message.

- [ ] **Step 1: Failing tests:**
  - `health needs no token`
  - `missing or wrong token is 401`
  - `right token reaches route`
  - `non-GET is 405 except POST /v1/devices`
  - `rate limit 429 after 60/min`
  - `refuses 0.0.0.0 and ::`
  - `loopback only with --allow-loopback-for-test`
  - `unowned address retries instead of exiting` (fake interface lister)
  - `server module graph never loads broker.js`: load `server/index.js` in a child process with `--require` a hook that throws if `src/broker.js` is resolved, or check `require.cache` after loading
  - `alpaca-read exposes GET only and refuses AK keys`
  - `500 hides detail`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The plist mirrors the existing ones: Volta node, WorkingDirectory, KeepAlive, a 60 s ThrottleInterval, log paths. Validate it with `plutil -lint`.
- [ ] **Step 4: Run** `npm run agent:test` and `plutil -lint agentic-trader/launchd/*.plist`. Expected: PASS and OK.
- [ ] **Step 5: Commit** `"App server skeleton: WireGuard bind, token auth, GET-only Alpaca client"`.

### Task 4: Server state endpoints and the API contract

**Files:**
- Create: `agentic-trader/server/routes/{overview,holdings,symbols,plan,activity}.js`, `server/activity-text.js` (journal event → plain English), `server/API.md`, `server/fixtures/{overview,overview-unknown,overview-no-baseline,holdings,symbol-MSFT,plan,activity}.json`
- Test: `agentic-trader/test/server-state.test.js`

**Interfaces:**
- Consumes: `loadPlan`, `readJournal`, `loadSleeve`/`computeSleeve`, `state/baseline.json`, `SpendTracker` (read only), `loadLimits`, the alpaca-read client.
- Produces: the endpoints in spec §1 (all except bars, quotes and devices) with JSON shapes documented in `server/API.md`. Every field the mockup shows must be present.
  - **Overview:** sleeve value, day change $/%, since-start % for the trader and SPY with daily series, status (mode, last monitor run, halts, kill switch), invested, sleeve cash, spend and cap, buys this week and cap, allocation, `paperAccountEquity`.
  - **Holdings:** losers first; stop/target/review/thesis/confidence/sources per symbol; pending entries.
  - **Symbol detail:** plan entry, position, fills from the journal for chart markers, and source links. `edgar:` ids map to SEC URLs, `fred:` to FRED URLs, and `news:` ids carry a headline only.
  - **Activity:** `{items:[{id, time, kind: order|alert|checkin|rejected|info, title, body}]}`, newest first, `days` ≤ 30, `kind` filter.
  - **Plan:** market view, accepted actions, rejected actions with reasons, research_next, review id/date/cost.
  - The trader series comes from `getPortfolioHistory` (daily, from the baseline date), converted to sleeve %. The sleeve equity series is `startingCapital + (account equity_t − account equity_baseline)`, because only the trader trades the account.
  - `server/fixtures/*.json` are recorded from these handlers over fixture state. They're the iOS decoding contract.

- [ ] **Step 1: Failing tests:**
  - one per endpoint over fixture state, checking every mockup field
  - `overview with unknown sleeve`
  - `overview before baseline`
  - `holdings sorted losers first`
  - `activity maps each journal event type` (table-driven over every event name the trader emits; grep the producers)
  - `responses are redacted` (a secret planted in journal text and config)
  - `fixtures match handler output` (regenerate and diff)
  - `server never writes trader state` (mtime/hash of the state dir unchanged after hitting every route)
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Cache state reads keyed by file mtime.
- [ ] **Step 4: Run** `npm run agent:test`. Expected: PASS.
- [ ] **Step 5: Commit** `"App server: state endpoints, API contract and fixtures"`.

### Task 5: Server market data and device registration

**Files:**
- Create: `agentic-trader/server/routes/{bars,quotes,devices}.js`, `server/cache.js`, fixtures `server/fixtures/{bars-MSFT-1M,bars-MSFT-1D,quotes}.json`; extend `server/API.md`
- Test: `agentic-trader/test/server-market.test.js`

**Interfaces:**
- Produces:
  - `GET /v1/bars/:symbol?range=1D|1W|1M|3M|1Y` → `{symbol, range, timeframe, feed, stale, bars:[{t,o,h,l,c,v}]}`.
    - 1D: 5Min bars, today in ET (or the last session when closed).
    - 1W: 30Min bars over 7 calendar days.
    - 1M, 3M, 1Y: 1Day bars.
    - Feed: SIP when the window ends more than 15 min ago, IEX otherwise. Fall back to IEX on 403 and label it.
  - `GET /v1/quotes?symbols=A,B` (max 30, validated with `SYMBOL_RE`) → `{feed, quotes:[{symbol, price, prevClose, dayChangeUsd, dayChangePct, t}]}`.
  - Cache TTLs: quotes 30 s, intraday 2 min, daily 1 h. On an Alpaca failure, return the last cached response with `stale:true`, or a 503 `{error:"market data unavailable"}`.
  - `POST /v1/devices {token, environment}`: the token is hex with 64–200 characters, the environment is in {sandbox, production}, and the body is at most 1 KB. It upserts into the Task 1 devices file atomically with mode 600 and returns `{ok:true}`. This is the server's only write.

- [ ] **Step 1: Failing tests:**
  - range → timeframe mapping
  - SIP/IEX selection and 403 fallback
  - cache hit within TTL
  - stale on upstream failure
  - 503 with no cache
  - symbol validation
  - quotes day-change math
  - device upsert idempotent, file mode 600
  - bad token, environment or body rejected 400
  - devices write is the only write (hash of the state dir unchanged)
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run agent:test`. Expected: PASS.
- [ ] **Step 5: Commit** `"App server: bars, quotes, device registration"`.

### Task 6: iOS project, app shell, setup, API client, offline state

**Files:**
- Create under `ios/SwingTrader/`:
  - `project.yml`, modelled on hazelnut's: iOS 26.0, Swift 6, `SWIFT_DEFAULT_ACTOR_ISOLATION: nonisolated`, `MARKETING_VERSION: "1.0.0"`, `CURRENT_PROJECT_VERSION: "1"`, `DEVELOPMENT_TEAM: 2BXP3VP48P`, bundle `com.smokeybear.swingtrader`, Info.plist properties (display name, dark, portrait, `NSAllowsLocalNetworking`, `NSLocalNetworkUsageDescription`, `ITSAppUsesNonExemptEncryption: false`), entitlements file per configuration
  - `SwingTrader/App/{SwingTraderApp.swift, RootView.swift}`
  - `SwingTrader/Core/{APIClient.swift, Models.swift, KeychainStore.swift, Settings.swift, Theme.swift, Formatters.swift}`
  - `SwingTrader/Setup/SetupView.swift`
  - `SwingTraderTests/{DecodingTests.swift, FormatterTests.swift, OfflineStateTests.swift}`
  - `.gitignore` (`*.xcodeproj`, `build*/`, `*.ipa`, `scripts/.release.env`, `*.p8`)
- Copy `agentic-trader/server/fixtures/*.json` into `SwingTraderTests/Fixtures/` with a short script, `ios/SwingTrader/scripts/sync-fixtures.sh`, so the iOS tests use the same contract.

**Interfaces:**
- Produces:
  - `Models.swift`: Codable types matching `server/API.md` exactly.
  - `APIClient(baseURL: URL, token: String, session: URLSession)` with async methods `overview()`, `holdings()`, `symbol(_:)`, `bars(_:range:)`, `quotes(_:)`, `activity(days:kind:)`, `plan()`, `registerDevice(token:environment:)`. Errors are typed: `.unauthorized`, `.unreachable`, `.server(status)`, `.decoding`.
  - `@Observable final class AppState` holds the last good data per screen plus `lastUpdated` and `connection: .ok | .unreachable(since) | .unauthorized`. It persists the last good responses to the app's caches directory as JSON for offline launch.
  - `KeychainStore`: token get, set and clear (`kSecClassGenericPassword`, service `swingtrader.server`). The server address goes in UserDefaults.
  - `SetupView`: address and token fields, a "Test connection" button that calls `/v1/health` then `/v1/overview`, and save. RootView shows Setup until both are set.
  - `Theme`: the Global Constraints colors.
  - `Formatters`: currency `$1,042.18`, signed `+0.62%`, ET times.

- [ ] **Step 1: Failing tests:**
  - decoding every fixture
  - formatter cases
  - `offline state keeps last data and shows banner` (APIClient with a URLProtocol stub that fails → AppState keeps the old data, connection `.unreachable`)
  - `unauthorized clears nothing but routes to Setup`
- [ ] **Step 2: Run** `xcodegen generate && xcodebuild test …`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Also run `xcodebuild build` for a generic iOS device destination with code signing disabled, to prove the target compiles for device.
- [ ] **Step 5: Commit** `"iOS app: project, shell, setup, API client, offline state"`.

### Task 7: Screens: Overview, Holdings, Holding detail, Activity, Plan

**Files:**
- Create: `SwingTrader/Overview/{OverviewView.swift, PerformanceChart.swift, AllocationBar.swift, StatTile.swift}`, `SwingTrader/Holdings/{HoldingsView.swift, RangeBar.swift, HoldingDetailView.swift, PriceChart.swift, SourcesList.swift}`, `SwingTrader/Activity/ActivityView.swift`, `SwingTrader/Plan/PlanView.swift`, `SwingTrader/Settings/SettingsView.swift` (address, token re-entry, paper account line, data feed note), and preview data built from the fixtures
- Test: `SwingTraderTests/ViewModelTests.swift` (per-screen view-model logic)

**Interfaces:**
- Consumes: `APIClient`, `AppState`, `Theme` and `Formatters` (Task 6).
- Produces: four tabs (Overview, Holdings, Activity, Plan) plus Settings from an Overview toolbar button, matching the mockup.
  - **Overview:** sleeve value as the hero number, the day line, status pills, a performance chart (trader vs SPY % on one axis, legend, drag crosshair readout, range control 1W/1M/3M/All), tiles, and the allocation bar with legend. Unknown sleeve and no-baseline states have explicit text.
  - **Holdings:** losers first, the range bar (stop tick, target tick, price dot, labels), and pending entries. Tapping a row opens detail.
  - **Detail:** price chart with cost/stop/target `RuleMark`s labeled at the trailing edge, fill markers, range control 1D/1W/1M/3M/1Y, facts grid, thesis with confidence, and sources opened in `SFSafariViewController`.
  - **Activity:** filter chips (All/Orders/Alerts/Check-ins/Rejected), day sections, icon+color per kind.
  - **Plan:** market view; actions with BUY/TRIM/EXIT/HOLD/REJECTED tags and reasons; researching next.
  - Pull-to-refresh on every tab; refresh on foreground; the offline banner on every tab.

- [ ] **Step 1: Failing tests (view-model level):**
  - `holdings sorted losers first`
  - `range bar position clamps 0...1`
  - `activity filter by kind`
  - `overview shows unknown sleeve text`
  - `overview shows starts-after-first-report text`
  - `performance series aligned to same dates`
  - `detail rule marks present for cost/stop/target`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Then run the screenshot pass: launch in the Simulator (iPhone 18 Pro) with a `-UITestFixtures` launch argument, which makes `APIClient` serve the bundled fixtures, and capture each tab and the detail screen with `xcrun simctl io booted screenshot`. Save the shots to `ios/SwingTrader/docs/screenshots/` and list them in the report.
- [ ] **Step 5: Commit** `"iOS app: all screens with Swift Charts"`.

### Task 8: Push registration and notification handling

**Files:**
- Create: `SwingTrader/Push/{PushManager.swift, AppDelegate.swift}`
- Modify: `project.yml` (entitlements: `aps-environment` development for Debug, production for Release), `SwingTraderApp.swift`
- Test: `SwingTraderTests/PushTests.swift`

**Interfaces:**
- Consumes: `APIClient.registerDevice`.
- Produces:
  - After setup completes, it requests alert/sound/badge authorization and registers for remote notifications.
  - The hex device token is POSTed with environment `sandbox` in DEBUG builds and `production` otherwise (a compile-time flag).
  - It keeps a "registered token + environment" marker in UserDefaults and re-POSTs only when the token changes or the last POST failed.
  - It retries on each foreground until success, once per launch.
  - Tapping a notification switches to the Activity tab. Foreground notifications show as banners.

- [ ] **Step 1: Failing tests:**
  - `device token hex formatting`
  - `environment from build configuration`
  - `device post retries until success, once per launch`
  - `unchanged token is not re-posted`
  - `tap routes to Activity`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `"iOS app: push registration and tap routing"`.

### Task 9: Release scripts (TestFlight) and owner docs

**Files:**
- Create: `ios/SwingTrader/scripts/{release.sh, version.sh}`, `ios/SwingTrader/scripts/.release.env.example`, `ios/SwingTrader/CHANGELOG.md` (with `## [Unreleased]`), `ios/SwingTrader/README.md`
- Modify: root `.gitignore` (`ios/SwingTrader/scripts/.release.env`, `*.p8`, `ios/SwingTrader/build*/`, `*.ipa`), `agentic-trader/README.md` (App server section)

**Interfaces:**
- Produces: `scripts/release.sh`, modelled line-for-line on `~/side_projects/hazelnut/scripts/release.sh`. Read it fully first.
  - **Same flags:** `-M`, `-m`, `--no-bump`, `--allow-empty`, `--no-upload`, `--committed`, `--build <n>`, `-h`.
  - **Bump and stamp:** patch bump by default via `version.sh` on `MARKETING_VERSION` in `project.yml`. The CHANGELOG stamp is `## [YYYY-MM-DD <version>]`, with no wire/schema pair; drop hazelnut's `SyncMessage.swift` lookup. The clean-tree guard covers `project.yml` and `CHANGELOG.md`, with the printed recovery command and no auto-revert or auto-commit.
  - **Build number:** a timestamp (`YYMMDDHHMM`).
  - **Build and upload:**
    1. `xcodegen generate`
    2. `xcodebuild archive` with `-allowProvisioningUpdates` and the API key flags
    3. ExportOptions with `app-store-connect`
    4. `-exportArchive`
    5. Upload with the same mechanism as hazelnut, including copying the key into `~/.appstoreconnect/private_keys`
  - **Commit hint:** printed at the end.
  - **Credentials:** from `scripts/.release.env`, with `.release.env.example` copied from hazelnut's wording. The owner may point it at hazelnut's existing key file.
- `ios/SwingTrader/README.md`: owner setup.
  1. App ID with Push.
  2. App record in App Store Connect.
  3. APNs key into Keychain `apns-auth-key`, with `APNS_*` values in the notify config.
  4. Server token into Keychain `trader-app-token`.
  5. `server.bindAddress` set to the Mac's WireGuard IP.
  6. Load the app-server plist with the exact `launchctl bootstrap` line.
  7. Build to the phone from Xcode, or `scripts/release.sh` to TestFlight.
  8. In-app setup.
  9. `notify --check`, then `notify --priority high --thread ops "test"`.

- [ ] **Step 1: Write a shell test,** `ios/SwingTrader/scripts/test-release.sh`, that runs `release.sh` against a temp copy of the iOS folder with a stubbed `xcodebuild`, `xcodegen` and `xcrun` on PATH. Assert:
  - bump and stamp
  - an empty Unreleased section is refused
  - `--no-bump --allow-empty` is refused
  - the dirty-tree guard works
  - the recovery hint is printed on a stubbed archive failure
  - the commit hint is printed on success
  - `--no-upload` skips the upload
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement** the scripts and docs.
- [ ] **Step 4: Run** the shell test. Expected: PASS. Then for real run `scripts/release.sh --no-upload --no-bump`. Expected: it gets through `xcodegen` and `archive`. If signing fails because the App ID or provisioning doesn't exist yet (the owner hasn't done the Apple-side setup), record the exact error in the report; that is an expected owner dependency, not a failure of this task.
- [ ] **Step 5: Commit** `"iOS release script for TestFlight, modelled on hazelnut"`.

### Task 10: End-to-end check (controller and owner)

- [ ] **Step 1 (controller):** start the server on `127.0.0.1` with a test token and real state in dry mode (the `--allow-loopback-for-test` flag exists only for this). Then `curl` every endpoint with the token and compare against `API.md`. The Simulator app pointed at it shows each tab populated.
- [ ] **Step 2 (owner):**
  1. Do the Apple setup.
  2. Put the Mac on WireGuard and set `bindAddress`.
  3. Store the token and APNs key.
  4. Load the plist.
  5. Install from Xcode or TestFlight.
  6. Complete setup in the app.
  7. Run `notify --check` and send a test push.
  8. Confirm a trader alert arrives as push.
