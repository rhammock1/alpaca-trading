import XCTest
@testable import SwingTrader

/// The server's recorded fixtures are the decoding contract (agentic-trader/server/API.md).
final class DecodingTests: XCTestCase {
    private func decodeAny(_ name: String) throws -> any Codable {
        let decoder = APIClient.makeDecoder()
        let data = Fixture.data(name)
        switch name {
        case let n where n.hasPrefix("overview"): return try decoder.decode(Overview.self, from: data)
        case "holdings": return try decoder.decode(Holdings.self, from: data)
        case let n where n.hasPrefix("symbol-"): return try decoder.decode(SymbolDetail.self, from: data)
        case "plan": return try decoder.decode(Plan.self, from: data)
        case "activity": return try decoder.decode(Activity.self, from: data)
        case let n where n.hasPrefix("bars-"): return try decoder.decode(Bars.self, from: data)
        case "quotes": return try decoder.decode(Quotes.self, from: data)
        default: throw NSError(domain: "no type for fixture \(name)", code: 1)
        }
    }

    /// Key paths of every non-null value, with array indices collapsed to `[]`.
    private func keyPaths(_ json: Any, _ prefix: String = "") -> Set<String> {
        var out = Set<String>()
        if let dict = json as? [String: Any] {
            for (k, v) in dict where !(v is NSNull) {
                let p = prefix.isEmpty ? k : "\(prefix).\(k)"
                out.insert(p)
                out.formUnion(keyPaths(v, p))
            }
        } else if let array = json as? [Any] {
            for v in array { out.formUnion(keyPaths(v, prefix + "[]")) }
        }
        return out
    }

