import SwiftUI

/// Positions sorted by unrealized P&L (losers first), each with its stop–target range bar, then pending plan entries.
struct HoldingsView: View {
    let state: AppState
    let refresh: () async -> Void

    @State private var path: [String] = HoldingsView.initialPath

    /// Debug screenshots: `-UITestSymbol MSFT` opens that holding's detail.
    private static var initialPath: [String] {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-UITestSymbol"), i + 1 < args.count { return [args[i + 1]] }
        #endif
        return []
    }

    var body: some View {
        NavigationStack(path: $path) {
            TabPage(state: state, refresh: refresh) {
                if let holdings = state.holdings {
                    content(HoldingsModel(holdings), holdings: holdings)
                } else {
                    EmptyStateView(icon: "chart.bar", text: "Loading holdings…")
                }
            }
            .navigationTitle("Holdings")
            .navigationDestination(for: String.self) { symbol in
                HoldingDetailView(symbol: symbol, state: state)
            }
        }
    }

    @ViewBuilder private func content(_ m: HoldingsModel, holdings: Holdings) -> some View {
        Text("Sorted by unrealized P&L, losers first")
            .font(.footnote)
            .foregroundStyle(Theme.textSecondary)

        Card {
            if m.rows.isEmpty {
                Text("No positions.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            VStack(spacing: 0) {
                ForEach(Array(m.rows.enumerated()), id: \.element.id) { index, row in
                    NavigationLink(value: row.symbol) {
                        HoldingRowView(row: row)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("holding-\(row.symbol)")
                    if index < m.rows.count - 1 {
                        Divider().overlay(Theme.grid)
                    }
                }
            }
        }

        if !m.pending.isEmpty {
            Card(title: "Pending plan entries") {
                VStack(spacing: 0) {
                    ForEach(m.pending) { PendingRowView(row: $0) }
                }
            }
        }
    }
}

struct HoldingRowView: View {
    let row: HoldingRow

    var body: some View {
        VStack(spacing: 4) {
            HStack(alignment: .center, spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.symbol)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.textPrimary)
                    Text(row.name)
                        .font(.caption2)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(row.value)
                    .font(.subheadline.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
                    .frame(width: 70, alignment: .trailing)
                Text(row.change.text)
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(row.change.direction.textColor)
                    .frame(width: 66, alignment: .trailing)
            }
            if let range = row.range {
                RangeBar(model: range)
            }
        }
        .padding(.vertical, 10)
        .contentShape(.rect)
    }
}

struct PendingRowView: View {
    let row: PendingRow

    var body: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 1) {
                Text(row.symbol)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
                Text(row.detail)
                    .font(.caption2)
                    .foregroundStyle(Theme.textMuted)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 1) {
                Text(row.size).foregroundStyle(Theme.textSecondary)
                Text(row.status).foregroundStyle(Theme.textMuted)
            }
            .font(.caption)
            .monospacedDigit()
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
#Preview("Holdings") {
    HoldingsView(state: PreviewData.state(), refresh: {})
        .environment(\.apiClient, .fixtures())
        .preferredColorScheme(.dark)
}
#endif
