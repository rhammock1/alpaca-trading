import XCTest
@testable import SwingTrader

final class FormatterTests: XCTestCase {
    func testCurrency() {
        XCTAssertEqual(Formatters.currency(1042.18), "$1,042.18")
        XCTAssertEqual(Formatters.currency(1000), "$1,000.00")
        XCTAssertEqual(Formatters.currency(418342.55), "$418,342.55")
        XCTAssertEqual(Formatters.currency(0), "$0.00")
        XCTAssertEqual(Formatters.currency(-9.84), "−$9.84")
        XCTAssertEqual(Formatters.currency(-0.004), "$0.00")
        XCTAssertEqual(Formatters.currency(nil), "—")
    }

    func testSignedCurrency() {
        XCTAssertEqual(Formatters.signedCurrency(6.4), "+$6.40")
        XCTAssertEqual(Formatters.signedCurrency(-9.84), "−$9.84")
        XCTAssertEqual(Formatters.signedCurrency(0), "$0.00")
        XCTAssertEqual(Formatters.signedCurrency(nil), "—")
    }

    func testSignedPercent() {
        XCTAssertEqual(Formatters.signedPercent(0.62), "+0.62%")
        XCTAssertEqual(Formatters.signedPercent(4.6), "+4.60%")
        XCTAssertEqual(Formatters.signedPercent(-1.22), "−1.22%")
        XCTAssertEqual(Formatters.signedPercent(0), "0.00%")
        XCTAssertEqual(Formatters.signedPercent(-0.004), "0.00%")
        XCTAssertEqual(Formatters.signedPercent(1234.5), "+1,234.50%")
        XCTAssertEqual(Formatters.signedPercent(nil), "—")
    }

    func testPercent() {
        XCTAssertEqual(Formatters.percent(21.66), "21.66%")
        XCTAssertEqual(Formatters.percent(nil), "—")
    }

    func testEasternTimes() {
        // 15:46 UTC in December is 10:46 EST.
        XCTAssertEqual(Formatters.etTime(iso("2026-12-02T15:46:40.000Z")), "10:46 AM")
        // July is EDT (UTC-4).
        XCTAssertEqual(Formatters.etTime(iso("2026-07-01T13:30:00Z")), "9:30 AM")
        XCTAssertEqual(Formatters.etTime(iso("2026-12-02T17:05:00Z")), "12:05 PM")
        XCTAssertEqual(Formatters.etTime(iso("2026-12-03T05:00:00Z")), "12:00 AM")
        XCTAssertEqual(Formatters.etWeekdayTime(iso("2026-11-29T23:04:00Z")), "Sun 6:04 PM")
        XCTAssertEqual(Formatters.etClock(iso("2026-11-30T14:45:30Z")), "9:45")
        XCTAssertEqual(Formatters.etTime(nil), "—")
    }

    func testISOTimeParsing() {
        XCTAssertNotNil(ISOTime.parse("2026-12-02T15:46:40.000Z"))
        XCTAssertNotNil(ISOTime.parse("2026-11-03T14:45:39Z"))
        XCTAssertEqual(ISOTime.parse("2026-11-03T14:45:39Z"), ISOTime.parse("2026-11-03T14:45:39.000Z"))
        XCTAssertNil(ISOTime.parse("yesterday"))
        XCTAssertNil(ISOTime.parse(nil))
    }

    func testShortDate() {
        XCTAssertEqual(Formatters.shortDate("2026-11-02"), "Nov 2")
        XCTAssertEqual(Formatters.shortDate("2026-12-31"), "Dec 31")
        XCTAssertEqual(Formatters.shortDate("garbage"), "garbage")
        XCTAssertEqual(Formatters.shortDate(nil), "—")
    }
}
