import SwiftUI

/// Server address, token re-entry, the raw paper-account line, and a note on the price feed.
struct SettingsView: View {
    let settings: Settings
    let state: AppState
    /// After the address or token is saved, or Settings are cleared.
    let onChanged: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirmDisconnect = false

    private var startingCapital: String {
        Formatters.wholeCurrency(state.overview?.sleeve.startingCapitalUsd ?? 1000)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Server") {
                    LabeledContent("Address", value: settings.address ?? "Not set")
                    LabeledContent("Token", value: settings.hasToken ? "Saved in Keychain" : "Not set")
                    NavigationLink("Change address or token") {
                        ServerForm(settings: settings) {
                            onChanged()
                            dismiss()
                        }
                    }
                    if let updated = state.lastUpdated {
                        LabeledContent("Last updated", value: Formatters.etWeekdayTime(updated) + " ET")
                    }
                }

                Section {
                    LabeledContent("Paper account", value: Formatters.currency(state.overview?.paperAccountEquity))
                        .monospacedDigit()
                } footer: {
                    Text("The whole Alpaca paper account. The trader only uses its \(startingCapital) sleeve, "
                        + "and every other number in the app is the sleeve's.")
                }

                Section("Data") {
                    Text("Prices and charts come from Alpaca market data through the Mac. During market hours "
                        + "they use the free IEX feed, which can differ slightly from the consolidated price; "
                        + "after hours they use SIP. Nothing in this app can place or change an order.")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }

                Section {
                    Button("Disconnect from this Mac", role: .destructive) { confirmDisconnect = true }
                } footer: {
                    Text("Removes the address, the token and the saved data from this phone.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.page)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .confirmationDialog("Disconnect from this Mac?", isPresented: $confirmDisconnect) {
                Button("Disconnect", role: .destructive) {
                    settings.clear()
                    onChanged()
                    dismiss()
                }
            }
        }
    }
}

/// Address and token re-entry, with the same connection test as Setup.
struct ServerForm: View {
    let settings: Settings
    let onSaved: () -> Void

    @State private var model: SetupModel
    @State private var saveError: String?

    init(settings: Settings, onSaved: @escaping () -> Void) {
        self.settings = settings
        self.onSaved = onSaved
        _model = State(initialValue: SetupModel(address: settings.address ?? ""))
    }

    var body: some View {
        Form {
            Section {
                TextField("10.8.0.1:8787", text: $model.address)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Token", text: $model.token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } footer: {
                Text("Paste the token again even if only the address changed.")
            }
            Section {
                Button("Test connection") { Task { await model.testConnection() } }
                    .disabled(model.status == .testing)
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
            Section {
                Button("Save") {
                    do {
                        try settings.save(address: model.address, token: model.token)
                        saveError = nil
                        onSaved()
                    } catch {
                        saveError = "Couldn't save: check the address and token."
                    }
                }
                .disabled(!model.canSave)
                if let saveError {
                    Label {
                        Text(saveError).foregroundStyle(Theme.textPrimary)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.page)
        .navigationTitle("Server")
    }
}
