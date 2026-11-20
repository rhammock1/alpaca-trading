import SafariServices
import SwiftUI

extension Tone {
    var color: Color {
        switch self {
        case .good: Theme.good
        case .warning: Theme.warning
        case .critical: Theme.critical
        case .accent: Theme.trader
        case .neutral: Theme.textSecondary
        }
    }
}

extension Direction {
    /// Text color for a delta; always shown with its ▲/▼.
    var textColor: Color {
        switch self {
        case .up: Theme.good
        case .down: Theme.criticalText
        case .flat: Theme.textSecondary
        }
    }
}

/// The mockup's card: surface-1, 14pt corners, hairline border, optional section title.
struct Card<Content: View>: View {
    var title: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
            }
            content
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.border))
    }
}

/// A status pill: text with an optional colored dot or icon.
struct PillView: View {
    let pill: OverviewModel.Pill

    var body: some View {
        HStack(spacing: 4) {
            if let icon = pill.icon {
                Image(systemName: icon)
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(pill.tone?.color ?? Theme.textSecondary)
            } else if let tone = pill.tone {
                Circle().fill(tone.color).frame(width: 6, height: 6)
            }
            Text(pill.text)
                .foregroundStyle(Theme.textSecondary)
        }
        .font(.caption2)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Theme.cardRaised, in: .capsule)
        .overlay(Capsule().strokeBorder(Theme.border))
    }
}

/// The mockup's segmented control (`1W 1M 3M All`).
struct RangeControl<Value: Hashable & Identifiable>: View {
    let options: [Value]
    @Binding var selection: Value
    let title: (Value) -> String

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options) { option in
                let on = option == selection
                Button {
                    selection = option
                } label: {
                    Text(title(option))
                        .font(.caption.weight(on ? .semibold : .regular))
                        .foregroundStyle(on ? Theme.textPrimary : Theme.textSecondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 5)
                        .background(on ? Theme.segmentOn : .clear, in: .rect(cornerRadius: 6))
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Theme.cardRaised, in: .rect(cornerRadius: 8))
    }
}

/// Lays children out left to right, wrapping to new lines (pills, legends).
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let height = rows.map(\.height).reduce(0, +) + lineSpacing * CGFloat(max(rows.count - 1, 0))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(.unspecified)
                subviews[index].place(
                    at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = []
        var current = Row()
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(.unspecified)
            let needed = current.indices.isEmpty ? size.width : current.width + spacing + size.width
            if needed > width, !current.indices.isEmpty {
                rows.append(current)
                current = Row()
            }
            current.width = current.indices.isEmpty ? size.width : current.width + spacing + size.width
            current.height = max(current.height, size.height)
            current.indices.append(index)
        }
        if !current.indices.isEmpty { rows.append(current) }
        return rows
    }
}

/// A centered message for a screen with nothing to show yet.
struct EmptyStateView: View {
    let icon: String
    let text: String

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.title2)
                .foregroundStyle(Theme.textMuted)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

/// The scrolling page every tab uses: dark page background, the offline banner on top, pull to refresh.
struct TabPage<Content: View>: View {
    let state: AppState
    let refresh: () async -> Void
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                OfflineBanner(state: state)
                content
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
        }
        .scrollIndicators(.hidden)
        .background(Theme.page)
        .refreshable { await refresh() }
    }
}

// MARK: - Sources

/// `SFSafariViewController` for a source link. Only http/https URLs reach it (`Source.link`).
struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let controller = SFSafariViewController(url: url)
        controller.dismissButtonStyle = .close
        return controller
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

/// Identifiable wrapper so a URL can drive `.sheet(item:)`.
struct BrowserLink: Identifiable, Equatable {
    let url: URL
    var id: String { url.absoluteString }

    /// Refuses anything but http and https.
    init?(_ url: URL?) {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        self.url = url
    }
}

// MARK: - Environment

extension EnvironmentValues {
    /// The client for the saved server (or the fixtures), for screens that load on demand (holding detail).
    @Entry var apiClient: APIClient?
}
