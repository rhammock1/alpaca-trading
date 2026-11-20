import Synchronization
import XCTest
@testable import SwingTrader

/// Review focus 1: Mac asleep or phone off the VPN → last data plus a banner, never a blank screen.
@MainActor
final class OfflineStateTests: XCTestCase {
    private let clock = TestClock()
    private var cacheDir: URL!

    override func setUp() async throws {
        cacheDir = temporaryDirectory()
        setClock("2026-12-02T15:47:05Z")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: cacheDir)
    }

    private func setClock(_ s: String) { clock.set(iso(s)) }

    private func makeState() -> AppState {
        let clock = self.clock
        return AppState(cache: ResponseCache(directory: cacheDir), now: { clock.now })
    }

    private let client = APIClient(
        baseURL: URL(string: "http://10.8.0.1:8787")!, token: "t0k", session: StubURLProtocol.session())

    private func serveFixtures() {
        StubURLProtocol.respond { request in
            let path = request.url!.path
            let name: String
            switch path {
            case "/v1/overview": name = "overview"
            case "/v1/holdings": name = "holdings"
            case "/v1/activity": name = "activity"
            case "/v1/plan": name = "plan"
            default: return (404, Data(#"{"error":"not_found"}"#.utf8))
            }
            return (200, Fixture.data(name))
        }
    }

    func test_offline_state_keeps_last_data_and_shows_banner() async throws {
        let state = makeState()
        serveFixtures()
        await state.refreshAll(client)
        XCTAssertEqual(state.connection, .ok)
        XCTAssertNil(state.bannerText)
        let before = try XCTUnwrap(state.overview)
        XCTAssertNotNil(state.holdings)
        XCTAssertNotNil(state.activity)
        XCTAssertNotNil(state.plan)
        XCTAssertEqual(state.lastUpdated, iso("2026-12-02T15:47:05Z"))

        // The Mac goes to sleep.
        setClock("2026-12-02T16:30:00Z")
        StubURLProtocol.failUnreachable()
        await state.refreshAll(client)

        XCTAssertEqual(state.overview, before, "old data is kept")
        XCTAssertNotNil(state.holdings)
        XCTAssertNotNil(state.activity)
        XCTAssertNotNil(state.plan)
        XCTAssertEqual(state.connection, .unreachable(since: iso("2026-12-02T16:30:00Z")))
        XCTAssertEqual(state.lastUpdated, iso("2026-12-02T15:47:05Z"), "lastUpdated is the last good data")
        XCTAssertEqual(state.bannerText, "Last updated 10:47 AM · can't reach the trader")

        // Still down later: `since` stays at the first failure.
        setClock("2026-12-02T17:00:00Z")
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .unreachable(since: iso("2026-12-02T16:30:00Z")))

        // Back on the VPN.
        serveFixtures()
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .ok)
        XCTAssertNil(state.bannerText)
        XCTAssertEqual(state.lastUpdated, iso("2026-12-02T17:00:00Z"))
    }

    func testOfflineLaunchShowsCachedData() async throws {
        let first = makeState()
        serveFixtures()
        await first.refreshAll(client)

        // A fresh launch while off the VPN: the persisted responses come back before any network call.
        let relaunched = makeState()
        XCTAssertEqual(relaunched.overview, first.overview)
        XCTAssertEqual(relaunched.holdings, first.holdings)
        XCTAssertEqual(relaunched.activity, first.activity)
        XCTAssertEqual(relaunched.plan, first.plan)
        XCTAssertEqual(relaunched.lastUpdated, iso("2026-12-02T15:47:05Z"))

        StubURLProtocol.failUnreachable()
        await relaunched.refreshAll(client)
        XCTAssertNotNil(relaunched.overview)
        XCTAssertEqual(relaunched.bannerText, "Last updated 10:47 AM · can't reach the trader")
    }

    func testNeverLoadedAndUnreachable() async {
        let state = makeState()
        StubURLProtocol.failUnreachable()
        await state.refreshOverview(client)
        XCTAssertNil(state.overview)
        XCTAssertEqual(state.bannerText, "Can't reach the trader")
    }

    func test_unauthorized_clears_nothing_but_routes_to_setup() async throws {
        let defaults = UserDefaults(suiteName: "swingtrader-tests-\(UUID().uuidString)")!
        let tokens = InMemoryTokenStore()
        let settings = Settings(defaults: defaults, tokens: tokens)
        try settings.save(address: "10.8.0.1", token: "t0k")
        let state = makeState()
        serveFixtures()
        await state.refreshAll(client)
        XCTAssertEqual(RootRoute.resolve(settings: settings, state: state), .main)

        // The token is rotated on the Mac.
        StubURLProtocol.respond { _ in (401, Data(#"{"error":"unauthorized"}"#.utf8)) }
        await state.refreshAll(client)

        XCTAssertEqual(state.connection, .unauthorized)
        XCTAssertNotNil(state.overview, "data kept")
        XCTAssertNotNil(state.holdings)
        XCTAssertEqual(tokens.token(), "t0k", "token not cleared")
        XCTAssertEqual(settings.address, "10.8.0.1", "address not cleared")
        XCTAssertTrue(settings.isConfigured)
        XCTAssertEqual(RootRoute.resolve(settings: settings, state: state), .setup(.tokenRejected))
        XCTAssertTrue(FileManager.default.fileExists(atPath: cacheDir.appending(path: "overview.json").path))

        // Saving a new token returns to the app.
        try settings.save(address: "10.8.0.1", token: "new")
        state.resetConnection()
        XCTAssertEqual(RootRoute.resolve(settings: settings, state: state), .main)
    }

    func testFirstRunRoutesToSetup() {
        let defaults = UserDefaults(suiteName: "swingtrader-tests-\(UUID().uuidString)")!
        let settings = Settings(defaults: defaults, tokens: InMemoryTokenStore())
        let state = makeState()
        XCTAssertEqual(RootRoute.resolve(settings: settings, state: state), .setup(.firstRun))
        settings.address = "10.8.0.1"
        XCTAssertEqual(RootRoute.resolve(settings: settings, state: state), .setup(.firstRun), "token still missing")
    }

    func testServerErrorKeepsDataWithoutOfflineBanner() async {
        let state = makeState()
        serveFixtures()
        await state.refreshOverview(client)
        StubURLProtocol.respond { _ in (502, Data(#"{"error":"upstream"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertNotNil(state.overview)
        XCTAssertEqual(state.connection, .ok)
        XCTAssertEqual(state.lastError, .server(502))
        XCTAssertNil(state.bannerText)

        StubURLProtocol.respond { _ in (200, Data("not json".utf8)) }
        await state.refreshOverview(client)
        XCTAssertNotNil(state.overview)
        XCTAssertEqual(state.lastError, .decoding)
    }

    func testServerErrorShowsErrorBannerUntilASuccess() async {
        let state = makeState()
        serveFixtures()
        await state.refreshOverview(client)
        XCTAssertNil(state.errorBannerText)

        StubURLProtocol.respond { _ in (502, Data(#"{"error":"upstream"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertNotNil(state.overview, "keeps the last data")
        XCTAssertEqual(state.errorBannerText, "The trader answered with an error (HTTP 502). Showing last data.")

        StubURLProtocol.respond { _ in (200, Data("not json".utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(
            state.errorBannerText, "The trader answered, but the app couldn't read it. Showing last data.")

        serveFixtures()
        await state.refreshOverview(client)
        XCTAssertNil(state.errorBannerText, "cleared on success")
    }

    func testErrorBannerHiddenWhileUnreachableOrUnauthorized() async {
        let state = makeState()
        StubURLProtocol.respond { _ in (500, Data(#"{"error":"internal"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(state.errorBannerText, "The trader answered with an error (HTTP 500). Showing last data.")

        StubURLProtocol.failUnreachable()
        await state.refreshOverview(client)
        XCTAssertNotNil(state.bannerText)
        XCTAssertNil(state.errorBannerText, "the offline banner wins")

        StubURLProtocol.respond { _ in (401, Data(#"{"error":"unauthorized"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .unauthorized)
        XCTAssertNil(state.errorBannerText)
    }

    func testErrorBannerSharesSetupWording() {
        XCTAssertTrue(SetupModel.message(for: .server(503)).hasPrefix(APIError.server(503).summary))
        XCTAssertTrue(SetupModel.message(for: .decoding).hasPrefix(APIError.decoding.summary))
        XCTAssertEqual(APIError.server(503).summary, "The trader answered with an error (HTTP 503).")
    }
}
