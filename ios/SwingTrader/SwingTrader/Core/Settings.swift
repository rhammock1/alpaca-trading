import Foundation
import Observation

enum SettingsError: Error, Equatable {
    case badAddress
    case emptyToken
}

/// The server address (UserDefaults) and token (Keychain). Nothing here is cleared on a 401: the owner re-enters the
/// token in Setup, or clears both from Settings.
@MainActor
@Observable
final class Settings {
    static let shared = Settings()
    static let addressKey = "serverAddress"
    nonisolated static let defaultPort = 8787

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let tokens: any TokenStoring

    /// As the owner typed it (trimmed). `baseURL` is the normalized form.
    var address: String? {
        didSet { defaults.set(address, forKey: Self.addressKey) }
    }

    private(set) var hasToken: Bool

    init(defaults: UserDefaults = .standard, tokens: any TokenStoring = KeychainStore()) {
        self.defaults = defaults
        self.tokens = tokens
        address = defaults.string(forKey: Self.addressKey)
        hasToken = tokens.token() != nil
    }

    var baseURL: URL? { address.flatMap(Self.normalizedBaseURL) }

    var isConfigured: Bool { baseURL != nil && hasToken }

    /// A client for the saved server, or `nil` until both address and token are set.
    func client(session: URLSession = .shared) -> APIClient? {
        guard let baseURL, let token = tokens.token() else { return nil }
        return APIClient(baseURL: baseURL, token: token, session: session)
    }

    func save(address rawAddress: String, token rawToken: String) throws {
        let trimmedAddress = rawAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.normalizedBaseURL(trimmedAddress) != nil else { throw SettingsError.badAddress }
        guard !token.isEmpty else { throw SettingsError.emptyToken }
        try tokens.setToken(token)
        hasToken = true
        address = trimmedAddress
    }

    func clear() {
        tokens.clearToken()
        hasToken = false
        address = nil
        defaults.removeObject(forKey: Self.addressKey)
    }

    /// `10.8.0.1` → `http://10.8.0.1:8787`. Accepts an optional `http://` or `https://` and port; refuses paths,
    /// queries and other schemes. Plain http is fine: the traffic is inside WireGuard.
    nonisolated static func normalizedBaseURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        guard var components = URLComponents(string: withScheme),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.path.isEmpty || components.path == "/",
              components.query == nil, components.fragment == nil,
              components.user == nil, components.password == nil else { return nil }
        components.scheme = scheme
        components.path = ""
        if components.port == nil { components.port = defaultPort }
        return components.url
    }
}
