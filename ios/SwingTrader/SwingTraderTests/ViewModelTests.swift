import XCTest
@testable import SwingTrader

/// Per-screen view-model logic (Task 7). The views only lay these values out.
final class ViewModelTests: XCTestCase {
    // MARK: Holdings

    func test_holdings_sorted_losers_first() throws {
        let h = try Fixture.decode(Holdings.self, "holdings")
        // Scrambled order and a row with an unknown P&L: the model sorts it again, unknowns last.
        var positions = Array(h.positions.reversed())
        let noPnl = Position(
            symbol: "ZZZ", name: nil, qty: 1, avgCost: nil, price: nil, valueUsd: nil, costUsd: nil, unrealizedUsd: nil,
            unrealizedPct: nil, dayChangeUsd: nil, dayChangePct: nil, plan: nil, range: nil)
        positions.insert(noPnl, at: 2)
        let scrambled = Holdings(
            asOf: h.asOf, stale: h.stale, sortedBy: h.sortedBy, positions: positions, pending: h.pending)
        let model = HoldingsModel(scrambled)
        XCTAssertEqual(model.rows.map(\.symbol), ["XLE", "COST", "SPY", "MSFT", "NVDA", "ZZZ"])

        let xle = try XCTUnwrap(model.rows.first)
        XCTAssertEqual(xle.value, "$131")
        XCTAssertEqual(xle.change.text, "▼ 4.3%")
        XCTAssertEqual(xle.change.direction, .down)
        XCTAssertEqual(model.rows[4].change.text, "▲ 6.8%")
        XCTAssertEqual(model.rows[5].change.text, "—")
        XCTAssertNil(model.rows[5].range)

        let jpm = try XCTUnwrap(model.pending.first)
        XCTAssertEqual(jpm.symbol, "JPM")
        XCTAssertEqual(jpm.detail, "Buy up to $245.00 · valid until Dec 5")
        XCTAssertEqual(jpm.size, "$232 target")
        XCTAssertEqual(jpm.status, "price $247.10 · waiting")
    }

