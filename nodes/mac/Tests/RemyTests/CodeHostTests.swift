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
}