    func testEveryFixtureDecodesWithNoFieldDropped() throws {
        let fixtureFiles = try FileManager.default.contentsOfDirectory(
            at: Bundle(for: Self.self).url(forResource: "Fixtures", withExtension: nil)!,
            includingPropertiesForKeys: nil
        ).filter { $0.pathExtension == "json" }.map { $0.deletingPathExtension().lastPathComponent }
        XCTAssertEqual(Set(fixtureFiles), Set(Fixture.names), "a new fixture needs a decoding case here")

        for name in Fixture.names {
            let model = try decodeAny(name)
            let reencoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(model))
            let original = try JSONSerialization.jsonObject(with: Fixture.data(name))
            XCTAssertEqual(keyPaths(reencoded), keyPaths(original), "fields differ for \(name)")
        }
    }

    func testOverviewNormal() throws {
        let o = try Fixture.decode(Overview.self, "overview")
        XCTAssertEqual(o.sleeve.state, .ok)
        XCTAssertEqual(o.sleeve.equityUsd, 1008.15)
        XCTAssertEqual(o.today.changePct, 0.64)
        XCTAssertEqual(o.sinceStart.state, .ok)
        XCTAssertEqual(o.sinceStart.startDate, "2026-11-02")
        XCTAssertEqual(o.series.count, 22)
        XCTAssertEqual(o.series.first?.traderPct, 0)
        XCTAssertEqual(o.status.lastMonitorRun?.submitted, 1)
        XCTAssertEqual(o.status.lastMonitorRun?.date, iso("2026-12-02T15:46:40.000Z"))
        XCTAssertEqual(o.allocation.map(\.label), ["SPY", "NVDA", "COST", "MSFT", "XLE", "Cash"])
        XCTAssertEqual(o.allocation.last?.kind, .cash)
        XCTAssertEqual(o.buysThisWeek.symbols, ["COST", "NVDA"])
        XCTAssertEqual(o.paperAccountEquity, 418342.55)
        XCTAssertEqual(o.asOfDate, iso("2026-12-02T15:47:00Z"))
    }

    func testOverviewUnknownSleeve() throws {
        let o = try Fixture.decode(Overview.self, "overview-unknown")
        XCTAssertEqual(o.sleeve.state, .unknown)
        XCTAssertNil(o.sleeve.equityUsd)
        XCTAssertEqual(o.sleeve.message, "Sleeve unknown (position XLE has no cost-basis entry)")
        XCTAssertNil(o.today.changeUsd)
        XCTAssertEqual(o.sinceStart.state, .unknown)
        XCTAssertNil(o.cash.availableUsd)
        XCTAssertTrue(o.allocation.isEmpty)
    }

    func testOverviewBeforeBaseline() throws {
        let o = try Fixture.decode(Overview.self, "overview-no-baseline")
        XCTAssertEqual(o.sinceStart.state, .pending)
        XCTAssertEqual(o.sinceStart.message, "Starts after the first daily report")
        XCTAssertNil(o.sinceStart.startDate)
        XCTAssertTrue(o.series.isEmpty)
    }

    func testHoldings() throws {
        let h = try Fixture.decode(Holdings.self, "holdings")
        XCTAssertEqual(h.positions.map(\.symbol), ["XLE", "COST", "SPY", "MSFT", "NVDA"])
        let xle = try XCTUnwrap(h.positions.first)
        XCTAssertEqual(xle.unrealizedPct, -4.33)
        XCTAssertEqual(xle.plan?.stop, 86.1)
        XCTAssertEqual(xle.plan?.sources.first?.type, .fred)
        XCTAssertEqual(xle.range?.position, 0.1676)
        XCTAssertEqual(h.positions[3].plan?.sources.last?.type, .news)
        XCTAssertNil(h.positions[3].plan?.sources.last?.link)
        XCTAssertEqual(h.pending.first?.status, .waiting)
        XCTAssertEqual(h.pending.first?.limitPrice, 245)
    }

    func testSymbolDetail() throws {
        let s = try Fixture.decode(SymbolDetail.self, "symbol-MSFT")
        XCTAssertEqual(s.position?.qty, 0.4012)
        XCTAssertNil(s.position?.plan)
        XCTAssertNil(s.position?.range)
        XCTAssertEqual(s.plan?.exitPlan?.target, 482)
        XCTAssertNil(s.plan?.entry)
        XCTAssertNil(s.plan?.targetUsd)
        XCTAssertEqual(s.fills.first?.side, "buy")
        // No fractional seconds in this one; it must still parse.
        XCTAssertEqual(s.fills.first?.date, iso("2026-11-03T14:45:39.000Z"))
        XCTAssertEqual(s.sources.count, 6)
    }

    func testPlan() throws {
        let p = try Fixture.decode(Plan.self, "plan")
        XCTAssertEqual(p.state, .ok)
        XCTAssertEqual(p.review?.costUsd, 1.12)
        XCTAssertEqual(p.researchNext, ["LLY", "UNH", "AVGO"])
        XCTAssertEqual(p.actions.count, 6)
        XCTAssertEqual(p.actions.first?.entry?.limitPrice, 932)
        XCTAssertEqual(p.actions.last?.origin, "checkin")
        XCTAssertEqual(p.rejected.count, 2)
        XCTAssertNil(p.rejected[1].symbol)
        XCTAssertEqual(p.rejected[1].reasons, ["malformed action"])
    }

    func testActivity() throws {
        let a = try Fixture.decode(Activity.self, "activity")
        XCTAssertEqual(a.days, 7)
        XCTAssertNil(a.kind)
        XCTAssertEqual(a.items.map(\.kind), [.alert, .checkin, .order, .rejected, .info, .order, .checkin, .rejected, .rejected])
        XCTAssertEqual(a.items.first?.title, "Sold XLE · stop · −$9.84")
        XCTAssertNotNil(a.items.first?.date)
    }

    func testBarsAndQuotes() throws {
        let d = try Fixture.decode(Bars.self, "bars-MSFT-1D")
        XCTAssertEqual(d.timeframe, "5Min")
        XCTAssertEqual(d.feed, "iex")
        XCTAssertFalse(d.bars.isEmpty)
        XCTAssertEqual(d.bars.first?.date, iso("2026-12-02T14:30:00Z"))
        let m = try Fixture.decode(Bars.self, "bars-MSFT-1M")
        XCTAssertEqual(m.range, "1M")

        let q = try Fixture.decode(Quotes.self, "quotes")
        XCTAssertEqual(q.quotes.map(\.symbol), ["MSFT", "NVDA", "SPY", "ZZZZ"])
        XCTAssertEqual(q.quotes[0].prevClose, 433)
        XCTAssertNil(q.quotes[3].price)
        XCTAssertNil(q.quotes[3].date)
    }

    func testUnknownEnumValuesDoNotBreakDecoding() throws {
        let json = #"{"id":"x","time":"2026-12-02T15:46:00Z","kind":"something_new","title":"T","body":null}"#
        let item = try APIClient.makeDecoder().decode(ActivityItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.kind, .unknown)
        XCTAssertNil(item.body)
    }
}
