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

    func remove(name: String) {
        try? FileManager.default.removeItem(at: url(name))
    }
}

/// Shared app data: the last good response per screen, when it arrived, and whether the server is reachable.
///
/// Failures never clear data. Off the VPN (or with the Mac asleep) `connection` becomes `.unreachable` and the screens
/// keep showing the last data under `bannerText`. A 401 becomes `.unauthorized`, which routes to Setup; the token,
/// address and cached data all stay. `.unauthorized` stays until a request succeeds or `resetConnection()`.
///
/// Every refresh is tagged with a generation. Saving or clearing Settings bumps it, so a request that was in flight
/// with the old address or token can't overwrite data or connection state for the new one.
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
    /// The last `.server` or `.decoding` failure since the last success. The server was reachable, so no offline
    /// banner; `errorBannerText` shows it instead.
    private(set) var lastError: APIError?

    @ObservationIgnored private let cache: ResponseCache?
    @ObservationIgnored private let now: @Sendable () -> Date
    /// Bumped by `resetConnection()` (and so by `applySettings`); results from older generations are dropped.
    @ObservationIgnored private var generation = 0
    /// The server the cached data came from (normalized base URL), persisted beside `lastUpdated`.
    @ObservationIgnored private var server: URL?

    private struct Meta: Codable {
        let lastUpdated: Date?
        var server: URL?
    }

    private static let screenNames = ["overview", "holdings", "activity", "plan"]

    init(cache: ResponseCache?, now: @escaping @Sendable () -> Date = { Date() }) {
        self.cache = cache
        self.now = now
        if let cache {
            overview = cache.load(Overview.self, name: "overview")
            holdings = cache.load(Holdings.self, name: "holdings")
            activity = cache.load(Activity.self, name: "activity")
            plan = cache.load(Plan.self, name: "plan")
            let meta = cache.load(Meta.self, name: "meta")
            lastUpdated = meta?.lastUpdated
            server = meta?.server
        }
    }

    // MARK: Settings

    /// Call after Settings are saved or cleared, and at launch, with `settings.baseURL`.
    ///
    /// A different server (or none) drops every cached response and `lastUpdated`, in memory and on disk, so one
    /// server's data is never shown as another's. Either way the connection is reset and in-flight requests are
    /// ignored.
    func applySettings(server newServer: URL?) {
        if newServer != server || newServer == nil {
            overview = nil
            holdings = nil
            activity = nil
            plan = nil
            lastUpdated = nil
            lastError = nil
            if let cache {
                for name in Self.screenNames { cache.remove(name: name) }
            }
            server = newServer
            saveMeta()
        }
        resetConnection()
    }

    private func saveMeta() {
        cache?.save(Meta(lastUpdated: lastUpdated, server: server), name: "meta")
    }

    #if DEBUG
    /// Previews only: show these responses without a server.
    func seedForPreview(overview: Overview?, holdings: Holdings?, activity: Activity?, plan: Plan?) {
        self.overview = overview
        self.holdings = holdings
        self.activity = activity
        self.plan = plan
    }
    #endif

    // MARK: Banner

    /// "Last updated 10:47 AM · can't reach the trader" while unreachable; `nil` otherwise.
    var bannerText: String? {
        guard case .unreachable = connection else { return nil }
        guard let lastUpdated else { return "Can't reach the trader" }
        let when = Formatters.sameETDay(lastUpdated, now())
            ? Formatters.etTime(lastUpdated) : Formatters.etWeekdayTime(lastUpdated)
        return "Last updated \(when) · can't reach the trader"
    }

    /// "The trader answered with an error (HTTP 502). Showing last data." while the last request failed with an
    /// answer from the server. `nil` after a success, and while unreachable or unauthorized (those have their own UI).
    var errorBannerText: String? {
        guard connection == .ok, let lastError else { return nil }
        return "\(lastError.summary) Showing last data."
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
    /// A result (or error) from before the latest `resetConnection()` is dropped and returns `nil`.
    @discardableResult
    func perform<T: Sendable>(_ operation: () async throws(APIError) -> T) async -> T? {
        let started = generation
        do {
            let value = try await operation()
            guard started == generation else { return nil }
            connection = .ok
            lastError = nil
            lastUpdated = now()
            saveMeta()
            return value
        } catch {
            guard started == generation else { return nil }
            record(error)
            return nil
        }
    }

    /// After Setup or Settings save a new address or token. Requests already in flight are ignored when they finish.
    func resetConnection() {
        generation += 1
        connection = .ok
        lastError = nil
    }

    private func record(_ error: APIError) {
        switch error {
        case .unreachable:
            // A rejected token stays rejected until a request succeeds or Settings change.
            if connection == .unauthorized { return }
            if case .unreachable = connection { return }
            connection = .unreachable(since: now())
        case .unauthorized:
            connection = .unauthorized
        case .server, .decoding, .badRequest:
            // The server answered, so it's reachable; keep the data and note the error.
            if case .unreachable = connection { connection = .ok }
            lastError = error
        }
    }
}
