#if DEBUG
import Foundation

/// Preview data built from the server's recorded fixtures (bundled in Debug builds under `Fixtures/`).
@MainActor
enum PreviewData {
    static func load<T: Decodable>(_ type: T.Type, _ name: String) -> T? {
        guard let url = Bundle.main.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? APIClient.makeDecoder().decode(type, from: data)
    }

    /// An `AppState` holding the fixtures; `overview` picks the variant (`overview-unknown`, `overview-no-baseline`).
    static func state(overview: String = "overview") -> AppState {
        let state = AppState(cache: nil)
        state.seedForPreview(
            overview: load(Overview.self, overview),
            holdings: load(Holdings.self, "holdings"),
            activity: load(Activity.self, "activity"),
            plan: load(Plan.self, "plan"))
        return state
    }
}
#endif
