import Foundation

// Codable types for the app server's JSON API. The contract is agentic-trader/server/API.md, and the recorded
// responses in SwingTraderTests/Fixtures (copied by scripts/sync-fixtures.sh) must decode with no field dropped.
//
// Conventions:
// - Every number can be null when unknown, so money and percent fields are optional. The UI shows a dash or the state
//   message, never 0.
// - Times stay ISO strings (`asOf`, `time`, `t`, ...) with a parsed `Date?` beside them. A malformed time from the
//   journal then costs one label, not the whole response.
// - Dates (`YYYY-MM-DD`, ET) stay strings.
// - Closed sets the app branches on are enums with an `unknown` fallback, so a new server value doesn't break decoding.

/// A string enum that decodes values it doesn't know as `unknownCase` instead of failing.
protocol LenientStringEnum: RawRepresentable, Codable, Sendable, Hashable where RawValue == String {
    static var unknownCase: Self { get }
}

extension LenientStringEnum {
    init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? Self.unknownCase
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

// MARK: - Shared

struct Source: Codable, Sendable, Hashable, Identifiable {
    enum Kind: String, LenientStringEnum {
        case web, sec, fred, news, other, unknown
        static let unknownCase = Kind.unknown
    }

    let id: String
    let type: Kind
    let label: String
    let title: String?
    let url: String?

    /// The page to open in-app; `nil` for news (headline only) and unparseable URLs.
    var link: URL? {
        guard let url, let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else { return nil }
        return parsed
    }
}

struct Health: Codable, Sendable, Hashable {
    let ok: Bool
}

/// `{"ok": true}` from `POST /v1/devices`.
typealias OKResponse = Health

enum DeviceEnvironment: String, Codable, Sendable {
    case sandbox, production
}

// MARK: - GET /v1/overview

struct Overview: Codable, Sendable, Hashable {
    struct Sleeve: Codable, Sendable, Hashable {
        enum State: String, LenientStringEnum {
            case ok, unknown
            static let unknownCase = State.unknown
        }

        let state: State
        let reasons: [String]
        let message: String?
        let startingCapitalUsd: Double?
        let equityUsd: Double?
        let cashUsd: Double?
        let investedUsd: Double?
        let openBuyUsd: Double?
    }

    struct Today: Codable, Sendable, Hashable {
        let changeUsd: Double?
        let changePct: Double?
    }

    struct SinceStart: Codable, Sendable, Hashable {
        enum State: String, LenientStringEnum {
            case ok, unknown, pending
            static let unknownCase = State.unknown
        }

        let state: State
        let message: String?
        let startDate: String?
        let traderPct: Double?
        let spyPct: Double?
        let spyPriceApprox: Bool?
    }

    struct SeriesPoint: Codable, Sendable, Hashable {
        let date: String
        let traderPct: Double?
        let spyPct: Double?
    }

    struct Halt: Codable, Sendable, Hashable {
        let kind: String
        let since: String?
        let reason: String?

        var sinceDate: Date? { ISOTime.parse(since) }
    }

    struct MonitorRun: Codable, Sendable, Hashable {
        let at: String?
        let mode: String?
        let ok: Bool?
        let halted: String?
        let error: String?
        let submitted: Int?

        var date: Date? { ISOTime.parse(at) }
    }

    struct Status: Codable, Sendable, Hashable {
        let mode: String
        let killSwitch: Bool
        let halts: [Halt]
        let lastMonitorRun: MonitorRun?
    }

    struct Invested: Codable, Sendable, Hashable {
        let valueUsd: Double?
        let positions: Int?
        let maxPositions: Int?
    }

    struct Cash: Codable, Sendable, Hashable {
        let sleeveCashUsd: Double?
        let reserveUsd: Double?
        let availableUsd: Double?
    }

    struct Spend: Codable, Sendable, Hashable {
        let month: String
        let spentUsd: Double?
        let capUsd: Double?
        let unreadable: Bool
    }

    struct BuysThisWeek: Codable, Sendable, Hashable {
        let count: Int?
        let cap: Int?
        let symbols: [String]
        let weekStart: String?
    }

    struct AllocationSlot: Codable, Sendable, Hashable {
        enum Kind: String, LenientStringEnum {
            case position, cash, unknown
            static let unknownCase = Kind.unknown
        }

        let label: String
        let kind: Kind
        let valueUsd: Double?
        let pct: Double?
    }

    let asOf: String
    let stale: Bool
    let sleeve: Sleeve
    let today: Today
    let sinceStart: SinceStart
    let series: [SeriesPoint]
    let status: Status
    let invested: Invested
    let cash: Cash
    let spend: Spend
    let buysThisWeek: BuysThisWeek
    let allocation: [AllocationSlot]
    let paperAccountEquity: Double?

    var asOfDate: Date? { ISOTime.parse(asOf) }
}

// MARK: - GET /v1/holdings

struct HoldingPlan: Codable, Sendable, Hashable {
    let entryId: String
    let action: String
    let origin: String?
    let stop: Double?
    let target: Double?
    let reviewBy: String?
    let thesis: String?
    let confidence: Double?
    let sources: [Source]
}

struct PriceRange: Codable, Sendable, Hashable {
    let stop: Double?
    let target: Double?
    let price: Double?
    /// 0 at the stop, 1 at the target, clamped. `nil` without both.
    let position: Double?
}

/// A held position. Holdings rows carry `plan` and `range`; the symbol detail's position has neither.
struct Position: Codable, Sendable, Hashable, Identifiable {
    let symbol: String
    let name: String?
    let qty: Double?
    let avgCost: Double?
    let price: Double?
    let valueUsd: Double?
    let costUsd: Double?
    let unrealizedUsd: Double?
    let unrealizedPct: Double?
    let dayChangeUsd: Double?
    let dayChangePct: Double?
    let plan: HoldingPlan?
    let range: PriceRange?

