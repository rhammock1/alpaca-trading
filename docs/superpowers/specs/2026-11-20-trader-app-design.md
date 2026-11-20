# Swing Trader iOS app: design

Date: 2026-11-20. Status: approved by owner 2026-11-20.
Builds on the swing trader (`docs/superpowers/specs/2026-11-19-swing-trader-design.md`, branch `agentic-updates`).
Approved look: `docs/design/trader-app-mockup.html` (six screens).

## Intent

The owner wants to check on the swing trader from their phone during the workday: how it's doing against SPY, what it
holds and why, what it did and what it plans next, with price charts for the securities involved. They also want real
push notifications in place of the iMessage alerts, which often don't make a phone buzz when you text yourself. It's a
personal app for one person and one iPhone. The owner has a paid Apple Developer account and Xcode is installed.

## Goals

- A SwiftUI iPhone app with the six screens in the mockup:
  - Lock-screen push.
  - Overview: account value, today's and since-start change, trader vs SPY return chart, status pills, tiles for
    invested, settled cash, Claude spend and buys this week, and an allocation bar.
  - Holdings: losers first, with a stop/price/target bar for each, plus pending entries.
  - Holding detail: price chart with cost, stop and target lines and buy/sell markers; position facts; thesis and
    confidence; verified sources, each tappable to open.
  - Activity: a plain-English journal with filters.
  - Plan: the latest weekly review.
- Price history and today's change for **any** symbol (holdings, pending entries, plan candidates, research_next), from
  Alpaca market data via the Mac.
- Real push notifications (APNs) for the same alerts the trader already sends, delivered even when the phone is off
  the VPN.
- The app is **read-only**. It cannot place orders, change limits, edit the plan or touch any trader state.

## Non-goals

- Controls of any kind: no kill switch, `resume`, limit presets or plan edits. These may come later with their own
  safety design.
- iPad, macOS, widgets, Apple Watch, public App Store release, multiple users. TestFlight distribution to the owner
  is in scope (§5a).
- Opening a notification on a specific Activity item. In v1, tapping a notification opens the Activity tab.
- Changing the trader's trading behavior. The trader repo gains new read-side code (the server) and one small change to
  `src/notify.js`, which passes a priority and a thread to `notify` (§3). Nothing in the order path changes.

## Anti-goals

- Alpaca keys, the Anthropic key, the FRED key or the SEC contact on the phone, in the app bundle, or in any server
  response.
- A server reachable from the internet or the home LAN at large.
- The server writing any trading state (plan, ledger, limits, halts, locks), or taking `cycle.lock`.
- Push failures that hide alerts. If APNs fails, the other notify channels and the `LOST` log still work as today.

## Constraints

- Every trader invariant in `CLAUDE.md` still holds. The server is a separate process and reads files only.
- Network: the owner is putting the Mac on WireGuard (the iPhone is already a peer, 10.0.0.4, via the EC2 hub). The
  server binds **only** to the Mac's WireGuard address, configured in the server config, and requires a bearer token.
  WireGuard encrypts the traffic, so the server speaks plain HTTP.
  - The builder must make iOS App Transport Security accept plain HTTP to that one address, using the narrowest
    exception that works.
  - If no narrow exception works, fall back to HTTPS with a self-signed certificate pinned in the app. The builder
    decides.
- Alpaca free data plan: IEX feed for latest prices; SIP only for bars ending more than 15 minutes ago; about 200
  requests a minute. The server caches, and the app labels the feed ("IEX" or "15-min delayed").
- `notify` stays dependency-free, using Python stdlib pinned to `/usr/bin/python3`. APNs needs HTTP/2 and an ES256
  JWT. Use `/usr/bin/curl --http2` and `/usr/bin/openssl` (both ship with macOS), converting openssl's DER signature
  to raw r‖s in Python. `notify` is not a git repo: back it up before editing.
- Secrets on the Mac live in the login Keychain:
  - the APNs `.p8` key: service `apns-auth-key`
  - the server bearer token: service `trader-app-token`
  Non-secret settings (Key ID, Team ID, bundle ID) go in config files. The token goes onto the phone once and is
  stored in the iOS Keychain.
- Tooling on the Mac: Xcode 27.2, an iPhone Simulator, Homebrew and `xcodegen` are already installed. The Xcode
  project is generated from `ios/SwingTrader/project.yml` with `xcodegen`; the generated `.xcodeproj` is not
  committed. The builder builds and tests from the command line (`xcodebuild`) and runs the Simulator screenshot pass.
