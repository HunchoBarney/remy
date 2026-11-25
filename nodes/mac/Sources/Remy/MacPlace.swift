import CoreLocation
import MapKit

/// The Mac's own place, sent to the brain as `place.mac` for weather and the
/// time zone. It only reads Location when Remy already has it and never asks:
/// without a grant the brain keeps the place he set, or its IP guess.
@MainActor
final class MacPlace: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var send: (([String: Any]) -> Void)?

    func report(_ send: @escaping ([String: Any]) -> Void) {
        guard manager.authorizationStatus == .authorizedAlways else { return }
        self.send = send
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
        manager.requestLocation()
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        Task { @MainActor in await self.name(location) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}

    private func name(_ location: CLLocation) async {
        guard let send, let request = MKReverseGeocodingRequest(location: location),
              let item = try? await request.mapItems.first,
              let city = item.addressRepresentations?.cityName,
              let country = item.addressRepresentations?.regionName else { return }
        var place: [String: Any] = ["city": city, "country": country, "lat": location.coordinate.latitude, "lon": location.coordinate.longitude]
        place["tz"] = item.timeZone?.identifier ?? TimeZone.current.identifier
        send(["type": "place.mac", "place": place])
        self.send = nil
    }
}
