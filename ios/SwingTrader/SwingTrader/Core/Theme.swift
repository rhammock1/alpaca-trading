import SwiftUI

/// Colors from docs/design/trader-app-mockup.html (plan Global Constraints).
/// Text never uses a series color, and a status color always comes with an icon or label.
enum Theme {
    // Surfaces
    static let page = Color(hex: 0x0d0d0d)
    static let card = Color(hex: 0x1a1a19)
    static let cardRaised = Color(hex: 0x232321)
    static let grid = Color(hex: 0x2c2c2a)
    static let axis = Color(hex: 0x383835)
    static let border = Color.white.opacity(0.10)

    // Text
    static let textPrimary = Color(hex: 0xf0efec)
    static let textSecondary = Color(hex: 0xc3c2b7)
    static let textMuted = Color(hex: 0x898781)

    // Series
    /// Trader / price series.
    static let trader = Color(hex: 0x3987e5)
    /// SPY benchmark.
    static let spy = Color(hex: 0xd95926)
    /// Allocation slots, in order (positions largest first).
    static let allocationSlots: [Color] = [
        Color(hex: 0x3987e5), Color(hex: 0xd95926), Color(hex: 0x199e70), Color(hex: 0xc98500), Color(hex: 0xd55181),
    ]
    static let cashSlot = Color(hex: 0x4a4a46)

    // Status
    static let good = Color(hex: 0x0ca30c)
    static let warning = Color(hex: 0xfab219)
    static let serious = Color(hex: 0xec835a)
    static let critical = Color(hex: 0xd03b3b)
    /// Critical as text (a loss amount next to its ▼): lighter, for contrast on dark surfaces.
    static let criticalText = Color(hex: 0xe66767)

    // Controls
    static let meterTrack = Color(hex: 0x184f95)
    static let segmentOn = Color(hex: 0x3a3a37)
    static let chipOnText = Color(hex: 0x0b0b0b)

    /// The color of an allocation slot: cash is always `cashSlot`; positions cycle through the five series colors.
    static func allocationColor(index: Int, kind: Overview.AllocationSlot.Kind) -> Color {
        if kind == .cash { return cashSlot }
        return allocationSlots[index % allocationSlots.count]
    }
}

extension Color {
    /// `Color(hex: 0x3987e5)`, sRGB.
    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255,
            opacity: opacity)
    }
}
