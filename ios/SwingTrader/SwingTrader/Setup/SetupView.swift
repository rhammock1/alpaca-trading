import Observation
import SwiftUI

/// First-run setup and token re-entry: the server address, the token, a connection test, and save.
@MainActor
@Observable
final class SetupModel {
    enum Status: Equatable {
        case idle
        case testing
        case connected(String)
        case failed(String)
    }

    var address: String
    var token: String
    private(set) var status: Status = .idle

    init(address: String = "", token: String = "") {
        self.address = address
        self.token = token
    }

    var baseURL: URL? { Settings.normalizedBaseURL(address) }

    var trimmedToken: String { token.trimmingCharacters(in: .whitespacesAndNewlines) }

    var canSave: Bool { baseURL != nil && !trimmedToken.isEmpty }

    /// `GET /v1/health` (reachable?) then `GET /v1/overview` (token accepted?).
    func testConnection(session: URLSession = .shared) async {
        guard let baseURL else {
            status = .failed("Enter the Mac's WireGuard address, like 10.8.0.1 or 10.8.0.1:8787.")
            return
        }
        guard !trimmedToken.isEmpty else {
            status = .failed("Paste the token from the Mac.")
            return
        }
        status = .testing
        let client = APIClient(baseURL: baseURL, token: trimmedToken, session: session)
        do {
            let health = try await client.health()
            guard health.ok else {
                status = .failed(Self.message(for: .server(200)))
                return
            }
            let overview = try await client.overview()
            let sleeve = overview.sleeve.state == .ok ? Formatters.currency(overview.sleeve.equityUsd) : "unknown"
            status = .connected("Connected · sleeve \(sleeve)")
        } catch {
            status = .failed(Self.message(for: error))
        }
    }

    static func message(for error: APIError) -> String {
        switch error {
        case .unreachable:
            "Can't reach the trader. Check that WireGuard is on and the address is right."
        case .unauthorized:
            "The trader is reachable, but it rejected this token."
        case .server(let code):
            "The trader answered with an error (HTTP \(code)). Try again in a minute."
        case .decoding:
            "The trader answered, but the app couldn't read it. The app and server may be out of date."
        case .badRequest:
            "The app built a request the trader can't accept."
        }
    }
}

struct SetupView: View {
    let settings: Settings
    let reason: RootRoute.SetupReason
    let onSaved: () -> Void

    @State private var model: SetupModel
    @State private var saveError: String?

    init(settings: Settings, reason: RootRoute.SetupReason, onSaved: @escaping () -> Void) {
        self.settings = settings
        self.reason = reason
        self.onSaved = onSaved
        _model = State(initialValue: SetupModel(address: settings.address ?? ""))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if reason == .tokenRejected {
                        Label("The trader rejected the saved token. Paste the current one.",
                              systemImage: "key.slash")
                            .foregroundStyle(Theme.textPrimary)
                    } else {
                        Text("Connect to the trader on your Mac over WireGuard. Nothing here can place orders.")
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
                Section("Server") {
                    TextField("10.8.0.1:8787", text: $model.address)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textContentType(.URL)
                    SecureField("Token", text: $model.token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Section {
                    Button {
                        Task { await model.testConnection() }
                    } label: {
                        HStack {
                            Text("Test connection")
                            Spacer()
                            if model.status == .testing { ProgressView() }
                        }
                    }
                    .disabled(model.status == .testing)
                    statusRow
                }
                Section {
                    Button("Save") { save() }
                        .disabled(!model.canSave)
                    if let saveError {
                        Label(saveError, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Theme.textPrimary)
                            .symbolRenderingMode(.multicolor)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.page)
            .navigationTitle("Swing Trader")
        }
    }

    @ViewBuilder private var statusRow: some View {
        switch model.status {
        case .idle, .testing:
            EmptyView()
        case .connected(let text):
            Label {
                Text(text).foregroundStyle(Theme.textPrimary)
            } icon: {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.good)
            }
        case .failed(let text):
            Label {
                Text(text).foregroundStyle(Theme.textPrimary)
            } icon: {
                Image(systemName: "xmark.octagon.fill").foregroundStyle(Theme.critical)
            }
        }
    }

    private func save() {
        do {
            try settings.save(address: model.address, token: model.token)
            saveError = nil
            onSaved()
        } catch {
            saveError = "Couldn't save: check the address and token."
        }
    }
}
