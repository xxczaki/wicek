import CryptoKit
import Foundation
import Security

enum DeviceKeyError: LocalizedError {
    case secureEnclaveUnavailable
    case keychain(OSStatus)

    var errorDescription: String? {
        switch self {
        case .secureEnclaveUnavailable: "This device has no Secure Enclave."
        case .keychain(let status): "Keychain error \(status)."
        }
    }
}

struct DeviceKey {
    private static let keychainService = "com.xxczaki.WicekHealth"
    private static let keychainAccount = "device-key"

    let privateKey: SecureEnclave.P256.Signing.PrivateKey

    var publicKeyBase64: String {
        privateKey.publicKey.derRepresentation.base64EncodedString()
    }

    var keyID: String {
        let digest = SHA256.hash(data: privateKey.publicKey.derRepresentation)
        return String(Data(digest).base64URLEncoded().prefix(16))
    }

    static func loadOrCreate() throws -> DeviceKey {
        guard SecureEnclave.isAvailable else { throw DeviceKeyError.secureEnclaveUnavailable }
        if let stored = try readKeychain() {
            return DeviceKey(privateKey: try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: stored))
        }

        var error: Unmanaged<CFError>?
        guard let accessControl = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            .privateKeyUsage,
            &error
        ) else {
            throw error!.takeRetainedValue() as Error
        }
        let privateKey = try SecureEnclave.P256.Signing.PrivateKey(accessControl: accessControl)
        try writeKeychain(privateKey.dataRepresentation)
        return DeviceKey(privateKey: privateKey)
    }

    func signedToken(audience: String, body: Data, lifetimeSeconds: Int = 60) throws -> String {
        let now = Int(Date().timeIntervalSince1970)
        let header: [String: String] = ["alg": "ES256", "typ": "JWT", "kid": keyID]
        let claims: [String: Any] = [
            "aud": audience,
            "iat": now,
            "exp": now + lifetimeSeconds,
            "jti": UUID().uuidString,
            "bh": Data(SHA256.hash(data: body)).base64URLEncoded(),
        ]
        let signingInput = [
            try JSONSerialization.data(withJSONObject: header, options: .sortedKeys).base64URLEncoded(),
            try JSONSerialization.data(withJSONObject: claims, options: .sortedKeys).base64URLEncoded(),
        ].joined(separator: ".")
        let signature = try privateKey.signature(for: Data(signingInput.utf8))
        return "\(signingInput).\(signature.rawRepresentation.base64URLEncoded())"
    }

    private static func readKeychain() throws -> Data? {
        var result: AnyObject?
        let status = SecItemCopyMatching([
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: keychainService,
            kSecAttrAccount: keychainAccount,
            kSecReturnData: true,
        ] as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw DeviceKeyError.keychain(status) }
        return result as? Data
    }

    private static func writeKeychain(_ data: Data) throws {
        let status = SecItemAdd([
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: keychainService,
            kSecAttrAccount: keychainAccount,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData: data,
        ] as CFDictionary, nil)
        guard status == errSecSuccess else { throw DeviceKeyError.keychain(status) }
    }
}

extension Data {
    func base64URLEncoded() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
