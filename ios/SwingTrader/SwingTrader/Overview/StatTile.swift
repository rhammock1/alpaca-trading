import SwiftUI

/// One of the four Overview tiles: label, value, optional meter, sub line.
struct StatTile: View {
    let tile: OverviewModel.Tile

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(tile.label)
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
            HStack(spacing: 4) {
                if tile.warning {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(Theme.warning)
                }
                Text(tile.value)
                    .font(.title3.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
            }
            if let meter = tile.meter {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Theme.meterTrack)
                        Capsule().fill(Theme.trader).frame(width: geo.size.width * meter)
                    }
                }
                .frame(height: 6)
                .padding(.vertical, 3)
                .accessibilityLabel("\(Int((meter * 100).rounded()))% of the monthly cap")
            }
            Text(tile.sub)
                .font(.caption2)
                .foregroundStyle(Theme.textMuted)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Theme.card, in: .rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.border))
        .accessibilityElement(children: .combine)
    }
}
