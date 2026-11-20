import Foundation
import Security

/// Where the server token lives. `KeychainStore` in the app; an in-memory store in tests.
protocol TokenStoring: Sendable {
    func token() -> String?
    func setToken(_ token: String) throws
    func clearToken()
}

struct KeychainError: Error, Equatable {
    let status: OSStatus
}

/// The server token in the iOS Keychain: a generic password, service `swingtrader.server`, readable after the first
/// unlock and never synced or migrated off this device.
struct KeychainStore: TokenStoring {
    let service: String
    let account: String

    init(service: String = "swingtrader.server", account: String = "token") {
        self.service = service
        self.account = account
    }

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    func token() -> String? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func setToken(_ token: String) throws {
        let data = Data(token.utf8)
        let update: [String: Any] = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw KeychainError(status: status) }
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(add as CFDictionary, nil)
        guard addStatus == errSecSuccess else { throw KeychainError(status: addStatus) }
    }

    func clearToken() {
        SecItemDelete(query as CFDictionary)
    }
}
