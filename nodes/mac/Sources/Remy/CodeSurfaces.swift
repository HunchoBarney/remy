import AppKit

/// Apps where a key runs what's typed: terminals, where Return runs the
/// line, and script editors, where ⌘R runs the script. Text from a page, a
/// mail or a window can tell a run to type a command and press Return, so
/// such a step goes ahead only when the person's own words for the run
/// named that command (KAR-253); otherwise it asks, showing the command.
/// Everything else in these apps, like typing a line or reading the
/// screen, stays under the standing grant.
@MainActor
enum CodeSurfaces {
    static let terminals: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "dev.warp.Warp", "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty", "com.github.wez.wezterm", "co.zeit.hyper", "org.tabby",
    ]
    static let scriptEditors: Set<String> = ["com.apple.ScriptEditor2", "com.apple.Automator"]

    /// What Remy typed into each app since its last run key, by pid, so the question can show the command.
    static var typed: [Int32: String] = [:]

    enum Kind: Equatable { case terminal, scriptEditor }

    static func kind(of app: String?) -> Kind? {
        guard let app else { return nil }
        if terminals.contains(app) { return .terminal }
        if scriptEditors.contains(app) { return .scriptEditor }
        return nil
    }

    /// What a step sends to be run in an app of `kind`: the command, or nil
    /// when the step runs nothing there. `pending` is what Remy typed there
    /// since the last run key; `screen` the focused text as the app shows
    /// it (a terminal's last line), when it can be read. A run of unknown
    /// text is "".
    static func command(_ tool: String, _ args: [String: JSONValue], kind: Kind, pending: String, screen: String?, clipboard: () -> String?) -> String? {
        let keys = CuaPolicy.keyNames(args)
        switch kind {
        case .terminal:
            if let text = typedText(tool, args, keys: keys, clipboard: clipboard), let end = text.lastIndex(where: \.isNewline) {
                return pending + text[..<end]
            }
            let returns: Set<String> = ["return", "enter", "kp_enter"]
            let control = keys.contains("ctrl") && !keys.isDisjoint(with: ["m", "j"])
            guard (["press_key", "hotkey"].contains(tool) && !keys.isDisjoint(with: returns)) || control else { return nil }
            return line(pending: pending, screen: screen)
        case .scriptEditor:
            let command = keys.contains("cmd") && !keys.isDisjoint(with: ["r", "return", "enter"])
            let menu = tool == "invoke_menu" && args["path"]?.array?.last?.string?.lowercased().hasPrefix("run") == true
            guard command || menu else { return nil }
            return screen ?? pending
        }
    }

    /// The text a step puts into the app: typing, or a paste of the clipboard.
    static func typedText(_ tool: String, _ args: [String: JSONValue], keys: Set<String>, clipboard: () -> String?) -> String? {
        if CuaPolicy.typingTools.contains(tool) { return (args["text"] ?? args["value"])?.string }
        if ["press_key", "hotkey"].contains(tool), keys == ["cmd", "v"] { return clipboard() }
        return nil
    }

    /// What Remy typed, when the line shows exactly that; else the whole line as the app shows it.
    private static func line(pending: String, screen: String?) -> String {
        let mine = pending.trimmingCharacters(in: .whitespaces)
        guard let screen = screen?.trimmingCharacters(in: .whitespaces), !screen.isEmpty else { return mine }
        return !mine.isEmpty && screen.hasSuffix(mine) ? mine : screen
    }

    /// Whether the person's own words named `command`, word for word in order.
    static func named(_ command: String, in words: String?) -> Bool {
        let command = CuaPolicy.normalize(command.lowercased())
        guard let words, !command.isEmpty else { return false }
        return (" " + CuaPolicy.normalize(words.lowercased()) + " ").contains(" \(command) ")
    }

    static func question(_ command: String, kind: Kind, app: String) -> String {
        let shown = command.count > 200 ? String(command.prefix(200)) + "\u{2026}" : command
        switch (kind, shown.isEmpty) {
        case (.terminal, false): return "Run this in \(app): \u{201C}\(shown)\u{201D}? Say \u{201C}yes, run it\u{201D}, or \u{201C}not yet\u{201D}."
        case (.terminal, true): return "Press Return in \(app)? I can't read the command it would run. Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
        case (.scriptEditor, false): return "Run this script in \(app): \u{201C}\(shown)\u{201D}? Say \u{201C}yes, run it\u{201D}, or \u{201C}not yet\u{201D}."
        case (.scriptEditor, true): return "Run the script in \(app)? I can't read it. Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
        }
    }
}
