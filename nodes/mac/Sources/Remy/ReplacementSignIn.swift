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
        guard plain.count == 8, plain.allSatisfy({ "0123456789ABCDEFGHJKMNPQRSTVWXYZOIL".contains($0) }) else { throw .invalid }
        let active = "install-token"
        let pending = "install-token-recovery"
        guard let retired = read(active), await isMoved(retired), read(active) == retired else { throw .unreachable }
        let prefix = DeviceKey.base64url(Data(SHA256.hash(data: Data(retired.utf8)))) + "."
        let saved = read(pending) ?? ""
        let token: String
        if saved.hasPrefix(prefix), saved.dropFirst(prefix.count).hasPrefix("jv1_") {
            token = String(saved.dropFirst(prefix.count))
        } else {
            guard let fresh = try? await mint(), read(active) == retired,
                  write(pending, prefix + fresh) else { throw .unreachable }
            token = fresh
        }
        do {
            try await redeem(String(plain), token)
        } catch {
            if case .replacementExpired = error, read(pending) == prefix + token {
                _ = write(pending, "-")
            }
            throw error
        }
        guard read(active) == retired, write(active, token) else { throw .unreachable }
        _ = write(pending, "-")
    }
}
