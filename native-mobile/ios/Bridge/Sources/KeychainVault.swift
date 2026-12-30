import Foundation
import Security

/// The core's sign-in kept in the Keychain of this device only: never in a backup, never on another device,
/// readable after the first unlock so a message written in the background can still go out.
final class KeychainVault: Vault, @unchecked Sendable {
    private let service: String

    init(service: String = "com.bridge.app.next.vault") {
        self.service = service
    }

    private func query(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: name,
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
        ]
    }

    func read(name: String) throws -> String? {
        var q = query(name)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: AnyObject?
        let status = SecItemCopyMatching(q as CFDictionary, &found)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = found as? Data else { throw VaultError.Closed }
        guard let secret = String(data: data, encoding: .utf8) else {
            // What cannot be read is not kept: the core asks for a new sign-in.
            SecItemDelete(query(name) as CFDictionary)
            return nil
        }
        return secret
    }

    func write(name: String, secret: String) throws {
        let data = Data(secret.utf8)
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query(name) as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = query(name)
            add.merge(update) { _, new in new }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw VaultError.Closed }
    }

    func erase(name: String) throws {
        let status = SecItemDelete(query(name) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw VaultError.Closed }
    }
}