    func test_range_bar_position_clamps_0_to_1() throws {
        func bar(_ stop: Double?, _ target: Double?, _ price: Double?, server: Double? = nil) -> RangeBarModel? {
            RangeBarModel(PriceRange(stop: stop, target: target, price: price, position: server))
        }
        XCTAssertEqual(try XCTUnwrap(bar(86.1, 104, 89.1, server: 0.1676)).position, 0.1676, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, 150)).position, 0.5, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, 50)).position, 0, "below the stop")
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, 250)).position, 1, "above the target")
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, 150, server: 1.4)).position, 1, "server value clamped too")
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, 150, server: -0.2)).position, 0)
        XCTAssertEqual(try XCTUnwrap(bar(100, 200, .nan)).position, 0.5, "no price: centered, never NaN")
        XCTAssertNil(bar(100, 100, 100), "stop equals target")
        XCTAssertNil(bar(nil, 200, 150))
        XCTAssertNil(bar(100, nil, 150))

        let xle = try XCTUnwrap(bar(86.1, 104, 89.1))
        XCTAssertEqual(xle.stopLabel, "stop $86.10")
        XCTAssertEqual(xle.targetLabel, "target $104.00")
    }

    // MARK: Activity

    func test_activity_filter_by_kind() throws {
        let a = try Fixture.decode(Activity.self, "activity")
        let model = ActivityModel(a)
        XCTAssertEqual(model.items(.all).count, 9)
        XCTAssertEqual(model.items(.orders).map(\.id), ["2026-12-02-00003", "2026-11-30-00003"])
        XCTAssertEqual(model.items(.alerts).map(\.id), ["2026-12-02-00008"])
        XCTAssertEqual(model.items(.checkins).map(\.id), ["2026-12-02-00005", "2026-11-29-00006"])
        XCTAssertEqual(
            model.items(.rejected).map(\.id), ["2026-12-02-00000", "2026-11-29-00004", "2026-11-29-00003"])
        XCTAssertEqual(ActivityFilter.allCases.map(\.title), ["All", "Orders", "Alerts", "Check-ins", "Rejected"])

        // Day sections are relative to the response's clock (Wednesday Dec 2, ET).
        let all = model.sections(.all)
        XCTAssertEqual(all.map(\.title), ["Today", "Monday", "Sunday"])
        XCTAssertEqual(all.map { $0.rows.count }, [4, 2, 3])
        XCTAssertEqual(model.sections(.alerts).map(\.title), ["Today"])
        XCTAssertEqual(model.sections(.orders).map(\.title), ["Today", "Monday"])

        let sold = try XCTUnwrap(all.first?.rows.first)
        XCTAssertEqual(sold.time, "10:46")
        XCTAssertEqual(sold.icon, "arrow.down")
        XCTAssertEqual(sold.tone, .critical)
        let rows = all.flatMap(\.rows)
        XCTAssertEqual(rows.first { $0.id == "2026-12-02-00003" }?.icon, "arrow.up")
        XCTAssertEqual(rows.first { $0.id == "2026-12-02-00003" }?.tone, .good)
        XCTAssertEqual(rows.first { $0.id == "2026-12-02-00000" }?.tone, .warning)
        XCTAssertEqual(rows.first { $0.id == "2026-12-02-00005" }?.tone, .accent)
        XCTAssertEqual(rows.first { $0.id == "2026-11-30-00004" }?.tone, .neutral)
    }

    // MARK: Overview

    private func allText(_ m: OverviewModel) -> [String] {
        var text = [m.hero, m.sinceStart] + m.pills.map(\.text)
        if let s = m.sleeveMessage { text.append(s) }
        if let d = m.dayLine { text.append(d.text) }
        for t in m.tiles { text += [t.label, t.value, t.sub] }
        text += m.allocation.map(\.legend)
        if let n = m.allocationNote { text.append(n) }
        if let e = m.performance.emptyMessage { text.append(e) }
        return text
    }

    private func assertNoNaNOrAccountSizedNumbers(_ m: OverviewModel, file: StaticString = #filePath, line: UInt = #line) {
        for s in allText(m) {
            XCTAssertFalse(s.lowercased().contains("nan"), "NaN in \(s)", file: file, line: line)
            XCTAssertFalse(s.lowercased().contains("inf"), "inf in \(s)", file: file, line: line)
            XCTAssertFalse(s.contains("418"), "account-sized number in \(s)", file: file, line: line)
        }
        for p in m.performance.points(.all) {
            XCTAssertTrue(p.value.isFinite, file: file, line: line)
        }
    }

    func test_overview_normal() throws {
        let m = OverviewModel(try Fixture.decode(Overview.self, "overview"))
        XCTAssertEqual(m.hero, "$1,008.15")
        XCTAssertNil(m.sleeveMessage)
        XCTAssertEqual(m.dayLine?.text, "▲ $6.40 (+0.64%) today")
        XCTAssertEqual(m.dayLine?.direction, .up)
        XCTAssertEqual(m.sinceStart, "+0.81% since Nov 2")
        XCTAssertEqual(m.pills.map(\.text), ["Paper · running", "Monitor 10:46 AM", "No halts"])
        XCTAssertEqual(m.pills.first?.tone, .good)
        XCTAssertEqual(m.tiles.map(\.value), ["$920", "$78", "$6.20", "2"])
        XCTAssertEqual(m.tiles.map(\.sub), ["5 positions · max 6", "after $10 reserve", "of $50 this month", "of 10 allowed"])
        XCTAssertEqual(m.heroLabel, "Sleeve value")
        XCTAssertEqual(m.tiles.map(\.label), ["Invested", "Sleeve cash", "Claude spend", "Buys this week"])
        XCTAssertEqual(try XCTUnwrap(m.tiles[2].meter), 0.124, accuracy: 1e-9)
        XCTAssertEqual(m.allocation.map(\.legend), ["SPY 22%", "NVDA 21%", "COST 18%", "MSFT 17%", "XLE 13%", "Cash 9%"])
        XCTAssertEqual(m.allocation.map(\.colorIndex), [0, 1, 2, 3, 4, nil])
        XCTAssertNil(m.allocationNote)
        XCTAssertNil(m.performance.emptyMessage)
        assertNoNaNOrAccountSizedNumbers(m)
    }

    func test_overview_shows_unknown_sleeve_text() throws {
        let m = OverviewModel(try Fixture.decode(Overview.self, "overview-unknown"))
        XCTAssertEqual(m.sleeveMessage, "Sleeve unknown (position XLE has no cost-basis entry)")
        XCTAssertEqual(m.hero, "—")
        XCTAssertNil(m.dayLine)
        XCTAssertEqual(m.sinceStart, "Sleeve unknown (position XLE has no cost-basis entry)")
        XCTAssertEqual(m.tiles[1].value, "—", "sleeve cash unknown")
        XCTAssertTrue(m.allocation.isEmpty)
        XCTAssertEqual(m.allocationNote, "Allocation is unknown while the sleeve is unknown.")
        assertNoNaNOrAccountSizedNumbers(m)
    }

    func test_overview_shows_starts_after_first_report_text() throws {
        let m = OverviewModel(try Fixture.decode(Overview.self, "overview-no-baseline"))
        XCTAssertEqual(m.hero, "$1,008.15")
        XCTAssertEqual(m.sinceStart, "Starts after the first daily report")
        XCTAssertEqual(m.performance.emptyMessage, "Starts after the first daily report")
        XCTAssertTrue(m.performance.points(.all).isEmpty)
        assertNoNaNOrAccountSizedNumbers(m)
    }

    func test_overview_nil_counts_show_dashes() throws {
        let o = try Fixture.decode(Overview.self, "overview")
        let json = String(decoding: Fixture.data("overview"), as: UTF8.self)
            .replacingOccurrences(of: #""positions": 5"#, with: #""positions": null"#)
            .replacingOccurrences(of: #""count": 2"#, with: #""count": null"#)
        let patched = try APIClient.makeDecoder().decode(Overview.self, from: Data(json.utf8))
        XCTAssertNotEqual(patched, o, "fixture patch applied")
        let m = OverviewModel(patched)
        XCTAssertEqual(m.tiles[0].sub, "— positions · max 6")
        XCTAssertEqual(m.tiles[3].value, "—")
    }

    func test_performance_series_aligned_to_same_dates() throws {
        let o = try Fixture.decode(Overview.self, "overview")
        var series = o.series
        // A day only one source has.
        series[3] = Overview.SeriesPoint(date: series[3].date, traderPct: series[3].traderPct, spyPct: nil)
        let perf = PerformanceModel(series: series, emptyMessage: nil)

        let all = perf.points(.all)
        let trader = all.filter { $0.series == .trader }
        let spy = all.filter { $0.series == .spy }
        XCTAssertEqual(trader.count, 22)
        XCTAssertEqual(spy.count, 21)
        XCTAssertEqual(perf.rows(.all).count, 22)
        // Both lines use the same x for the same ET date.
        for s in spy {
            XCTAssertTrue(trader.contains { $0.date == s.date && $0.day == s.day })
        }
        XCTAssertEqual(trader.map(\.date), trader.map(\.date).sorted())
        XCTAssertEqual(Set(trader.map(\.day)), Set(series.map(\.date)))
        XCTAssertEqual(trader.first?.date, Formatters.etDate("2026-11-02"))

        // Ranges window the same rows for both series.
        let week = perf.rows(.oneWeek)
        XCTAssertEqual(week.map(\.day), ["2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02"])
        XCTAssertEqual(perf.rows(.oneMonth).count, 22)

        // End labels and the crosshair readout.
        XCTAssertEqual(perf.endLabel(.trader, .all), "+0.8%")
        XCTAssertEqual(perf.endLabel(.spy, .all), "+4.6%")
        let row = try XCTUnwrap(perf.nearest(to: try XCTUnwrap(Formatters.etDate("2026-11-05")).addingTimeInterval(3600), in: .all))
        XCTAssertEqual(row.day, "2026-11-05")
        XCTAssertEqual(perf.readout(row), ReadoutText(date: "Nov 5", trader: "+0.46%", spy: "—"))
        let domain = perf.yDomain(.all)
        XCTAssertLessThanOrEqual(domain.lowerBound, -0.07)
        XCTAssertGreaterThanOrEqual(domain.upperBound, 4.7)
    }

    // MARK: Detail

    func test_detail_rule_marks_present_for_cost_stop_target() throws {
        let detail = try Fixture.decode(SymbolDetail.self, "symbol-MSFT")
        let holding = try Fixture.decode(Holdings.self, "holdings").positions.first { $0.symbol == "MSFT" }
        let bars = try Fixture.decode(Bars.self, "bars-MSFT-1M")
        let m = HoldingDetailModel(symbol: "MSFT", detail: detail, holding: holding, bars: bars)

        XCTAssertEqual(m.ruleLines.map(\.kind), [.target, .cost, .stop])
        XCTAssertEqual(m.ruleLines.map(\.value), [482, 420.05, 396])
        XCTAssertEqual(m.ruleLines.map(\.label), ["Target", "Cost", "Stop"])
        XCTAssertEqual(m.pricePoints.count, 22)
        XCTAssertEqual(m.fillMarks.count, 1, "the Nov 3 buy is inside the month")
        XCTAssertEqual(m.fillMarks.first?.side, .buy)
        let domain = m.yDomain
        XCTAssertLessThanOrEqual(domain.lowerBound, 396)
        XCTAssertGreaterThanOrEqual(domain.upperBound, 482)

        XCTAssertEqual(m.title, "MSFT")
        XCTAssertEqual(m.name, "Microsoft Corporation Common Stock")
        XCTAssertEqual(m.price, "$438.20")
        XCTAssertEqual(m.positionChange?.text, "▲ 4.3% on position")
        XCTAssertEqual(m.facts.map(\.label), ["Shares", "Avg cost", "Value", "Stop", "Target", "Review by"])
        XCTAssertEqual(m.facts.map(\.value), ["0.4012", "$420.05", "$175.81", "$396.00", "$482.00", "Dec 12"])
        XCTAssertEqual(m.thesisTitle, "Claude's thesis · confidence 0.78")
        XCTAssertEqual(m.sources.count, 6)

        // Intraday bars: the fill is outside the window, the rule marks stay.
        let day = HoldingDetailModel(
            symbol: "MSFT", detail: detail, holding: holding, bars: try Fixture.decode(Bars.self, "bars-MSFT-1D"))
        XCTAssertTrue(day.fillMarks.isEmpty)
        XCTAssertEqual(day.ruleLines.count, 3)

        // Before anything loads: no lines, no NaN.
        let empty = HoldingDetailModel(symbol: "MSFT", detail: nil, holding: nil, bars: nil)
        XCTAssertTrue(empty.ruleLines.isEmpty)
        XCTAssertTrue(empty.pricePoints.isEmpty)
        XCTAssertEqual(empty.price, "—")
    }

    func test_detail_skips_bars_with_null_close() throws {
        let json = #"{"symbol":"MSFT","range":"1M","timeframe":"1Day","feed":"iex","feedFallback":false,"stale":false,"bars":[{"t":"2026-11-02T05:00:00.000Z","o":null,"h":null,"l":null,"c":null,"v":null},{"t":"2026-11-03T05:00:00.000Z","o":1,"h":2,"l":0.5,"c":1.5,"v":10}]}"#
        let bars = try APIClient.makeDecoder().decode(Bars.self, from: Data(json.utf8))
        let m = HoldingDetailModel(symbol: "MSFT", detail: nil, holding: nil, bars: bars)
        XCTAssertEqual(m.pricePoints.map(\.close), [1.5])
    }

    // MARK: Plan

    func test_plan_actions_and_rejections() throws {
        let m = PlanModel(try Fixture.decode(Plan.self, "plan"))
        XCTAssertEqual(m.header, "Weekly review · Sun Nov 29 · $1.12")
        XCTAssertEqual(m.actions.map(\.tag), [.buy, .buy, .trim, .hold, .hold, .hold, .rejected, .rejected])
        XCTAssertEqual(m.actions.map(\.symbol), ["COST", "JPM", "XLE", "MSFT", "SPY", "NVDA", "AMD", "Unreadable action"])
        XCTAssertEqual(m.actions[0].detail, "conf 0.72 · $180")
        XCTAssertEqual(
            m.actions[0].reason, "Membership-fee growth plus November comps (8-K). Stop $868.00 · target $1,040.00")
        XCTAssertEqual(m.actions[1].reason, "Net interest income guide raised. Buy up to $245.00 until Dec 5")
        XCTAssertEqual(m.actions[6].detail, "conf 0.55 · $150")
        XCTAssertEqual(
            m.actions[6].reason,
            "Confidence 0.55 below minimum 0.6 · url https://not-approved.example/amd is not on the approved source list")
        XCTAssertEqual(m.researchNext, ["LLY", "UNH", "AVGO"])
        // Every row with a real symbol taps through to the symbol detail; the unreadable rejection doesn't.
        XCTAssertEqual(m.actions.map(\.link), ["COST", "JPM", "XLE", "MSFT", "SPY", "NVDA", "AMD", nil])
        XCTAssertNil(m.message)
        XCTAssertEqual(PlanTag(action: "exit"), .exit)
        XCTAssertEqual(PlanTag(action: "add"), .buy)
    }

    func test_plan_link_refuses_symbols_the_client_would_reject() {
        XCTAssertEqual(PlanModel.link("LLY"), "LLY")
        XCTAssertEqual(PlanModel.link("BRK.B"), "BRK.B")
        XCTAssertNil(PlanModel.link("../x"))
        XCTAssertNil(PlanModel.link(""))
        XCTAssertNil(PlanModel.link(nil))
    }

    // MARK: Detail for a symbol that isn't held (Plan tap-through)

    private func notHeldDetail(plan: PlanEntry?) -> SymbolDetail {
        SymbolDetail(
            asOf: "2026-12-02T15:47:00.000Z", stale: false, symbol: plan?.symbol ?? "LLY", name: "Eli Lilly",
            position: nil, plan: plan, fills: [], sources: plan?.sources ?? [])
    }

    func test_detail_for_a_planned_symbol_without_a_position() throws {
        let entry = try XCTUnwrap(try Fixture.decode(Plan.self, "plan").actions.first { $0.symbol == "JPM" })
        let bars = try Fixture.decode(Bars.self, "bars-MSFT-1M")
        let m = HoldingDetailModel(symbol: "JPM", detail: notHeldDetail(plan: entry), holding: nil, bars: bars)
        XCTAssertFalse(m.isHeld)
        XCTAssertEqual(m.price, Formatters.currency(bars.bars.last?.c), "last close, with no position")
        XCTAssertNil(m.positionChange)
        XCTAssertEqual(m.pricePoints.count, 22)
        XCTAssertEqual(m.ruleLines.map(\.kind), [.target, .stop])
        XCTAssertFalse(m.ruleLines.contains { $0.kind == .cost }, "no cost line without a position")
        XCTAssertEqual(m.facts.map(\.label), ["Buy up to", "Valid until", "Stop", "Target", "Review by"])
        XCTAssertEqual(m.facts.map(\.value), ["$245.00", "Dec 5", "$228.00", "$270.00", "Dec 31"])
        XCTAssertEqual(m.thesis, "Net interest income guide raised.")
        XCTAssertEqual(m.thesisTitle, "Claude's thesis · confidence 0.64")
        XCTAssertEqual(m.sources, entry.sources)
        XCTAssertNotNil(m.feedNote)
    }

    func test_detail_for_a_research_symbol_with_nothing_but_bars() throws {
        let bars = try Fixture.decode(Bars.self, "bars-MSFT-1M")
        let m = HoldingDetailModel(symbol: "LLY", detail: notHeldDetail(plan: nil), holding: nil, bars: bars)
        XCTAssertFalse(m.isHeld)
        XCTAssertEqual(m.title, "LLY")
        XCTAssertEqual(m.name, "Eli Lilly")
        XCTAssertTrue(m.ruleLines.isEmpty)
        XCTAssertTrue(m.fillMarks.isEmpty)
        XCTAssertEqual(m.facts.map(\.label), ["Stop", "Target", "Review by"])
        XCTAssertEqual(m.facts.map(\.value), ["—", "—", "—"])
        XCTAssertNil(m.thesis)
        XCTAssertTrue(m.sources.isEmpty)
        XCTAssertTrue(m.yDomain.lowerBound.isFinite && m.yDomain.upperBound.isFinite)

        let held = HoldingDetailModel(
            symbol: "MSFT", detail: try Fixture.decode(SymbolDetail.self, "symbol-MSFT"), holding: nil, bars: bars)
        XCTAssertTrue(held.isHeld, "the detail's own position counts")
    }
}
