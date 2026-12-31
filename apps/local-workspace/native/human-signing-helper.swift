import AppKit
import CryptoKit
import Foundation
import LocalAuthentication
import Security
import SystemConfiguration

private let protocolVersion = "EC-ARCHAITECT-MAC-SIGNER-V1"
private let maximumBytes = 64 * 1024

private enum SigningFailure: String, Error {
    case invalidRequest = "INVALID_REQUEST"
    case unavailable = "IDENTITY_SIGNING_UNAVAILABLE"
    case cancelled = "IDENTITY_CONFIRMATION_CANCELLED"
    case denied = "IDENTITY_OS_AUTHENTICATION_DENIED"
    case orphan = "IDENTITY_KEY_CREATION_INDETERMINATE"
}

private func uuid(_ value: String) -> Bool {
    UUID(uuidString: value)?.uuidString.lowercased() == value
}

private func hexDigest(_ bytes: Data) -> String {
    SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

private struct KeyNamespace {
    let runID: String?
    let keyID: String

    var tag: Data {
        let prefix = runID.map { "EC-ArchAItect.AuthorizationQualification.\($0)" } ??
            "EC-ArchAItect.HumanIdentity"
        return Data("\(prefix).\(keyID)".utf8)
    }

    var label: String { runID == nil ? "EC ArchAItect identity" : "EC ArchAItect TEST ONLY" }

    init(_ request: [String: Any]) throws {
        guard let keyID = request["keyId"] as? String, uuid(keyID) else { throw SigningFailure.invalidRequest }
        self.keyID = keyID
        #if QUALIFICATION
        guard let runID = request["runId"] as? String, uuid(runID) else { throw SigningFailure.invalidRequest }
        self.runID = runID
        #else
        guard request["runId"] is NSNull else { throw SigningFailure.invalidRequest }
        runID = nil
        #endif
    }
}

private func consoleAccount() -> Bool {
    var uid: uid_t = 0
    let name = SCDynamicStoreCopyConsoleUser(nil, &uid, nil) as String?
    return uid != 0 && uid == geteuid() && name != nil && name != "loginwindow"
}

@MainActor
private func confirm(title: String, exactText: String) async throws -> LAContext {
    guard consoleAccount(), NSApplication.shared.setActivationPolicy(.accessory) else {
        throw SigningFailure.unavailable
    }
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = "Review the complete request before continuing. macOS will then authenticate the console account."
    let display = NSTextView(frame: NSRect(x: 0, y: 0, width: 620, height: 270))
    display.string = exactText
    display.isEditable = false
    display.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    display.isVerticallyResizable = true
    let scroll = NSScrollView(frame: display.frame)
    scroll.hasVerticalScroller = true
    scroll.documentView = display
    alert.accessoryView = scroll
    alert.addButton(withTitle: "Continue to macOS authentication")
    alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1B}"
    alert.buttons.first?.keyEquivalent = ""
    NSApplication.shared.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertFirstButtonReturn else { throw SigningFailure.cancelled }

    let context = LAContext()
    context.localizedCancelTitle = "Cancel"
    context.touchIDAuthenticationAllowableReuseDuration = 0
    do {
        guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: title) else {
            throw SigningFailure.denied
        }
    } catch {
        context.invalidate()
        throw SigningFailure.denied
    }
    return context
}

private func keyQuery(_ owned: KeyNamespace, context: LAContext) -> [String: Any] {
    [
        kSecClass as String: kSecClassKey,
        kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrApplicationTag as String: owned.tag,
        kSecUseDataProtectionKeychain as String: true,
        kSecUseAuthenticationContext as String: context,
    ]
}

#if QUALIFICATION
// Use the same exact selector as public-key without requesting any result data.
// The diagnostic reports what this caller can observe, not global absence.
func diagnoseDisposableKey(
    _ request: [String: Any],
    lookup: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemCopyMatching
) throws -> [String: Any] {
    try fields(request, ["runId", "keyId"])
    let owned = try KeyNamespace(request)
    let context = LAContext()
    context.interactionNotAllowed = true
    defer { context.invalidate() }
    var query = keyQuery(owned, context: context)
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    let status = lookup(query as CFDictionary, nil)
    let outcome: String
    switch status {
    case errSecSuccess: outcome = "MATCH_VISIBLE"
    case errSecItemNotFound: outcome = "NOT_FOUND_IN_CONTEXT"
    case errSecAuthFailed: outcome = "AUTHENTICATION_FAILED"
    case errSecMissingEntitlement, errSecRestrictedAPI: outcome = "ACCESS_DENIED"
    case errSecInteractionNotAllowed, errSecInteractionRequired: outcome = "INTERACTION_REQUIRED"
    case errSecUserCanceled: outcome = "USER_CANCELED"
    default: outcome = "UNEXPECTED_ERROR"
    }
    return ["outcome": outcome, "osStatus": status]
}
#endif

