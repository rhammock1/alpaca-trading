import Foundation

/// Why a request failed. The UI maps these to states, never to alert loops:
/// `.unreachable` → offline banner, `.unauthorized` → Setup, `.server`/`.decoding` → keep the last data.
enum APIError: Error, Equatable, Sendable {
    case unauthorized
    case unreachable
    case server(Int)
    case decoding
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
        try await get("v1/symbols/\(symbol)")
    }

    func bars(_ symbol: String, range: BarRange) async throws(APIError) -> Bars {
        try await get("v1/bars/\(symbol)", query: [URLQueryItem(name: "range", value: range.rawValue)])
    }

    func quotes(_ symbols: [String]) async throws(APIError) -> Quotes {
        try await get("v1/quotes", query: [URLQueryItem(name: "symbols", value: symbols.joined(separator: ","))])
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
        try await send(makeRequest(path, query: query, authenticated: authenticated))
    }

    private func makeRequest(_ path: String, query: [URLQueryItem], authenticated: Bool) -> URLRequest {
        var url = baseURL.appending(path: path)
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
