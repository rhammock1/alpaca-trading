import Foundation

/// Display formats from the mockup: `$1,042.18`, `+0.62%`, `−$9.84` (true minus sign), times in ET.
/// A missing number shows as an em dash, never as 0.
enum Formatters {
    static let dash = "—"
    static let minus = "\u{2212}"

    private static let usLocale = Locale(identifier: "en_US")
    static let eastern = TimeZone(identifier: "America/New_York") ?? .gmt

    private static var etCalendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = eastern
        calendar.locale = Locale(identifier: "en_US_POSIX")
        return calendar
    }

    // MARK: Numbers

    /// Rounds to cents and drops the sign of a value that rounds to zero.
    private static func cents(_ value: Double) -> Double {
        let rounded = (value * 100).rounded(.toNearestOrAwayFromZero) / 100
        return rounded == 0 ? 0 : rounded
    }

    private static func grouped(_ magnitude: Double) -> String {
        magnitude.formatted(
            .number.locale(usLocale).grouping(.automatic).precision(.fractionLength(2))
                .rounded(rule: .toNearestOrAwayFromZero))
    }

    /// `$1,042.18`, `−$9.84`.
    static func currency(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let v = cents(value)
        return (v < 0 ? minus : "") + "$" + grouped(abs(v))
    }

    /// `+$6.40`, `−$9.84`, `$0.00`.
    static func signedCurrency(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let v = cents(value)
        return (v > 0 ? "+" : "") + currency(v)
    }

    /// Percent units from the server (`0.64` means +0.64%): `+0.64%`, `−1.22%`, `0.00%`.
    static func signedPercent(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let v = cents(value)
        let sign = v > 0 ? "+" : (v < 0 ? minus : "")
        return sign + grouped(abs(v)) + "%"
    }

    /// Unsigned percent, e.g. allocation share `21.66%`.
    static func percent(_ value: Double?) -> String {
        guard let value, value.isFinite else { return dash }
        let v = cents(value)
        return (v < 0 ? minus : "") + grouped(abs(v)) + "%"
    }

    // MARK: Times (ET)

    private static func parts(_ date: Date) -> (hour12: Int, minute: Int, pm: Bool, weekday: Int) {
        let c = etCalendar.dateComponents([.hour, .minute, .weekday], from: date)
        let hour = c.hour ?? 0
        let hour12 = hour % 12 == 0 ? 12 : hour % 12
        return (hour12, c.minute ?? 0, hour >= 12, c.weekday ?? 1)
    }

    private static func twoDigits(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }

    /// `10:46 AM`.
    static func etTime(_ date: Date?) -> String {
        guard let date else { return dash }
        let p = parts(date)
        return "\(p.hour12):\(twoDigits(p.minute)) \(p.pm ? "PM" : "AM")"
    }

    /// `Sun 6:04 PM`.
    static func etWeekdayTime(_ date: Date?) -> String {
        guard let date else { return dash }
        let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        let p = parts(date)
        return "\(names[(p.weekday - 1 + 7) % 7]) \(etTime(date))"
    }

    /// `9:45`, the compact time in Activity rows.
    static func etClock(_ date: Date?) -> String {
        guard let date else { return dash }
        let p = parts(date)
        return "\(p.hour12):\(twoDigits(p.minute))"
    }

    static func sameETDay(_ a: Date, _ b: Date) -> Bool {
        etCalendar.isDate(a, inSameDayAs: b)
    }

    /// `2026-11-02` (an ET calendar date from the server) → `Nov 2`. Anything unparseable is shown as given.
    static func shortDate(_ ymd: String?) -> String {
        guard let ymd else { return dash }
        let fields = ymd.split(separator: "-").compactMap { Int($0) }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        guard fields.count == 3, (1...12).contains(fields[1]), (1...31).contains(fields[2]) else { return ymd }
        return "\(months[fields[1] - 1]) \(fields[2])"
    }
}
