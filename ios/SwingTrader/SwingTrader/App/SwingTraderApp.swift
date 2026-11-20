import SwiftUI

@main
struct SwingTraderApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var settings = Settings()
    @State private var state: AppState
    private let fixtureMode: Bool

    init() {
        #if DEBUG
        let fixtureMode = APIClient.fixtureMode
        // Fixture runs (screenshots) never read or write the real offline cache.
        let cache = fixtureMode ? nil : ResponseCache.appDefault()
        #else
        let fixtureMode = false
        let cache = ResponseCache.appDefault()
        #endif
        self.fixtureMode = fixtureMode
        _state = State(initialValue: AppState(cache: cache))
        let settings = _settings.wrappedValue
        PushManager.shared.poster = { token, environment in
            guard let client = settings.client() else { return false }
            return (try? await client.registerDevice(token: token, environment: environment)) != nil
        }
    }

    var body: some Scene {
        WindowGroup {
            RootView(settings: settings, state: state, fixtureMode: fixtureMode)
                .preferredColorScheme(.dark)
        }
    }
}
