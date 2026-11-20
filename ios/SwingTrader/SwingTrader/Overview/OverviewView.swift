import SwiftUI

/// "Am I up, and is it beating SPY?" Sleeve value, day line, status pills, performance chart, tiles, allocation.
struct OverviewView: View {
    let state: AppState
    let refresh: () async -> Void
    let openSettings: () -> Void

    @State private var range: PerfRange = .oneMonth

    var body: some View {
        NavigationStack {
            TabPage(state: state, refresh: refresh) {
                if let overview = state.overview {
                    content(OverviewModel(overview))
                } else {
                    EmptyStateView(icon: "chart.line.uptrend.xyaxis", text: "Loading the trader's sleeve…")
                }
            }
            .navigationTitle("Overview")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: openSettings) {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings")
                    .accessibilityIdentifier("settingsButton")
                }
            }
        }
    }

    @ViewBuilder private func content(_ m: OverviewModel) -> some View {
        FlowLayout(spacing: 6, lineSpacing: 6) {
            ForEach(m.pills) { PillView(pill: $0) }
        }
        .padding(.bottom, 4)

        VStack(alignment: .leading, spacing: 2) {
            Text("Account value")
                .font(.caption)
                .foregroundStyle(Theme.textMuted)
            Text(m.hero)
                .font(.system(size: 46, weight: .semibold))
                .monospacedDigit()
                .tracking(-1)
                .foregroundStyle(Theme.textPrimary)
                .minimumScaleFactor(0.6)
                .lineLimit(1)
                .accessibilityIdentifier("heroValue")
            if let message = m.sleeveMessage {
                Label {
                    Text(message).foregroundStyle(Theme.textPrimary)
                } icon: {
                    Image(systemName: "questionmark.circle.fill").foregroundStyle(Theme.warning)
                }
                .font(.footnote)
                .accessibilityIdentifier("sleeveUnknown")
            }
            dayLine(m)
        }
        .padding(.bottom, 4)

        PerformanceChart(model: m.performance, range: $range)

        Grid(horizontalSpacing: 8, verticalSpacing: 8) {
            ForEach(0..<(m.tiles.count + 1) / 2, id: \.self) { row in
                GridRow {
                    ForEach(m.tiles[(row * 2)..<min(row * 2 + 2, m.tiles.count)]) { StatTile(tile: $0) }
                }
            }
        }

        AllocationBar(segments: m.allocation, note: m.allocationNote)
    }

    @ViewBuilder private func dayLine(_ m: OverviewModel) -> some View {
        let since = Text(m.sinceStart).foregroundStyle(Theme.textSecondary)
        Group {
            if let day = m.dayLine {
                let change = Text(day.text).foregroundStyle(day.direction.textColor)
                let dot = Text(" · ").foregroundStyle(Theme.textMuted)
                Text("\(change)\(dot)\(since)")
            } else {
                since
            }
        }
        .font(.footnote)
        .monospacedDigit()
    }
}

#if DEBUG
#Preview("Overview") {
    OverviewView(state: PreviewData.state(), refresh: {}, openSettings: {})
        .preferredColorScheme(.dark)
}

#Preview("Overview · sleeve unknown") {
    OverviewView(state: PreviewData.state(overview: "overview-unknown"), refresh: {}, openSettings: {})
        .preferredColorScheme(.dark)
}
#endif
