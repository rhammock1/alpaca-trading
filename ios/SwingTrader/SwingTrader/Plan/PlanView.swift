import SwiftUI

/// The latest weekly review: Claude's market view, every action with its confidence and size, what the code
/// rejected and why, and what's being researched next.
struct PlanView: View {
    let state: AppState
    let refresh: () async -> Void

    var body: some View {
        NavigationStack {
            TabPage(state: state, refresh: refresh) {
                if let plan = state.plan {
                    content(PlanModel(plan))
                } else {
                    EmptyStateView(icon: "doc.text", text: "Loading the plan…")
                }
            }
            .navigationTitle("Plan")
            .navigationDestination(for: String.self) { symbol in
                HoldingDetailView(symbol: symbol, state: state)
            }
        }
    }

    @ViewBuilder private func content(_ m: PlanModel) -> some View {
        Text(m.header)
            .font(.footnote)
            .foregroundStyle(Theme.textSecondary)

        if let message = m.message {
            Card {
                Label {
                    Text(message).foregroundStyle(Theme.textPrimary)
                } icon: {
                    Image(systemName: "doc.badge.clock").foregroundStyle(Theme.textMuted)
                }
                .font(.footnote)
            }
        }

        if let view = m.marketView {
            Card(title: "Market view") {
                Text(view)
                    .font(.footnote)
                    .lineSpacing(2)
                    .foregroundStyle(Theme.textPrimary)
            }
        }

        if !m.actions.isEmpty {
            Card(title: "Actions") {
                VStack(spacing: 0) {
                    ForEach(Array(m.actions.enumerated()), id: \.element.id) { index, row in
                        if let symbol = row.link {
                            NavigationLink(value: symbol) {
                                PlanActionRowView(row: row, showsChevron: true)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("plan-\(row.id)")
                        } else {
                            PlanActionRowView(row: row)
                        }
                        if index < m.actions.count - 1 {
                            Divider().overlay(Theme.grid)
                        }
                    }
                }
            }
        }

        if !m.researchNext.isEmpty {
            Card(title: "Researching next week") {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(m.researchNext, id: \.self) { symbol in
                        if let link = PlanModel.link(symbol) {
                            NavigationLink(value: link) { ResearchChip(symbol: symbol, tappable: true) }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("research-\(symbol)")
                        } else {
                            ResearchChip(symbol: symbol, tappable: false)
                        }
                    }
                }
            }
        }
    }
}

/// A symbol on the research list; tappable ones show a chevron.
struct ResearchChip: View {
    let symbol: String
    let tappable: Bool

    var body: some View {
        HStack(spacing: 3) {
            Text(symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.textPrimary)
            if tappable {
                Image(systemName: "chevron.right")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(Theme.textMuted)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(Theme.cardRaised, in: .capsule)
        .overlay(Capsule().strokeBorder(Theme.border))
        .contentShape(.capsule)
    }
}

struct PlanActionRowView: View {
    let row: PlanActionRow
    var showsChevron = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(row.tag.rawValue)
                    .font(.system(size: 10, weight: .bold))
                    .tracking(0.3)
                    .foregroundStyle(row.tag == .hold ? Theme.textSecondary : Theme.textPrimary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(row.tag.tone.color.opacity(row.tag == .hold ? 0.18 : 0.35), in: .rect(cornerRadius: 4))
                Text(row.symbol)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
                Spacer()
                Text(row.detail)
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textSecondary)
                if showsChevron {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.textMuted)
                }
            }
            if !row.reason.isEmpty {
                Text(row.reason)
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 9)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
#Preview("Plan") {
    PlanView(state: PreviewData.state(), refresh: {})
        .preferredColorScheme(.dark)
}
#endif
