import CryptoKit
import Foundation

@MainActor
struct ReplacementSignIn {
    let read: (String) -> String?
    let write: (String, String) -> Bool
    let isMoved: (String) async -> Bool
    let mint: () async throws -> String
    let redeem: (String, String) async throws(Account.RedeemError) -> Void

    static let live = Self(
        read: Keychain.read,
        write: { Keychain.write($0, $1) },
        isMoved: { token in
            if case .moved = await Account.status(token: token) { return true }
            return false
        },
        mint: Services.mintToken,
        redeem: Account.redeemReplacement
    )

    func signIn(_ code: String) async throws(Account.RedeemError) {
        let typed = code.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        let plain = typed.count == 12 && typed.hasPrefix("REMY") ? typed.dropFirst(4) : typed[...]
        let invite = String(plain).replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1").replacingOccurrences(of: "L", with: "1")
        guard invite.count == 8, invite.allSatisfy({ "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains($0) }) else { throw .invalid }
        let active = "install-token"
        let pending = "install-token-recovery"
        guard let retired = read(active), await isMoved(retired), read(active) == retired else { throw .unreachable }
        let tag = HMAC<SHA256>.authenticationCode(for: Data(invite.utf8), using: SymmetricKey(data: Data(retired.utf8)))
        let key = DeviceKey.base64url(Data(tag))
        var candidates = read(pending)
            .flatMap { Data(base64Encoded: $0) }
            .flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
        func saveCandidates() -> Bool {
            guard let data = try? JSONEncoder().encode(candidates) else { return false }
            return write(pending, data.base64EncodedString())
        }
        let token: String
        if let saved = candidates[key], saved.hasPrefix("jv1_") {
            token = saved
        } else {
            guard let fresh = try? await mint(), read(active) == retired else { throw .unreachable }
            candidates[key] = fresh
            guard saveCandidates() else { throw .unreachable }
            token = fresh
        }
        do {
            try await redeem(invite, token)
        } catch {
            switch error {
            case .invalid, .usedUp, .replacementExpired:
                if read(active) == retired {
                    candidates.removeValue(forKey: key)
                    _ = saveCandidates()
                }
            default: break
            }
            throw error
        }
        guard read(active) == retired, write(active, token) else { throw .unreachable }
        _ = write(pending, "-")
    }
}
