import Security
import XCTest
@testable import Remy

final class CodeHostTests: XCTestCase {
    @MainActor func testOnlyTrustedHomeDocument() {
        XCTAssertTrue(CodeHost.trusted(URL(string: "remy-home://app/index.html")))
        for url in ["remy-home://other/index.html", "https://app/index.html", "remy-home://app/index.html?remote",
                    "remy-home://app/redirect", "remy-home://app@other/index.html"] {
            XCTAssertFalse(CodeHost.trusted(URL(string: url)))
        }
    }

    func testGrantKeyIsLocalAndScopedWithoutAccessingKeychain() {
        let vault = CodeGrantVault(account: UUID(), registration: UUID())
        let key = vault.key
        XCTAssertEqual(key[kSecAttrSynchronizable as String] as? Bool, false)
        XCTAssertEqual(key[kSecUseDataProtectionKeychain as String] as? Bool, true)
        XCTAssertEqual(key[kSecAttrAccount as String] as? String, vault.account.uuidString)
        XCTAssertTrue((key[kSecAttrService as String] as? String)?.contains(vault.registration.uuidString) == true)
    }
}
