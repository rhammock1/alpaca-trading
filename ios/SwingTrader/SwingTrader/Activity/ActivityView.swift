import SwiftUI

/// The journal in plain English, newest first, grouped by ET day. The chips filter the cached 7 days locally.
struct ActivityView: View {
    let state: AppState
    let refresh: () async -> Void

    @State private var filter: ActivityFilter = .all

    var body: some View {
        NavigationStack {
            TabPage(state: state, refresh: refresh) {
                chips
                if let activity = state.activity {
                    let sections = ActivityModel(activity).sections(filter)
                    if sections.isEmpty {
                        EmptyStateView(icon: "tray", text: "Nothing in the last 7 days.")
                    } else {
                        Card {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(sections) { day in
                                    Text(day.title.uppercased())
                                        .font(.caption.weight(.semibold))
                                        .tracking(0.4)
                                        .foregroundStyle(Theme.textMuted)
                                        .padding(.top, 6)
                                        .padding(.bottom, 2)
                                        .accessibilityAddTraits(.isHeader)
                                    ForEach(Array(day.rows.enumerated()), id: \.element.id) { index, row in
                                        ActivityRowView(row: row)
                                        if index < day.rows.count - 1 {
                                            Divider().overlay(Theme.grid)
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    EmptyStateView(icon: "waveform.path.ecg", text: "Loading activity…")
                }
            }
            .navigationTitle("Activity")
        }
    }

    private var chips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(ActivityFilter.allCases) { option in
                    let on = option == filter
                    Button {
                        filter = option
                    } label: {
                        Text(option.title)
                            .font(.caption.weight(on ? .semibold : .regular))
                            .foregroundStyle(on ? Theme.chipOnText : Theme.textSecondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(on ? Theme.textPrimary : Theme.card, in: .capsule)
                            .overlay(Capsule().strokeBorder(on ? .clear : Theme.border))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
        }
        .scrollIndicators(.hidden)
    }
}

struct ActivityRowView: View {
    let row: ActivityRow

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: row.icon)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(row.tone.color)
                .frame(width: 26, height: 26)
                .background(row.tone.color.opacity(0.18), in: .rect(cornerRadius: 8))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(row.title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
                if let body = row.body {
                    Text(body)
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 4)
            Text(row.time)
                .font(.caption2)
                .monospacedDigit()
                .foregroundStyle(Theme.textMuted)
        }
        .padding(.vertical, 9)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
#Preview("Activity") {
    ActivityView(state: PreviewData.state(), refresh: {})
        .preferredColorScheme(.dark)
}
#endif
