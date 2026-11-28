import AppKit
import CoreLocation
import MapKit

struct CoarsePlace: Equatable {
    let city: String
    let region: String?
    let country: String
    let tz: String
    let lat: Double
    let lon: Double

    var json: [String: Any] {
        var place: [String: Any] = ["city": city, "country": country, "tz": tz, "lat": lat, "lon": lon]
        place["region"] = region
        return place
    }

    static func coordinate(_ latitude: Double, _ longitude: Double) -> CLLocationCoordinate2D {
        .init(latitude: (latitude * 100).rounded() / 100, longitude: (longitude * 100).rounded() / 100)
    }
}

@MainActor
final class MacPlace: NSObject, CLLocationManagerDelegate {
    static let shared = MacPlace()
    private static let local = #/(?i)\b(near (me|us|here|by)|nearby|(?:around|close to) (me|us|here)|where (am i|are we)|my (area|city|location|time[ -]?zone|local time)|local (time|time[ -]?zone)|(?:time|day|date) (?:is it )?here)\b|^what (?:time|day|date) is it[?.!\s]*$/#
    private static let weather = #/(?i)^(?:(?:what|how)(?:['’]?s)?|will|is|are|does|do|should|can|could|any|weather|forecast|temperature|chance)\b.*\b(weather|forecast|temperature|degrees|rain\w*|umbrella|snow\w*|sunny|sunrise|sunset|cloudy|windy?|hot|cold|warm|chilly|freezing|humid\w*|storm\w*|jacket|coat)\b|^(weather|forecast|temperature)[?!.]?$/#
    private static let elsewhere = #/(?i)\b(?:in|for|around|near|at|of|where|when) [\p{L}\d]/#
    private static let localWeatherPhrase = #/(?i)\b(?:for|in|around|at) (?:today|tonight|tomorrow|this (?:morning|afternoon|evening|week|weekend)|the next (?:few )?(?:hours|days)|the morning|the afternoon|the evening|here|my (?:area|city))\b/#
    private static let atTime = #/(?i)\bat (?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*[ap]m)?\b(?![\d:])|\bat (?:noon|midnight)\b/#
    private static let unmonitoredFixAge: Duration = .seconds(30 * 60)

    private lazy var manager: CLLocationManager = {
        let manager = CLLocationManager()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
        return manager
    }()
    private var active = false
    private var monitoring = false
    private var asked = false
    private var lastFix: ContinuousClock.Instant?
    private var resolvedAt: ContinuousClock.Instant?
    private var target: CLLocation?
    private var geocoder: MKReverseGeocodingRequest?
    private var systemZone: String?
    private var place: CoarsePlace? {
        didSet { if place != oldValue { onChange?(place) } }
    }
    var onChange: ((CoarsePlace?) -> Void)?
    var authorizationStatus: CLAuthorizationStatus { manager.authorizationStatus }

    static func usesLocation(_ text: String) -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.contains(local) { return true }
        if text.lowercased().hasPrefix("weather ") || text.lowercased().hasPrefix("forecast ") {
            let rest = text.split(separator: " ").dropFirst().joined(separator: " ")
            guard rest.contains(#/(?i)^(today|tomorrow|tonight|now|here|this|next|please|on|for|in|at)\b/#) else { return false }
        } else {
            guard text.contains(weather) else { return false }
        }
        return !text.replacing(localWeatherPhrase, with: "").replacing(atTime, with: "").contains(elsewhere)
    }

    var cached: CoarsePlace? {
        guard active, Self.allowed(authorizationStatus), !expired,
              systemZone == TimeZone.autoupdatingCurrent.identifier else { return nil }
        return place
    }

    private var expired: Bool {
        Self.fixExpired(resolvedAt, monitoring: monitoring, now: .now)
    }

    static func fixExpired(_ resolvedAt: ContinuousClock.Instant?, monitoring: Bool, now: ContinuousClock.Instant) -> Bool {
        !monitoring && (resolvedAt.map { $0.duration(to: now) >= unmonitoredFixAge } ?? false)
    }

    func requestPermission() {
        active = true
        if authorizationStatus == .notDetermined, !asked {
            asked = true
            NSApp.activate()
            manager.requestWhenInUseAuthorization()
        } else {
            refresh()
        }
    }

    func stop() {
        active = false
        clear()
    }

    private static func allowed(_ status: CLAuthorizationStatus) -> Bool {
        status == .authorizedAlways
    }

    private func clear() {
        if monitoring { manager.stopMonitoringSignificantLocationChanges() }
        if lastFix != nil { manager.stopUpdatingLocation() }
        monitoring = false
        geocoder?.cancel()
        geocoder = nil
        lastFix = nil
        resolvedAt = nil
        target = nil
        place = nil
    }

    private func refresh() {
        guard active, Self.allowed(authorizationStatus) else { return }
        let zone = TimeZone.autoupdatingCurrent.identifier
        if systemZone != zone || expired { clear() }
        systemZone = zone
        if !monitoring, CLLocationManager.significantLocationChangeMonitoringAvailable() {
            monitoring = true
            manager.startMonitoringSignificantLocationChanges()
        }
        if place == nil, geocoder == nil, lastFix.map({ $0.duration(to: .now) >= .seconds(30) }) ?? true {
            lastFix = .now
            manager.requestLocation()
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            if Self.allowed(self.authorizationStatus) { self.refresh() }
            else if self.authorizationStatus != .notDetermined { self.clear() }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last, location.horizontalAccuracy >= 0,
              abs(location.timestamp.timeIntervalSinceNow) < 120,
              CLLocationCoordinate2DIsValid(location.coordinate) else { return }
        let coordinate = CoarsePlace.coordinate(location.coordinate.latitude, location.coordinate.longitude)
        Task { @MainActor in await self.name(CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}

    private func name(_ coarse: CLLocation) async {
        guard active, Self.allowed(authorizationStatus),
              target.map({ coarse.distance(from: $0) >= 1000 }) ?? true,
              let request = MKReverseGeocodingRequest(location: coarse) else { return }
        target = coarse
        geocoder?.cancel()
        geocoder = request
        let item = try? await request.mapItems.first
        guard geocoder === request else { return }
        geocoder = nil
        guard let item, let address = item.addressRepresentations, let city = address.cityName,
              let country = address.region?.identifier else {
            target = nil
            place = nil
            return
        }
        let region = address.cityWithContext(.short)?
            .split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { $0 != city && $0 != address.regionName }
        resolvedAt = .now
        place = CoarsePlace(city: city, region: region, country: country,
                            tz: item.timeZone?.identifier ?? TimeZone.autoupdatingCurrent.identifier,
                            lat: coarse.coordinate.latitude, lon: coarse.coordinate.longitude)
    }
}
