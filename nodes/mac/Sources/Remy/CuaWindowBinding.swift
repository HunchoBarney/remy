import Foundation

struct CuaWindowBinding: Equatable {
    let pid: Int
    let window: Int

    init?(pid: Int?, window: Int?) {
        guard let pid, pid > 0, Int32(exactly: pid) != nil,
              let window, window > 0, UInt32(exactly: window) != nil else { return nil }
        self.pid = pid
        self.window = window
    }

    init?(_ args: [String: JSONValue]) {
        self.init(pid: args["pid"]?.integer, window: args["window_id"]?.integer)
    }

    func bind(_ args: [String: JSONValue]) throws -> [String: JSONValue] {
        guard args["pid"].map({ $0.integer == pid }) ?? true,
              args["window_id"].map({ $0.integer == window }) ?? true,
              ["app", "window", "target", "bundle_id", "scope"].allSatisfy({ args[$0] == nil }) else {
            throw DriverConnectionError.refused("The action and its read must target the same exact pid and window_id.")
        }
        var args = args
        args["pid"] = .number(Double(pid))
        args["window_id"] = .number(Double(window))
        return args
    }
}

struct CuaReadBinding {
    let target: CuaWindowBinding
    let session: String
    let revision: JSONValue?
    let tokens: Set<String>
    let secureTokens: Set<String>
    let socket: String?

    static let revisionTools: Set<String> = [
        "click", "double_click", "right_click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value",
    ]
    static let reobserveCodes: Set<String> = ["stale_revision", "stale_element_token", "target_changed", "stale_target", "stale_observation"]

    func bind(_ tool: String, _ input: [String: JSONValue], session: String) throws -> [String: JSONValue] {
        var args = try target.bind(input)
        guard self.session == session || socket != nil else {
            throw DriverConnectionError.toolRefused(tool: tool, code: "stale_element_token", detail: "")
        }
        if let revision = args["ui_tree_revision"],
           self.session != session || !Self.revisionTools.contains(tool) || revision != self.revision {
            throw DriverConnectionError.toolRefused(tool: tool, code: "stale_revision", detail: "")
        }
        if Self.revisionTools.contains(tool), self.session == session { args["ui_tree_revision"] = revision }
        return args
    }
}
