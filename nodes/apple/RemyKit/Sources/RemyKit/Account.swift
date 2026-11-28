import Foundation

/// The account an install is signed in to: the owner's, or an invited person's.
public struct Account: Codable, Equatable, Sendable {
    public let id: String
    public let name: String?
}

/// Sign-in before the node connects (brain/src/api.ts): which account this
/// install has, and redeeming a code for one. A code is an invite, an owner
/// code, or the six-character device link a signed-in device shows as a QR.
public enum AccountAPI {
    public struct Failure: LocalizedError, Equatable {
        public let status: Int
        public let code: String
        public init(status: Int, code: String) {
            self.status = status
            self.code = code
        }
        public var errorDescription: String? {
            switch (status, code) {
            case (410, _): "That code has expired or was already used. Make a new one on your Mac."
            case (409, _): "This iPhone is already signed in to another home."
            case (401, "device_proof_required"), (401, "device_proof_invalid"), (401, "device_key_required"): "Remy couldn't confirm this iPhone. Try again."
            case (400, _): "That code isn't right. Check it and try again."
            case (429, _): "Too many tries. Wait a few minutes, then try again."
            case (401, _): "Remy doesn't know this iPhone yet. Try again."
            default: "Remy's service is busy. Try again shortly."
            }
        }
    }

    /// Nil when this install hasn't signed in yet.
    public static func current(token: String, session: URLSession = .shared) async throws -> Account? {
        var request = URLRequest(url: Services.brain.appending(path: "v1/account"))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 404 { return nil }
        return try account(data: data, status: status)
    }

    /// A redeem's answer: signed in, or a device link claimed and waiting for
    /// the minting device's Allow tap until `until`.
    public enum Redeemed: Equatable, Sendable {
        case signedIn(Account)
        case waiting(until: Date)
    }

    /// `device`: the kind and name a device link pins this install to.
    /// `proof`: the device key's headers for "redeem", fresh for each try,
    /// so the brain registers the key with this sign-in.
    public static func redeem(code: String, device: [String: String], token: String, proof: [String: String],
                              session: URLSession = .shared) async throws -> Redeemed {
        var request = URLRequest(url: Services.brain.appending(path: "v1/account/redeem"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (name, value) in proof { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["code": code, "device": device] as [String: Any])
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 202 {
            struct Waiting: Decodable { let expires_at: Double }
            let expires = (try? JSONDecoder().decode(Waiting.self, from: data))?.expires_at ?? Date.now.addingTimeInterval(600).timeIntervalSince1970 * 1000
            return .waiting(until: Date(timeIntervalSince1970: expires / 1000))
        }
        return .signedIn(try account(data: data, status: status))
    }

    static func account(data: Data, status: Int) throws -> Account {
        struct Body: Decodable { let account: Account?; let error: String? }
        let body = try? JSONDecoder().decode(Body.self, from: data)
        guard status == 200, let account = body?.account else { throw Failure(status: status, code: body?.error ?? "") }
        return account
    }

    /// The code in a link the Mac's QR opens: remy://link?code=K7Q2XP, or the
    /// brain's own page https://<brain>/link/K7Q2XP.
    public static func code(in url: URL) -> String? {
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let raw: String?
        if url.scheme == "remy", url.host == "link" {
            raw = parts?.queryItems?.first(where: { $0.name == "code" })?.value
        } else if url.scheme == "https", url.pathComponents.count == 3, url.pathComponents[1] == "link" {
            raw = url.pathComponents[2]
        } else {
            raw = nil
        }
        let code = raw?.uppercased().filter { $0.isLetter || $0.isNumber } ?? ""
        return (4...16).contains(code.count) ? code : nil
    }
}
