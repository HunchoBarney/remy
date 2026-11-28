#if DEBUG
import RemyKit
import SwiftUI

/// Sample homes for SwiftUI previews and simulator stills: `-preview` with
/// `signin`, `home`, `confirm`, `talk`, `empty` (offline, nothing
/// waiting), `devices` or `worst` (break-ui's worst case: long names,
/// huge counts, two stuck runs) at launch. It never connects.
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
        case "worst":
            showPreview(phase: .ready, feed: Self.worstFeed(), working: Self.worstWork, weather: Self.weather(104, 95, "Thunderstorms"),
                        events: Self.worstEvents, colors: ["work": "#507EEC", "home": "#E85262"], tasks: Self.worstTasks, devices: Self.worstDevices)
        default:
            let talking = scene == "talk"
            showPreview(phase: .ready, feed: Self.sampleFeed(), confirm: scene == "confirm" ? Self.sampleConfirm() : nil,
                        lines: Self.sampleLines,
                        working: talking ? ["r": Work(step: "Checking Google Calendar")] : Self.sampleWork,
                        weather: Self.weather(52, 3, "Cloudy"), events: Self.sampleEvents, colors: ["work": "#507EEC", "home": "#E85262"],
                        tasks: Self.sampleTasks, devices: Self.sampleDevices, voice: talking ? .speaking : nil)
        }
    }

    private static var sampleLines: [Line] {
        [Line(id: "1", who: .you, text: "What's on this afternoon?"),
         Line(id: "2", who: .remy, text: "The design review at 2, then Priya at 5. Want me to move Priya to tomorrow?")]
    }

    private static var sampleWork: [String: Work] {
        ["r1": Work(step: "Book a table for two at Nopa, 7 pm", label: "Table", slot: 0, device: "mac",
                    stuck: "Stuck on the OpenTable sign-in", startedAt: .now.addingTimeInterval(-240)),
         "r2": Work(step: "Compare standing desks under $600", label: "Desk", slot: 1, device: "mac", startedAt: .now.addingTimeInterval(-120))]
    }

    private static var worstWork: [String: Work] {
        ["r1": Work(step: "Find a pediatric dentist near Noe Valley who takes Delta Dental PPO and has Saturday hours", label: "Dentist", slot: 3,
                    device: "mac", stuck: "Stuck on the Chase two-factor prompt: it wants a code sent to the phone ending 4417",
                    startedAt: .now.addingTimeInterval(-38 * 60)),
         "r2": Work(step: "Download every 1099 from Fidelity, Schwab and Robinhood into the Taxes 2026 folder", label: "Taxes", slot: 2,
                    device: "mac", stuck: "Stuck: Schwab wants a security key", startedAt: .now.addingTimeInterval(-12 * 60)),
         "r3": Work(step: "Compare standing desks under $600", label: "Desk", slot: 1, device: "mac", startedAt: .now.addingTimeInterval(-120)),
         "r4": Work(step: "Unsubscribe", label: "Mail", slot: 0, device: "pc", startedAt: .now)]
    }

    private static func decode<T: Decodable>(_ json: JSONValue) -> T? { try? json.decode(T.self) }

    private static func ms(_ date: Date) -> JSONValue { .number(date.timeIntervalSince1970 * 1000) }

    private static func weather(_ temp: Double, _ code: Int, _ text: String) -> Weather? {
        decode(.object(["units": .string("f"), "now": .object(["temp": .number(temp), "code": .number(Double(code)), "text": .string(text)]),
                        "today": .object(["high": .number(temp + 9), "low": .number(temp - 2)])]))
    }

    private static func events(_ list: [(String, String, TimeInterval, Double, String?)]) -> [CalEvent] {
        list.compactMap { title, calendar, from, minutes, place in
            let start = Date.now.addingTimeInterval(from)
            var json: [String: JSONValue] = ["id": .string(title), "calendar": .string(calendar), "title": .string(title), "start": ms(start),
                                             "end": ms(start.addingTimeInterval(minutes * 60))]
            if let place { json["place"] = .string(place) }
            return decode(.object(json))
        }
    }

    private static var sampleEvents: [CalEvent] {
        events([("Lunch with Jordan", "home", -3000.0, 45.0, "Souvla, Hayes St"),
                ("Remy design review", "work", 540.0, 45.0, "https://zoom.us/j/5550100"),
                ("Call with Priya", "work", 10_800.0, 30.0, "FaceTime"),
                ("Dinner at Nopa", "home", 18_000.0, 90.0, nil)])
    }

    private static var worstEvents: [CalEvent] {
        events([("Weekly product, design and engineering sync with the Northwind Industries Holdings team", "work", 540.0, 30.0, "https://zoom.us/j/5550100"),
                ("Focus", "home", 600.0, 60.0, nil), ("1:1", "work", 1800.0, 15.0, "https://meet.google.com/abc-defg-hij"),
                ("Dinner at Nopa", "home", 18_000.0, 90.0, nil)])
    }

    private static func tasks(_ list: [(String, String, Double?, Bool, Bool)]) -> [TaskItem] {
        list.map { id, title, hours, allDay, done in
            TaskItem(id: id, title: title, due: hours.map { Date.now.addingTimeInterval($0 * 3600).timeIntervalSince1970 * 1000 },
                     dueAllDay: allDay, done: done)
        }
    }

    private static var sampleTasks: [TaskItem] {
        tasks([("t1", "Renew car registration", -24, true, false), ("t2", "Review onboarding copy", 2, false, false),
               ("t3", "Pick up dry cleaning", 3.6, false, false), ("t4", "Call Mom", 4.1, false, false),
               ("t5", "Water the plants", -4, false, true)])
    }

    private static var worstTasks: [TaskItem] {
        tasks([("t1", "Renew car registration before the DMV late fee on the 2019 Subaru Outback kicks in", -48, true, false),
               ("t0", "Tax", -24, true, false), ("t2", "Call Mom", 0.2, false, false), ("t3", "Pick up dry cleaning", 0.2, false, false),
               ("t5", "REM-212 Ship the Home tab", 6, false, false)])
    }

    private static func devices(_ list: [(String, String, Bool, Bool, Double)]) -> [Device] {
        list.compactMap { kind, name, online, this, minutes in
            decode(.object(["id": .string(kind + name), "kind": .string(kind), "name": .string(name), "online": .bool(online),
                            "this": .bool(this), "seen_at": ms(.now.addingTimeInterval(-minutes * 60))]))
        }
    }

    private static var sampleDevices: [Device] {
        devices([("mac", "MacBook Pro", true, false, 0), ("windows", "Windows PC", false, false, 4), ("ios", "iPhone", true, true, 0),
                 ("tv", "Living Room TV", true, false, 0)])
    }

    private static var worstDevices: [Device] {
        devices([("mac", "Aleksandra’s MacBook Pro (14-inch, 2023)", true, false, 0), ("windows", "DESKTOP-7Q2KJ9F", false, false, 4000),
                 ("ios", "iPhone", true, true, 0)])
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
            sample("figma:3", "figma", "mention", from: "Lena Park", title: "Can you check the empty state?", hoursAgo: 1.2,
                   extra: ["rank": .number(2), "snippet": .string("On the Devices frame, the copy under the TV runs long.")]),
            sample("googlecalendar:4", "googlecalendar", "invite", from: "Priya Shah", title: "Design sync moved to Thu 2 PM", hoursAgo: 5,
                   extra: ["chip": .string("Accept?"), "rank": .number(3)]),
            sample("slack:5", "slack", "mention", from: "Marco Diaz · #remy-launch", title: "Are we still shipping Friday?", hoursAgo: 0.5,
                   extra: ["rank": .number(4)]),
            sample("github:6", "github", "review", from: "maya-dev", title: "Review: Push to the iPhone #41", hoursAgo: 2.7,
                   extra: ["rank": .number(5)]),
            sample("vercel:7", "vercel", "other", from: "Vercel", title: "Preview failed on remy-web", hoursAgo: 1,
                   extra: ["rank": .number(6)]),
            sample("gmail:8", "gmail", "waiting", from: "Alex Chen", title: "Re: Friday design sync", hoursAgo: 3,
                   extra: ["chip": .string("3 h"), "rank": .number(7)]),
            sample("gmail:9", "gmail", "waiting", from: "Jordan Lee", title: "Lunch receipt", hoursAgo: 24,
                   extra: ["chip": .string("1 d"), "rank": .number(8)]),
            sample("gmail:10", "gmail", "promised", from: "OpenTable", title: "Table for two at Nopa, 7 PM", hoursAgo: 0.1,
                   extra: ["chip": .string("6 min"), "rank": .number(9)]),
        ]
        return items.compactMap { $0 }
    }

    private static func worstFeed() -> [FeedItem] {
        let lead = sample("gmail:w", "gmail", "reply", from: "Aleksandra Wiśniewska-Kowalczyk",
                          title: "Re: Re: Fwd: Q4 vendor onboarding — updated MSA, security questionnaire and W-9 (please sign by EOD)", hoursAgo: 0.1,
                          extra: ["chip": .string("11:59 PM"), "rank": .number(0),
                                  "draft": .string("Thanks Aleksandra. I’ll review the MSA and the security questionnaire tonight and send the signed W-9 first thing tomorrow, before 9 AM Pacific.")])
        let apps = ["slack", "github", "figma", "gmail", "linear", "notion"]
        let rest = (0..<127).map { index in
            sample("x:\(index)", apps[index % apps.count], "mention", from: "李小龍", title: "Ok", hoursAgo: 24, extra: ["rank": .number(Double(index + 1))])
        }
        return ([lead] + rest).compactMap { $0 }
    }

    private static func sampleConfirm() -> Confirm? {
        decode(.object(["id": .string("c1"), "prompt": .string("Send Alex Chen \u{201C}Friday works. 3 pm at the office?\u{201D}"),
                        "app": .string("gmail"), "kind": .string("send"), "expires_at": ms(.now.addingTimeInterval(246))]))
    }
}

#Preview("Home") { RootView().environment(Remy.previewing("home")) }
#Preview("Needs your yes") { RootView().environment(Remy.previewing("confirm")) }
#Preview("Talking") { RootView().environment(Remy.previewing("talk")) }
#Preview("Worst case") { RootView().environment(Remy.previewing("worst")) }
#Preview("Offline") { RootView().environment(Remy.previewing("empty")) }
#Preview("Devices") { RootView().environment(Remy.previewing("devices")) }
#Preview("Sign in") { RootView().environment(Remy.previewing("signin")) }
#endif
