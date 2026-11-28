import Foundation
import os

/// Moves a keyless install onto a token whose sign-in carries this Mac's Secure Enclave key (K-02, KAR-286), with no
/// prompt: the brain gives this socket a one-time code bound to the key it proved, a new jarvis-keys token on this Mac
/// redeems it with that key, and the brain moves the account over and revokes the old token. Runs once per launch,
/// only when the brain says this install has no key. The new token waits under `install-token-next` until the brain
/// confirms, so a crash in between never strands the Mac on a revoked token.
@MainActor
enum Relink {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "relink")
    private static let next = "install-token-next"
    private static var ran = false

    /// Re-links when this install is keyless; true when the Mac now runs on a new token and its brain link must reconnect.
    static func runIfNeeded(code: () async -> String?) async -> Bool {
        guard !ran, DeviceKey.fingerprint() != nil else { return false }
        ran = true
        if let pending = Keychain.read(next), pending.hasPrefix("jv1_"), await Account.status(token: pending) == .signedIn { return adopt(pending) }
        guard await Account.keyless() else { return false }
        guard let code = await code() else {
            log.notice("relink_refused")
            return false
        }
        guard let token = try? await Services.mintToken(), Keychain.write(next, token) else { return false }
        guard await Account.relink(code, token: token) else {
            log.notice("relink_failed")
            return false
        }
        return adopt(token)
    }

    private static func adopt(_ token: String) -> Bool {
        guard Keychain.write("install-token", token) else { return false }
        Keychain.write(next, "-")
        log.notice("relinked")
        return true
    }
}
