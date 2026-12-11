import CoreLocation
import Foundation
import MapKit

/// How long the drive to an event's place takes from where this Mac is, for
/// Home's "Leave by". It runs only when Location is already allowed, never
/// asks, and starts from MacPlace's coarse fix (rounded to about 1 km), the
/// same one MacPlace already sends to Apple to name the city.
@MainActor
final class TravelTime {
    enum Outcome: Equatable {
        case drive(minutes: Int, leaveBy: Date)
        /// Location is off, not allowed, or has no fix yet.
        case noLocation
        /// Apple Maps couldn't find the place, or found it too far away to drive.
        case notFound
        case failed
    }

    typealias Locate = @MainActor () async -> CLLocation?
    typealias Route = @MainActor (_ origin: CLLocation, _ place: String, _ arrival: Date) async throws -> TimeInterval?

    static let keep: TimeInterval = 10 * 60
    private static let online = #/(?i)^(zoom|google meet|meet|microsoft teams|teams|webex|facetime|skype|slack huddle|phone( call)?|call|online|virtual|remote|tbd|tba|n/?a)\b/#

    private let locate: Locate
    private let route: Route
    private var kept: [String: (at: Date, outcome: Outcome)] = [:]

    init(locate: @escaping Locate = TravelTime.macPlace, route: @escaping Route = TravelTime.appleMaps) {
        self.locate = locate
        self.route = route
    }

    /// A place someone drives to: not a link, a dial-in or a video call.
    static func physical(_ place: String) -> Bool {
        let place = place.trimmingCharacters(in: .whitespacesAndNewlines)
        guard place.count >= 3, place.count <= 300, !place.contains("://"), !place.lowercased().hasPrefix("www.") else { return false }
        return !place.contains(online)
    }

    /// The time to leave: the drive back from the start, down to the five minutes before.
    static func leaveBy(start: Date, seconds: TimeInterval) -> Date {
        let leave = start.timeIntervalSince1970 - seconds
        return Date(timeIntervalSince1970: (leave / 300).rounded(.down) * 300)
    }

    func estimate(place: String, start: Date, now: Date = .now) async -> Outcome {
        let place = place.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.physical(place) else { return .notFound }
        let key = "\(place.lowercased())|\(Int(start.timeIntervalSince1970))"
        kept = kept.filter { now.timeIntervalSince($0.value.at) < Self.keep }
        if let hit = kept[key] { return hit.outcome }
        guard let origin = await locate() else { return .noLocation }
        let outcome: Outcome
        do {
            if let seconds = try await route(origin, place, start), seconds.isFinite, seconds > 0 {
                outcome = .drive(minutes: Int((seconds / 60).rounded(.up)), leaveBy: Self.leaveBy(start: start, seconds: seconds))
            } else {
                outcome = .notFound
            }
        } catch {
            return .failed
        }
        kept[key] = (now, outcome)
        return outcome
    }

    /// MacPlace's coarse fix, only when Location is already allowed: waking it never prompts.
    static func macPlace() async -> CLLocation? {
        let place = MacPlace.shared
        guard place.authorizationStatus == .authorizedAlways else { return nil }
        if place.cached == nil { place.requestPermission() }
        for _ in 0..<20 {
            if let fix = place.cached { return CLLocation(latitude: fix.lat, longitude: fix.lon) }
            try? await Task.sleep(for: .milliseconds(500))
        }
        return nil
    }

    /// Apple Maps: the place searched near the Mac, then a driving ETA to arrive by the start.
    static func appleMaps(origin: CLLocation, place: String, arrival: Date) async throws -> TimeInterval? {
        let search = MKLocalSearch.Request()
        search.naturalLanguageQuery = place
        search.region = MKCoordinateRegion(center: origin.coordinate, latitudinalMeters: 100_000, longitudinalMeters: 100_000)
        guard let destination = try await MKLocalSearch(request: search).start().mapItems.first,
              destination.location.distance(from: origin) < 300_000 else { return nil }
        let request = MKDirections.Request()
        request.source = MKMapItem(location: origin, address: nil)
        request.destination = destination
        request.transportType = .automobile
        if arrival > .now { request.arrivalDate = arrival }
        return try await MKDirections(request: request).calculateETA().expectedTravelTime
    }

    /// Home's answer: the leave-by and minutes, or why there isn't one.
    static func frame(_ outcome: Outcome, id: String, event: String) -> [String: Any] {
        var frame: [String: Any] = ["type": "travel", "id": id, "event": event]
        switch outcome {
        case let .drive(minutes, leaveBy):
            frame["minutes"] = minutes
            frame["leave_by"] = Int(leaveBy.timeIntervalSince1970 * 1000)
            frame["mode"] = "drive"
        case .noLocation: frame["unavailable"] = "location"
        case .notFound: frame["unavailable"] = "place"
        case .failed: frame["unavailable"] = "failed"
        }
        return frame
    }
}
