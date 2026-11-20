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

    private var pushReady: Bool {
        !fixtureMode && settings.isConfigured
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
                SetupView(settings: settings, reason: reason) { settingsChanged() }
            case .main:
                MainTabs(settings: settings, state: state, refresh: refresh, settingsChanged: settingsChanged)
            }
        }
        .environment(\.apiClient, client)
        .background(Theme.page)
        .task {
            // Drops a cache that belongs to a different server than the saved one.
            if !fixtureMode { state.applySettings(server: settings.baseURL) }
            await refresh()
        }
        .task(id: pushReady) {
            // Ask for notification permission only once setup is complete.
            if pushReady { await PushManager.shared.start() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await refresh() }
                if pushReady { Task { await PushManager.shared.appBecameActive() } }
            }
        }
    }

    /// After Setup or Settings save or clear the server: clear another server's data, ignore in-flight requests,
    /// then load from the new one.
    private func settingsChanged() {
        state.applySettings(server: settings.baseURL)
        Task { await refresh() }
        if pushReady { Task { await PushManager.shared.settingsChanged() } }
    }

    private func refresh() async {
        guard let client else { return }
        await state.refreshAll(client)
    }
}

/// The four tabs, with Settings from the Overview toolbar.
struct MainTabs: View {
    let settings: Settings
    let state: AppState
    let refresh: () async -> Void
    let settingsChanged: () -> Void

    @State private var showSettings = false
    @Bindable private var router = AppRouter.shared

    enum TabID: String, Hashable {
        case overview, holdings, activity, plan
    }

    /// Debug screenshots: `-UITestTab holdings` opens on that tab.
    static var initialTab: TabID {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-UITestTab"), i + 1 < args.count, let tab = TabID(rawValue: args[i + 1]) {
            return tab
        }
        #endif
        return .overview
    }

    var body: some View {
        TabView(selection: $router.tab) {
            Tab("Overview", systemImage: "house", value: TabID.overview) {
                OverviewView(state: state, refresh: refresh) { showSettings = true }
            }
            Tab("Holdings", systemImage: "chart.bar.xaxis", value: TabID.holdings) {
                HoldingsView(state: state, refresh: refresh)
            }
            Tab("Activity", systemImage: "waveform.path.ecg", value: TabID.activity) {
                ActivityView(state: state, refresh: refresh)
            }
            Tab("Plan", systemImage: "doc.text", value: TabID.plan) {
                PlanView(state: state, refresh: refresh)
            }
        }
        .tint(Theme.trader)
        .sheet(isPresented: $showSettings) {
            SettingsView(settings: settings, state: state, onChanged: settingsChanged)
        }
    }
}

/// "Last updated 10:47 AM · can't reach the trader" while the server is unreachable, or "The trader answered with an
/// error (HTTP 502). Showing last data." while it answers with errors. Shown on every tab; at most one at a time.
struct OfflineBanner: View {
    let state: AppState

    var body: some View {
        if let text = state.bannerText {
            banner(text, icon: "wifi.slash", identifier: "offlineBanner")
        } else if let text = state.errorBannerText {
            banner(text, icon: "exclamationmark.triangle.fill", identifier: "errorBanner")
        }
    }

    private func banner(_ text: String, icon: String, identifier: String) -> some View {
        Label {
            Text(text).foregroundStyle(Theme.textPrimary)
        } icon: {
            Image(systemName: icon).foregroundStyle(Theme.warning)
        }
        .font(.footnote)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.cardRaised, in: .rect(cornerRadius: 10))
        .accessibilityIdentifier(identifier)
    }
}
