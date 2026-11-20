import SwiftUI

/// Which top-level screen to show. Pure, so the routing is unit-tested.
enum RootRoute: Equatable {
    enum SetupReason: Equatable {
        case firstRun
        case tokenRejected
    }

    case setup(SetupReason)
    case main

    /// Setup until both address and token are saved; Setup again (keeping everything) when the server answers 401.
    @MainActor
    static func resolve(settings: Settings, state: AppState) -> RootRoute {
        guard settings.isConfigured else { return .setup(.firstRun) }
        if state.connection == .unauthorized { return .setup(.tokenRejected) }
        return .main
    }
}

struct RootView: View {
    let settings: Settings
    let state: AppState
    let fixtureMode: Bool

    @Environment(\.scenePhase) private var scenePhase

    private var route: RootRoute {
        fixtureMode ? .main : RootRoute.resolve(settings: settings, state: state)
    }

    private var client: APIClient? {
        #if DEBUG
        if fixtureMode { return .fixtures() }
        #endif
        return settings.client()
    }

    var body: some View {
        Group {
            switch route {
            case .setup(let reason):
                SetupView(settings: settings, reason: reason) {
                    state.resetConnection()
                    Task { await refresh() }
                }
            case .main:
                MainTabs(state: state, refresh: refresh)
            }
        }
        .background(Theme.page)
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
    }

    private func refresh() async {
        guard let client else { return }
        await state.refreshAll(client)
    }
}

/// The four tabs. Task 7 replaces the placeholder contents with the real screens.
struct MainTabs: View {
    let state: AppState
    let refresh: () async -> Void

    var body: some View {
        TabView {
            Tab("Overview", systemImage: "chart.line.uptrend.xyaxis") {
                placeholder("Overview") {
                    LabeledContent("Account value", value: Formatters.currency(state.overview?.sleeve.equityUsd))
                    LabeledContent("Today", value: Formatters.signedPercent(state.overview?.today.changePct))
                }
            }
            Tab("Holdings", systemImage: "list.bullet") {
                placeholder("Holdings") {
                    ForEach(state.holdings?.positions ?? []) { p in
                        LabeledContent(p.symbol, value: Formatters.signedPercent(p.unrealizedPct))
                    }
                }
            }
            Tab("Activity", systemImage: "bell") {
                placeholder("Activity") {
                    ForEach(state.activity?.items ?? []) { item in
                        LabeledContent(item.title, value: Formatters.etClock(item.date))
                    }
                }
            }
            Tab("Plan", systemImage: "doc.text") {
                placeholder("Plan") {
                    ForEach(state.plan?.actions ?? []) { a in
                        LabeledContent(a.symbol, value: a.action.uppercased())
                    }
                }
            }
        }
    }

    private func placeholder(_ title: String, @ViewBuilder rows: () -> some View) -> some View {
        NavigationStack {
            List {
                OfflineBanner(state: state)
                rows()
            }
            .scrollContentBackground(.hidden)
            .background(Theme.page)
            .refreshable { await refresh() }
            .navigationTitle(title)
        }
    }
}

/// "Last updated 10:47 AM · can't reach the trader". Shown on every tab while the server is unreachable.
struct OfflineBanner: View {
    let state: AppState

    var body: some View {
        if let text = state.bannerText {
            Label {
                Text(text).foregroundStyle(Theme.textPrimary)
            } icon: {
                Image(systemName: "wifi.slash").foregroundStyle(Theme.warning)
            }
            .font(.footnote)
            .accessibilityIdentifier("offlineBanner")
        }
    }
}
