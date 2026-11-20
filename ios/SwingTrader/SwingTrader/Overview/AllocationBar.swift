import SwiftUI

/// Thin segmented bar (8pt, rounded, 2pt gaps) with a legend. Positions take the five series colors in order;
/// cash is always the neutral slot.
struct AllocationBar: View {
    let segments: [OverviewModel.AllocationSegment]
    let note: String?

    private func color(_ segment: OverviewModel.AllocationSegment) -> Color {
        guard let index = segment.colorIndex else { return Theme.cashSlot }
        return Theme.allocationColor(index: index, kind: .position)
    }

    var body: some View {
        Card(title: "Allocation") {
            if segments.isEmpty {
                Text(note ?? "No allocation yet.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                GeometryReader { geo in
                    let gaps = CGFloat(segments.count - 1) * 2
                    let total = segments.map(\.pct).reduce(0, +)
                    HStack(spacing: 2) {
                        ForEach(segments) { segment in
                            RoundedRectangle(cornerRadius: 4)
                                .fill(color(segment))
                                .frame(width: max((geo.size.width - gaps) * segment.pct / max(total, 1), 2))
                        }
                    }
                }
                .frame(height: 8)
                .padding(.vertical, 2)
                .accessibilityHidden(true)

                FlowLayout(spacing: 12, lineSpacing: 4) {
                    ForEach(segments) { segment in
                        HStack(spacing: 4) {
                            RoundedRectangle(cornerRadius: 2).fill(color(segment)).frame(width: 8, height: 8)
                            Text(segment.legend)
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(Theme.textSecondary)
                        }
                    }
                }
            }
        }
    }
}
