import Foundation

enum PlanTag: String, Equatable, Sendable {
    case buy = "BUY"
    case trim = "TRIM"
    case exit = "EXIT"
    case hold = "HOLD"
    case rejected = "REJECTED"

    init(action: String) {
        switch action.lowercased() {
        case "buy", "add": self = .buy
        case "trim": self = .trim
        case "exit", "sell": self = .exit
        default: self = .hold
        }
    }

    var tone: Tone {
        switch self {
        case .buy: .good
        case .trim: .warning
        case .exit, .rejected: .critical
        case .hold: .neutral
        }
    }
}

struct PlanActionRow: Equatable, Identifiable, Sendable {
    let id: String
    let tag: PlanTag
    let symbol: String
    /// `conf 0.72 · $180`.
    let detail: String
    let reason: String
    /// The symbol to open in the detail view, or `nil` when there's no usable symbol (an unreadable rejection).
    let link: String?
}

/// The latest weekly review: market view, actions (accepted, then the ones the code rejected), research list.
struct PlanModel: Equatable, Sendable {
    let header: String
    /// Set for `none` / `unreadable`.
    let message: String?
    let marketView: String?
    let actions: [PlanActionRow]
    /// Symbols being researched next week; each opens the symbol detail.
    let researchNext: [String]

    init(_ plan: Plan) {
        if let review = plan.review {
            var header = "Weekly review · \(Formatters.weekdayShortDate(review.date))"
            if let cost = review.costUsd { header += " · \(Formatters.currency(cost))" }
            self.header = header
        } else {
            header = "Weekly review"
        }
        switch plan.state {
        case .ok: message = nil
        case .none: message = plan.message ?? "No plan yet. The first weekly review writes one."
        case .unreadable, .unknown: message = plan.message ?? "The plan file can't be read."
        }
        marketView = plan.marketView

        var rows = plan.actions.map { entry in
            var reason = entry.thesis ?? ""
            var extra: String?
            if let limit = entry.entry?.limitPrice {
                var text = "Buy up to \(Formatters.currency(limit))"
                if let until = entry.entry?.validUntil { text += " until \(Formatters.shortDate(until))" }
                // Already bought: show the exit plan instead.
                extra = entry.status == "filled" ? nil : text
            }
            if extra == nil, let exit = entry.exitPlan, exit.stop != nil || exit.target != nil {
                extra = "Stop \(Formatters.currency(exit.stop)) · target \(Formatters.currency(exit.target))"
            }
            if let extra { reason = reason.isEmpty ? extra : "\(reason) \(extra)" }
            return PlanActionRow(
                id: entry.entryId, tag: PlanTag(action: entry.action), symbol: entry.symbol,
                detail: Self.detail(confidence: entry.confidence, targetUsd: entry.targetUsd), reason: reason,
                link: Self.link(entry.symbol))
        }
        for (index, rejected) in plan.rejected.enumerated() {
            var reasons = rejected.reasons
            if let first = reasons.first { reasons[0] = first.prefix(1).uppercased() + first.dropFirst() }
            rows.append(PlanActionRow(
                id: "rejected-\(index)", tag: .rejected, symbol: rejected.symbol ?? "Unreadable action",
                detail: Self.detail(confidence: rejected.confidence, targetUsd: rejected.targetUsd),
                reason: reasons.joined(separator: " · "), link: Self.link(rejected.symbol)))
        }
        actions = rows
        researchNext = plan.researchNext
    }

    /// A symbol the API client will accept in a URL, else `nil` (then the row isn't tappable).
    static func link(_ symbol: String?) -> String? {
        guard let symbol, (try? APIClient.checked(symbol)) != nil else { return nil }
        return symbol
    }

    private static func detail(confidence: Double?, targetUsd: Double?) -> String {
        var parts: [String] = []
        if let confidence { parts.append("conf \(Formatters.confidence(confidence))") }
        if let targetUsd { parts.append(Formatters.wholeCurrency(targetUsd)) }
        return parts.joined(separator: " · ")
    }
}
