import CryptoKit
import Foundation

/// The files he attaches in Home's Mail. The page hands over a file's bytes, the brain says where they go, and they go
/// only there: once, over https, with no redirect followed. The page is never told the address.
@MainActor
final class HomeMailFiles {
    nonisolated static let limit = 20 * 1024 * 1024
    var say: ([String: Any]) -> Void = { _ in }
    private var waiting: [String: (bytes: Data, mime: String)] = [:]
    private var sending: [String: Task<Void, Never>] = [:]

    /// The brain's request for one file, or nil when it isn't one Remy can attach.
    func take(_ message: [String: Any]) -> [String: Any]? {
        guard let id = message["id"] as? String, !id.isEmpty, waiting[id] == nil, sending[id] == nil,
              let account = message["account"] as? String, let name = message["name"] as? String, let mime = message["mime"] as? String,
              let bytes = Self.bytes(message["data"]) else { return nil }
        waiting[id] = (bytes, mime)
        let md5 = Insecure.MD5.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        var request: [String: Any] = ["type": "mail.upload", "id": id, "account": account, "name": name, "mime": mime, "md5": md5, "size": bytes.count]
        if let source = message["source"] as? [String: String],
           let thread = source["thread"], let draft = source["draft"], let opened = source["opened"] {
            request["source"] = ["thread": thread, "draft": draft, "opened": opened]
        }
        return request
    }

    /// Takes the brain's answer to a file it was asked about. Everything else, a refusal included, is the page's to hear.
    func answered(_ object: [String: Any]) -> Bool {
        guard let id = object["id"] as? String, let file = waiting.removeValue(forKey: id), object["type"] as? String == "mail.upload" else { return false }
        guard let key = object["key"] as? String, let address = object["url"] as? String, let url = URL(string: address),
              url.scheme == "https", url.host?.isEmpty == false else {
            failed(id)
            return true
        }
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        for (field, value) in object["headers"] as? [String: String] ?? [:] { request.setValue(value, forHTTPHeaderField: field) }
        request.setValue(file.mime, forHTTPHeaderField: "Content-Type")
        say(["type": "mail.attach.sent", "id": id, "sent": 0])
        sending[id] = Task { [weak self, request] in
            let done = await Self.put(request, file.bytes) { sent in
                Task { @MainActor in
                    guard self?.sending[id] != nil else { return }
                    self?.say(["type": "mail.attach.sent", "id": id, "sent": sent])
                }
            }
            guard let self, sending.removeValue(forKey: id) != nil else { return }
            if done { say(["type": "mail.attached", "id": id, "key": key]) } else { failed(id) }
        }
        return true
    }

    func drop(_ id: String) {
        waiting[id] = nil
        sending.removeValue(forKey: id)?.cancel()
    }

    /// Signed out: nothing he was attaching goes any further.
    func clear() {
        waiting = [:]
        sending.values.forEach { $0.cancel() }
        sending = [:]
    }

    static func bytes(_ value: Any?) -> Data? {
        guard let text = value as? String, text.utf8.count <= (limit + 2) / 3 * 4, let bytes = Data(base64Encoded: text), bytes.count <= limit else { return nil }
        return bytes
    }

    private func failed(_ id: String) {
        say(["type": "error", "id": id, "error": "The file didn't go through"])
    }

    nonisolated private static func put(_ request: URLRequest, _ bytes: Data, sent: @escaping @Sendable (Int) -> Void) async -> Bool {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 900
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        let client = URLSession(configuration: config, delegate: Upload(size: bytes.count, sent: sent), delegateQueue: nil)
        defer { client.invalidateAndCancel() }
        guard let (_, response) = try? await client.upload(for: request, from: bytes),
              let status = (response as? HTTPURLResponse)?.statusCode else { return false }
        return (200..<300).contains(status)
    }

    /// Says how far one file has got, a twentieth of it at a time, and follows no redirect. URLSession calls it on one queue.
    private final class Upload: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        private let size: Int
        private let sent: @Sendable (Int) -> Void
        private var said = 0

        init(size: Int, sent: @escaping @Sendable (Int) -> Void) {
            self.size = size
            self.sent = sent
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                        totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
            let total = Int(totalBytesSent)
            guard total - said >= max(1, size / 20) || total >= size else { return }
            said = total
            sent(total)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}
