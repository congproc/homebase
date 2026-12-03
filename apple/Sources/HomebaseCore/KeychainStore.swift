import Foundation
#if canImport(Security)
import Security
#endif

public protocol KeychainStoring: Sendable {
    func set(_ value: Data, account: String) throws
    func get(account: String) throws -> Data?
    func delete(account: String) throws
}

public enum KeychainError: Error, LocalizedError, Equatable, Sendable {
    case unexpectedStatus(Int32)
    case unavailable

    public var errorDescription: String? {
        switch self {
        case .unexpectedStatus(let status): return "Keychain operation failed (OSStatus \(status))."
        case .unavailable: return "Keychain is unavailable on this platform."
        }
    }
}

/// Device-local Keychain wrapper for optional per-host integration secrets.
/// Never stores values in UserDefaults, plain files, or iCloud Keychain sync.
public final class AppleKeychainStore: KeychainStoring {
    public let service: String

    public init(service: String = "homebase.secrets.v1") {
        self.service = service
    }

    public func set(_ value: Data, account: String) throws {
        #if canImport(Security)
        try delete(account: account)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: value,
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw KeychainError.unexpectedStatus(status)
        }
        #else
        throw KeychainError.unavailable
        #endif
    }

    public func get(account: String) throws -> Data? {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else {
            throw KeychainError.unexpectedStatus(status)
        }
        return result as? Data
        #else
        throw KeychainError.unavailable
        #endif
    }

    public func delete(account: String) throws {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.unexpectedStatus(status)
        }
        #else
        throw KeychainError.unavailable
        #endif
    }
}

public final class InMemoryKeychainStore: KeychainStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]

    public init() {}

    public func set(_ value: Data, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage[account] = value
    }

    public func get(account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage[account]
    }

    public func delete(account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage.removeValue(forKey: account)
    }
}
