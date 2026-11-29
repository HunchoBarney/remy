import AppIntents
import RemyKit

/// "Ask Remy" for Siri and Shortcuts: what he asks goes to his brain as a
/// typed request, and Remy's reply is what Siri says back.
struct AskRemyIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Remy"
    static let description = IntentDescription("Asks Remy for something and tells you the answer.")

    @Parameter(title: "Request", requestValueDialog: "What should I ask Remy?")
    var request: String

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let reply = await Remy.shared.ask(request)
        return .result(dialog: IntentDialog(stringLiteral: reply))
    }
}

struct RemyShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: AskRemyIntent(), phrases: ["Ask \(.applicationName)", "Ask \(.applicationName) something"],
                    shortTitle: "Ask Remy", systemImageName: "bubble.left")
        AppShortcut(intent: TalkToRemyIntent(), phrases: ["Talk to \(.applicationName)"],
                    shortTitle: "Talk to Remy", systemImageName: "waveform")
    }
}
