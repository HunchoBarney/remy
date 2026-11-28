import AppIntents

/// "Talk to Remy": opens Remy listening. The Action button, Control Center
/// and Shortcuts all run it. It's in the app and the controls extension, and
/// runs in the app, which it opens.
struct TalkToRemyIntent: AppIntent {
    static let title: LocalizedStringResource = "Talk to Remy"
    static let description = IntentDescription("Opens Remy, listening.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        #if REMY_APP
        Remy.shared.talkFromShortcut()
        #endif
        return .result()
    }
}
