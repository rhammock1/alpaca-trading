import Foundation

/// Where the price sits between the stop (0) and the target (1), clamped, with the end labels.
struct RangeBarModel: Equatable, Sendable {
    let stop: Double
    let target: Double
    let position: Double
    let stopLabel: String
    let targetLabel: String

    /// `nil` without a usable stop and target. The server's `position` is used when present, else it's computed;
    /// either way it's clamped to 0…1. An unknown price sits in the middle rather than producing NaN.
    init?(_ range: PriceRange) {
        guard let stop = range.stop, let target = range.target, stop.isFinite, target.isFinite, target != stop else {
            return nil
        }
        self.stop = stop
        self.target = target
        var raw: Double
        if let server = range.position, server.isFinite {
            raw = server
        } else if let price = range.price, price.isFinite {
            raw = (price - stop) / (target - stop)
        } else {
            raw = 0.5
        }
        if !raw.isFinite { raw = 0.5 }
        position = min(max(raw, 0), 1)
        stopLabel = "stop \(Formatters.currency(stop))"
        targetLabel = "target \(Formatters.currency(target))"
    }
}

struct HoldingRow: Equatable, Identifiable, Sendable {
    let symbol: String
    let name: String
    let value: String
    /// Unrealized P&L %, e.g. `▼ 4.3%`.
    let change: Delta
    let range: RangeBarModel?
    var id: String { symbol }
}

struct PendingRow: Equatable, Identifiable, Sendable {
    let id: String
    let symbol: String
    /// `Buy up to $245.00 · valid until Dec 5`.
    let detail: String
    /// `$232 target`.
    let size: String
    /// `price $247.10 · waiting`.
    let status: String
}

struct HoldingsModel: Equatable, Sendable {
    let rows: [HoldingRow]
    let pending: [PendingRow]

    init(_ h: Holdings) {
        // Losers first; unknown P&L last. The server already sorts, but the cache may be older than the rule.
        let sorted = h.positions.enumerated().sorted { a, b in
            switch (a.element.unrealizedPct, b.element.unrealizedPct) {
            case let (x?, y?) where x != y: x < y
            case (.some, nil): true
            case (nil, .some): false
            default: a.offset < b.offset
            }
        }.map(\.element)

        rows = sorted.map { p in
            HoldingRow(
                symbol: p.symbol,
                name: p.name ?? "",
                value: Formatters.wholeCurrency(p.valueUsd),
                change: Delta.percent(p.unrealizedPct),
                range: p.range.flatMap(RangeBarModel.init))
        }

        pending = h.pending.map { e in
            let verb = e.action.lowercased() == "add" ? "Add" : "Buy"
            var detail = "\(verb) up to \(Formatters.currency(e.limitPrice))"
            if let until = e.validUntil { detail += " · valid until \(Formatters.shortDate(until))" }
            let status = switch e.status {
            case .waiting: "waiting"
            case .atLimit: "at limit"
            case .noPrice: "no price"
            case .unknown: "unknown"
            }
            let price = e.price.map { "price \(Formatters.currency($0)) · " } ?? ""
            return PendingRow(
                id: e.entryId, symbol: e.symbol, detail: detail,
                size: "\(Formatters.wholeCurrency(e.targetUsd)) target", status: price + status)
        }
    }
}
