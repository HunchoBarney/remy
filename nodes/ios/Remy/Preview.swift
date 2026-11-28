#if DEBUG
import RemyKit
import SwiftUI

/// Sample homes for SwiftUI previews and simulator stills: `-preview` with
/// `signin`, `home`, `confirm`, `talk`, `empty` (offline, nothing
/// waiting) or `devices` at launch. It never connects.
extension Remy {
    static var previewScene: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: "-preview"), arguments.indices.contains(at + 1) else { return nil }
        return arguments[at + 1]
    }

    func preview(_ scene: String) {
        switch scene {
        case "signin":
            showPreview(phase: .signedOut)
        case "empty":
            showPreview(phase: .ready, connection: .offline, devices: Self.sampleDevices)
        default:
            let talking = scene == "talk"
            showPreview(phase: .ready, feed: Self.sampleFeed(), confirm: scene == "confirm" ? Self.sampleConfirm() : nil,
                        lines: talking ? Self.sampleLines : [],
                        working: talking ? ["r": Work(step: "Checking Google Calendar")] : Self.sampleWork,
                        weather: Self.sampleWeather, events: Self.sampleEvents, colors: ["work": "#507EEC", "home": "#E85262"],
                        tasks: Self.sampleTasks, devices: Self.sampleDevices, voice: talking ? .speaking : nil)
        }
    }

    private static var sampleLines: [Line] {
        [Line(id: "1", who: .you, text: "What's on my calendar this afternoon?"),
         Line(id: "2", who: .remy, text: "The Remy design review at 2, then a call with Priya at 5.")]
    }

    private static var sampleWork: [String: Work] {
        ["r1": Work(step: "Book a table for two at Nopa, 7 pm", label: "Table", slot: 0, device: "mac",
                    stuck: "Stuck on the OpenTable sign-in", startedAt: .now.addingTimeInterval(-240)),
         "r2": Work(step: "Compare standing desks under $600", label: "Desk", slot: 1, device: "mac", startedAt: .now.addingTimeInterval(-90))]
    }

    private static func decode<T: Decodable>(_ json: JSONValue) -> T? { try? json.decode(T.self) }

    private static func ms(_ date: Date) -> JSONValue { .number(date.timeIntervalSince1970 * 1000) }

    private static var sampleWeather: Weather? {
        decode(.object(["units": .string("f"), "now": .object(["temp": .number(52), "code": .number(3), "text": .string("Cloudy")]),
                        "today": .object(["high": .number(61), "low": .number(52)])]))
    }

    private static var sampleEvents: [CalEvent] {
        let hour = Calendar.current.dateInterval(of: .hour, for: .now)?.start ?? .now
        let events: [(String, String, Date, Double)] = [
            ("Focus time", "home", hour.addingTimeInterval(-1800), 50),
            ("Remy design review", "work", hour.addingTimeInterval(3600), 45),
            ("Call with Priya", "work", hour.addingTimeInterval(4 * 3600), 30),
        ]
        return events.compactMap { title, calendar, start, minutes in
            decode(.object(["id": .string(title), "calendar": .string(calendar), "title": .string(title), "start": ms(start),
                            "end": ms(start.addingTimeInterval(minutes * 60))]))
        }
    }

    private static var sampleTasks: [TaskItem] {
        let today = Calendar.current.startOfDay(for: .now)
        let at = { (hours: Double) in today.addingTimeInterval(hours * 3600).timeIntervalSince1970 * 1000 }
        return [
            TaskItem(id: "t1", title: "Renew car registration", due: at(-24), dueAllDay: true, done: false),
            TaskItem(id: "t2", title: "Review onboarding copy", due: at(16), dueAllDay: false, done: false),
            TaskItem(id: "t3", title: "Pick up dry cleaning", due: at(17.5), dueAllDay: false, done: false),
            TaskItem(id: "t4", title: "Call Mom", due: at(18), dueAllDay: false, done: false),
            TaskItem(id: "t5", title: "Water the plants", due: at(9), dueAllDay: false, done: true),
        ]
    }

    private static var sampleDevices: [Device] {
        [("mac", "MacBook Pro", true, false, 0.0), ("windows", "Karanvir's PC", false, false, 4.0), ("ios", "iPhone", true, true, 0.0)]
            .compactMap { kind, name, online, this, minutes in
                decode(.object(["id": .string(kind), "kind": .string(kind), "name": .string(name), "online": .bool(online),
                                "this": .bool(this), "seen_at": ms(.now.addingTimeInterval(-minutes * 60))]))
            }
    }

    private static func sample(_ id: String, _ app: String, _ kind: String, from: String, title: String, hoursAgo: Double,
                               extra: [String: JSONValue] = [:]) -> FeedItem? {
        var json: [String: JSONValue] = ["id": .string(id), "app": .string(app), "kind": .string(kind),
                                         "from": .object(["name": .string(from)]), "title": .string(title),
                                         "at": ms(.now.addingTimeInterval(-hoursAgo * 3600))]
        json.merge(extra) { $1 }
        return decode(.object(json))
    }

    private static func sampleFeed() -> [FeedItem] {
        let message: JSONValue = .object(["from": .object(["name": .string("Priya Raman")]), "app": .string("gmail"),
                                          "at": ms(.now.addingTimeInterval(-7200)),
                                          "text": .string("Can you look at the onboarding copy before 4? Mostly the permissions step.")])
        let items: [FeedItem?] = [
            sample("gmail:1", "gmail", "reply", from: "Priya Raman", title: "Can you look at the onboarding copy before 4?", hoursAgo: 2,
                   extra: ["chip": .string("due 4 PM"), "rank": .number(0), "thread": .array([message]),
                           "draft": .string("Looking now. I'll have notes on the permissions step before 4.")]),
            sample("gmail:2", "gmail", "reply", from: "Dana Whitfield", title: "Lease renewal for 2026", hoursAgo: 26,
                   extra: ["chip": .string("$3,150 · due Mon"), "rank": .number(1),
                           "draft": .string("Thanks Dana, I'll sign it this weekend and send it back Sunday.")]),
            sample("github:3", "github", "review", from: "Sam Ortiz", title: "Review requested: Push to the iPhone", hoursAgo: 0.7,
                   extra: ["rank": .number(2)]),
            sample("googlecalendar:4", "googlecalendar", "invite", from: "Priya Shah", title: "Design sync", hoursAgo: 5,
                   extra: ["chip": .string("Thu 2 PM"), "rank": .number(3)]),
            sample("gmail:5", "gmail", "waiting", from: "Alex Chen", title: "Re: Friday design sync", hoursAgo: 3,
                   extra: ["chip": .string("waiting 3 h"), "rank": .number(4)]),
        ]
        return items.compactMap { $0 }
    }

    private static func sampleConfirm() -> Confirm? {
        decode(.object(["id": .string("c1"), "prompt": .string("Send Alex Chen: \u{201C}Friday works. 3 pm at the office?\u{201D}"),
                        "app": .string("gmail"), "kind": .string("send"), "expires_at": ms(.now.addingTimeInterval(246))]))
    }
}

#Preview("Home") { RootView().environment(Remy.previewing("home")) }
#Preview("Needs your yes") { RootView().environment(Remy.previewing("confirm")) }
#Preview("Talking") { RootView().environment(Remy.previewing("talk")) }
#Preview("Offline") { RootView().environment(Remy.previewing("empty")) }
#Preview("Devices") { RootView().environment(Remy.previewing("devices")) }
#Preview("Sign in") { RootView().environment(Remy.previewing("signin")) }
#endif
