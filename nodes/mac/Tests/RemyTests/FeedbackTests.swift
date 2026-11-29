import Foundation
import XCTest
@testable import Remy

@MainActor
final class FeedbackTests: XCTestCase {
    private func response(_ request: URLRequest, status: Int) throws -> (Data, URLResponse) {
        let url = try XCTUnwrap(request.url)
        return (Data(), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
    }

    func testSignedOutOrUnavailableAccountDoesNotSendDraftOrCollectDiagnostics() async {
        for status in [401, 404, 410, 503] {
            var calls = 0
            let draft = "  keep this draft 🦊  "
            let form = FeedbackForm { text in
                try await Feedback.send(text, installToken: { "fixture-token" }, perform: { request in
                    calls += 1
                    XCTAssertEqual(request.url?.path, "/v1/account")
                    XCTAssertEqual(request.httpMethod, "GET")
                    XCTAssertNil(request.httpBody)
                    return try self.response(request, status: status)
                }, diagnostics: {
                    XCTFail("Must not collect diagnostics before sign-in is confirmed")
                    return ([], [:])
                })
            }
            form.text = draft

            await form.submit()

            XCTAssertEqual(calls, 1)
            XCTAssertEqual(form.text, draft)
            XCTAssertEqual(form.error, status == 503 ? "Couldn't send. Try again." : Feedback.Rejection.signIn.errorDescription)
            XCTAssertTrue(form.canSend)
            XCTAssertFalse(form.sent)
        }
    }

    func testSignedInRequestPreservesTextAtTheUTF16Limit() async throws {
        let draft = " " + String(repeating: "🦊", count: 1_999) + " "
        let form = FeedbackForm(send: { _ in XCTFail("A draft over the limit must not send") })
        form.text = draft
        XCTAssertEqual(form.count, 4_000)
        XCTAssertTrue(form.canSend)
        form.text += "!"
        XCTAssertEqual(form.count, 4_001)
        XCTAssertFalse(form.canSend)
        await form.submit()

        var paths = [String]()
        try await Feedback.send(draft, installToken: { "fixture-token" }, perform: { request in
            let path = try XCTUnwrap(request.url?.path)
            paths.append(path)
            if path == "/v1/account" { return try self.response(request, status: 200) }
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try XCTUnwrap(request.httpBody)
            let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(fields["text"] as? String, draft)
            XCTAssertEqual(fields["requests"] as? [String], ["fixture-request"])
            return try self.response(request, status: 201)
        }, diagnostics: { (["fixture-request"], [:]) })
        XCTAssertEqual(paths, ["/v1/account", "/v1/feedback"])
    }

    func testOversizedEncodedBodyNeverPosts() async {
        let draft = "sample" + String(repeating: "\u{0001}", count: 3_999 - 6)
        do {
            try await Feedback.send(draft, installToken: { "fixture-token" }, perform: { request in
                XCTAssertEqual(request.url?.path, "/v1/account")
                return try self.response(request, status: 200)
            }, diagnostics: { ([], [:]) })
            XCTFail("The encoded body exceeds the server's 16 KiB limit")
        } catch Feedback.Rejection.size {
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}
