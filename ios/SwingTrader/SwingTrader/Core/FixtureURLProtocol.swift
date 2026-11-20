#if DEBUG
import Foundation

// `-UITestFixtures` support (Debug only): serves the server's recorded fixtures, bundled under `Fixtures/`, so the
// Simulator can show every screen with no server. Release builds exclude both this file's code and the folder.

extension APIClient {
    /// True when the app was launched with `-UITestFixtures`.
    static var fixtureMode: Bool { ProcessInfo.processInfo.arguments.contains("-UITestFixtures") }

    /// A client whose requests are answered from the bundled fixtures.
    static func fixtures() -> APIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FixtureURLProtocol.self]
        return APIClient(
            baseURL: URL(string: "http://fixtures.invalid:8787") ?? URL(fileURLWithPath: "/"),
            token: "fixtures",
            session: URLSession(configuration: config))
    }
}

final class FixtureURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let (status, body) = Self.response(for: request)
        guard let url = request.url,
              let response = HTTPURLResponse(
                url: url, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static let ok = Data(#"{"ok":true}"#.utf8)
    private static let notFound = Data(#"{"error":"not_found"}"#.utf8)

    static func response(for request: URLRequest) -> (Int, Data) {
        guard let url = request.url else { return (404, notFound) }
        let parts = url.path.split(separator: "/").map(String.init)
        let range = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first { $0.name == "range" }?.value ?? "1D"
        let method = request.httpMethod ?? "GET"
        let route = parts.prefix(2).joined(separator: "/")
        let symbol = parts.count == 3 ? parts[2] : ""
        let names: [String]
        switch (method, route, parts.count) {
        case ("GET", "v1/health", 2), ("POST", "v1/devices", 2):
            return (200, ok)
        case ("GET", "v1/overview", 2): names = ["overview"]
        case ("GET", "v1/holdings", 2): names = ["holdings"]
        case ("GET", "v1/plan", 2): names = ["plan"]
        case ("GET", "v1/activity", 2): names = ["activity"]
        case ("GET", "v1/quotes", 2): names = ["quotes"]
        case ("GET", "v1/symbols", 3): names = ["symbol-\(symbol)"]
        case ("GET", "v1/bars", 3):
            // Only 1D and 1M are recorded; the other ranges borrow the one with the same bar size.
            let similar = (range == "1D" || range == "1W") ? "1D" : "1M"
            names = ["bars-\(symbol)-\(range)", "bars-\(symbol)-\(similar)"]
        default:
            return (404, notFound)
        }
        for name in names {
            if let url = Bundle.main.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"),
               let data = try? Data(contentsOf: url) {
                return (200, data)
            }
        }
        return (404, notFound)
    }
}
#endif
