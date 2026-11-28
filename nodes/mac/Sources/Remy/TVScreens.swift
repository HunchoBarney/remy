import Foundation

@MainActor
enum TVScreens {
    private static let package = "com.karanvirkang.remy.tv"
    private static let activity = package + "/.ScreenIntentActivity"
    private static let launch = package + ".SCREEN"
    private static let hint = package + ".SCREEN_HINT"

    enum Action: String {
        case launch, small, full, close
    }

    static func run(_ args: [String: JSONValue], settings: () -> TVSettings, active: () -> Bool,
                    shell: (String) async throws -> String) async -> NodeResult {
        guard let action = args["action"]?.string.flatMap(Action.init),
              let raw = args["session"]?.string, let session = UUID(uuidString: raw),
              session.uuidString.lowercased() == raw else {
            return .failed("That TV Screens session or action is invalid.")
        }
        let saved = settings()
        guard saved.enabled else { return .failed("TV control is off on this Mac.") }
        guard let host = saved.host, saved.brand == nil || saved.brand == TVFound.Brand.fireTV.rawValue else {
            return .failed("This Mac can launch Remy Screens only on its paired Fire TV.")
        }
        do {
            try Task.checkCancellation()
            guard active() else { return .failed("The run stopped.") }
            if action == .launch {
                let installed = try await shell("pm path \(package)")
                guard installed.split(whereSeparator: \.isNewline).contains(where: { $0.hasPrefix("package:") }) else {
                    return .failed("Remy Screens is not installed on the Fire TV. Install it from TV setup first.")
                }
            }
            try Task.checkCancellation()
            guard active() else { return .failed("The run stopped.") }
            let current = settings()
            guard current.enabled, current.host == host, current.brand == saved.brand, current.mac == saved.mac else {
                return .failed("The paired TV changed. Ask again on the current TV.")
            }
            if action == .launch {
                let reply = try await shell("am start -W -n \(activity) -a \(launch) --es remy_session \(raw)")
                guard reply.split(whereSeparator: \.isNewline).contains(where: {
                    $0.trimmingCharacters(in: .whitespaces) == "Status: ok"
                }) else { return .failed("The Fire TV didn’t open Remy Screens.") }
                return NodeResult(text: "Opened Remy Screens on the Fire TV. Waiting for the paired receiver to join.")
            }
            let extras = "--es remy_session \(raw) --es remy_action \(action.rawValue)"
            let reply = try await shell("am broadcast -a \(hint) -p \(package) \(extras)")
            guard reply.contains("Broadcast completed:") else { return .failed("The Fire TV didn’t accept the Screens hint.") }
            return NodeResult(text: "Sent the Screens hint to the Fire TV.")
        } catch is CancellationError {
            return .failed("The run stopped.")
        } catch let error as TVError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(TVError.lost.localizedDescription)
        }
    }
}
