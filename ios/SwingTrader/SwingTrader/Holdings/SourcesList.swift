import SwiftUI

/// The sources the code verified for this plan entry. Tapping one opens it in `SFSafariViewController`;
/// news items (headline only) and anything not http/https aren't tappable.
struct SourcesList: View {
    let sources: [Source]
    @State private var open: BrowserLink?

    var body: some View {
        Card(title: "Sources (verified)") {
            if sources.isEmpty {
                Text("No sources recorded.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            VStack(spacing: 0) {
                ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                    row(source)
                    if index < sources.count - 1 {
                        Divider().overlay(Theme.grid)
                    }
                }
            }
        }
        .sheet(item: $open) { link in
            SafariView(url: link.url).ignoresSafeArea()
        }
    }

    private static func badge(_ source: Source) -> String {
        switch source.type {
        case .sec: "SEC"
        case .fred: "FRED"
        case .news: "News"
        case .web: source.label
        case .other, .unknown: "Note"
        }
    }

    private static func text(_ source: Source) -> String {
        if let title = source.title, !title.isEmpty { return title }
        switch source.type {
        case .sec:
            // "SEC filing 0000950170-26-104512" → "filing 0000950170-26-104512"
            return source.label.hasPrefix("SEC ") ? String(source.label.dropFirst(4)) : source.label
        case .fred:
            return source.label.hasPrefix("FRED ") ? String(source.label.dropFirst(5)) : source.label
        case .web:
            return source.link?.path().split(separator: "/").last.map(String.init) ?? source.label
        default:
            return source.label
        }
    }

    @ViewBuilder private func row(_ source: Source) -> some View {
        let link = BrowserLink(source.link)
        Button {
            open = link
        } label: {
            HStack(spacing: 8) {
                Text(Self.badge(source))
                    .font(.system(size: 10))
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.cardRaised, in: .rect(cornerRadius: 4))
                    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Theme.border))
                Text(Self.text(source))
                    .font(.caption)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                if link != nil {
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(Theme.textMuted)
                }
            }
            .padding(.vertical, 7)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(link == nil)
        .accessibilityHint(link == nil ? "" : "Opens the source")
    }
}
