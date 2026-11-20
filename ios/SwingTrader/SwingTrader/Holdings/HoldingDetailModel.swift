import Foundation

/// A horizontal reference line on the price chart.
struct RuleLine: Equatable, Identifiable, Sendable {
    enum Kind: Equatable, Sendable {
        case target, cost, stop
    }

    let kind: Kind
    let value: Double
    var id: String { label }

    var label: String {
        switch kind {
        case .target: "Target"
        case .cost: "Cost"
        case .stop: "Stop"
        }
    }
}

struct PricePoint: Equatable, Identifiable, Sendable {
    let date: Date
    let close: Double
    var id: Date { date }
}

struct FillMark: Equatable, Identifiable, Sendable {
    enum Side: Equatable, Sendable {
        case buy, sell
    }

    let id: String
    let date: Date
    let price: Double
    let side: Side
}

struct Fact: Equatable, Identifiable, Sendable {
    let label: String
    let value: String
    var id: String { label }
}

/// One symbol's detail: header, price chart (with cost/stop/target lines and fill markers), facts, thesis, sources.
/// Built from the symbol detail, the holdings row (for the stop/target the trader acts on) and the selected bars.
/// Also used for symbols that aren't held (Plan actions and the research list): then there's no position, so the
/// price is the last close, there's no cost line, and the facts are the plan entry's instead of the position's.
struct HoldingDetailModel: Equatable, Sendable {
    /// A position exists (from the holdings row or the symbol detail).
    let isHeld: Bool
    let title: String
    let name: String?
    let price: String
    let positionChange: Delta?
    let pricePoints: [PricePoint]
    let fillMarks: [FillMark]
    let ruleLines: [RuleLine]
    let yDomain: ClosedRange<Double>
    let facts: [Fact]
    let thesisTitle: String
    let thesis: String?
    let sources: [Source]
    let feedNote: String?

    init(symbol: String, detail: SymbolDetail?, holding: Position?, bars: Bars?) {
        let position = holding ?? detail?.position
        isHeld = position != nil
        title = symbol
        name = detail?.name ?? position?.name

        let lastClose = bars?.bars.last?.c
        price = Formatters.currency(position?.price ?? lastClose)
        positionChange = position?.unrealizedPct.map { Delta.percent($0, suffix: " on position") }

        pricePoints = (bars?.bars ?? []).compactMap { bar in
            guard let date = bar.date, let close = bar.c, close.isFinite else { return nil }
            return PricePoint(date: date, close: close)
        }

        let stop = holding?.plan?.stop ?? detail?.plan?.exitPlan?.stop
        let target = holding?.plan?.target ?? detail?.plan?.exitPlan?.target
        let reviewBy = holding?.plan?.reviewBy ?? detail?.plan?.exitPlan?.reviewBy
        var lines: [RuleLine] = []
        if let target, target.isFinite { lines.append(RuleLine(kind: .target, value: target)) }
        if let cost = position?.avgCost, cost.isFinite { lines.append(RuleLine(kind: .cost, value: cost)) }
        if let stop, stop.isFinite { lines.append(RuleLine(kind: .stop, value: stop)) }
        ruleLines = lines

        // Fills inside the bars' window only, so a marker never stretches the x axis.
        if let first = pricePoints.first?.date, let last = pricePoints.last?.date {
            let windowEnd = last.addingTimeInterval(bars?.timeframe == "1Day" ? 86_400 : 1_800)
            fillMarks = (detail?.fills ?? []).compactMap { fill in
                guard let date = fill.date, let price = fill.price, price.isFinite,
                      date >= first, date < windowEnd else { return nil }
                return FillMark(
                    id: fill.orderId ?? fill.time, date: date, price: price,
                    side: fill.side.lowercased() == "sell" ? .sell : .buy)
            }
        } else {
            fillMarks = []
        }

        let values = pricePoints.map(\.close) + lines.map(\.value) + fillMarks.map(\.price)
        if let lo = values.min(), let hi = values.max() {
            let pad = max((hi - lo) * 0.06, max(abs(hi) * 0.002, 0.01))
            yDomain = (lo - pad)...(hi + pad)
        } else {
            yDomain = 0...1
        }

        var facts: [Fact] = []
        if let position {
            facts += [
                Fact(label: "Shares", value: Formatters.quantity(position.qty)),
                Fact(label: "Avg cost", value: Formatters.currency(position.avgCost)),
                Fact(label: "Value", value: Formatters.currency(position.valueUsd)),
            ]
        } else if let plan = detail?.plan, plan.status != "filled", let limit = plan.entry?.limitPrice {
            // Not bought yet: the entry the trader is waiting for.
            facts.append(Fact(label: "Buy up to", value: Formatters.currency(limit)))
            if let until = plan.entry?.validUntil {
                facts.append(Fact(label: "Valid until", value: Formatters.shortDate(until)))
            }
        }
        facts += [
            Fact(label: "Stop", value: Formatters.currency(stop)),
            Fact(label: "Target", value: Formatters.currency(target)),
            Fact(label: "Review by", value: reviewBy.map(Formatters.shortDate) ?? Formatters.dash),
        ]
        self.facts = facts

        let confidence = holding?.plan?.confidence ?? detail?.plan?.confidence
        thesisTitle = confidence.map { "Claude's thesis · confidence \(Formatters.confidence($0))" }
            ?? "Claude's thesis"
        thesis = holding?.plan?.thesis ?? detail?.plan?.thesis
        let planSources = detail?.sources ?? []
        sources = planSources.isEmpty ? (holding?.plan?.sources ?? []) : planSources

        if let bars {
            var note = "\(bars.feed.uppercased()) feed"
            if bars.feedFallback { note += " (SIP refused)" }
            if bars.stale { note += " · cached" }
            feedNote = note
        } else {
            feedNote = nil
        }
    }
}
