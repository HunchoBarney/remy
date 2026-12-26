#if DEBUG
import CryptoKit
import Foundation
import Security

/// Debug "Remy Eval.app" only: the one test Brain of the PC pairing handshake (KAR-475). Launched with
///
///     open -n -W "Remy Eval.app" --args --eval <dir> --pair-brain https://<private IPv4>:<port> --pair-cert-sha256 <hex>
///
/// it sends brain and keys traffic to that origin alone, trusts only the leaf certificate with that SHA-256, keeps its
/// own install token and device key, and requires request receipts from its first connect. There is no fallback to
/// the stable services: a half-given, public or malformed pair is refused before anything connects.
struct PairTest: Equatable {
    static let originFlag = "--pair-brain"
    static let pinFlag = "--pair-cert-sha256"

    enum Refusal: Error, Equatable { case notEvalBundle, incomplete, origin, pin }

    let host: String
    let port: Int
    let leaf: Data
    let origin: URL

    private init(host: String, port: Int, leaf: Data) throws {
        guard let origin = URL(string: "https://\(host):\(port)") else { throw Refusal.origin }
        self.host = host
        self.port = port
        self.leaf = leaf
        self.origin = origin
    }

    /// Names this pair's own Keychain accounts, so a later pair with another origin or pin never inherits its token or key.
    var credentialScope: String {
        SHA256.hash(data: Data((origin.absoluteString + "\n").utf8) + leaf).prefix(6).map { String(format: "%02x", $0) }.joined()
    }

    static func parse(_ arguments: [String], evalBundle: Bool) throws -> PairTest? {
        let given = arguments.filter { $0 == originFlag || $0 == pinFlag }
        guard !given.isEmpty else { return nil }
        guard evalBundle else { throw Refusal.notEvalBundle }
        guard given.count == 2, let origin = value(originFlag, arguments), let pin = value(pinFlag, arguments) else { throw Refusal.incomplete }
        guard let components = URLComponents(string: origin), components.scheme == "https", let host = components.host,
              let port = components.port, (1...65535).contains(port), privateIPv4(host),
              components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/" else { throw Refusal.origin }
        guard let leaf = hex(pin), leaf.count == SHA256.byteCount else { throw Refusal.pin }
        return try PairTest(host: host, port: port, leaf: leaf)
    }

    /// Whether a TLS server at host:port presenting this leaf certificate (DER) is the pinned test Brain.
    func accepts(host: String, port: Int, certificate: Data) -> Bool {
        host == self.host && port == self.port && Data(SHA256.hash(data: certificate)) == leaf
    }

    private static func value(_ flag: String, _ arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
        let value = arguments[index + 1]
        return value.hasPrefix("--") ? nil : value
    }

    /// 10/8, 172.16/12 or 192.168/16, written canonically: the pairing Brain is on his private LAN, never a name or the internet.
    static func privateIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        let octets = parts.compactMap { part in UInt8(part).flatMap { String($0) == part ? $0 : nil } }
        guard parts.count == 4, octets.count == 4 else { return false }
        return octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1])) || (octets[0] == 192 && octets[1] == 168)
    }

    private static func hex(_ text: String) -> Data? {
        guard text.count.isMultiple(of: 2), text.allSatisfy(\.isHexDigit) else { return nil }
        var bytes = [UInt8]()
        var index = text.startIndex
        while index < text.endIndex {
            let next = text.index(index, offsetBy: 2)
            guard let byte = UInt8(text[index..<next], radix: 16) else { return nil }
            bytes.append(byte)
            index = next
        }
        return Data(bytes)
    }
}

/// The pair test's URLSession trust: the pinned leaf at the pinned origin, and nothing else. It follows no redirect, so
/// nothing leaves that origin, not even for plain http that would never meet the pin.
final class PairTrust: NSObject, URLSessionTaskDelegate {
    private let test: PairTest

    init(_ test: PairTest) { self.test = test }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              test.accepts(host: space.host, port: space.port, certificate: SecCertificateCopyData(leaf) as Data) else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
#endif