    var id: String { symbol }
}

struct PendingEntry: Codable, Sendable, Hashable, Identifiable {
    enum Status: String, LenientStringEnum {
        case waiting
        case atLimit = "at_limit"
        case noPrice = "no_price"
        case unknown
        static let unknownCase = Status.unknown
    }

    let entryId: String
    let symbol: String
    let name: String?
    let action: String
    let limitPrice: Double?
    let validUntil: String?
    let targetUsd: Double?
    let price: Double?
    let status: Status
    let confidence: Double?
    let thesis: String?

    var id: String { entryId }
}

struct Holdings: Codable, Sendable, Hashable {
    let asOf: String
    let stale: Bool
    let sortedBy: String?
    let positions: [Position]
    let pending: [PendingEntry]

    var asOfDate: Date? { ISOTime.parse(asOf) }
}

// MARK: - GET /v1/symbols/:symbol and GET /v1/plan

struct PlanEntry: Codable, Sendable, Hashable, Identifiable {
    struct Entry: Codable, Sendable, Hashable {
        let limitPrice: Double?
        let validUntil: String?
    }

    struct ExitPlan: Codable, Sendable, Hashable {
        let stop: Double?
        let target: Double?
        let reviewBy: String?
    }

    let entryId: String
    let symbol: String
    let action: String
    let status: String
    let origin: String?
    let createdAt: String?
    let targetUsd: Double?
    let confidence: Double?
    let thesis: String?
    let entry: Entry?
    let exitPlan: ExitPlan?
    let sources: [Source]

    var id: String { entryId }
    var createdDate: Date? { ISOTime.parse(createdAt) }
}

struct Fill: Codable, Sendable, Hashable {
    let time: String
    let side: String
    let qty: Double?
    let price: Double?
    let kind: String?
    let orderId: String?

    var date: Date? { ISOTime.parse(time) }
}

struct SymbolDetail: Codable, Sendable, Hashable {
    let asOf: String
    let stale: Bool
    let symbol: String
    let name: String?
    let position: Position?
    let plan: PlanEntry?
    let fills: [Fill]
    let sources: [Source]
}

struct Plan: Codable, Sendable, Hashable {
    enum State: String, LenientStringEnum {
        case ok, none, unreadable, unknown
        static let unknownCase = State.unknown
    }

    struct Review: Codable, Sendable, Hashable {
        let id: String
        let createdAt: String?
        let date: String?
        let costUsd: Double?
    }

    struct Rejected: Codable, Sendable, Hashable {
        let symbol: String?
        let action: String?
        let confidence: Double?
        let targetUsd: Double?
        let reasons: [String]
    }

    let asOf: String
    let state: State
    let message: String?
    let review: Review?
    let marketView: String?
    let notes: String?
    let researchNext: [String]
    let actions: [PlanEntry]
    let rejected: [Rejected]
}

// MARK: - GET /v1/activity

enum ActivityKind: String, LenientStringEnum {
    case order, alert, checkin, rejected, info, unknown
    static let unknownCase = ActivityKind.unknown
}

struct ActivityItem: Codable, Sendable, Hashable, Identifiable {
    let id: String
    let time: String
    let kind: ActivityKind
    let title: String
    let body: String?

    var date: Date? { ISOTime.parse(time) }
}

struct Activity: Codable, Sendable, Hashable {
    let asOf: String
    let days: Int?
    let kind: ActivityKind?
    let items: [ActivityItem]
}

// MARK: - GET /v1/bars/:symbol and GET /v1/quotes

enum BarRange: String, CaseIterable, Codable, Sendable {
    case oneDay = "1D"
    case oneWeek = "1W"
    case oneMonth = "1M"
    case threeMonths = "3M"
    case oneYear = "1Y"
}

struct Bar: Codable, Sendable, Hashable {
    let t: String
    let o: Double?
    let h: Double?
    let l: Double?
    let c: Double?
    let v: Double?

    var date: Date? { ISOTime.parse(t) }
}

struct Bars: Codable, Sendable, Hashable {
    let symbol: String
    let range: String
    let timeframe: String
    let feed: String
    let feedFallback: Bool
    let stale: Bool
    let bars: [Bar]
}

struct Quote: Codable, Sendable, Hashable {
    let symbol: String
    let price: Double?
    let prevClose: Double?
    let dayChangeUsd: Double?
    let dayChangePct: Double?
    let t: String?

    var date: Date? { ISOTime.parse(t) }
}

struct Quotes: Codable, Sendable, Hashable {
    let feed: String
    let feedFallback: Bool
    let stale: Bool
    let quotes: [Quote]
}

// MARK: - Time parsing

/// ISO-8601 UTC times as the server writes them, with or without fractional seconds.
enum ISOTime {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let whole = Date.ISO8601FormatStyle()

    static func parse(_ string: String?) -> Date? {
        guard let string else { return nil }
        if let date = try? fractional.parse(string) { return date }
        return try? whole.parse(string)
    }
}
