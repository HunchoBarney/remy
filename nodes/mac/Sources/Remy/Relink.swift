import Foundation
import os

/// Moves a keyless install onto a token whose sign-in carries this Mac's Secure Enclave key (K-02, KAR-286), with no
/// prompt: the brain gives this socket a one-time code bound to the key it proved, a new jarvis-keys token on this Mac
/// redeems it with that key, and the brain moves the account over and revokes the old token. It retries interruptions
/// in the same launch. The new token waits under `install-token-next` until the brain
/// confirms, so a crash in between never strands the Mac on a revoked token.
@MainActor
enum Relink {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "relink")
    private static let next = "install-token-next"
    private static var ran = false
    private static var busy = false
    enum Code { case code(String), retry, refused }
    enum Recovery { case adopted, retry, none }

    /// Re-links when this install is keyless; an adopted token needs a fresh brain connection.
    static func runIfNeeded(code: () async -> Code) async -> Recovery {
        guard !ran else { return .none }
        guard !busy else { return .retry }
        busy = true
        defer { busy = false }
        switch await recoverPending() {
        case .adopted: return .adopted
        case .retry: return .retry
        case .none: break
        }
        guard !ran else { return .none }
        guard let keyless = await Account.keyless() else { return .retry }
        guard keyless else {
            ran = true
            return .none
        }
        switch await code() {
        case .code(let code):
            guard let token = try? await Services.mintToken(), Keychain.write(next, "\(token).\(code)") else { return .retry }
            let result = await finish(code: code, token: token)
            if case .none = result, !ran { return .retry }
            return result
        case .retry: return .retry
        case .refused:
            ran = true
            log.notice("relink_refused")
            return .none
        }
    }

    static func recover() async -> Recovery {
        if busy { return .retry }
        busy = true
        defer { busy = false }
        return await recoverPending()
    }

    private static func recoverPending() async -> Recovery {
        guard let pending = Keychain.read(next), let dot = pending.firstIndex(of: ".") else { return .none }
        return await finish(code: String(pending[pending.index(after: dot)...]), token: String(pending[..<dot]))
    }

    private static func finish(code: String, token: String) async -> Recovery {
        switch await Account.relink(code, token: token) {
        case .registered:
            guard adopt(token) else { return .retry }
            ran = true
            return .adopted
        case .retry: return .retry
        case .usedUp: return Keychain.write(next, "-") ? .none : .retry
        case .refused:
            guard Keychain.write(next, "-") else { return .retry }
            ran = true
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
