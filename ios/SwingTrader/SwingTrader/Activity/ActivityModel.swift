import Foundation

/// The Activity chips. The cache holds 7 days of every kind, so filtering is local.
enum ActivityFilter: String, CaseIterable, Identifiable, Sendable {
    case all, orders, alerts, checkins, rejected

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: "All"
        case .orders: "Orders"
        case .alerts: "Alerts"
        case .checkins: "Check-ins"
        case .rejected: "Rejected"
        }
    }

    /// `nil` for All (which also shows `info` and unknown kinds).
    var kind: ActivityKind? {
        switch self {
        case .all: nil
        case .orders: .order
        case .alerts: .alert
        case .checkins: .checkin
        case .rejected: .rejected
        }
    }
}

struct ActivityRow: Equatable, Identifiable, Sendable {
    let id: String
    let title: String
    let body: String?
    /// `10:46` ET.
    let time: String
    /// SF Symbol.
    let icon: String
    let tone: Tone
}

struct ActivityDay: Equatable, Identifiable, Sendable {
    /// `Today`, `Yesterday`, `Monday`, or `Nov 24` for older days.
    let title: String
    let rows: [ActivityRow]
    var id: String { title }
}

struct ActivityModel: Equatable, Sendable {
    private let source: [ActivityItem]
    private let reference: Date?

    /// Day titles are relative to the response's own clock (`asOf`).
    init(_ activity: Activity) {
        source = activity.items
        reference = ISOTime.parse(activity.asOf)
    }

    func items(_ filter: ActivityFilter) -> [ActivityItem] {
        guard let kind = filter.kind else { return source }
        return source.filter { $0.kind == kind }
    }

    func sections(_ filter: ActivityFilter) -> [ActivityDay] {
        var order: [String] = []
        var groups: [String: [ActivityRow]] = [:]
        var dates: [String: Date] = [:]
        for item in items(filter) {
            let key = item.date.map(Formatters.etDayKey) ?? "unknown"
            if groups[key] == nil {
                order.append(key)
                dates[key] = item.date
            }
            groups[key, default: []].append(Self.row(item))
        }
        return order.map { key in
            ActivityDay(title: title(for: dates[key]), rows: groups[key] ?? [])
        }
    }

    private func title(for date: Date?) -> String {
        guard let date else { return "Earlier" }
        guard let reference else { return Formatters.shortDate(Formatters.etDayKey(date)) }
        switch Formatters.etDaysBetween(date, reference) {
        case 0: return "Today"
        case 1: return "Yesterday"
        case 2...6: return Formatters.etWeekdayName(date)
        default: return Formatters.shortDate(Formatters.etDayKey(date))
        }
    }

    static func row(_ item: ActivityItem) -> ActivityRow {
        let sold = item.title.hasPrefix("Sold")
        let bought = item.title.hasPrefix("Bought")
        let icon: String
        let tone: Tone
        switch item.kind {
        case .order:
            icon = sold ? "arrow.down" : (bought ? "arrow.up" : "doc.text")
            tone = .good
        case .alert:
            icon = sold ? "arrow.down" : "exclamationmark.triangle.fill"
            tone = .critical
        case .checkin:
            icon = "sparkles"
            tone = .accent
        case .rejected:
            icon = "exclamationmark"
            tone = .warning
        case .info, .unknown:
            icon = "info"
            tone = .neutral
        }
        return ActivityRow(
            id: item.id, title: item.title, body: item.body, time: Formatters.etClock(item.date),
            icon: icon, tone: tone)
    }
}
