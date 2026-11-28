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
    private static var busy = false
    enum Recovery { case adopted, retry, none }

    /// Re-links when this install is keyless; true when the Mac now runs on a new token and its brain link must reconnect.
    static func runIfNeeded(code: () async -> String?) async -> Bool {
        switch await recover() {
        case .adopted: return true
        case .retry: return false
        case .none: break
        }
        guard !ran, !busy else { return false }
        ran = true
        guard await Account.keyless() else { return false }
        busy = true
        defer { busy = false }
        guard let code = await code() else {
            log.notice("relink_refused")
            return false
        }
        guard let token = try? await Services.mintToken(), Keychain.write(next, "\(token).\(code)") else { return false }
        if case .adopted = await finish(code: code, token: token) { return true }
        return false
    }

    static func recover() async -> Recovery {
        if busy { return .retry }
        guard let pending = Keychain.read(next), let dot = pending.firstIndex(of: ".") else { return .none }
        busy = true
        defer { busy = false }
        return await finish(code: String(pending[pending.index(after: dot)...]), token: String(pending[..<dot]))
    }

    private static func finish(code: String, token: String) async -> Recovery {
        switch await Account.relink(code, token: token) {
        case .registered: return adopt(token) ? .adopted : .retry
        case .retry: return .retry
        case .refused:
            Keychain.write(next, "-")
            log.notice("relink_failed")
            return .none
        }
    }

    private static func adopt(_ token: String) -> Bool {
        guard Keychain.write("install-token", token) else { return false }
        Keychain.write(next, "-")
        log.notice("relinked")
        return true
    }
}
