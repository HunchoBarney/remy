import Foundation

/// The seam between the GPT-Live transport and the parts of Remy that use
/// it. The transport (L1) decodes server events into `LiveSessionEvent`,
/// encodes `LiveAppend` into client events and creates sessions from
/// `LiveSessionConfig`. The delegation bridge (L2) and the listening states
/// (L3) see only these types, so they run against a fake in tests.
///
/// Field names follow OpenAI's GPT-Live guides and API reference
/// (developers.openai.com/api/docs/guides/live-delegation and
/// /api/reference/resources/live, read 2026-11-20).

/// One server event the bridge and listening states care about.
public enum LiveSessionEvent: Sendable, Equatable {
    /// `session.started`, with `session.id`.
    case started(sessionID: String)
    /// `session.input_transcript.delta`: what the person said.
    case inputTranscript(LiveTranscriptDelta)
    /// `session.output_transcript.delta`: what Live said.
    case outputTranscript(LiveTranscriptDelta)
    /// `session.delegation.created` with `delegation.target == "client"`.
    /// It carries no task text and no call id.
    case delegation(LiveDelegation)
    /// `session.paused`: Standby.
    case paused
    /// `session.resumed`: speech woke the session from Standby. Anyone in
    /// the room can do that, not only the person who said the name.
    case resumed
    /// `session.usage.updated`.
    case usage(LiveUsage)
    /// `error`. A rejected append comes back here quoting its event id,
    /// and moderation can cut speech this way without closing the session.
    case error(LiveError)
    /// `session.closed`. `usage` is nil when the connection dropped before
    /// the server sent it.
    case closed(reason: LiveCloseReason, usage: LiveUsage?)
}

/// A transcript fragment. `startMs`/`endMs` are milliseconds from the start
/// of the session, end exclusive. A fragment is not a whole turn.
public struct LiveTranscriptDelta: Sendable, Equatable {
    public let text: String
    public let startMs: Int
    public let endMs: Int
}

/// `session.delegation.created`: `delegation.id` and the event's `offset_ms`.
public struct LiveDelegation: Sendable, Equatable {
    public let id: String
    public let offsetMs: Int
}

/// `usage.seconds`, `usage.active_seconds`, `usage.paused_seconds` and
/// `context_window.usage_ratio`.
public struct LiveUsage: Sendable, Equatable {
    public let seconds: Double
    public let activeSeconds: Int?
    public let pausedSeconds: Int?
    public let contextRatio: Double?
}

/// The `error` object. `clientEventID` names the client event that failed.
public struct LiveError: Sendable, Equatable {
    public let type: String
    public let code: String?
    public let message: String
    public let clientEventID: String?
    public let param: String?
}

/// `session.closed` `reason`.
public enum LiveCloseReason: Sendable, Equatable {
    /// Remy sent `session.close`, or the broker hung up.
    case closeRequested
    /// The session reached its duration limit.
    case expired
    /// A safety filter ended it.
    case content
    /// The far side disconnected gracefully.
    case remoteHangup
    /// The primary or upstream connection dropped unexpectedly.
    case connectionLost
    /// A reason this build doesn't know yet.
    case other(String)

    public init(_ reason: String) {
        switch reason {
        case "close_requested": self = .closeRequested
        case "expired": self = .expired
        case "content": self = .content
        case "remote_hangup": self = .remoteHangup
        case "connection_lost": self = .connectionLost
        default: self = .other(reason)
        }
    }
}

/// One client event that adds text to the conversation. `content` is a
/// plain string of at most 500 tokens. `delegationID` must name a client
/// delegation of the current session, or be nil for general context.
/// `eventID` is sent as `event_id`, so a rejection's `client_event_id`
/// finds the append it refused.
public struct LiveAppend: Sendable, Equatable {
    public enum Kind: String, Sendable {
        /// Facts or progress Live may use later without saying them now.
        case thinking = "session.thinking.append"
        /// A result Live says aloud, in its own words.
        case commentary = "session.commentary.append"
        /// An instruction for the rest of the conversation.
        case instructions = "session.instructions.append"
    }
    public let kind: Kind
    public let content: String
    public let delegationID: String?
    public var eventID = "jarvis_" + UUID().uuidString

    public init(kind: Kind, content: String, delegationID: String?) {
        self.kind = kind
        self.content = content
        self.delegationID = delegationID
    }
}

/// The open session's outgoing side. Sending to a closed session is dropped
/// by the transport. Closing and muting are the transport's own methods.
@MainActor
public protocol LiveSessionSending: AnyObject {
    func send(_ append: LiveAppend)
}

/// A seeded text message for `input`.
public struct LiveInputMessage: Sendable, Equatable {
    public enum Role: String, Sendable { case developer, user, assistant }
    public let role: Role
    public let text: String

    public init(role: Role, text: String) {
        self.role = role
        self.text = text
    }
}

/// What the app sends to the broker's `POST /v1/live/sessions` (#582).
/// The broker fixes the model, client delegation, no tools, no storage and
/// the speech wake policy, and refuses any other field. There's no tools
/// field here on purpose: GPT-Live never acts on its own, and the only way to
/// an action is a client delegation the bridge's ledger admits.
public struct LiveSessionConfig: Sendable, Equatable {
    public var instructions: String
    public var input: [LiveInputMessage] = []
    public var voice = "marin"
    /// `idle_timeout_s`, 5–60: talking turns into Standby after this.
    public var idleTimeoutS = 8
    /// `vad_threshold`, 0–1, for waking from Standby. Nil keeps OpenAI's 0.5.
    public var vadThreshold: Double?

    /// `speaks_first`: Live talks before anyone speaks, to say a line Remy
    /// has. Such a session has no Standby, so Remy closes it when it's quiet.
    public var speaksFirst = false

    public init(instructions: String, idleTimeoutS: Int = 8, vadThreshold: Double? = nil) {
        self.instructions = instructions
        self.idleTimeoutS = idleTimeoutS
        self.vadThreshold = vadThreshold
    }

    public func brokerBody(sdp: String) -> [String: Any] {
        var body: [String: Any] = ["sdp": sdp, "instructions": instructions, "voice": voice]
        if speaksFirst {
            body["speaks_first"] = true
        } else {
            body["idle_timeout_s"] = idleTimeoutS
            if let vadThreshold { body["vad_threshold"] = vadThreshold }
        }
        if !input.isEmpty {
            body["input"] = input.map { message -> [String: Any] in
                let part = message.role == .assistant ? "output_text" : "input_text"
                return ["type": "message", "role": message.role.rawValue,
                        "content": [["type": part, "text": message.text]]]
            }
        }
        return body
    }
}
