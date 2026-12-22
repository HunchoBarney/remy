import Foundation

/// What `send` adds for a new task.
struct SendOptions: Decodable, Sendable {
    var base, model, effort: String?
    var startFromOrigin, includeUncommitted: Bool?
    var mode: Permission?

    private enum Keys: CodingKey { case base, model, effort, startFromOrigin, includeUncommitted, mode }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        base = try fields.decodeIfPresent(String.self, forKey: .base)
        model = try fields.decodeIfPresent(String.self, forKey: .model)
        effort = try fields.decodeIfPresent(String.self, forKey: .effort)
        startFromOrigin = try fields.decodeIfPresent(Bool.self, forKey: .startFromOrigin)
        includeUncommitted = try fields.decodeIfPresent(Bool.self, forKey: .includeUncommitted)
        mode = try fields.decodeIfPresent(Permission.self, forKey: .mode)
        guard [base, model, effort].allSatisfy({ ($0?.utf8.count ?? 0) <= 512 }) else { throw CodeError.invalid }
    }
}

/// The page's harness commands (HARNESS.md, "Swift ↔ page"), bounded as they are read.
public enum HarnessCommand: Decodable, Sendable {
    case message(threadId: String, text: String, steer: Bool)
    case unqueue(threadId: String, turnId: String)
    case answerQuestion(threadId: String, approvalId: String, answers: [String: [String]])
    case open(threadId: String), older(threadId: String)
    case changes(threadId: String)
    case diff(threadId: String, path: String?, offset: Int?)
    case test(threadId: String, all: Bool), stopTest(threadId: String)
    case commit(threadId: String, message: String, paths: [String]?)
    case push(threadId: String)
    case openPullRequest(threadId: String, title: String, body: String, draft: Bool?)
    case pullRequest(threadId: String), comments(threadId: String)
    case watch(threadId: String, autoFix: Bool)
    /// The pull request as he saw it when he said yes.
    case merge(threadId: String, number: Int, url: String, base: String, expectedHead: String, method: String?)
    case removeWorkspace(threadId: String, discard: Bool), restoreWorkspace(threadId: String)
    /// Both commands as the form shows them: one that is empty or left out is cleared.
    case saveSetup(folderId: String, install: String?, test: String?)
    case branches(folderId: String, query: String?)
    case removeFolder(folderId: String)
    case openRepository(folderId: String, path: String)
    case connectGitHub
    /// He says he removed Remy in GitHub's settings, as the warning on his screen asked.
    case gitHubRemoved(unconfirmedId: String)
    case terminalOpen(threadId: String, cols: Int, rows: Int, terminalId: String?)
    case terminalWrite(terminalId: String, data: String)
    case terminalResize(terminalId: String, cols: Int, rows: Int)
    case terminalClose(terminalId: String)

