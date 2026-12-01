import Foundation

enum MacCuaReleaseCut {
    static let refusal = "I can't safely perform that screen action, so I didn't act."

    static let readableTools: Set<String> = ["list_apps", "list_windows", "get_window_state", "clipboard_read"]
    static let blockedTools: Set<String> = [
        "click", "double_click", "right_click", "type_text", "type_focused", "set_value", "press_key", "hotkey", "scroll", "invoke_menu",
        "run_steps", "set_window_frame", "clipboard_write", "launch_app", "drag", "move_cursor", "scroll_page", "scroll_until",
    ]

    static func blocks(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        if blockedTools.contains(tool) { return true }
        if tool == "computer" { return !["screenshot", "wait"].contains(args["action"]?["type"]?.string ?? "") }
        if tool == "spotify_play" { return spotifyTrackID(args["uri"]?.string) == nil }
        if tool == "phone_read" { return !(args["app"]?.string ?? "").isEmpty }
        return tool.hasPrefix("phone_")
    }

    static func spotifyTrackID(_ uri: String?) -> String? {
        guard let uri, uri.hasPrefix("spotify:track:") else { return nil }
        let id = uri.dropFirst("spotify:track:".count)
        guard id.utf8.count == 22, id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) })
        else { return nil }
        return String(id)
    }

    static func requireDriverCall(_ name: String) throws {
        guard readableTools.contains(name) || name == "end_session" else { throw Refused() }
    }

    struct Refused: LocalizedError {
        var errorDescription: String? { MacCuaReleaseCut.refusal }
    }
}
