import SwiftUI

extension BarRange: Identifiable {
    var id: String { rawValue }
}

/// One symbol: price and P&L, the price chart with cost/stop/target, facts, Claude's thesis and its sources.
/// Opened from Holdings and from Plan; for a symbol that isn't held the position parts are simply absent.
struct HoldingDetailView: View {
    let symbol: String
    let state: AppState

    @Environment(\.apiClient) private var client
    @State private var detail: SymbolDetail?
    @State private var bars: [BarRange: Bars] = [:]
    @State private var range: BarRange = .oneMonth

    private static let factColumns = Array(repeating: GridItem(.flexible(), alignment: .leading), count: 3)

    /// The holdings row carries the stop/target the trader acts on; it updates with every holdings refresh.
    private var holding: Position? { state.holdings?.positions.first { $0.symbol == symbol } }

    private var model: HoldingDetailModel {
        HoldingDetailModel(symbol: symbol, detail: detail, holding: holding, bars: bars[range])
    }

    var body: some View {
        let m = model
        TabPage(state: state, refresh: reload) {
            header(m)
            RangeControl(options: BarRange.allCases, selection: $range) { $0.rawValue }
            PriceChart(model: m, range: range)
            if let note = m.feedNote {
                Text(note)
                    .font(.caption2)
                    .foregroundStyle(Theme.textMuted)
            }
            Card {
                LazyVGrid(columns: Self.factColumns, spacing: 8) {
                    ForEach(m.facts) { fact in
                        VStack(alignment: .leading, spacing: 1) {
                            Text(fact.label)
                                .font(.caption2)
                                .foregroundStyle(Theme.textMuted)
                            Text(fact.value)
                                .font(.subheadline.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(Theme.textPrimary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            Card(title: m.thesisTitle) {
                Text(m.thesis ?? (m.isHeld ? "No thesis recorded." : "Not in the current plan."))
                    .font(.footnote)
                    .lineSpacing(2)
                    .foregroundStyle(m.thesis == nil ? Theme.textSecondary : Theme.textPrimary)
            }
            SourcesList(sources: m.sources)
        }
        .navigationBarTitleDisplayMode(.inline)
        .task { await loadDetail() }
        .task(id: range) { await loadBars(range) }
    }

    private func header(_ m: HoldingDetailModel) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(m.title)
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(Theme.textPrimary)
                if let name = m.name {
                    Text(name)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(m.price)
                    .font(.system(size: 26, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
                if let change = m.positionChange {
                    Text(change.text)
                        .font(.footnote)
                        .monospacedDigit()
                        .foregroundStyle(change.direction.textColor)
                }
            }
        }
    }

    private func loadDetail() async {
        guard let client else { return }
        if let value = await state.perform({ () async throws(APIError) in try await client.symbol(symbol) }) {
            detail = value
        }
    }

    private func loadBars(_ range: BarRange) async {
        guard let client else { return }
        if let value = await state.perform({ () async throws(APIError) in
            try await client.bars(symbol, range: range)
        }) {
            bars[range] = value
        }
    }

    private func reload() async {
        guard let client else { return }
        await state.refreshHoldings(client)
        await loadDetail()
        await loadBars(range)
    }
}

#if DEBUG
#Preview("MSFT") {
    NavigationStack {
        HoldingDetailView(symbol: "MSFT", state: PreviewData.state())
    }
    .environment(\.apiClient, .fixtures())
    .preferredColorScheme(.dark)
}
#endif
