import XCTest
@testable import SwingTrader

final class APIClientTests: XCTestCase {
    private let client = APIClient(
        baseURL: URL(string: "http://10.8.0.1:8787")!, token: "s3cret", session: StubURLProtocol.session())

    private func ok(_ fixture: String) {
        StubURLProtocol.respond { _ in (200, Fixture.data(fixture)) }
    }

    func testAuthenticatedGetSendsBearerToken() async throws {
        ok("overview")
        let overview = try await client.overview()
        XCTAssertEqual(overview.sleeve.equityUsd, 1008.15)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "http://10.8.0.1:8787/v1/overview")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer s3cret")
    }

    func testHealthSendsNoToken() async throws {
        StubURLProtocol.respond { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let health = try await client.health()
        XCTAssertTrue(health.ok)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.path, "/v1/health")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
    }

    func testPathsAndQueries() async throws {
        ok("holdings")
        _ = try await client.holdings()
        ok("symbol-MSFT")
        _ = try await client.symbol("MSFT")
        XCTAssertEqual(StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/symbols/MSFT")
        ok("bars-MSFT-1M")
        _ = try await client.bars("MSFT", range: .oneMonth)
        XCTAssertEqual(
            StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/bars/MSFT?range=1M")
        ok("quotes")
        _ = try await client.quotes(["MSFT", "NVDA", "SPY", "ZZZZ"])
        XCTAssertEqual(
            StubURLProtocol.requests.last?.url?.absoluteString,
            "http://10.8.0.1:8787/v1/quotes?symbols=MSFT,NVDA,SPY,ZZZZ")
        ok("activity")
        _ = try await client.activity(days: 7, kind: nil)
        XCTAssertEqual(
            StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/activity?days=7")
        ok("activity")
        _ = try await client.activity(days: 3, kind: .alert)
        XCTAssertEqual(
            StubURLProtocol.requests.last?.url?.absoluteString,
            "http://10.8.0.1:8787/v1/activity?days=3&kind=alert")
        ok("plan")
        _ = try await client.plan()
        XCTAssertEqual(StubURLProtocol.requests.last?.url?.path, "/v1/plan")
    }

    func testSymbolIsOneEncodedPathSegment() async throws {
        ok("symbol-MSFT")
        _ = try await client.symbol("BRK.B")
        XCTAssertEqual(StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/symbols/BRK.B")
        ok("bars-MSFT-1M")
        _ = try await client.bars("BRK.B", range: .oneYear)
        XCTAssertEqual(
            StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/bars/BRK.B?range=1Y")

        // Anything outside ^[A-Z0-9.]+$ (or only dots) is refused before any request is made.
        StubURLProtocol.respond { _ in (200, Fixture.data("symbol-MSFT")) }
        for bad in ["../health", "A/B", "MSFT?x=1", "msft", "", ".", "..", "MS FT", "%2F"] {
            do {
                _ = try await client.symbol(bad)
                XCTFail("expected badRequest for \(bad)")
            } catch {
                XCTAssertEqual(error, .badRequest, bad)
            }
            do {
                _ = try await client.bars(bad, range: .oneDay)
                XCTFail("expected badRequest for \(bad)")
            } catch {
                XCTAssertEqual(error, .badRequest, bad)
            }
        }
        do {
            _ = try await client.quotes(["MSFT", "A,B"])
            XCTFail("expected badRequest")
        } catch {
            XCTAssertEqual(error, .badRequest)
        }
        XCTAssertTrue(StubURLProtocol.requests.isEmpty, "no request for a refused symbol")
    }

    func testBaseURLWithTrailingSlash() async throws {
        let c = APIClient(baseURL: URL(string: "http://10.8.0.1:8787/")!, token: "x", session: StubURLProtocol.session())
        ok("plan")
        _ = try await c.plan()
        XCTAssertEqual(StubURLProtocol.requests.last?.url?.absoluteString, "http://10.8.0.1:8787/v1/plan")
    }

    func testRegisterDevicePostsJSON() async throws {
        StubURLProtocol.respond { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let result = try await client.registerDevice(token: "ab12", environment: .sandbox)
        XCTAssertTrue(result.ok)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/v1/devices")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer s3cret")
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: String]
        XCTAssertEqual(body, ["token": "ab12", "environment": "sandbox"])
    }

    private func expectError(_ expected: APIError, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await client.overview()
            XCTFail("expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error, expected, file: file, line: line)
        }
    }

    func testTypedErrors() async {
        StubURLProtocol.respond { _ in (401, Data(#"{"error":"unauthorized"}"#.utf8)) }
        await expectError(.unauthorized)
        StubURLProtocol.respond { _ in (502, Data(#"{"error":"upstream"}"#.utf8)) }
        await expectError(.server(502))
        StubURLProtocol.respond { _ in (429, Data(#"{"error":"rate_limited"}"#.utf8)) }
        await expectError(.server(429))
        StubURLProtocol.respond { _ in (200, Data(#"{"nope":1}"#.utf8)) }
        await expectError(.decoding)
        StubURLProtocol.failUnreachable()
        await expectError(.unreachable)
        StubURLProtocol.respond { _ in throw URLError(.timedOut) }
        await expectError(.unreachable)
    }

    func testFixtureModeServesBundledFixtures() async throws {
        let c = APIClient.fixtures()
        let overview = try await c.overview()
        XCTAssertEqual(overview.sleeve.equityUsd, 1008.15)
        let detail = try await c.symbol("MSFT")
        XCTAssertEqual(detail.symbol, "MSFT")
        let bars = try await c.bars("MSFT", range: .threeMonths)
        XCTAssertFalse(bars.bars.isEmpty)
        let health = try await c.health()
        XCTAssertTrue(health.ok)
        let reg = try await c.registerDevice(token: "ab", environment: .sandbox)
        XCTAssertTrue(reg.ok)
        do {
            _ = try await c.symbol("ZZZZ")
            XCTFail("expected 404")
        } catch {
            XCTAssertEqual(error, .server(404))
        }
    }
}
