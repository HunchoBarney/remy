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

    typealias Authorization = @MainActor @Sendable () throws -> Void

    static func run(_ args: [String: JSONValue], settings: @escaping @MainActor @Sendable () -> TVSettings,
                    active: @escaping @MainActor @Sendable () -> Bool,
                    shell: @MainActor (String, @escaping Authorization) async throws -> String) async -> NodeResult {
        guard let action = args["action"]?.string.flatMap(Action.init),
              let raw = args["session"]?.string, let session = UUID(uuidString: raw),
              session.uuidString.lowercased() == raw else {
            return .failed("That TV Screens session or action is invalid.")
        }
        let saved = settings()
        guard saved.enabled else { return .failed("TV control is off on this Mac.") }
        guard saved.host != nil, saved.brand == nil || saved.brand == TVFound.Brand.fireTV.rawValue else {
            return .failed("This Mac can launch Remy Screens only on its paired Fire TV.")
        }
        func authorization(for expected: TVSettings) -> Authorization {
            {
                try Task.checkCancellation()
                guard active() else { throw CancellationError() }
                let current = settings()
                guard current.enabled, current.brand == expected.brand, let host = current.host,
                      expected.mac == nil || current.mac == expected.mac,
                      host == expected.host || (expected.mac != nil && expected.service != nil && current.service == expected.service) else {
                    throw TVError.pairingChanged
                }
            }
        }
        do {
            let authorize = authorization(for: saved)
            try authorize()
            if action == .launch {
                let installed = try await shell("pm path \(package)", authorize)
                guard installed.split(whereSeparator: \.isNewline).contains(where: { $0.hasPrefix("package:") }) else {
                    return .failed("Remy Screens is not installed on the Fire TV.")
                }
                try authorize()
                let launchAuthorized = authorization(for: settings())
                let reply = try await shell("am start -W -n \(activity) -a \(launch) --es remy_session \(raw)", launchAuthorized)
                guard reply.split(whereSeparator: \.isNewline).contains(where: {
                    $0.trimmingCharacters(in: .whitespaces) == "Status: ok"
                }) else { return .failed("The Fire TV didn’t open Remy Screens.") }
                return NodeResult(text: "Opened Remy Screens on the Fire TV. Waiting for the paired receiver to join.")
            }
            let extras = "--es remy_session \(raw) --es remy_action \(action.rawValue)"
            let reply = try await shell("am broadcast -a \(hint) -p \(package) \(extras)", authorize)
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
