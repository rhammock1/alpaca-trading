import Charts
import SwiftUI

/// Price line with a 10% area, cost/stop/target rule marks labeled at the trailing edge, fill markers, and a drag
/// crosshair with the close at that point.
struct PriceChart: View {
    let model: HoldingDetailModel
    let range: BarRange
    @State private var selectedDate: Date?

    private func color(_ kind: RuleLine.Kind) -> Color {
        switch kind {
        case .target: Theme.good
        case .stop: Theme.critical
        case .cost: Theme.textMuted
        }
    }

    private var selected: PricePoint? {
        guard let selectedDate else { return nil }
        return model.pricePoints.min {
            abs($0.date.timeIntervalSince(selectedDate)) < abs($1.date.timeIntervalSince(selectedDate))
        }
    }

    private var intraday: Bool { range == .oneDay || range == .oneWeek }

    private func axisLabel(_ date: Date) -> String {
        range == .oneDay ? Formatters.etTime(date) : Formatters.shortDate(Formatters.etDayKey(date))
    }

    var body: some View {
        if model.pricePoints.isEmpty {
            Text("No price data for this range.")
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
                .frame(maxWidth: .infinity, minHeight: 150)
        } else {
            chart.frame(height: 170)
        }
    }

    private var chart: some View {
        let domain = model.yDomain
        let firstDate = model.pricePoints.first?.date ?? .distantPast
        let lastDate = model.pricePoints.last?.date ?? .distantFuture
        return Chart {
            ForEach(model.pricePoints) { point in
                AreaMark(
                    x: .value("Time", point.date),
                    yStart: .value("Base", domain.lowerBound),
                    yEnd: .value("Price", point.close))
                    .foregroundStyle(Theme.trader.opacity(0.10))
            }
            ForEach(model.pricePoints) { point in
                LineMark(x: .value("Time", point.date), y: .value("Price", point.close))
                    .foregroundStyle(Theme.trader)
                    .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            }
            ForEach(model.ruleLines) { line in
                // Bounded to the data so the trailing label sits in the reserved end padding.
                RuleMark(
                    xStart: .value("Start", firstDate),
                    xEnd: .value("End", lastDate),
                    y: .value(line.label, line.value))
                    .foregroundStyle(color(line.kind))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: line.kind == .cost ? [3, 3] : []))
                    .annotation(position: .trailing, alignment: .leading, spacing: 4) {
                        Text(line.label)
                            .font(.caption2)
                            .foregroundStyle(Theme.textSecondary)
                    }
            }
            ForEach(model.fillMarks) { fill in
                // An 8pt dot with a surface-colored ring.
                PointMark(x: .value("Time", fill.date), y: .value("Price", fill.price))
                    .symbolSize(196)
                    .foregroundStyle(Theme.card)
                PointMark(x: .value("Time", fill.date), y: .value("Price", fill.price))
                    .symbolSize(100)
                    .foregroundStyle(fill.side == .buy ? Theme.good : Theme.critical)
                    .accessibilityLabel(fill.side == .buy ? "Buy" : "Sell")
                    .accessibilityValue(Formatters.currency(fill.price))
            }
            if let point = selected {
                RuleMark(x: .value("Time", point.date))
                    .foregroundStyle(Theme.textMuted)
                    .lineStyle(StrokeStyle(lineWidth: 1))
                    .annotation(
                        position: .top, spacing: 0,
                        overflowResolution: .init(x: .fit(to: .chart), y: .disabled)
                    ) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(intraday ? Formatters.etWeekdayTime(point.date)
                                : Formatters.shortDate(Formatters.etDayKey(point.date)))
                                .foregroundStyle(Theme.textMuted)
                            Text(Formatters.currency(point.close))
                                .fontWeight(.semibold)
                                .monospacedDigit()
                                .foregroundStyle(Theme.textPrimary)
                        }
                        .font(.caption2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(Theme.grid, in: .rect(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border))
                    }
            }
        }
        .chartYScale(domain: domain)
        .chartXScale(range: .plotDimension(startPadding: 2, endPadding: 50))
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 1)).foregroundStyle(Theme.grid)
                AxisValueLabel {
                    if let v = value.as(Double.self) {
                        Text(Formatters.wholeCurrency(v))
                            .font(.caption2)
                            .foregroundStyle(Theme.textMuted)
                    }
                }
            }
        }
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 3)) { value in
                AxisValueLabel {
                    if let date = value.as(Date.self) {
                        Text(axisLabel(date))
                            .font(.caption2)
                            .foregroundStyle(Theme.textMuted)
                    }
                }
            }
        }
        .chartXSelection(value: $selectedDate)
    }
}