private func persistentReference(_ owned: KeyNamespace, context: LAContext) throws -> Data {
    var query = keyQuery(owned, context: context)
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecReturnPersistentRef as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let ref = result as? Data else { throw SigningFailure.unavailable }
    return ref
}

private func ownedKey(_ owned: KeyNamespace, expectedReference: Data, context: LAContext) throws -> SecKey {
    guard try persistentReference(owned, context: context) == expectedReference else {
        throw SigningFailure.invalidRequest
    }
    var query = keyQuery(owned, context: context)
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecReturnRef as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let result, CFGetTypeID(result) == SecKeyGetTypeID() else { throw SigningFailure.unavailable }
    let key = result as! SecKey
    let attrs = SecKeyCopyAttributes(key) as? [String: Any]
    guard attrs?[kSecAttrTokenID as String] as? String == (kSecAttrTokenIDSecureEnclave as String) else {
        throw SigningFailure.unavailable
    }
    return key
}

private func publicSPKI(_ key: SecKey) throws -> Data {
    guard let publicKey = SecKeyCopyPublicKey(key),
          let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
          point.count == 65, point.first == 4 else { throw SigningFailure.unavailable }
    // SubjectPublicKeyInfo for id-ecPublicKey / prime256v1 and a 65-byte point.
    return Data([0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
                 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00]) + point
}

private func receipt(_ owned: KeyNamespace, key: SecKey, reference: Data) throws -> [String: Any] {
    let spki = try publicSPKI(key)
    return [
        "keyId": owned.keyID,
        "runId": owned.runID as Any? ?? NSNull(),
        "reference": reference.base64EncodedString(),
        "publicKeySpki": spki.base64EncodedString(),
        "fingerprint": hexDigest(spki),
        "protection": "secure-enclave",
        "algorithm": "ECDSA-P256-SHA256",
    ]
}

private func fields(_ request: [String: Any], _ extra: [String]) throws {
    guard Set(request.keys) == Set(["schema", "requestId", "operation"] + extra) else {
        throw SigningFailure.invalidRequest
    }
}

private func parseBytes(_ input: Any?) throws -> Data {
    guard let string = input as? String, let bytes = Data(base64Encoded: string),
          !bytes.isEmpty, bytes.base64EncodedString() == string else { throw SigningFailure.invalidRequest }
    return bytes
}

private func signingIntent(_ bytes: Data, _ owned: KeyNamespace) throws -> String {
    guard let text = String(data: bytes, encoding: .utf8), text.hasPrefix("EC-ARCHAITECT-HUMAN-INTENT-V1\n"),
          text.unicodeScalars.allSatisfy({ scalar in
              !CharacterSet.controlCharacters.contains(scalar) || scalar.value == 10
          }),
          !text.unicodeScalars.contains(where: { (0x202a...0x202e).contains($0.value) || (0x2066...0x2069).contains($0.value) }),
          let body = text.split(separator: "\n", maxSplits: 1).last,
          let json = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
          let operation = json["operation"] as? String,
          json["keyId"] as? String == owned.keyID,
          let install = json["installationId"] as? String,
          !install.isEmpty,
          let challenge = json["nonce"] as? String,
          challenge.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
        throw SigningFailure.invalidRequest
    }
    let operations = ["BOOTSTRAP", "ENROLL", "ROTATE", "GRANT_ROLE", "REVOKE_ROLE", "REVOKE_KEY",
                      "TRANSFER_OWNER", "ACCEPT_OWNERSHIP", "REGISTER", "APPROVE", "REVOKE", "SUPERSEDE"]
    if let runID = owned.runID {
        guard install == "TEST_ONLY-" + runID, operation == "TEST_ONLY",
              Set(json.keys) == Set(["installationId", "operation", "keyId", "nonce"]) else {
            throw SigningFailure.invalidRequest
        }
    } else {
        guard uuid(install), operations.contains(operation) else { throw SigningFailure.invalidRequest }
        if operation == "BOOTSTRAP" {
            guard Set(json.keys) == Set(["authorizationDigest", "ceremonyId", "challengeId", "expiresAt",
                "fingerprint", "installationId", "issuedAt", "keyId", "nonce", "operation", "role", "subjectId"]),
                json["role"] as? String == "INSTALLATION_ENROLLMENT_AND_REGISTRATION" else {
                throw SigningFailure.invalidRequest
            }
        } else {
            // Identity and plan packages must supply a full operation envelope.
            guard Set(json.keys) == Set(["installationId", "operation", "keyId", "nonce", "requestId",
                "subjectId", "issuedAt", "expiresAt", "target", "intent"]),
                let subject = json["subjectId"] as? String, uuid(subject),
                let request = json["requestId"] as? String, uuid(request),
                json["target"] is [String: Any], json["intent"] is [String: Any] else {
                throw SigningFailure.invalidRequest
            }
        }
    }
    return text
}

