import SwiftUI

/// Where the price sits between Claude's stop (red tick) and target (green tick), with the two labels.
struct RangeBar: View {
    let model: RangeBarModel

    var body: some View {
        VStack(spacing: 2) {
            GeometryReader { geo in
                let width = geo.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(Theme.axis).frame(height: 2)
                    RoundedRectangle(cornerRadius: 1).fill(Theme.critical).frame(width: 2, height: 10)
                    RoundedRectangle(cornerRadius: 1).fill(Theme.good).frame(width: 2, height: 10)
                        .offset(x: width - 2)
                    Circle()
                        .fill(Theme.trader)
                        .frame(width: 10, height: 10)
                        .overlay(Circle().strokeBorder(Theme.card, lineWidth: 2).padding(-2))
                        .offset(x: min(max(width * model.position - 5, -1), width - 9))
                }
                .frame(height: 12)
            }
            .frame(height: 12)
            HStack {
                Text(model.stopLabel)
                Spacer()
                Text(model.targetLabel)
            }
            .font(.system(size: 9))
            .monospacedDigit()
            .foregroundStyle(Theme.textMuted)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(model.stopLabel), \(model.targetLabel), price \(Int((model.position * 100).rounded()))% of the way")
    }
}
