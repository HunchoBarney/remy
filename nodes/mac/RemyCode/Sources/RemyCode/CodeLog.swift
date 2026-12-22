import Foundation
#if canImport(os)
import os
#endif

/// What Code notes in this Mac's own log, for "Export Logs…". Names, codes, versions and times only:
/// never a path, a prompt, file contents, an account, a sign-in address or a token.
public enum CodeEvent: Sendable, Equatable {
    /// Code turned down what the person asked for.
    case refused(command: String, reason: String)
    case helperStarted(version: String, signIn: HelperAuth.State, after: Duration)
    case helperFailed(reason: String)
    /// `confirmed` is false when its processes could not be seen to end.
    case helperExited(reason: HelperExit, status: Int32?, confirmed: Bool, after: Duration)
    /// A sign-in page was opened in the browser. No `signIn` after it means it was not finished.
    case signInOpened
    case signInFailed(reason: String)
    case signIn(HelperAuth.State)
    case taskEnded(CodexOutcome)

    public enum HelperExit: String, Sendable { case idle, shutdown, unexpected }

    public var line: String {
        switch self {
        case .refused(let command, let reason): "refused \(Self.token(command)): \(Self.token(reason))"
        case .helperStarted(let version, let signIn, let after):
            "helper started: version \(Self.token(version)), sign-in \(signIn.rawValue), \(Self.seconds(after))"
        case .helperFailed(let reason): "helper did not start: \(Self.token(reason))"
        case .helperExited(let reason, let status, let confirmed, let after):
            "helper exited: \(reason.rawValue), status \(status.map(String.init) ?? "unknown"), \(confirmed ? "confirmed" : "not confirmed"), \(Self.seconds(after))"
        case .signInOpened: "sign-in page opened"
        case .signInFailed(let reason): "sign-in did not start: \(Self.token(reason))"
        case .signIn(let state): "sign-in is \(state.rawValue)"
        case .taskEnded(let outcome): "task ended: \(outcome.rawValue)"
        }
    }

    /// Words from the helper are noted only when they look like a code or a version.
    private static func token(_ text: String) -> String {
        let plain = text.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 46 }
        return plain && !text.isEmpty && text.utf8.count <= 40 ? text : "other"
    }

    private static func seconds(_ duration: Duration) -> String {
        "after \((Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18).formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "en_US_POSIX")).grouping(.never))) s"
    }

    static func reason(_ error: Error) -> String {
        switch error {
        case let refusal as FolderRefusal: refusal.reason.rawValue
        case let error as CodeError: error.rawValue
        case is TerminalRefusal: "terminal"
        case is CodeRefusal: "refused"
        case let error as HelperError: error.code
        case let failure as HelperFailure: failure.rawValue
        case is CancellationError: "cancelled"
        default: "other"
        }
    }
}

public typealias CodeLog = @Sendable (CodeEvent) -> Void

/// The Mac's unified log, under Remy's subsystem.
public let systemCodeLog: CodeLog = { event in
    #if canImport(os)
    Logger(subsystem: "com.karanvirkang.remy", category: "code").notice("\(event.line, privacy: .public)")
    #endif
}
