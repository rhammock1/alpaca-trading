import SwiftUI

@main
struct SwingTraderApp: App {
    @State private var settings = Settings()
    @State private var state: AppState
    private let fixtureMode: Bool

    init() {
        #if DEBUG
        let fixtureMode = APIClient.fixtureMode
        #else
        let fixtureMode = false
        #endif
        self.fixtureMode = fixtureMode
        // Fixture runs (screenshots) never read or write the real offline cache.
        _state = State(initialValue: AppState(cache: fixtureMode ? nil : ResponseCache.appDefault()))
    }

    var body: some Scene {
        WindowGroup {
            RootView(settings: settings, state: state, fixtureMode: fixtureMode)
                .preferredColorScheme(.dark)
        }
    }
}
