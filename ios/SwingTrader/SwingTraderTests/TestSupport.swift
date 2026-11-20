import Foundation
import Synchronization
import XCTest
@testable import SwingTrader

/// URLProtocol stub: every request in a `StubURLProtocol.session()` goes to the current handler. No real network.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (status: Int, body: Data)

    private static let handler = Mutex<Handler?>(nil)
    private static let seen = Mutex<[URLRequest]>([])

    static func respond(_ handler: @escaping Handler) {
        self.handler.withLock { $0 = handler }
        seen.withLock { $0 = [] }
    }

    /// Every request fails the way URLSession fails when the Mac is asleep or the phone is off the VPN.
    static func failUnreachable() {
        respond { _ in throw URLError(.cannotConnectToHost) }
    }

    static var requests: [URLRequest] { seen.withLock { $0 } }

    static func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var recorded = request
        if recorded.httpBody == nil, let stream = request.httpBodyStream {
            recorded.httpBody = Self.readAll(stream)
        }
        Self.seen.withLock { $0.append(recorded) }
        guard let handler = Self.handler.withLock({ $0 }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (status, body) = try handler(recorded)
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func readAll(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}

enum Fixture {
    static let names = [
        "overview", "overview-unknown", "overview-no-baseline", "holdings", "symbol-MSFT", "plan", "activity",
        "bars-MSFT-1M", "bars-MSFT-1D", "quotes",
    ]

    private final class Marker {}

    static func data(_ name: String) -> Data {
        let bundle = Bundle(for: Marker.self)
        let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")!
        return try! Data(contentsOf: url)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try APIClient.makeDecoder().decode(type, from: data(name))
    }
}

final class InMemoryTokenStore: TokenStoring, @unchecked Sendable {
    private let value = Mutex<String?>(nil)
    init(_ token: String? = nil) { value.withLock { $0 = token } }
    func token() -> String? { value.withLock { $0 } }
    func setToken(_ token: String) throws { value.withLock { $0 = token } }
    func clearToken() { value.withLock { $0 = nil } }
}

func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: "swingtrader-tests-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

/// ISO time helper for fixed clocks in tests.
func iso(_ s: String) -> Date { ISOTime.parse(s)! }

/// A settable clock that AppState can call from any isolation.
final class TestClock: Sendable {
    private let value = Mutex<Date>(Date(timeIntervalSince1970: 0))
    var now: Date { value.withLock { $0 } }
    func set(_ date: Date) { value.withLock { $0 = date } }
}
