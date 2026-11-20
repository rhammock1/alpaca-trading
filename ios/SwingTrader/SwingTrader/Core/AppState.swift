import Foundation
import Observation

/// Last good responses on disk (the app's caches directory), so a launch off the VPN still shows data.
struct ResponseCache: Sendable {
    let directory: URL

    init(directory: URL) {
        self.directory = directory
    }

    /// `Library/Caches/responses`, or `nil` if the directory can't be made (then nothing persists).
    static func appDefault() -> ResponseCache? {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        let dir = caches.appending(path: "responses", directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            return nil
        }
        return ResponseCache(directory: dir)
    }

    private func url(_ name: String) -> URL { directory.appending(path: "\(name).json") }

    func save<T: Encodable>(_ value: T, name: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? data.write(to: url(name), options: [.atomic])
    }

    func load<T: Decodable>(_ type: T.Type, name: String) -> T? {
        guard let data = try? Data(contentsOf: url(name)) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}

/// Shared app data: the last good response per screen, when it arrived, and whether the server is reachable.
///
/// Failures never clear data. Off the VPN (or with the Mac asleep) `connection` becomes `.unreachable` and the screens
/// keep showing the last data under `bannerText`. A 401 becomes `.unauthorized`, which routes to Setup; the token,
/// address and cached data all stay.
@MainActor
@Observable
final class AppState {
    enum Connection: Equatable, Sendable {
        case ok
        case unreachable(since: Date)
        case unauthorized
    }

    private(set) var overview: Overview?
    private(set) var holdings: Holdings?
    private(set) var activity: Activity?
    private(set) var plan: Plan?
    /// When the last good response arrived (any endpoint).
    private(set) var lastUpdated: Date?
    private(set) var connection: Connection = .ok
    /// The last `.server` or `.decoding` failure since the last success. The server was reachable, so no banner.
    private(set) var lastError: APIError?

    @ObservationIgnored private let cache: ResponseCache?
    @ObservationIgnored private let now: @Sendable () -> Date

    private struct Meta: Codable {
        let lastUpdated: Date?
    }

    init(cache: ResponseCache?, now: @escaping @Sendable () -> Date = { Date() }) {
        self.cache = cache
        self.now = now
        if let cache {
            overview = cache.load(Overview.self, name: "overview")
            holdings = cache.load(Holdings.self, name: "holdings")
            activity = cache.load(Activity.self, name: "activity")
            plan = cache.load(Plan.self, name: "plan")
            lastUpdated = cache.load(Meta.self, name: "meta")?.lastUpdated
        }
    }

    // MARK: Banner

    /// "Last updated 10:47 AM · can't reach the trader" while unreachable; `nil` otherwise.
    var bannerText: String? {
        guard case .unreachable = connection else { return nil }
        guard let lastUpdated else { return "Can't reach the trader" }
        let when = Formatters.sameETDay(lastUpdated, now())
            ? Formatters.etTime(lastUpdated) : Formatters.etWeekdayTime(lastUpdated)
        return "Last updated \(when) · can't reach the trader"
    }

    // MARK: Refresh

    func refreshAll(_ client: APIClient) async {
        await withDiscardingTaskGroup { group in
            group.addTask { await self.refreshOverview(client) }
            group.addTask { await self.refreshHoldings(client) }
            group.addTask { await self.refreshActivity(client) }
            group.addTask { await self.refreshPlan(client) }
        }
    }

    func refreshOverview(_ client: APIClient) async {
        if let value = await perform({ () async throws(APIError) in try await client.overview() }) {
            overview = value
            cache?.save(value, name: "overview")
        }
    }

    func refreshHoldings(_ client: APIClient) async {
        if let value = await perform({ () async throws(APIError) in try await client.holdings() }) {
            holdings = value
            cache?.save(value, name: "holdings")
        }
    }

    /// The last 7 days, all kinds; the Activity chips filter locally.
    func refreshActivity(_ client: APIClient) async {
        if let value = await perform({ () async throws(APIError) in try await client.activity(days: 7, kind: nil) }) {
            activity = value
            cache?.save(value, name: "activity")
        }
    }

    func refreshPlan(_ client: APIClient) async {
        if let value = await perform({ () async throws(APIError) in try await client.plan() }) {
            plan = value
            cache?.save(value, name: "plan")
        }
    }

    /// Runs any request (symbol detail, bars, quotes) through the same connection bookkeeping.
    /// Returns `nil` on failure; the caller keeps whatever it showed before.
    @discardableResult
    func perform<T: Sendable>(_ operation: () async throws(APIError) -> T) async -> T? {
        do {
            let value = try await operation()
            connection = .ok
            lastError = nil
            lastUpdated = now()
            cache?.save(Meta(lastUpdated: lastUpdated), name: "meta")
            return value
        } catch {
            record(error)
            return nil
        }
    }

    /// After Setup saves a new address or token.
    func resetConnection() {
        connection = .ok
        lastError = nil
    }

    private func record(_ error: APIError) {
        switch error {
        case .unreachable:
            if case .unreachable = connection { return }
            connection = .unreachable(since: now())
        case .unauthorized:
            connection = .unauthorized
        case .server, .decoding:
            // The server answered, so it's reachable; keep the data and note the error.
            if case .unreachable = connection { connection = .ok }
            lastError = error
        }
    }
}
