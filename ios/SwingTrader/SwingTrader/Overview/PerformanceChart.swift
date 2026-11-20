import Charts
import SwiftUI

/// Trader vs SPY % return since the start, on one axis. Legend above, end labels at the right, and a drag crosshair
/// that reads both values for the touched day.
struct PerformanceChart: View {
    let model: PerformanceModel
    @Binding var range: PerfRange
    @State private var selectedDate: Date?

    private func color(_ series: PerfSeries) -> Color {
        series == .trader ? Theme.trader : Theme.spy
    }

    var body: some View {
        Card(title: "Return since start vs. holding SPY") {
            HStack(spacing: 14) {
                ForEach(PerfSeries.allCases, id: \.self) { series in
                    HStack(spacing: 5) {
                        Capsule().fill(color(series)).frame(width: 14, height: 2)
                        Text(series.rawValue)
                    }
                }
            }
            .font(.caption)
            .foregroundStyle(Theme.textSecondary)

            RangeControl(options: PerfRange.allCases, selection: $range) { $0.rawValue }

            if let message = model.emptyMessage {
                Label {
                    Text(message).foregroundStyle(Theme.textSecondary)
                } icon: {
                    Image(systemName: "clock").foregroundStyle(Theme.textMuted)
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, minHeight: 100)
            } else {
                chart
                    .frame(height: 150)
            }
        }
    }

    private var selectedRow: PerformanceModel.Row? {
        selectedDate.flatMap { model.nearest(to: $0, in: range) }
    }

    private var chart: some View {
        let points = model.points(range)
        let domain = model.yDomain(range)
        return Chart {
            ForEach(points.filter { $0.series == .trader }) { point in
                AreaMark(
                    x: .value("Date", point.date),
                    yStart: .value("Base", domain.lowerBound),
                    yEnd: .value("Return", point.value),
                    series: .value("Series", "area"))
                    .foregroundStyle(Theme.trader.opacity(0.10))
            }
            ForEach(PerfSeries.allCases, id: \.self) { series in
                ForEach(points.filter { $0.series == series }) { point in
                    LineMark(
                        x: .value("Date", point.date),
                        y: .value("Return", point.value),
                        series: .value("Series", series.rawValue))
                        .foregroundStyle(color(series))
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                    }
                if let last = points.last(where: { $0.series == series }) {
                    PointMark(x: .value("Date", last.date), y: .value("Return", last.value))
                        .symbolSize(100)
                        .foregroundStyle(Theme.card)
                    PointMark(x: .value("Date", last.date), y: .value("Return", last.value))
                        .symbolSize(45)
                        .foregroundStyle(color(series))
                        .annotation(position: .trailing, alignment: .leading, spacing: 4) {
                            Text(model.endLabel(series, range) ?? "")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(Theme.textPrimary)
                        }
                }
            }
            if let row = selectedRow {
                RuleMark(x: .value("Date", row.date))
                    .foregroundStyle(Theme.textMuted)
                    .lineStyle(StrokeStyle(lineWidth: 1))
                    .annotation(
                        position: .top, spacing: 0,
                        overflowResolution: .init(x: .fit(to: .chart), y: .disabled)
                    ) {
                        readout(model.readout(row))
                    }
            }
        }
        .chartYScale(domain: domain)
        .chartXScale(range: .plotDimension(startPadding: 2, endPadding: 46))
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 1)).foregroundStyle(Theme.grid)
                AxisValueLabel {
                    if let v = value.as(Double.self) {
                        Text(Formatters.shortSignedPercent(v))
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
                        Text(Formatters.shortDate(Formatters.etDayKey(date)))
                            .font(.caption2)
                            .foregroundStyle(Theme.textMuted)
                    }
                }
            }
        }
        .chartXSelection(value: $selectedDate)
        .accessibilityElement()
        .accessibilityLabel("Return since start")
        .accessibilityValue(
            "Trader \(model.endLabel(.trader, range) ?? Formatters.dash), "
                + "SPY \(model.endLabel(.spy, range) ?? Formatters.dash)")
    }

    private func readout(_ text: ReadoutText) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(text.date).foregroundStyle(Theme.textMuted)
            readoutRow(.trader, text.trader)
            readoutRow(.spy, text.spy)
        }
        .font(.caption2)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(Theme.grid, in: .rect(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border))
    }

    private func readoutRow(_ series: PerfSeries, _ value: String) -> some View {
        HStack(spacing: 6) {
            Capsule().fill(color(series)).frame(width: 8, height: 2)
            Text(series.rawValue).foregroundStyle(Theme.textPrimary)
            Spacer(minLength: 8)
            Text(value).fontWeight(.semibold).monospacedDigit().foregroundStyle(Theme.textPrimary)
        }
    }
}
