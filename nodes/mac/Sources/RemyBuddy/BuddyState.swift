/// What Remy is doing, as the buddy shows it.
public enum BuddyState: Equatable, Sendable {
    case idle
    case listening
    case thinking
    case acting(device: String, app: String, step: String)
    case confirm(prompt: String, id: String)
    case done
    case error(String?)
}
