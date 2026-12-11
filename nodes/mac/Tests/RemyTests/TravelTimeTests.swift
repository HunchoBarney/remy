import CoreLocation
import Foundation
import Testing
@testable import Remy

@MainActor
struct TravelTimeTests {
    private let start = Date(timeIntervalSince1970: 1_765_471_500) // 08:45 PT on Dec 11, 2025
    private let here = CLLocation(latitude: 37.77, longitude: -122.42)

    @Test(arguments: ["Dentist, 450 Sutter St", "Souvla, Hayes St", "Mission Cliffs", "Meeting room 4B, 1 Market St"])
    func placesSomeoneDrivesTo(_ place: String) {
        #expect(TravelTime.physical(place))
    }

    @Test(arguments: ["https://zoom.us/j/4410", "Zoom", "Google Meet", "Microsoft Teams Meeting", "FaceTime", "Phone call", "Online", "TBD", "www.example.com", "  "])
    func callsAndLinksAreNotDriven(_ place: String) {
        #expect(!TravelTime.physical(place))
    }

    @Test func leaveByIsTheDriveBackFromTheStartDownToFiveMinutes() {
        let leave = TravelTime.leaveBy(start: start, seconds: 22 * 60)
        #expect(start.timeIntervalSince(leave) == 25 * 60)
        #expect(Int(leave.timeIntervalSince1970) % 300 == 0)
        #expect(TravelTime.leaveBy(start: start, seconds: 15 * 60) == start.addingTimeInterval(-15 * 60))
    }

    @Test func drivesFromTheCoarseFixAndRoundsMinutesUp() async {
        var asked: [(CLLocation, String, Date)] = []
        let travel = TravelTime(locate: { here }, route: { origin, place, arrival in
            asked.append((origin, place, arrival))
            return 21 * 60 + 10
        })
        let outcome = await travel.estimate(place: " Dentist, 450 Sutter St ", start: start, now: start.addingTimeInterval(-3600))
        #expect(outcome == .drive(minutes: 22, leaveBy: start.addingTimeInterval(-25 * 60)))
        #expect(asked.count == 1)
        #expect(asked.first?.1 == "Dentist, 450 Sutter St")
        #expect(asked.first?.2 == start)
    }

    @Test func withoutLocationItNeverRoutes() async {
        var routed = false
        let travel = TravelTime(locate: { nil }, route: { _, _, _ in routed = true; return 600 })
        #expect(await travel.estimate(place: "Mission Cliffs", start: start) == .noLocation)
        #expect(await travel.estimate(place: "https://zoom.us/j/1", start: start) == .notFound)
        #expect(!routed)
    }

    @Test func keepsAnAnswerTenMinutesThenAsksAgain() async {
        var routes = 0
        let travel = TravelTime(locate: { here }, route: { _, _, _ in routes += 1; return routes == 1 ? nil : 600 })
        let now = start.addingTimeInterval(-7200)
        #expect(await travel.estimate(place: "Nowhere Known", start: start, now: now) == .notFound)
        #expect(await travel.estimate(place: "Nowhere Known", start: start, now: now.addingTimeInterval(9 * 60)) == .notFound)
        #expect(routes == 1)
        #expect(await travel.estimate(place: "Nowhere Known", start: start, now: now.addingTimeInterval(11 * 60)) == .drive(minutes: 10, leaveBy: start.addingTimeInterval(-600)))
        #expect(routes == 2)
    }

    @Test func aFailedRouteIsNotKept() async {
        struct Down: Error {}
        var routes = 0
        let travel = TravelTime(locate: { here }, route: { _, _, _ in routes += 1; if routes == 1 { throw Down() }; return 300 })
        #expect(await travel.estimate(place: "Mission Cliffs", start: start, now: start.addingTimeInterval(-3600)) == .failed)
        #expect(await travel.estimate(place: "Mission Cliffs", start: start, now: start.addingTimeInterval(-3600)) == .drive(minutes: 5, leaveBy: start.addingTimeInterval(-300)))
    }

    @Test func homeGetsTheLeaveByOrWhyNot() {
        let drive = TravelTime.frame(.drive(minutes: 22, leaveBy: start.addingTimeInterval(-25 * 60)), id: "t1", event: "dentist")
        #expect(drive["type"] as? String == "travel")
        #expect(drive["id"] as? String == "t1")
        #expect(drive["event"] as? String == "dentist")
        #expect(drive["minutes"] as? Int == 22)
        #expect(drive["leave_by"] as? Int == Int(start.addingTimeInterval(-25 * 60).timeIntervalSince1970 * 1000))
        #expect(drive["unavailable"] == nil)
        #expect(TravelTime.frame(.noLocation, id: "t2", event: "e")["unavailable"] as? String == "location")
        #expect(TravelTime.frame(.notFound, id: "t3", event: "e")["unavailable"] as? String == "place")
        #expect(TravelTime.frame(.failed, id: "t4", event: "e")["minutes"] == nil)
    }
}
