import RemyBuddy

/// RemyBuddy's BuddyState is the app's state API: listening, thinking,
/// acting(device, app, step), confirm, done and error.
typealias RemyState = BuddyState

extension BuddyState {
    /// The state in words, for the menu.
    var menuLine: String {
        switch self {
        case .idle: "Say “Hey Remy”"
        case .listening: "Listening"
        case .thinking: "Thinking"
        case .acting: "Working"
        case .confirm: "Waiting for your approval"
        case .done: "Done"
        case let .error(why): why ?? "Last request failed. Details in Home"
        }
    }
}
