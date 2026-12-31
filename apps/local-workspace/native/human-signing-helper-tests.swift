import Foundation
import LocalAuthentication
import Security

// A fresh, exact tag lets this check exercise the intended Keychain backend
// without enumerating existing items, prompting, or creating a credential.
@main
struct HumanSigningHelperPlatformTests {
    static func main() {
        #if DIAGNOSTIC_STATUS_TESTS
        do {
            try checkDiagnostic()
        } catch {
            print("Diagnostic test failed: \(error)")
            exit(EXIT_FAILURE)
        }
        #else
        let runID = UUID().uuidString.lowercased()
        let tag = Data("EC-ArchAItect.AuthorizationQualification.\(runID).platform-probe".utf8)
        let context = LAContext()
        context.interactionNotAllowed = true
        var evaluationError: NSError?
        let accountAuthAvailable = context.canEvaluatePolicy(
            .deviceOwnerAuthentication, error: &evaluationError
        )
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
            kSecUseDataProtectionKeychain as String: true,
            kSecUseAuthenticationContext as String: context,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        print("OS account authentication capability: \(accountAuthAvailable)")
        print("Protected Keychain lookup status: \(status)")
        // Item-not-found is the expected read-only outcome. Even that result
        // does not qualify creation, signing controls, or cleanup.
        guard accountAuthAvailable && status == errSecItemNotFound else {
            exit(EXIT_FAILURE)
        }
        #endif
    }

    #if DIAGNOSTIC_STATUS_TESTS
    private static func checkDiagnostic() throws {
        let runID = "11111111-1111-4111-8111-111111111111"
        let keyID = "22222222-2222-4222-8222-222222222222"
        let request: [String: Any] = [
            "schema": "EC-ARCHAITECT-MAC-SIGNER-V1", "requestId": runID,
            "operation": "diagnose-test-key", "runId": runID, "keyId": keyID,
        ]
        let expectedTag = Data("EC-ArchAItect.AuthorizationQualification.\(runID).\(keyID)".utf8)
        let cases: [(OSStatus, String)] = [
            (errSecSuccess, "MATCH_VISIBLE"),
            (errSecItemNotFound, "NOT_FOUND_IN_CONTEXT"),
            (errSecAuthFailed, "AUTHENTICATION_FAILED"),
            (errSecMissingEntitlement, "ACCESS_DENIED"),
            (errSecRestrictedAPI, "ACCESS_DENIED"),
            (errSecInteractionNotAllowed, "INTERACTION_REQUIRED"),
            (errSecInteractionRequired, "INTERACTION_REQUIRED"),
            (errSecUserCanceled, "USER_CANCELED"),
            (errSecNotAvailable, "UNEXPECTED_ERROR"),
            (OSStatus(-12345), "UNEXPECTED_ERROR"),
        ]
        for (status, outcome) in cases {
            var calls = 0
            let result = try diagnoseDisposableKey(request) { query, output in
                calls += 1
                let keys = query as NSDictionary
                require(output == nil, "The diagnostic must not receive key data or a reference")
                require(keys.count == 7, "The query must not request additional result fields")
                require(keys[kSecClass] as? String == (kSecClassKey as String), "Key class must be exact")
                require(keys[kSecAttrKeyClass] as? String == (kSecAttrKeyClassPrivate as String),
                        "Private class selector must be exact")
                require(keys[kSecAttrKeyType] as? String == (kSecAttrKeyTypeECSECPrimeRandom as String),
                        "Key type must be exact")
                require(keys[kSecAttrApplicationTag] as? Data == expectedTag, "Disposable tag must be exact")
                require(keys[kSecUseDataProtectionKeychain] as? Bool == true, "Use the Data Protection Keychain")
                require((keys[kSecUseAuthenticationContext] as? LAContext)?.interactionNotAllowed == true,
                        "Keychain interaction must be disabled")
                require(keys[kSecMatchLimit] as? String == (kSecMatchLimitOne as String), "Limit to one match")
                return status
            }
            require(calls == 1, "Perform one lookup only")
            require(Set(result.keys) == Set(["outcome", "osStatus"]), "Return only diagnostic fields")
            require(result["outcome"] as? String == outcome && result["osStatus"] as? OSStatus == status,
                    "Preserve both the outcome and unmodified native status")
            print("PASS \(outcome) \(status)")
        }

        var missingKey = request
        missingKey.removeValue(forKey: "keyId")
        let invalidRequests = [
            missingKey,
            request.merging(["runId": NSNull()]) { _, new in new },
            request.merging(["keyId": "*"]) { _, new in new },
            request.merging(["reference": "AA=="]) { _, new in new },
        ]
        for invalid in invalidRequests {
            do {
                _ = try diagnoseDisposableKey(invalid) { _, _ in
                    require(false, "Invalid request reached lookup")
                    return errSecSuccess
                }
                require(false, "Invalid request was accepted")
            } catch {
                print("PASS invalid selector rejected before lookup")
            }
        }
    }

    private static func require(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else {
            print("FAIL \(message)")
            exit(EXIT_FAILURE)
        }
    }
    #endif
}
