import XCTest
@testable import SwingTrader

@MainActor
final class SettingsTests: XCTestCase {
    func testNormalizedBaseURL() {
        func n(_ s: String) -> String? { Settings.normalizedBaseURL(s)?.absoluteString }
        XCTAssertEqual(n("10.8.0.1"), "http://10.8.0.1:8787")
        XCTAssertEqual(n(" 10.8.0.1:9000 "), "http://10.8.0.1:9000")
        XCTAssertEqual(n("http://10.8.0.1:8787/"), "http://10.8.0.1:8787")
        XCTAssertEqual(n("http://10.8.0.1"), "http://10.8.0.1:8787")
        XCTAssertEqual(n("https://trader.example:443"), "https://trader.example:443")
        XCTAssertEqual(n("[fd00::1]:8787"), "http://[fd00::1]:8787")
        XCTAssertNil(n(""))
        XCTAssertNil(n("   "))
        XCTAssertNil(n("ftp://10.8.0.1"))
        XCTAssertNil(n("http://"))
        XCTAssertNil(n("10.8.0.1/v1/overview"))
    }

    func testSaveAndClear() throws {
        let defaults = UserDefaults(suiteName: "swingtrader-tests-\(UUID().uuidString)")!
        let tokens = InMemoryTokenStore()
        let settings = Settings(defaults: defaults, tokens: tokens)
        XCTAssertFalse(settings.isConfigured)
        XCTAssertNil(settings.client())

        try settings.save(address: " 10.8.0.1 ", token: " abc \n")
        XCTAssertTrue(settings.isConfigured)
        XCTAssertEqual(settings.address, "10.8.0.1")
        XCTAssertEqual(tokens.token(), "abc")
        XCTAssertEqual(settings.client()?.baseURL.absoluteString, "http://10.8.0.1:8787")
        XCTAssertEqual(settings.client()?.token, "abc")

        // A second instance reads the same stores (the address lives in UserDefaults).
        let reloaded = Settings(defaults: defaults, tokens: tokens)
        XCTAssertTrue(reloaded.isConfigured)

        settings.clear()
        XCTAssertFalse(settings.isConfigured)
        XCTAssertNil(tokens.token())
        XCTAssertNil(defaults.string(forKey: Settings.addressKey))
    }

    func testSaveRejectsBadInput() {
        let settings = Settings(
            defaults: UserDefaults(suiteName: "swingtrader-tests-\(UUID().uuidString)")!, tokens: InMemoryTokenStore())
        XCTAssertThrowsError(try settings.save(address: "ftp://x", token: "abc"))
        XCTAssertThrowsError(try settings.save(address: "10.8.0.1", token: "  "))
        XCTAssertFalse(settings.isConfigured)
    }

    func testKeychainRoundTrip() throws {
        let store = KeychainStore(service: "swingtrader.tests.\(UUID().uuidString)")
        defer { store.clearToken() }
        XCTAssertNil(store.token())
        try store.setToken("first")
        XCTAssertEqual(store.token(), "first")
        try store.setToken("second")
        XCTAssertEqual(store.token(), "second")
        store.clearToken()
        XCTAssertNil(store.token())
        XCTAssertEqual(KeychainStore().service, "swingtrader.server")
    }

    func testSetupConnectionCheck() async {
        let model = SetupModel(address: "10.8.0.1", token: "t0k")
        StubURLProtocol.respond { request in
            request.url?.path == "/v1/health"
                ? (200, Data(#"{"ok":true}"#.utf8)) : (200, Fixture.data("overview"))
        }
        await model.testConnection(session: StubURLProtocol.session())
        XCTAssertEqual(model.status, .connected("Connected · sleeve $1,008.15"))
        XCTAssertEqual(StubURLProtocol.requests.map { $0.url?.path }, ["/v1/health", "/v1/overview"])

        StubURLProtocol.respond { request in
            request.url?.path == "/v1/health"
                ? (200, Data(#"{"ok":true}"#.utf8)) : (401, Data(#"{"error":"unauthorized"}"#.utf8))
        }
        await model.testConnection(session: StubURLProtocol.session())
        XCTAssertEqual(model.status, .failed("The trader is reachable, but it rejected this token."))

        StubURLProtocol.failUnreachable()
        await model.testConnection(session: StubURLProtocol.session())
        XCTAssertEqual(
            model.status, .failed("Can't reach the trader. Check that WireGuard is on and the address is right."))
        XCTAssertEqual(StubURLProtocol.requests.count, 1, "stops after a failed health check")

        let bad = SetupModel(address: "ftp://x", token: "t")
        XCTAssertFalse(bad.canSave)
        await bad.testConnection(session: StubURLProtocol.session())
        XCTAssertEqual(bad.status, .failed("Enter the Mac's WireGuard address, like 10.8.0.1 or 10.8.0.1:8787."))
    }
}
