import Foundation

public struct CodeRequest: Decodable, Sendable {
    public enum Command: Sendable {
        case refresh, chooseFolder
        case mode(folderId: String, mode: Permission)
        case send(folderId: String, threadId: String?, text: String, context: String?)
        case stop(threadId: String)
        case answer(threadId: String, approvalId: String, allow: Bool)
        case review(threadId: String)
        case forget(threadId: String)
        case openTerminal(threadId: String)
    }

    public let command: Command
    public let revision: Int
    public let turnId: String?

    private enum Keys: CodingKey { case command, revision, turnId }
    private enum Fields: CodingKey { case type, folderId, mode, threadId, text, context, approvalId, allow }

    public init(from decoder: Decoder) throws {
        let envelope = try decoder.container(keyedBy: Keys.self)
        revision = try envelope.decode(Int.self, forKey: .revision)
        turnId = try envelope.decodeIfPresent(String.self, forKey: .turnId)
        let fields = try envelope.nestedContainer(keyedBy: Fields.self, forKey: .command)
        func required(_ key: Fields) throws -> String {
            let value = try fields.decode(String.self, forKey: key)
            guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw CodeError.invalid }
            return value
        }
        switch try required(.type) {
        case "refresh": command = .refresh
        case "chooseFolder": command = .chooseFolder
        case "mode":
            command = .mode(folderId: try required(.folderId), mode: try fields.decode(Permission.self, forKey: .mode))
        case "send":
            let text = try required(.text)
            let context = try fields.decodeIfPresent(String.self, forKey: .context)
            guard text.utf8.count <= 32_768, (context?.utf8.count ?? 0) <= 16_384 else { throw CodeError.invalid }
            command = .send(
                folderId: try required(.folderId), threadId: try fields.decodeIfPresent(String.self, forKey: .threadId),
                text: text, context: context
            )
        case "stop": command = .stop(threadId: try required(.threadId))
        case "answer":
            command = .answer(
                threadId: try required(.threadId), approvalId: try required(.approvalId),
                allow: try fields.decode(Bool.self, forKey: .allow)
            )
        case "review": command = .review(threadId: try required(.threadId))
        case "forget": command = .forget(threadId: try required(.threadId))
        case "openTerminal": command = .openTerminal(threadId: try required(.threadId))
        default: throw CodeError.invalid
        }
    }
}

public enum CodeError: Error, LocalizedError {
    case invalid, stale, unavailable, folder, storage, unconfirmed, cancelled

    public var errorDescription: String? {
        switch self {
        case .invalid: "Invalid coding request."
        case .stale: "This task changed. Review it again."
        case .unavailable: "Code is unavailable."
        case .folder: "Can’t verify the project or working copy."
        case .storage: "Can’t save coding history."
        case .unconfirmed: "Action not confirmed. Check Code."
        case .cancelled: "Cancelled."
        }
    }
}
