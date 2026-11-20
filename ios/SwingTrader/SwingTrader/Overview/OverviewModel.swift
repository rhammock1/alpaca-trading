import Foundation

/// Everything the Overview shows, as text, from one `/v1/overview` response. Sleeve money only: the raw paper-account
/// equity is never read here (it's on the Settings "Paper account" line).
struct OverviewModel: Equatable {
    struct Pill: Equatable, Identifiable {
        let text: String
        let icon: String?
        /// `nil`: neutral pill with no dot.
        let tone: Tone?
        var id: String { text }
    }

    struct Tile: Equatable, Identifiable {
        let label: String
        let value: String
        let sub: String
        /// 0…1 for the spend meter.
        var meter: Double?
        var warning: Bool = false
        var id: String { label }
    }

    struct AllocationSegment: Equatable, Identifiable {
        let label: String
        /// Share of the sleeve, 0…100.
        let pct: Double
        /// Index into `Theme.allocationSlots`; `nil` for cash.
        let colorIndex: Int?
        /// `SPY 22%`.
        let legend: String
        var id: String { label }
    }

    /// Every number on Overview is the sleeve's, not the paper account's.
    let heroLabel = "Sleeve value"
    let hero: String
    let sleeveMessage: String?
    let dayLine: Delta?
    let sinceStart: String
    let sinceStartPositive: Direction
    let pills: [Pill]
    let tiles: [Tile]
    let allocation: [AllocationSegment]
    let allocationNote: String?
    let performance: PerformanceModel
    let asOf: Date?
    let stale: Bool

    init(_ o: Overview) {
        let sleeveKnown = o.sleeve.state == .ok
        hero = sleeveKnown ? Formatters.currency(o.sleeve.equityUsd) : Formatters.dash
        sleeveMessage = sleeveKnown ? nil : (o.sleeve.message ?? "Sleeve unknown")

        if sleeveKnown, let usd = o.today.changeUsd, usd.isFinite {
            let direction = Direction(usd)
            let arrow = direction == .flat ? "" : direction.arrow + " "
            let pct = o.today.changePct.map { " (\(Formatters.signedPercent($0)))" } ?? ""
            let amount = Formatters.currency(abs(usd))
            dayLine = Delta(text: "\(arrow)\(amount)\(pct) today", direction: direction)
        } else {
            dayLine = nil
        }

        switch o.sinceStart.state {
        case .ok:
            let pct = Formatters.signedPercent(o.sinceStart.traderPct)
            sinceStart = "\(pct) since \(Formatters.shortDate(o.sinceStart.startDate))"
            sinceStartPositive = Direction(o.sinceStart.traderPct)
        case .pending:
            sinceStart = o.sinceStart.message ?? "Starts after the first daily report"
            sinceStartPositive = .flat
        case .unknown:
            sinceStart = o.sinceStart.message ?? o.sleeve.message ?? "Sleeve unknown"
            sinceStartPositive = .flat
        }

        pills = Self.pills(o)
        tiles = Self.tiles(o)

        if !sleeveKnown {
            allocation = []
            allocationNote = "Allocation is unknown while the sleeve is unknown."
        } else {
            var positionIndex = 0
            var segments: [AllocationSegment] = []
            for slot in o.allocation {
                guard let pct = slot.pct, pct.isFinite, pct > 0 else { continue }
                let index: Int?
                if slot.kind == .cash {
                    index = nil
                } else {
                    index = positionIndex
                    positionIndex += 1
                }
                let whole = Int(pct.rounded(.toNearestOrAwayFromZero))
                segments.append(
                    AllocationSegment(
                        label: slot.label, pct: pct, colorIndex: index, legend: "\(slot.label) \(whole)%"))
            }
            allocation = segments
            allocationNote = segments.isEmpty ? "Nothing invested yet." : nil
        }

        let emptyMessage: String? = switch o.sinceStart.state {
        case .pending: o.sinceStart.message ?? "Starts after the first daily report"
        default: o.series.isEmpty ? "No performance data yet." : nil
        }
        performance = PerformanceModel(series: o.series, emptyMessage: emptyMessage)
        asOf = o.asOfDate
        stale = o.stale
    }

    private static func pills(_ o: Overview) -> [Pill] {
        var pills: [Pill] = []
        let mode = o.status.mode.prefix(1).uppercased() + o.status.mode.dropFirst()
        let halted = o.status.killSwitch || !o.status.halts.isEmpty
        if o.status.killSwitch {
            pills.append(Pill(text: "\(mode) · kill switch on", icon: "stop.circle.fill", tone: .critical))
        } else if halted {
            pills.append(Pill(text: "\(mode) · halted", icon: "pause.circle.fill", tone: .critical))
        } else {
            pills.append(Pill(text: "\(mode) · running", icon: nil, tone: .good))
        }

        if let run = o.status.lastMonitorRun {
            let when: String
            if let date = run.date, let asOf = o.asOfDate, !Formatters.sameETDay(date, asOf) {
                when = Formatters.etWeekdayTime(date)
            } else {
                when = Formatters.etTime(run.date)
            }
            if run.ok == false {
                pills.append(
                    Pill(text: "Monitor failed \(when)", icon: "exclamationmark.triangle.fill", tone: .warning))
            } else {
                pills.append(Pill(text: "Monitor \(when)", icon: nil, tone: nil))
            }
        } else {
            pills.append(Pill(text: "No monitor run this week", icon: "exclamationmark.triangle.fill", tone: .warning))
        }

        if o.status.halts.isEmpty {
            pills.append(Pill(text: "No halts", icon: nil, tone: nil))
        } else {
            for halt in o.status.halts where halt.kind != "kill_switch" {
                let name = switch halt.kind {
                case "daily_loss": "Daily loss halt"
                case "drawdown": "Drawdown halt"
                default: "Halt"
                }
                pills.append(Pill(text: name, icon: "hand.raised.fill", tone: .critical))
            }
        }
        return pills
    }