    private enum Fields: CodingKey {
        case type, threadId, folderId, turnId, approvalId, terminalId, text, delivery, answers, path, offset, scope, message, paths
        case title, body, draft, autoFix, method, number, url, base, expectedHead, unconfirmedId, discard, install, test, query, cols, rows, data
    }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Fields.self)
        func text(_ key: Fields, _ limit: Int) throws -> String {
            let value = try fields.decode(String.self, forKey: key)
            guard value.utf8.count <= limit, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw CodeError.invalid }
            return value
        }
        func optional(_ key: Fields, _ limit: Int) throws -> String? {
            let value = try fields.decodeIfPresent(String.self, forKey: key)
            guard (value?.utf8.count ?? 0) <= limit else { throw CodeError.invalid }
            return value
        }
        func flag(_ key: Fields) throws -> Bool? { try fields.decodeIfPresent(Bool.self, forKey: key) }
        func size(_ key: Fields) throws -> Int {
            let value = try fields.decode(Int.self, forKey: key)
            guard (1...1000).contains(value) else { throw CodeError.invalid }
            return value
        }
        func choice(_ key: Fields, _ values: [String]) throws -> String {
            let value = try text(key, 32)
            guard values.contains(value) else { throw CodeError.invalid }
            return value
        }
        func thread() throws -> String { try text(.threadId, 256) }
        func folder() throws -> String { try text(.folderId, 256) }
        func terminal() throws -> String { try text(.terminalId, 256) }

        switch try text(.type, 64) {
        case "message":
            self = .message(threadId: try thread(), text: try text(.text, 32_768), steer: try choice(.delivery, ["steer", "queue"]) == "steer")
        case "unqueue": self = .unqueue(threadId: try thread(), turnId: try text(.turnId, 256))
        case "answerQuestion":
            let answers = try fields.decode([String: [String]].self, forKey: .answers)
            guard !answers.isEmpty, answers.count <= 32,
                  answers.values.allSatisfy({ $0.count <= 32 && $0.allSatisfy { !$0.isEmpty && $0.utf8.count <= 8192 } })
            else { throw CodeError.invalid }
            self = .answerQuestion(threadId: try thread(), approvalId: try text(.approvalId, 256), answers: answers)
        case "open": self = .open(threadId: try thread())
        case "older": self = .older(threadId: try thread())
        case "changes": self = .changes(threadId: try thread())
        case "diff":
            let offset = try fields.decodeIfPresent(Int.self, forKey: .offset)
            guard (offset ?? 0) >= 0 else { throw CodeError.invalid }
            self = .diff(threadId: try thread(), path: try optional(.path, 4096), offset: offset)
        case "test": self = .test(threadId: try thread(), all: try choice(.scope, ["affected", "all"]) == "all")
        case "stopTest": self = .stopTest(threadId: try thread())
        case "commit":
            let paths = try fields.decodeIfPresent([String].self, forKey: .paths)
            guard paths.map({ !$0.isEmpty && $0.count <= 5000 && $0.allSatisfy { !$0.isEmpty } }) ?? true else { throw CodeError.invalid }
            self = .commit(threadId: try thread(), message: try text(.message, 16_384), paths: paths)
        case "push": self = .push(threadId: try thread())
        case "openPullRequest":
            self = .openPullRequest(threadId: try thread(), title: try text(.title, 1024), body: try optional(.body, 65_536) ?? "", draft: try flag(.draft))
        case "pullRequest": self = .pullRequest(threadId: try thread())
        case "comments": self = .comments(threadId: try thread())
        case "watch": self = .watch(threadId: try thread(), autoFix: try fields.decode(Bool.self, forKey: .autoFix))
        case "merge":
            let method = try optional(.method, 32)
            guard method.map(["squash", "merge", "rebase"].contains) ?? true else { throw CodeError.invalid }
            self = .merge(threadId: try thread(), number: try fields.decode(Int.self, forKey: .number), url: try text(.url, 2048),
                          base: try text(.base, 512), expectedHead: try text(.expectedHead, 128), method: method)
        case "removeWorkspace": self = .removeWorkspace(threadId: try thread(), discard: try flag(.discard) ?? false)
        case "restoreWorkspace": self = .restoreWorkspace(threadId: try thread())
        case "saveSetup":
            func command(_ key: Fields) throws -> String? {
                try optional(key, 4096).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
            }
            self = .saveSetup(folderId: try folder(), install: try command(.install), test: try command(.test))
        case "branches": self = .branches(folderId: try folder(), query: try optional(.query, 256))
        case "removeFolder": self = .removeFolder(folderId: try folder())
        case "openRepository": self = .openRepository(folderId: try folder(), path: try text(.path, 4096))
        case "connectGitHub": self = .connectGitHub
        case "gitHubRemoved": self = .gitHubRemoved(unconfirmedId: try text(.unconfirmedId, 256))
        case "terminalOpen":
            self = .terminalOpen(threadId: try thread(), cols: try size(.cols), rows: try size(.rows), terminalId: try optional(.terminalId, 256))
        case "terminalWrite":
            let data = try fields.decode(String.self, forKey: .data)
            guard !data.isEmpty, data.utf8.count <= 65_536 else { throw CodeError.invalid }
            self = .terminalWrite(terminalId: try terminal(), data: data)
        case "terminalResize": self = .terminalResize(terminalId: try terminal(), cols: try size(.cols), rows: try size(.rows))
        case "terminalClose": self = .terminalClose(terminalId: try terminal())
        default: throw CodeError.invalid
        }
    }
}
