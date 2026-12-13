import AppKit
import EventKit
import Foundation
import os

/// The apps' own interfaces, used before any UI driving: AppleScript
/// dictionaries, EventKit, and opening a URI in a named app. Injected into
/// the drive loop so unit tests never send Apple Events, touch the user's
/// calendars or launch anything; a loop without it keeps the UI path. Each
/// app asks once for macOS permission (Automation, Calendars, Reminders)
/// the first time Remy uses it.
struct AppIntegrations: Sendable {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "apps")
    enum Saved: Equatable, Sendable { case saved, exists, denied, failed }
    /// A calendar event to save. An all-day one starts at midnight and ends at the midnight after its last day.
    struct NewEvent: Equatable, Sendable {
        var title: String
        var start: Date
        var end: Date
        var allDay = false
        var place: String?
        var notes: String?
    }
    /// How a script ended: its result, an error (the app refused it), or
    /// killed at the timeout, when the app may still have done it.
    enum ScriptOutcome: Equatable, Sendable { case done(String), failed, timedOut }

    /// Runs AppleScript source and returns its result as text, or nil when
    /// the script failed, timed out or was refused. Words someone said ride
    /// the arguments, never the source: the script reads them from
    /// `item 2…` of its run handler's argv, so no text can become code.
    var script: @Sendable (_ source: String, _ arguments: [String]) async -> String?
    /// Opens URLs in the app with this bundle id, launching it if needed, and
    /// brings it forward. Returns its pid.
    var openInFront: @Sendable (String, [String]) async throws -> Int
    /// Saves a calendar event in the default calendar for new events, unless
    /// one with the same title and start is already there (KAR-319).
    var addEvent: @Sendable (_ event: NewEvent) async -> Saved
    /// Saves a reminder in the named list, else the default one, due and alerting at the date.
    var addReminder: @Sendable (_ title: String, _ due: Date?, _ list: String?) async -> Saved

    static let live = AppIntegrations(
        script: { await runAppleScript($0, arguments: $1) },
        openInFront: { try await openInFrontApp(bundleID: $0, urls: $1) },
        addEvent: { await saveEvent($0) },
        addReminder: { await saveReminder(title: $0, due: $1, list: $2) })

    /// osascript in a child process, so a slow app or a first-time
    /// permission prompt never blocks Remy's main thread. macOS attributes
    /// the Apple Events to Remy, the responsible process. A fixed first
    /// argument ends osascript's option parsing, so an argument starting
    /// with "-" stays an argument. Cancelling the task ends the child.
    static func runAppleScript(_ source: String, arguments: [String] = [],
                               timeout: Duration = .seconds(8)) async -> String? {
        guard case .done(let output) = await runAppleScriptOutcome(source, arguments: arguments, timeout: timeout) else { return nil }
        return output
    }

    /// `launchIf`, when given, is asked once just before osascript starts; false starts nothing and fails.
    static func runAppleScriptOutcome(_ source: String, arguments: [String] = [], timeout: Duration = .seconds(8),
                                      launchIf: (@Sendable () -> Bool)? = nil) async -> ScriptOutcome {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", source, "remy"] + arguments
        let output = Pipe(), errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        let (finished, done) = AsyncStream<Void>.makeStream()
        process.terminationHandler = { _ in done.finish() }
        guard !Task.isCancelled, launchIf?() ?? true else { return .failed }
        do { try process.run() } catch { return .failed }
        let reading = Task.detached { output.fileHandleForReading.readDataToEndOfFile() }
        let pid = process.processIdentifier
        let deadline = Task {
            try await Task.sleep(for: timeout)
            kill(pid, SIGTERM)
        }
        await withTaskCancellationHandler {
            await Task { for await _ in finished {} }.value
        } onCancel: {
            kill(pid, SIGTERM)
        }
        deadline.cancel()
        guard process.terminationReason == .exit, process.terminationStatus == 0 else {
            let message = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            let code = message.split(separator: "(").last?.split(separator: ")").first.map(String.init).flatMap { Int($0) == nil ? nil : $0 } ?? "none"
            log.error("applescript_failed reason=\(process.terminationReason == .exit ? "exit" : "killed", privacy: .public) code=\(code, privacy: .public)")
            return process.terminationReason == .exit ? .failed : .timedOut
        }
        return .done(String(decoding: await reading.value, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Plays the first library match for argv item 2, or returns "" when none.
    static let musicSearchScript = """
        on run argv
            set theQuery to item 2 of argv
            tell application id "com.apple.Music"
                set found to search library playlist 1 for theQuery
                if found is {} then return ""
                play item 1 of found
                return "ok"
            end tell
        end run
        """

    /// Makes a note whose body is argv item 2 and returns its id.
    static let noteScript = """
        on run argv
            set theBody to item 2 of argv
            tell application id "com.apple.Notes"
                set made to make new note with properties {body:theBody}
                return id of made
            end tell
        end run
        """

    /// Opens a visible Mail draft: argv items 2, 3 and 4 are the subject,
    /// the content and the address. It only makes the draft and returns its
    /// id; it never sends.
    static let mailDraftScript = """
        on run argv
            set theSubject to item 2 of argv
            set theContent to item 3 of argv
            set theAddress to item 4 of argv
            tell application id "com.apple.mail"
                set draft to make new outgoing message with properties {subject:theSubject, content:theContent, visible:true}
                tell draft to make new to recipient at end of to recipients with properties {address:theAddress}
                activate
                return id of draft as string
            end tell
        end run
        """

    @MainActor
    static func openInFrontApp(bundleID: String, urls: [String]) async throws -> Int {
        try Task.checkCancellation()
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID),
              Bundle(url: app)?.bundleIdentifier == bundleID else {
            throw DriveLoop.ApplicationNotInstalled()
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.createsNewApplicationInstance = false
        let opened = try await NSWorkspace.shared.open(urls.compactMap { URL(string: $0) }, withApplicationAt: app,
                                                       configuration: configuration)
        guard !opened.isTerminated, opened.bundleIdentifier == bundleID else {
            throw DriverConnectionError.refused("The requested application identity could not be verified.")
        }
        return Int(opened.processIdentifier)
    }

    static func store(for type: EKEntityType) async -> EKEventStore? {
        guard !Task.isCancelled else { return nil }
        let store = EKEventStore()
        switch EKEventStore.authorizationStatus(for: type) {
        case .fullAccess: return store
        case .notDetermined:
            let granted = type == .event ? try? await store.requestFullAccessToEvents()
                                         : try? await store.requestFullAccessToReminders()
            return granted == true ? store : nil
        default: return nil
        }
    }

    static func withWriteAccess<Access>(_ load: () async -> Access?, write: (Access) -> Saved) async -> Saved {
        guard !Task.isCancelled else { return .failed }
        let access = await load()
        guard !Task.isCancelled else { return .failed }
        guard let access else { return .denied }
        return write(access)
    }

    static func saveEvent(_ new: NewEvent) async -> Saved {
        await withWriteAccess({ await store(for: .event) }) { store in saveEvent(new, in: store) }
    }

    private static func saveEvent(_ new: NewEvent, in store: EKEventStore) -> Saved {
        guard let calendar = store.defaultCalendarForNewEvents else { return .failed }
        let title = new.title.trimmingCharacters(in: .whitespaces)
        let there = store.events(matching: store.predicateForEvents(withStart: new.start, end: new.end, calendars: [calendar]))
        if there.contains(where: { $0.startDate == new.start && ($0.title ?? "").trimmingCharacters(in: .whitespaces).caseInsensitiveCompare(title) == .orderedSame }) {
            return .exists
        }
        let event = EKEvent(eventStore: store)
        event.title = title
        event.startDate = new.start
        event.endDate = new.allDay ? new.end.addingTimeInterval(-1) : new.end
        event.isAllDay = new.allDay
        event.location = new.place
        event.notes = new.notes
        event.calendar = calendar
        guard !Task.isCancelled,
              (try? store.save(event, span: .thisEvent, commit: true)) != nil,
              let id = event.eventIdentifier, store.event(withIdentifier: id) != nil else { return .failed }
        return .saved
    }

    static func saveReminder(title: String, due: Date?, list: String? = nil) async -> Saved {
        await withWriteAccess({ await store(for: .reminder) }) { store in saveReminder(title: title, due: due, list: list, in: store) }
    }

    private static func saveReminder(title: String, due: Date?, list: String?, in store: EKEventStore) -> Saved {
        let reminder = EKReminder(eventStore: store)
        reminder.title = title
        reminder.calendar = list.flatMap { name in store.calendars(for: .reminder).first { $0.title == name } }
            ?? store.defaultCalendarForNewReminders()
        if let due {
            reminder.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: due)
            reminder.addAlarm(EKAlarm(absoluteDate: due))
        }
        guard !Task.isCancelled,
              (try? store.save(reminder, commit: true)) != nil,
              store.calendarItem(withIdentifier: reminder.calendarItemIdentifier) != nil else { return .failed }
        return .saved
    }
}

/// A music player's AppleScript dictionary: playback control and the
/// now-playing read, with no window, focus or credentials involved.
struct PlayerScript: Sendable {
    let bundleID: String
    let name: String
    /// The property naming a track uniquely: Spotify's `id`, Music's `persistent ID`.
    let trackID: String

    static let spotify = PlayerScript(bundleID: "com.spotify.client", name: "Spotify", trackID: "id")
    static let music = PlayerScript(bundleID: "com.apple.Music", name: "Music", trackID: "persistent ID")
    static let all = [spotify, music]

    struct State: Equatable {
        var playing: Bool
        var trackID: String
        var track: String
        var artist: String
    }

    enum Command: String {
        case play, pause, playpause, next = "next track", previous = "previous track"
    }

    /// Never launches the player: the running check returns nothing when it isn't.
    var stateSource: String {
        """
        if application id "\(bundleID)" is running then
            tell application id "\(bundleID)"
                set playerState to player state as string
                set trackID to ""
                set trackName to ""
                set trackArtist to ""
                try
                    set trackID to \(trackID) of current track
                    set trackName to name of current track
                    set trackArtist to artist of current track
                end try
                return playerState & linefeed & trackID & linefeed & trackName & linefeed & trackArtist
            end tell
        end if
        """
    }

    func source(_ command: Command) -> String {
        """
        if application id "\(bundleID)" is running then
            tell application id "\(bundleID)" to \(command.rawValue)
            return "ok"
        end if
        """
    }

    func state(_ integrations: AppIntegrations) async -> State? {
        guard let text = await integrations.script(stateSource, []), !text.isEmpty else { return nil }
        var fields = text.components(separatedBy: "\n")
        fields += Array(repeating: "", count: max(0, 4 - fields.count))
        return State(playing: fields[0] == "playing", trackID: fields[1], track: fields[2], artist: fields[3])
    }

    func send(_ command: Command, _ integrations: AppIntegrations) async -> Bool {
        await integrations.script(source(command), []) == "ok"
    }

    /// "“Marvins Room” by Drake", or just the title when the artist is blank.
    static func describe(_ state: State) -> String {
        state.artist.isEmpty ? "“\(state.track)”" : "“\(state.track)” by \(state.artist)"
    }
}
