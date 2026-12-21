import Foundation
import Testing
@testable import RemyCode

func request(_ command: [String: Any], revision: Int, turnId: String? = nil) throws -> CodeRequest {
    var body: [String: Any] = ["command": command, "revision": revision]
    body["turnId"] = turnId
    return try JSONDecoder().decode(CodeRequest.self, from: JSONSerialization.data(withJSONObject: body))
}

@Test func malformedOrUnscopedBridgeRequestsFailClosed() {
    for command: [String: Any] in [
        ["type": "ask", "text": "remote"], ["type": "run", "argv": ["anything"]],
        ["type": "send", "folderId": "folder", "text": "\n   "],
        ["type": "send", "folderId": "folder", "text": "task", "context": String(repeating: "a", count: 16_385)],
        ["type": "answer", "threadId": "1", "approvalId": "2", "allow": "true"],
        ["type": "answer", "threadId": "1", "allow": true],
        ["type": "mode", "folderId": "folder", "mode": "unrestricted"],
    ] {
        #expect(throws: (any Error).self) { _ = try request(command, revision: 1) }
    }
}
