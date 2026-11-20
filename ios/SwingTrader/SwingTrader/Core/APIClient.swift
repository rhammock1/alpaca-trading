import Foundation

/// Why a request failed. The UI maps these to states, never to alert loops:
/// `.unreachable` → offline banner, `.unauthorized` → Setup, `.server`/`.decoding` → keep the last data.
enum APIError: Error, Equatable, Sendable {
    case unauthorized
    case unreachable
    case server(Int)
    case decoding
    /// Refused before sending: a symbol outside `^[A-Z0-9.]+$`. Nothing reached the server.
    case badRequest
}

extension APIError {
    /// One sentence saying what went wrong, shared by Setup's connection test and the in-app error banner.
    var summary: String {
        switch self {
        case .unreachable: "Can't reach the trader."
        case .unauthorized: "The trader is reachable, but it rejected this token."
        case .server(let code): "The trader answered with an error (HTTP \(code))."
        case .decoding: "The trader answered, but the app couldn't read it."
        case .badRequest: "The app built a request the trader can't accept."
        }
    }
}

/// Client for the read-only app server on the owner's Mac (agentic-trader/server/API.md), reached over WireGuard.
struct APIClient: Sendable {
    let baseURL: URL
    let token: String
    let session: URLSession

    /// Short, so being off the VPN turns into the offline banner quickly.
    static let timeout: TimeInterval = 10

    init(baseURL: URL, token: String, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    static func makeDecoder() -> JSONDecoder { JSONDecoder() }

    // MARK: Endpoints

    /// `GET /v1/health`, the only call without the token.
    func health() async throws(APIError) -> Health {
        try await get("v1/health", authenticated: false)
    }

    func overview() async throws(APIError) -> Overview { try await get("v1/overview") }

    func holdings() async throws(APIError) -> Holdings { try await get("v1/holdings") }

    func symbol(_ symbol: String) async throws(APIError) -> SymbolDetail {
        try await get(["v1", "symbols", Self.checked(symbol)])
    }

    func bars(_ symbol: String, range: BarRange) async throws(APIError) -> Bars {
        try await get(
            ["v1", "bars", Self.checked(symbol)], query: [URLQueryItem(name: "range", value: range.rawValue)])
    }

    func quotes(_ symbols: [String]) async throws(APIError) -> Quotes {
        let checked = try symbols.map { symbol throws(APIError) in try Self.checked(symbol) }
        let list = checked.joined(separator: ",")
        return try await get("v1/quotes", query: [URLQueryItem(name: "symbols", value: list)])
    }

    /// A symbol goes into the URL only if it matches `^[A-Z0-9.]+$` and has a letter or digit, so it can't add a path
    /// segment (`/`), a query (`?`) or a dot segment (`..`). It's still appended as one encoded path component.
    static func checked(_ symbol: String) throws(APIError) -> String {
        let allowed = symbol.unicodeScalars.allSatisfy {
            ("A"..."Z").contains($0) || ("0"..."9").contains($0) || $0 == "."
        }
        guard !symbol.isEmpty, allowed, symbol.contains(where: { $0 != "." }) else { throw .badRequest }
        return symbol
    }

    func activity(days: Int = 7, kind: ActivityKind? = nil) async throws(APIError) -> Activity {
        var query = [URLQueryItem(name: "days", value: String(days))]
        if let kind { query.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
        return try await get("v1/activity", query: query)
    }

    func plan() async throws(APIError) -> Plan { try await get("v1/plan") }

    /// `POST /v1/devices`. The server answers `{"ok": true}` and never echoes the token.
    func registerDevice(token deviceToken: String, environment: DeviceEnvironment) async throws(APIError)
        -> OKResponse {
        var request = makeRequest("v1/devices", query: [], authenticated: true)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body = ["token": deviceToken, "environment": environment.rawValue]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        return try await send(request)
    }

    // MARK: Plumbing

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], authenticated: Bool = true)
        async throws(APIError) -> T {
        try await get(path.split(separator: "/").map(String.init), query: query, authenticated: authenticated)
    }

    private func get<T: Decodable>(_ components: [String], query: [URLQueryItem] = [], authenticated: Bool = true)
        async throws(APIError) -> T {
        try await send(makeRequest(components, query: query, authenticated: authenticated))
    }

    private func makeRequest(_ path: String, query: [URLQueryItem], authenticated: Bool) -> URLRequest {
        makeRequest(path.split(separator: "/").map(String.init), query: query, authenticated: authenticated)
    }

    /// Each component is appended as one percent-encoded path segment.
    private func makeRequest(_ components: [String], query: [URLQueryItem], authenticated: Bool) -> URLRequest {
        var url = baseURL
        for component in components {
            url = url.appending(component: component, directoryHint: .notDirectory)
        }
        if !query.isEmpty {
            url.append(queryItems: query)
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if authenticated {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func send<T: Decodable>(_ request: URLRequest) async throws(APIError) -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            // URLError (no route, timeout, refused, offline) and anything else at the transport level.
            throw .unreachable
        }
        guard let http = response as? HTTPURLResponse else { throw .unreachable }
        switch http.statusCode {
        case 200..<300:
            break
        case 401:
            throw .unauthorized
        default:
            throw .server(http.statusCode)
        }
        do {
            return try Self.makeDecoder().decode(T.self, from: data)
        } catch {
            throw .decoding
        }
    }
}