- Availability: the Mac must be awake for the trader, the server and push alike. The existing claude-remote hub keeps
  it awake (`caffeinate`, on AC). When it's asleep or off the tunnel, the app shows its offline banner.

## Approaches considered

1. **A read-only Node server in the trader repo, a SwiftUI app, and an APNs channel in `notify`. Chosen.** It reuses
   the trader's existing readers for the journal, plan, ledger and spend. Alpaca keys stay on the Mac. Push becomes
   available to every bot that uses `notify`.
2. Have the trader write a summary file each run and share it. Rejected: charts would update only on trader runs,
   there would be no price history for non-held symbols, and every new screen would mean changing the tested trader.
3. Have the app call Alpaca directly. Rejected: it puts trading keys on the phone, and the app couldn't see the plan,
   the reasons or the journal.

The owner picked 1.

## Design

### 1. Server (`agentic-trader/server/`, Node 24, no new framework)

- Built on `node:http`; no Express. It runs under its own launchd plist
  (`com.alpaca-trading.agentic-trader.app-server`). The plist is written but not loaded, like the other jobs.
- Binds to `server.bindAddress` (the Mac's WireGuard IP, owner-set) and `server.port` (default 8787). These live in
  the gitignored `config.json`, with placeholders in `config.example.json`. It refuses `0.0.0.0` and `::` outright.
  If the address isn't on any interface yet (WireGuard not up), it logs and retries every 30 s instead of exiting, so
  launchd doesn't crash-loop.
- The app uses the WireGuard IP directly; there is no hostname.
- Every request needs `Authorization: Bearer <token>`. The token comes from the Keychain and is compared in constant
  time. A wrong or missing token gets 401 with no detail. A simple per-IP limit of 60 requests a minute applies.
- **GET only**, except one POST for registering the device token. All other methods get 405.
- Reads trader state with the existing modules (`loadPlan`, `readJournal`, ledger and spend readers) and never writes
  it.
- Market and account data come from a **new** small module, `server/alpaca-read.js`:
  - It's a GET-only client for the paper trading base URL (account, positions, portfolio history, account activities)
    and the data URL (bars, latest trades, snapshots).
  - Credentials come from `loadAlpacaPaperCredentials()` in `src/credentials.js`, which imports only the journal.
  - `src/broker.js` is not imported or modified.
  - Intraday bars (5-min and 30-min) are new code in this module.
  - A guard test asserts the server's module graph never includes `src/broker.js` and that the client exposes no
    method other than GET.

Endpoints (JSON). Shapes are left to the builder, but every field the mockup shows must be present:

| Endpoint | Returns |
|---|---|
| `GET /v1/overview` | Account value; today's change; since-start % for the trader and SPY, plus the daily series for the chart. "Start" is `state/baseline.json` `{date, equity, spyPrice}`, written by the daily report. The trader series comes from Alpaca `GET /v2/account/portfolio/history` (daily, from the baseline date) and the SPY series from daily bars; both are % change from the baseline. With no baseline yet, the chart shows "Starts after the first daily report"; status (mode, last monitor run time, active halts, kill switch present); invested; settled cash; Claude spend and cap; buys this week and cap; allocation |
| `GET /v1/holdings` | Positions (qty, avg cost, price, value, unrealized $/%, day change) merged with each symbol's plan entry (stop, target, review_by, thesis, confidence, sources); pending buy entries with limit and valid-until |
| `GET /v1/symbols/:symbol` | Plan entry and position if any; that symbol's fills from the journal (for chart markers) |
| `GET /v1/bars/:symbol?range=1D\|1W\|1M\|3M\|1Y` | OHLC bars: 5-min for 1D, 30-min for 1W, daily for the rest, plus `feed` |
| `GET /v1/quotes?symbols=A,B` | Latest price, previous close, day change $/%, timestamp, feed |
| `GET /v1/activity?days=7&kind=` | Journal events mapped to plain-English items (title, body, time, kind ∈ order/alert/checkin/rejected/info), newest first |
| `GET /v1/plan` | Latest plan: market view, accepted actions, rejected actions with reasons (from that review's journal events), research_next, review id/date/cost |
| `POST /v1/devices` | `{token, environment: "sandbox"\|"production"}`; stores the device token for APNs (see §3) |

- **Caching:** quotes 30 s, intraday bars 2 min, daily bars 1 h, state-file reads keyed by mtime.
- **Errors:** an Alpaca outage returns the cached data marked `stale: true`, or a 503 with a short reason. Nothing
  ever crashes the process.
- **Redaction:** every response passes through the journal's `redact()`. Responses never include `.env` values,
  `config.json` notify paths or raw journal lines.
- `GET /v1/health` needs no token and returns only `{ok: true}`, for checking reachability.

### 2. iOS app (`ios/SwingTrader/`, SwiftUI, iOS 17+, Swift Charts)

- Four tabs: Overview, Holdings, Activity, Plan. Holding detail is pushed from Holdings. The look follows the
  mockup, dark only, using the mockup's colors: series blue `#3987e5`, SPY orange `#d95926`, and status colors only
  with an icon or label.
- **First-run setup screen:** enter the server address and paste the token (scanning a QR code is optional). The
  token goes in the iOS Keychain. Settings let you re-enter or clear both.
- **Freshness:** data refreshes on launch, on pull-to-refresh, and when returning to the foreground. There's no
  background polling. Range selection (1D/1W/1M/3M/1Y) refetches bars.
- **Charts:** Swift Charts with a drag crosshair and value readout. The Overview chart shows % return from the same
  start for the trader and SPY on one axis, with a legend. The detail chart shows cost, stop and target rule marks
  with labels, and fill markers.
- **Offline:** off the VPN or with the Mac asleep, the app shows the last loaded data with a "Last updated <time> ·
  can't reach the trader" banner, not an error screen.
- **Sources:** URLs open in an in-app Safari view. `edgar:` and `fred:` ids map to their public SEC or FRED pages,
  built by the server or by the app from the id. `news:` ids show the headline only.
- **Push:**
  - Ask for notification permission after setup.
  - Register with APNs and POST the device token to `/v1/devices` while on the VPN; retry on each launch until it
    succeeds.
  - Tapping a notification opens the Activity tab.
- Bundle ID `com.smokeybear.swingtrader`, Development Team `2BXP3VP48P`. Both come from the owner's existing hazelnut
  project, which uses `com.smokeybear.hazelnut` with the same team. The push entitlement is `aps-environment`
  (development for Xcode builds). Install directly from Xcode to the owner's phone. TestFlight is optional and out of scope.

### 3. Push (`notify` gains an `apns` channel)

- New config keys in `~/.config/notify/config`: `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, and
  `APNS_DEVICES_FILE` (default `~/.config/notify/apns-devices.json`, mode 600). The `.p8` key comes from the Keychain
  service `apns-auth-key`.
- Each device record stores its own `environment` (`sandbox` for Xcode builds, `production` otherwise), and sending
  routes per device. There is no global environment setting.
- New optional flags, backward compatible, so existing callers are unaffected:
  - `--priority high|normal` (default normal) maps to `apns-priority` 10 or 5, and to ntfy priority.
  - `--thread <id>` maps to APNs `thread-id`.
  The trader's `src/notify.js` passes `--priority high` for losses, halts, failed sells and no-protection alerts, and
  `--thread` set to the alert kind (`loss`, `halt`, `checkin`, `review`, `ops`). That's the only trader change.
- The server's `POST /v1/devices` writes that devices file atomically. That one file is the only thing the server
  writes, and it's outside the trader's state.
- Sending:
  - Build the ES256 JWT, cached for up to 50 minutes.
  - POST to `api.push.apple.com` (or `api.sandbox.push.apple.com`) `/3/device/<token>` with `curl --http2`.
  - Headers: `apns-topic` = bundle ID, `apns-push-type: alert`, and `apns-priority: 10` for losses and halts.
  - Payload: `{aps: {alert: {title, body}, sound: "default", "thread-id": <thread or title>}}`.
- On HTTP 410 or `BadDeviceToken`, drop that token from the devices file. Every outcome is logged like the other
  channels.
- Add `apns` to `NOTIFY_CHANNELS` ahead of iMessage, in `fallback` mode, so push goes first and iMessage is the
  backup.
  - The channel counts as success if at least one device returns 2xx.
  - No registered device, a missing key or every device failing counts as failure, so iMessage then fires.
  - Once push succeeds, iMessage doesn't also fire.
- If the phone's token changes while it's off the VPN, the app re-posts it on its next launch on the VPN; until then,
  pushes go to the old token or fall back to iMessage. The trader needs no code changes; it already calls `notify`.
- `notify --check` reports whether APNs is ready (key found, IDs set, at least one device), and
  `notify --setup` documents the Apple-side steps.

### 4. Testing

- **Server:** `node:test` with a temp state dir, fixture journal, plan and ledger, and an injected fake data client.
  Tests cover:
  - auth (missing, wrong and right token)
  - refusal to bind to `0.0.0.0` or a non-owned address
  - 405 for non-GET methods
  - every endpoint's shape against the mockup's fields
  - redaction (a planted secret never appears)
  - caching and stale fallback
  - a guard test that the server's module graph never loads `submitOrder` or the order-write capability
- **notify APNs:** stdlib `unittest` with a fake curl/openssl on PATH. Tests cover JWT header and claims, DER to
  raw-signature conversion against a known vector, the request line and headers, token pruning on 410, and
  `--check` output.
- **iOS:**
  - XCTest for decoding against recorded server JSON, the formatters, and the offline banner state.
  - Preview data for every screen.
  - A screenshot pass in the Simulator compared against the mockup by the reviewer.
- **Manual, with the owner:** install on the phone, finish setup over WireGuard, see each tab populated, receive a
  test push on the lock screen, and check that a trader loss alert arrives as push.

### 5. Owner setup (for the README)

1. Put the Mac on WireGuard, then set `server.bindAddress` to its WG IP.
2. Create the server token with `security add-generic-password -s trader-app-token -w`.
3. In the Apple Developer portal, create an APNs key (`.p8`). Store its contents in the Keychain service
   `apns-auth-key`, and put the Key ID and Team ID in the notify config.
4. Build to the phone from Xcode. The bundle ID and team are already set in `project.yml`.
5. Load the app-server plist.
6. In the app, enter the address and token, and allow notifications.
7. Run `notify --check`, then `notify "test"`.

### 5a. Release script (TestFlight)

`ios/SwingTrader/scripts/release.sh` and `scripts/version.sh` are modelled on hazelnut's `scripts/release.sh` and
`scripts/version.sh`. They keep the same flags and behaviour: `-M`/`-m`, `--no-bump`, `--allow-empty`, `--no-upload`,
`--committed` and `--build <n>`. Specifically:

- **Versioning:** a patch bump by default, with `MARKETING_VERSION` in `project.yml` as the single source of truth.
  The build number is a `YYMMDDHHMM` timestamp.
- **CHANGELOG:** the script stamps `## [Unreleased]` in `ios/SwingTrader/CHANGELOG.md` as
  `## [YYYY-MM-DD <version>]`. There is no wire/schema pair; hazelnut's sync constants don't exist here. It refuses
  to stamp an empty section unless `--allow-empty` is passed.
- **Before the archive:** a clean-tree guard on `project.yml` and `CHANGELOG.md`; it prints the recovery command
  on failure and never auto-reverts or auto-commits.
- **Build and upload:** `xcodegen generate`, `xcodebuild archive` with `-allowProvisioningUpdates` and the App Store
  Connect API key, `-exportArchive` with method `app-store-connect`, then upload. It uses the same upload mechanism
  as hazelnut's script (read it; it copies the key into `~/.appstoreconnect/private_keys` for `altool`).
- **Credentials:** `ios/SwingTrader/scripts/.release.env`, gitignored, with a tracked `.release.env.example`. It holds
  `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_KEY_PATH`, and the owner can point it at the same App Store Connect API key
  hazelnut uses. `*.p8` and `.release.env` are gitignored in this repo.
- **Export compliance:** `ITSAppUsesNonExemptEncryption = NO` in Info.plist. The app uses only standard OS
  networking.
- **Push environment:** TestFlight builds use the **production** APNs environment, and Xcode debug builds use
  sandbox. The app reports its environment when it registers its device token: `production` for Release builds,
  `sandbox` for Debug. `notify` routes per device (§3). The entitlement `aps-environment` is development for Debug
  and production for Release.
- **Testing:** `--no-upload --no-bump` can be run by the builder to prove the archive and export work. A real upload
  waits for the owner's App Store Connect setup.

## Money shown is the trader's $1,000 sleeve

The paper account can't be reset (Alpaca only allows deleting it and creating a new one), so it keeps about $418k.
The trader is limited to a $1,000 **sleeve**; see `2026-11-20-sleeve-design.md`. Everywhere the app shows money
(account value, today's change, since-start return vs SPY, drawdown, cash), it uses the sleeve's figures from the
trader's sleeve module, not the raw account. The raw account equity appears only as a small "Paper account" line in
Settings.

## Left to the builder

- Exact JSON shapes and Swift model types, and file layout inside `server/` and `ios/`.
- The ATS mechanism (narrowest exception, or a pinned self-signed certificate). Settle it early with a Simulator test
  against a local server on a 10.x address. If plain HTTP to an IP can't be allowed narrowly, use HTTPS with a
  self-signed certificate (generated with `openssl`, key in the server config dir, mode 600) pinned in the app by
  SHA-256.
- Plain-English wording for each journal event type in Activity, consistent with the mockup.
- Whether QR setup is included.
