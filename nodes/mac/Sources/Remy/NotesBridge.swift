import AppKit
import WebKit

@MainActor
final class NotesBridge: NSObject, WKScriptMessageHandlerWithReply {
    struct Identity: Equatable {
        let account: String
        let session: String
    }

    weak var webView: WKWebView?
    var identity: () -> Identity? = { nil }
    private let store = NotesStore(root: NotesStore.defaultRoot(in: .applicationSupportDirectory))

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.scheme == "remy-home", url.host == "app",
              let body = message.body as? [String: Any], let owner = identity(), owner.session == body["session"] as? String,
              let request = body["request"] as? [String: Any], let data = try? JSONSerialization.data(withJSONObject: request)
        else { return replyHandler(["error": "unavailable"], nil) }
        Task { @MainActor in
            let result: Any
            if request["op"] as? String == "export" {
                guard let window = webView.window, let text = request["markdown"] as? String, text.utf8.count <= 4_196_000
                else { return replyHandler(["error": "invalid"], nil) }
                let panel = NSSavePanel()
                panel.nameFieldStringValue = "Note.md"
                guard await panel.beginSheetModal(for: window) == .OK, let target = panel.url
                else { return replyHandler(["exported": false], nil) }
                guard identity() == owner, webView === self.webView else { return replyHandler(["error": "unavailable"], nil) }
                do {
                    try text.write(to: target, atomically: true, encoding: .utf8)
                    result = ["exported": true]
                } catch {
                    result = ["error": "unavailable"]
                }
            } else {
                guard identity() == owner, webView === self.webView else { return replyHandler(["error": "unavailable"], nil) }
                let reply = await store.handle(data: data, account: owner.account)
                result = (try? JSONSerialization.jsonObject(with: reply)) ?? ["error": "unavailable"]
            }
            guard identity() == owner, webView === self.webView else { return replyHandler(["error": "unavailable"], nil) }
            replyHandler(result, nil)
        }
    }
}