@MainActor
private func handle(_ op: String, _ request: [String: Any]) async throws -> [String: Any] {
    if op == "capability" {
        try fields(request, [])
        var error: NSError?
        let context = LAContext()
        defer { context.invalidate() }
        return ["accountAuthenticationAvailable": consoleAccount() &&
            context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error), "protection": "secure-enclave-required"]
    }

    #if QUALIFICATION
    if op == "diagnose-test-key" {
        return try diagnoseDisposableKey(request)
    }
    #endif

    let owned = try KeyNamespace(request)
    switch op {
    case "create-protected-key":
        try fields(request, ["runId", "keyId", "ceremonyId"])
        guard let ceremony = request["ceremonyId"] as? String, uuid(ceremony) else {
            throw SigningFailure.invalidRequest
        }
        let context = try await confirm(title: owned.label + " — create protected signing key",
            exactText: "Ceremony: \(ceremony)\nKey ID: \(owned.keyID)\nRun ID: \(owned.runID ?? "production ceremony")")
        defer { context.invalidate() }
        let existing = SecItemCopyMatching(keyQuery(owned, context: context) as CFDictionary, nil)
        guard existing == errSecItemNotFound else { throw SigningFailure.unavailable }
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.privateKeyUsage, .userPresence], nil) else { throw SigningFailure.unavailable }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecUseDataProtectionKeychain as String: true,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: owned.tag,
                kSecAttrLabel as String: owned.label,
                kSecAttrAccessControl as String: access,
                kSecUseAuthenticationContext as String: context,
            ],
        ]
        var createError: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &createError) else {
            // No alternate key class or export path.
            _ = createError?.takeRetainedValue()
            throw SigningFailure.unavailable
        }
        do {
            return try receipt(owned, key: key, reference: persistentReference(owned, context: context))
        } catch {
            // The caller must retain the ceremony and reconcile the exact tag.
            throw SigningFailure.orphan
        }
    case "public-key", "sign-intent", "delete-test-key":
        try fields(request, ["runId", "keyId", "reference", "fingerprint"] +
            (op == "sign-intent" ? ["intent"] : []))
        let reference = try parseBytes(request["reference"])
        guard let fingerprint = request["fingerprint"] as? String,
              fingerprint.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              op != "delete-test-key" || owned.runID != nil else { throw SigningFailure.invalidRequest }
        let message = op == "sign-intent" ? try parseBytes(request["intent"]) : nil
        let context: LAContext
        if let message {
            context = try await confirm(title: owned.label + " — sign exact intent",
                exactText: signingIntent(message, owned))
        } else {
            if op == "delete-test-key" {
                context = try await confirm(title: owned.label + " — delete disposable key",
                    exactText: "Run: \(owned.runID ?? "")\nKey ID: \(owned.keyID)\nFingerprint: \(fingerprint)")
            } else {
                context = LAContext()
                context.interactionNotAllowed = true
            }
        }
        defer { context.invalidate() }
        let key = try ownedKey(owned, expectedReference: reference, context: context)
        guard hexDigest(try publicSPKI(key)) == fingerprint else { throw SigningFailure.invalidRequest }
        if let message {
            guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256,
                                                         message as CFData, nil) as Data? else {
                throw SigningFailure.denied
            }
            return ["signature": signature.base64EncodedString()]
        }
        if op == "delete-test-key" {
            var query = keyQuery(owned, context: context)
            query[kSecValuePersistentRef as String] = reference
            guard SecItemDelete(query as CFDictionary) == errSecSuccess,
                  SecItemCopyMatching(query as CFDictionary, nil) == errSecItemNotFound else {
                throw SigningFailure.unavailable
            }
            return ["absent": true]
        }
        return try receipt(owned, key: key, reference: reference)
    default:
        throw SigningFailure.invalidRequest
    }
}

#if !DIAGNOSTIC_STATUS_TESTS
@main
struct HumanSigningHelper {
    @MainActor
    static func main() async {
        var id = ""
        var op = ""
        var answer: [String: Any]
        do {
            let stdin = FileHandle.standardInput
            var data = Data()
            while let part = try stdin.read(upToCount: 4096), !part.isEmpty {
                data.append(part)
                guard data.count <= maximumBytes else { throw SigningFailure.invalidRequest }
            }
            guard let request = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  request["schema"] as? String == protocolVersion,
                  let requestID = request["requestId"] as? String, uuid(requestID),
                  let operation = request["operation"] as? String else { throw SigningFailure.invalidRequest }
            id = requestID
            op = operation
            answer = ["status": "ok", "result": try await handle(op, request)]
        } catch {
            answer = ["status": "error", "code": (error as? SigningFailure ?? .invalidRequest).rawValue]
        }
        answer["schema"] = protocolVersion
        answer["requestId"] = id
        answer["operation"] = op
        if let output = try? JSONSerialization.data(withJSONObject: answer, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(output + Data([10]))
        }
    }
}
#endif
