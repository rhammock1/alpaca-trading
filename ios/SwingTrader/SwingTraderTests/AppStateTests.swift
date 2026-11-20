import XCTest
@testable import SwingTrader

/// Task 6 review fixes: cache cleared on a server change, stale clients ignored, sticky `.unauthorized`.
@MainActor
final class AppStateTests: XCTestCase {
    private let clock = TestClock()
    private var cacheDir: URL!

    override func setUp() async throws {
        cacheDir = temporaryDirectory()
        clock.set(iso("2026-12-02T15:47:05Z"))
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: cacheDir)
    }

    private func makeState() -> AppState {
        let clock = self.clock
        return AppState(cache: ResponseCache(directory: cacheDir), now: { clock.now })
    }

    private let client = APIClient(
        baseURL: URL(string: "http://10.8.0.1:8787")!, token: "t0k", session: StubURLProtocol.session())

    private func serveFixtures() {
        StubURLProtocol.respond { request in
            switch request.url!.path {
            case "/v1/overview": (200, Fixture.data("overview"))
            case "/v1/holdings": (200, Fixture.data("holdings"))
            case "/v1/activity": (200, Fixture.data("activity"))
            case "/v1/plan": (200, Fixture.data("plan"))
            default: (404, Data(#"{"error":"not_found"}"#.utf8))
            }
        }
    }

    private var cachedFiles: [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: cacheDir.path)) ?? []).sorted()
    }

    // MARK: 1. Cache cleared when the server changes or Settings are cleared

    func testChangingServerClearsCacheAndLastUpdated() async throws {
        let a = URL(string: "http://10.8.0.1:8787")!
        let b = URL(string: "http://10.8.0.2:8787")!
        let state = makeState()
        state.applySettings(server: a)
        serveFixtures()
        await state.refreshAll(client)
        XCTAssertNotNil(state.overview)
        XCTAssertTrue(cachedFiles.contains("overview.json"))

        // Saving the same server again (a new token) keeps the data.
        state.applySettings(server: a)
        XCTAssertNotNil(state.overview)
        XCTAssertNotNil(state.lastUpdated)
        XCTAssertEqual(makeState().overview, state.overview, "a relaunch with the same server reads the cache")

        // A different server: nothing from the old one is shown or persisted.
        state.applySettings(server: b)
        XCTAssertNil(state.overview)
        XCTAssertNil(state.holdings)
        XCTAssertNil(state.activity)
        XCTAssertNil(state.plan)
        XCTAssertNil(state.lastUpdated)
        XCTAssertFalse(cachedFiles.contains("overview.json"))
        let relaunched = makeState()
        XCTAssertNil(relaunched.overview)
        XCTAssertNil(relaunched.lastUpdated)
        relaunched.applySettings(server: b)
        XCTAssertNil(relaunched.overview)
    }

    func testClearingSettingsClearsCache() async throws {
        let state = makeState()
        state.applySettings(server: URL(string: "http://10.8.0.1:8787")!)
        serveFixtures()
        await state.refreshAll(client)
        XCTAssertNotNil(state.overview)

        state.applySettings(server: nil)
        XCTAssertNil(state.overview)
        XCTAssertNil(state.lastUpdated)
        XCTAssertNil(state.bannerText)
        XCTAssertFalse(cachedFiles.contains { $0 != "meta.json" })
    }

    func testRelaunchWithDifferentSavedServerDropsCache() async throws {
        let state = makeState()
        state.applySettings(server: URL(string: "http://10.8.0.1:8787")!)
        serveFixtures()
        await state.refreshAll(client)

        // The address was changed some other way (e.g. a prior build) and the app relaunches.
        let relaunched = makeState()
        relaunched.applySettings(server: URL(string: "http://10.8.0.9:8787")!)
        XCTAssertNil(relaunched.overview)
        XCTAssertNil(relaunched.lastUpdated)
    }

    // MARK: 2. Results from a stale client are dropped

    func testResultFromOlderGenerationIsDropped() async throws {
        let state = makeState()
        let overview = try Fixture.decode(Overview.self, "overview")
        let value = await state.perform { () async throws(APIError) -> Overview in
            // Settings are saved while the request is in flight.
            state.resetConnection()
            return overview
        }
        XCTAssertNil(value)
        XCTAssertNil(state.lastUpdated, "a stale success is not a success")
        XCTAssertEqual(state.connection, .ok)
    }

    func testErrorFromOlderGenerationIsDropped() async {
        let state = makeState()
        await state.perform { () async throws(APIError) -> Int in
            state.applySettings(server: URL(string: "http://10.8.0.2:8787")!)
            throw .unauthorized
        }
        XCTAssertEqual(state.connection, .ok, "the old token's 401 must not send the new one to Setup")

        await state.perform { () async throws(APIError) -> Int in
            state.resetConnection()
            throw .unreachable
        }
        XCTAssertEqual(state.connection, .ok)
        XCTAssertNil(state.bannerText)

        await state.perform { () async throws(APIError) -> Int in
            state.resetConnection()
            throw .server(500)
        }
        XCTAssertNil(state.lastError)
    }

    func testStaleRefreshDoesNotOverwriteData() async throws {
        let state = makeState()
        serveFixtures()
        // A request with the old client is in flight when the address changes.
        let stale = await state.perform { () async throws(APIError) -> Overview in
            let value = try await self.client.overview()
            state.applySettings(server: URL(string: "http://10.8.0.3:8787")!)
            return value
        }
        XCTAssertNil(stale)
        XCTAssertNil(state.overview)
        XCTAssertNil(state.lastUpdated)
    }

    // MARK: 3. `.unauthorized` is sticky

    func testUnauthorizedStaysUntilSuccessOrReset() async {
        let state = makeState()
        StubURLProtocol.respond { _ in (401, Data(#"{"error":"unauthorized"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .unauthorized)

        StubURLProtocol.failUnreachable()
        await state.refreshAll(client)
        XCTAssertEqual(state.connection, .unauthorized, "unreachable must not flip it")

        StubURLProtocol.respond { _ in (500, Data(#"{"error":"internal"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .unauthorized, "a server error must not flip it")

        serveFixtures()
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .ok, "a success clears it")

        StubURLProtocol.respond { _ in (401, Data(#"{"error":"unauthorized"}"#.utf8)) }
        await state.refreshOverview(client)
        XCTAssertEqual(state.connection, .unauthorized)
        state.resetConnection()
        XCTAssertEqual(state.connection, .ok, "reset clears it")
    }
}
