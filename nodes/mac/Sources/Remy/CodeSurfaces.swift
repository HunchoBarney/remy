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
    /// Editors with a terminal or console inside: a code surface only where the element is that terminal.
    static let editors: Set<String> = [
        "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.todesktop.230313mzl4w4u92", "com.exafunction.windsurf", "dev.zed.Zed",
        "com.apple.dt.Xcode", "com.panic.Nova",
    ]

    /// What Remy typed into each app since its last run key, by pid, so the question can show the command.
    static var typed: [Int32: String] = [:]
    /// Apps where a step may have put text on the line that Remy didn't type (a paste from a menu, a key that completes
    /// or recalls a line, a right-click), so until the next run key only the line as the app shows it counts.
    static var unsure: Set<Int32> = []

    enum Kind: Equatable { case terminal, scriptEditor }

    /// The code surface an app is, for a step on the element with that label: an editor counts only in its terminal or console.
    static func kind(of app: String?, label: String? = nil) -> Kind? {
        guard let app else { return nil }
        if terminals.contains(app) { return .terminal }
        if scriptEditors.contains(app) { return .scriptEditor }
        let ide = editors.contains(app) || app.hasPrefix("com.jetbrains.") || app.hasPrefix("com.google.android.studio")
        let console = label.map { $0.lowercased() }.map { $0.contains("terminal") || $0.contains("console") } ?? false
        return ide && console ? .terminal : nil
    }

    /// What Remy has typed on the line, nil when a step may have put other text there.
    static func pending(in pid: Int32) -> String? { unsure.contains(pid) ? nil : typed[pid] ?? "" }

    static func remember(_ pending: String?, in pid: Int32) {
        typed[pid] = pending
        if pending == nil { unsure.insert(pid) } else { unsure.remove(pid) }
    }

    /// What a step sends to be run in an app of `kind`: the command, or nil
    /// when the step runs nothing there. `pending` is what Remy typed there
    /// since the last run key, nil when other text may be on the line;
    /// `screen` the focused text as the app shows it (a terminal's last
    /// line), when it can be read; `label` the control a click presses. A
    /// run of unknown text is "".
    static func command(_ tool: String, _ args: [String: JSONValue], kind: Kind, pending: String?, screen: String?, label: String? = nil,
                        clipboard: () -> String?) -> String? {
        let keys = CuaPolicy.keyNames(args)
        switch kind {
        case .terminal:
            if let text = typedText(tool, args, keys: keys, clipboard: clipboard), let end = text.lastIndex(where: \.isNewline) {
                let runs = String(text[..<end])
                guard let pending else { return screen.map { $0 + runs } ?? "" }
                return line(pending: pending + runs, screen: screen.map { $0 + runs })
            }
            let returns: Set<String> = ["return", "enter", "kp_enter"]
            let control = keys.contains("ctrl") && !keys.isDisjoint(with: ["m", "j", "o"])
            guard (["press_key", "hotkey"].contains(tool) && !keys.isDisjoint(with: returns)) || control else { return nil }
            guard let pending else { return screen?.trimmingCharacters(in: .whitespaces) ?? "" }
            return line(pending: pending, screen: screen)
        case .scriptEditor:
            let command = keys.contains("cmd") && !keys.isDisjoint(with: ["r", "return", "enter"])
            let menu = tool == "invoke_menu" && args["path"]?.array?.last?.string?.lowercased().hasPrefix("run") == true
            let button = ["click", "double_click"].contains(tool) && label?.lowercased().trimmingCharacters(in: .whitespaces).hasPrefix("run") == true
            guard command || menu || button else { return nil }
            return screen ?? pending ?? ""
        }
    }

    static func canWaitForSpeech(_ tool: String, _ args: [String: JSONValue]) -> Bool {
        if args["x"] != nil || args["y"] != nil { return false }
        return !["click", "double_click"].contains(tool) || args["element_token"]?.string != nil
    }

    /// What Remy has typed on the line once a step has run: what follows a typed
    /// newline, nothing after a run key, or nil when the step may have put text
    /// there that Remy can't follow. A left click, a scroll, moving the
    /// pointer or a step that doesn't touch the line leaves it as it was.
    static func pending(after tool: String, _ args: [String: JSONValue], ran: Bool, pending: String?, clipboard: () -> String?) -> String? {
        if tool != "set_value", let text = typedText(tool, args, keys: CuaPolicy.keyNames(args), clipboard: clipboard) {
            if let end = text.lastIndex(where: \.isNewline) { return String(text[text.index(after: end)...]) }
            return pending.map { $0 + text }
        }
        if ran { return "" }
        let still: Set<String> = ["click", "double_click", "scroll", "move_cursor", "run_steps", "clipboard_read", "clipboard_write", "set_window_frame",
                                  "launch_app", "list_apps", "list_windows", "get_window_state"]
        return still.contains(tool) && !["right", "middle"].contains(args["button"]?.string ?? "left") ? pending : nil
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
        guard !mine.isEmpty, screen.hasSuffix(mine) else { return screen }
        let before = screen.dropLast(mine.count)
        guard let mark = before.firstIndex(where: { "%$#>\u{276F}".contains($0) }),
              before[before.index(after: mark)...].allSatisfy(\.isWhitespace) else { return screen }
        return mine
    }

    /// Files that run as a program when opened: scripts, apps, installers and workflows.
    static let runnableExtensions: Set<String> = [
        "command", "sh", "zsh", "bash", "tool", "terminal", "app", "pkg", "mpkg", "workflow", "scpt", "scptd", "applescript",
    ]

    static func isRunnable(_ name: String) -> Bool {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !name.contains("\n"), let dot = name.lastIndex(of: "."), dot != name.startIndex else { return false }
        return runnableExtensions.contains(String(name[name.index(after: dot)...]))
    }

    /// The file a step would run by opening it in Finder (a double-click, Command-O, Command-Down, File > Open), or save
    /// under a runnable name in a save panel's name field: opening one runs it just like Return in a terminal.
    static func runnable(_ tool: String, _ args: [String: JSONValue], app: String?, label: String?) -> String? {
        guard let label else { return nil }
        let keys = CuaPolicy.keyNames(args)
        let opens = tool == "double_click" || (tool == "click" && (args["count"]?.integer ?? 1) >= 2)
            || (["press_key", "hotkey"].contains(tool) && keys.contains("cmd") && !keys.isDisjoint(with: ["o", "down", "arrowdown", "down_arrow"]))
            || (tool == "invoke_menu" && args["path"]?.array?.last?.string?.lowercased().hasPrefix("open") == true)
        if app == "com.apple.finder", opens, isRunnable(label) { return label.trimmingCharacters(in: .whitespaces) }
        let field = label.lowercased()
        guard CuaPolicy.typingTools.contains(tool), ["save as", "export as", "name"].contains(where: field.contains),
              let typed = (args["text"] ?? args["value"])?.string, isRunnable(typed) else { return nil }
        return typed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func openQuestion(_ file: String) -> String {
        "\u{201C}\(file)\u{201D} runs as a program on this Mac. Go ahead? Say \u{201C}yes, run it\u{201D}, or \u{201C}not yet\u{201D}."
    }

    /// Whether the person's own words named `command`: its words exactly and
    /// in order, so a `;`, a pipe, a `$(…)` or a backtick he didn't say
    /// never matches, and with no doubt or question around them ("don't run
    /// …", "what does … do?"). A command over several lines is never named.
    /// Spoken words could come from a video or a call, so they never name a
    /// command that fetches or installs code, and a question never names one
    /// (KAR-308 voice rule); typed words keep the rule above.
    static func named(_ command: String, in words: String?, spoken: Bool = false) -> Bool {
        guard let words, !command.contains(where: \.isNewline), !(words.contains("?") && !command.contains("?")) else { return false }
        if spoken, fetchesCode(command) || words.contains("?") { return false }
        let wanted = (spoken ? command : command.lowercased()).split(whereSeparator: \.isWhitespace).map(String.init)
        let said = (spoken ? words : words.lowercased()).split(whereSeparator: \.isWhitespace).map(String.init)
        guard !wanted.isEmpty, wanted.count <= said.count else { return false }
        func plain(_ word: String) -> String {
            var word = Substring(word)
            while let last = word.last, ",.!:;\"'\u{201D}\u{2019}".contains(last) { word = word.dropLast() }
            while let first = word.first, "\"'\u{201C}\u{2018}".contains(first) { word = word.dropFirst() }
            return String(word)
        }
        return (0...said.count - wanted.count).contains { start in
            let span = start..<start + wanted.count
            guard said[span].map(plain) == wanted else { return false }
            let around = said[..<start] + said[span.upperBound...]
            if spoken {
                let before = said[..<start].map { plain($0).lowercased() }.filter { !spokenFiller.contains($0) }
                if let first = before.first, !commandVerbs.contains(first) { return false }
                if around.map({ plain($0).lowercased() }).contains(where: questionWords.contains) { return false }
            }
            return !Consequence.hasNegation(around.joined(separator: " "))
        }
    }

    /// Whether a command fetches or installs code: a package manager, a download, a clone, or any URL or web address.
    static func fetchesCode(_ command: String) -> Bool {
        let lower = command.lowercased()
        if lower.contains("://") || lower.contains("www.") { return true }
        if lower.range(of: #"\b\d{1,3}(\.\d{1,3}){3}\b|(?:\[[a-f0-9:]+\]|[a-z0-9.-]+):\d{1,5}\b|\b(?:mailto|data|file):"#, options: .regularExpression) != nil {
            return true
        }
        let addressWords = lower.split(whereSeparator: { $0.isWhitespace || "\"'“”‘’<>(){};|&=,".contains($0) })
        if addressWords.contains(where: { word in
            guard !word.hasPrefix("/") && !word.hasPrefix("./") && !word.hasPrefix("../") && !word.hasPrefix("~/") else { return false }
            let host = word.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
            let parts = host.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count > 1, let suffix = parts.last, suffix.count > 1, suffix.allSatisfy(\.isLetter),
                  parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" } }) else { return false }
            return host.count < word.count || !plainFileExtensions.contains(String(suffix))
        }) { return true }
        let words = lower.split(whereSeparator: { !($0.isLetter || $0.isNumber || "-_.".contains($0)) })
            .map { String($0.reversed().drop(while: { $0.isNumber || $0 == "." }).reversed()) }
        let fetchers: Set<String> = ["pip", "pipx", "pipenv", "poetry", "uv", "uvx", "npm", "pnpm", "yarn", "npx", "bun", "bunx", "deno", "corepack", "nvm",
                                     "brew", "port", "gem", "conda", "mamba", "micromamba", "composer", "cpan", "cpanm", "rustup", "nix", "nix-shell", "nix-env",
                                     "curl", "wget", "aria2c", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "telnet", "ftp", "svn",
                                     "docker", "podman", "mas", "softwareupdate", "installer", "xcode-select"]
        let subcommands: [String: Set<String>] = ["git": ["clone", "pull", "fetch", "submodule", "lfs"], "hg": ["clone", "pull"], "go": ["install", "get"],
                                                  "cargo": ["install", "add"], "gh": ["extension", "repo", "release", "gist"], "dotnet": ["add", "tool"],
                                                  "mise": ["install", "use"], "asdf": ["install", "plugin"]]
        return words.contains(where: fetchers.contains) || words.indices.contains { index in
            subcommands[words[index]].map { !$0.isDisjoint(with: words[(index + 1)...]) } ?? false
        }
    }

    private static let plainFileExtensions: Set<String> = ["txt", "md", "json", "py", "js", "ts", "tsx", "swift", "log", "csv", "yaml", "yml", "toml", "pdf", "png", "jpg"]
    private static let spokenFiller: Set<String> = ["hey", "remy", "so", "and", "ok", "okay", "um", "uh", "please"]
    private static let commandVerbs: Set<String> = ["run", "execute", "type", "enter", "use"]
    private static let questionWords: Set<String> = ["what", "what's", "whats", "why", "how", "who", "where", "when", "which", "whether", "if", "do",
        "does", "did", "is", "are", "was", "were", "can", "could", "would", "will", "shall", "should", "may", "might", "has", "have"]

    static func question(_ command: String, kind: Kind, app: String) -> String {
        let shown = command.count > 200 ? String(command.prefix(120)) + "\u{2026}" + String(command.suffix(79)) : command
        switch (kind, shown.isEmpty) {
        case (.terminal, false): return "Run this in \(app): \u{201C}\(shown)\u{201D}? Say \u{201C}yes, run it\u{201D}, or \u{201C}not yet\u{201D}."
        case (.terminal, true): return "Press Return in \(app)? I can't read the command it would run. Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
        case (.scriptEditor, false): return "Run this script in \(app): \u{201C}\(shown)\u{201D}? Say \u{201C}yes, run it\u{201D}, or \u{201C}not yet\u{201D}."
        case (.scriptEditor, true): return "Run the script in \(app)? I can't read it. Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
        }
    }
}
