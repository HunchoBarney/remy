import XCTest
@testable import Remy

final class KeyFingerprintTests: XCTestCase {
    func testApprovalKeySPKIFingerprint() {
        let key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1xchbOjZzEiFQDK46clMj2LGcWSlaMWqc3zCSnkl5aECIyRvyshdboxcNVnRRu1ww1cGeoGlIWpeU-YK1Om_aQ"
        XCTAssertEqual(KeyFingerprint.of(encodedKey: key), "B663-H6XU-75BU-64RN")
    }

    func testDeviceKeyFingerprintStillMatchesTheProtocolVector() {
        let key = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k"
        XCTAssertEqual(DeviceKey.fingerprint(of: key), "EDRC-YZAU-6KT4-OQPD")
    }
}