    private static func count(_ n: Int?) -> String { n.map(String.init) ?? Formatters.dash }

    private static func tiles(_ o: Overview) -> [Tile] {
        let maxPositions = o.invested.maxPositions.map { " · max \($0)" } ?? ""
        let invested = Tile(
            label: "Invested", value: Formatters.wholeCurrency(o.invested.valueUsd),
            sub: "\(count(o.invested.positions)) positions\(maxPositions)")
        let reserve = o.cash.reserveUsd.map { "after \(Formatters.wholeCurrency($0)) reserve" } ?? "after the reserve"
        let cash = Tile(label: "Sleeve cash", value: Formatters.wholeCurrency(o.cash.availableUsd), sub: reserve)

        var meter: Double?
        if let spent = o.spend.spentUsd, let cap = o.spend.capUsd, spent.isFinite, cap.isFinite, cap > 0 {
            meter = min(max(spent / cap, 0), 1)
        }
        let spend: Tile
        if o.spend.unreadable {
            spend = Tile(
                label: "Claude spend", value: "Unreadable", sub: "treated as cap reached", meter: nil, warning: true)
        } else {
            let cap = o.spend.capUsd.map { "of \(Formatters.wholeCurrency($0)) this month" } ?? "this month"
            spend = Tile(label: "Claude spend", value: Formatters.currency(o.spend.spentUsd), sub: cap, meter: meter)
        }

        let buysCap = o.buysThisWeek.cap.map { "of \($0) allowed" } ?? "this week"
        let buys = Tile(label: "Buys this week", value: count(o.buysThisWeek.count), sub: buysCap)
        return [invested, cash, spend, buys]
    }
}

// MARK: - Performance chart

enum PerfRange: String, CaseIterable, Identifiable, Sendable {
    case oneWeek = "1W"
    case oneMonth = "1M"
    case threeMonths = "3M"
    case all = "All"

    var id: String { rawValue }

    /// Calendar days back from the newest point; `nil` for all.
    var days: Int? {
        switch self {
        case .oneWeek: 7
        case .oneMonth: 31
        case .threeMonths: 92
        case .all: nil
        }
    }
}

enum PerfSeries: String, CaseIterable, Sendable {
    case trader = "Trader"
    case spy = "SPY"
}

struct PerfPoint: Equatable, Identifiable, Sendable {
    let series: PerfSeries
    /// The ET date string, shared by both series.
    let day: String
    let date: Date
    let value: Double
    var id: String { "\(series.rawValue)-\(day)" }
}

struct ReadoutText: Equatable, Sendable {
    let date: String
    let trader: String
    let spy: String
}

/// Trader vs SPY % return since the start, on one axis. Both series are keyed by the same ET date, so a crosshair
/// reads both values for one day.
struct PerformanceModel: Equatable, Sendable {
    struct Row: Equatable, Sendable {
        let day: String
        let date: Date
        let trader: Double?
        let spy: Double?
    }

    let emptyMessage: String?
    private let allRows: [Row]

    init(series: [Overview.SeriesPoint], emptyMessage: String?) {
        self.emptyMessage = emptyMessage
        allRows = series.compactMap { point in
            guard let date = Formatters.etDate(point.date) else { return nil }
            let finite: (Double?) -> Double? = { v in v.flatMap { $0.isFinite ? $0 : nil } }
            return Row(day: point.date, date: date, trader: finite(point.traderPct), spy: finite(point.spyPct))
        }
        .sorted { $0.date < $1.date }
    }

    func rows(_ range: PerfRange) -> [Row] {
        guard let days = range.days, let last = allRows.last?.date else { return allRows }
        return allRows.filter { Formatters.etDaysBetween($0.date, last) <= days }
    }

    func points(_ range: PerfRange) -> [PerfPoint] {
        rows(range).flatMap { row -> [PerfPoint] in
            var out: [PerfPoint] = []
            if let t = row.trader { out.append(PerfPoint(series: .trader, day: row.day, date: row.date, value: t)) }
            if let s = row.spy { out.append(PerfPoint(series: .spy, day: row.day, date: row.date, value: s)) }
            return out
        }
    }

    /// Padded to include 0 and every value, so both lines and the zero line fit.
    func yDomain(_ range: PerfRange) -> ClosedRange<Double> {
        let values = points(range).map(\.value) + [0]
        let lo = values.min() ?? 0
        let hi = values.max() ?? 0
        let pad = max((hi - lo) * 0.08, 0.25)
        return (lo - pad)...(hi + pad)
    }

    func endLabel(_ series: PerfSeries, _ range: PerfRange) -> String? {
        guard let last = points(range).last(where: { $0.series == series }) else { return nil }
        return Formatters.shortSignedPercent(last.value)
    }

    func nearest(to date: Date, in range: PerfRange) -> Row? {
        rows(range).min { abs($0.date.timeIntervalSince(date)) < abs($1.date.timeIntervalSince(date)) }
    }

    func readout(_ row: Row) -> ReadoutText {
        ReadoutText(
            date: Formatters.shortDate(row.day),
            trader: Formatters.signedPercent(row.trader),
            spy: Formatters.signedPercent(row.spy))
    }
}
