import Foundation

/// Which way a number moved. The view pairs the color with ▲/▼, never color alone.
enum Direction: Equatable, Sendable {
    case up, down, flat

    init(_ value: Double?) {
        guard let value, value.isFinite else {
            self = .flat
            return
        }
        self = value > 0 ? .up : (value < 0 ? .down : .flat)
    }

    var arrow: String {
        switch self {
        case .up: "▲"
        case .down: "▼"
        case .flat: ""
        }
    }
}

/// A change with its direction: `▲ $6.40 (+0.64%) today`, `▼ 4.3%`.
struct Delta: Equatable, Sendable {
    let text: String
    let direction: Direction

    /// `▲ 4.3%`, or a dash when unknown.
    static func percent(_ value: Double?, suffix: String = "") -> Delta {
        guard let value, value.isFinite else { return Delta(text: Formatters.dash, direction: .flat) }
        let direction = Direction(value)
        let arrow = direction == .flat ? "" : direction.arrow + " "
        return Delta(text: arrow + Formatters.magnitudePercent(value) + suffix, direction: direction)
    }
}

/// Status tones. Every use comes with an icon or a label.
enum Tone: Equatable, Sendable {
    case good, warning, critical, accent, neutral
}
