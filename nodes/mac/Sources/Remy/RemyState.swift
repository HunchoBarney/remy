import RemyBuddy

/// RemyBuddy's BuddyState is the app's state API: listening, thinking,
/// acting(device, app, step), confirm, done and error.
typealias RemyState = BuddyState

extension BuddyState {
    /// The state in words, for the menu.
    var line: String {
        switch self {
        case .idle: "Say “Hey Remy”"
        case .listening: "Listening"
        case .thinking: "Thinking"
        case .acting(_, _, let step): step.isEmpty ? "Working" : step
        case .confirm(let prompt): prompt
        case .done: "Done"
        case .error(let why): why ?? "Something went wrong"
        }
    }
}
