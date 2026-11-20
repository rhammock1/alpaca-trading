import SwiftUI

@main
struct SwingTraderApp: App {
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
    }

    var body: some Scene {
        WindowGroup {
            RootView(settings: settings, state: state, fixtureMode: fixtureMode)
                .preferredColorScheme(.dark)
        }
    }
}
