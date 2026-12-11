import AppKit
import Foundation
import Testing
@testable import Remy

@MainActor
struct GazeTests {
    /// A synthetic face whose pupils sit at (px, py) eye widths from each eye's centre.
    private func face(px: Double = 0, py: Double = 0, openness: Double = 0.4, yaw: Double = 0, time: TimeInterval = 0) -> FaceSample {
        func eye(_ cx: Double) -> ([CGPoint], CGPoint) {
            let w = 30.0, h = w * openness
            let contour = [CGPoint(x: cx - w / 2, y: 200), CGPoint(x: cx - w / 4, y: 200 - h / 2), CGPoint(x: cx + w / 4, y: 200 - h / 2),
                           CGPoint(x: cx + w / 2, y: 200), CGPoint(x: cx + w / 4, y: 200 + h / 2), CGPoint(x: cx - w / 4, y: 200 + h / 2)]
            return (contour, CGPoint(x: cx + px * w, y: 200 + py * w))
        }
        let (l, lp) = eye(290), (r, rp) = eye(350)
        return FaceSample(leftEye: l, rightEye: r, leftPupil: lp, rightPupil: rp, yaw: yaw, pitch: 0,
                          face: CGRect(x: 250, y: 150, width: 140, height: 160), imageSize: CGSize(width: 640, height: 480), time: time)
    }

    /// Five dots' worth of frames from a face whose pupils follow the target, with a little noise.
    private func calibrationSamples(noise: Double = 0.004) -> [GazeCalibration.Sample] {
        var rng = SystemRandomNumberGenerator()
        return Eyes.targets.flatMap { target in
            (0..<12).compactMap { _ in
                let jitter = { Double.random(in: -noise...noise, using: &rng) }
                return GazeFeatures.of(face(px: (target.x - 0.5) * 0.25 + jitter(), py: (target.y - 0.5) * 0.12 + jitter()))
                    .map { GazeCalibration.Sample(target: target, features: $0) }
            }
        }
    }

    @Test func pupilsBetweenTheCornersBecomeFeatures() throws {
        let features = try #require(GazeFeatures.of(face(px: 0.1, py: -0.05)))
        #expect(abs(features[0] - 0.1) < 1e-9)
        #expect(abs(features[1] + 0.05) < 1e-9)
        #expect(abs(features[2] - 0.4) < 1e-9)
    }

    @Test func aBlinkOrATurnedHeadIsNotRead() {
        #expect(GazeFeatures.of(face(openness: 0.05)) == nil)
        #expect(GazeFeatures.of(face(yaw: 0.6)) == nil)
    }

    @Test func fiveDotsFitAMapThatLandsOnEachTarget() throws {
        let calibration = try #require(GazeCalibration.fit(calibrationSamples(), display: 1))
        for target in Eyes.targets {
            let point = calibration.point(try #require(GazeFeatures.of(face(px: (target.x - 0.5) * 0.25, py: (target.y - 0.5) * 0.12))))
            #expect(abs(point.x - target.x) < 0.05 && abs(point.y - target.y) < 0.05, "\(target) → \(point)")
        }
        #expect(calibration.sigmaX >= 0.04 && calibration.sigmaX < 0.12)
        #expect(calibration.fits(try #require(GazeFeatures.of(face()))))
    }

    @Test func tooFewDotsDontCalibrate() {
        let three = calibrationSamples().filter { Eyes.targets.prefix(3).contains($0.target) }
        #expect(GazeCalibration.fit(three, display: 1) == nil)
    }

    @Test func theOneEuroFilterHoldsStillAndFollowsAJump() {
        var filter = OneEuroFilter()
        var out = CGPoint.zero
        for i in 0..<10 { out = filter(CGPoint(x: 0.5, y: 0.5), at: Double(i) / 10) }
        #expect(out == CGPoint(x: 0.5, y: 0.5))
        for i in 10..<20 { out = filter(CGPoint(x: 0.9, y: 0.5), at: Double(i) / 10) }
        #expect(abs(out.x - 0.9) < 0.02)
    }

    private let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
    private let mail = GazeWindow(id: 1, app: "Mail", title: "Inbox", frame: CGRect(x: 0, y: 25, width: 720, height: 875))
    private let slack = GazeWindow(id: 2, app: "Slack", title: "Sarah Chen", frame: CGRect(x: 720, y: 25, width: 720, height: 875))

    @Test func aSteadyLookOnOneSideNamesItsWindowAndQuarter() throws {
        let points = (0..<20).map { CGPoint(x: 1080 + Double($0 % 3), y: 230) }
        let found = try #require(GazeResolver.resolve(points, sigma: CGSize(width: 100, height: 90), screen: screen, windows: [mail, slack]))
        #expect(found.app == "Slack" && found.window == "Sarah Chen")
        #expect(found.region == "top right")
        #expect(found.confidence > 0.9)
        #expect(found.json["window"] as? String == "Sarah Chen" && found.json["x"] == nil)
    }

    @Test func aLookOnTheBoundaryIsUnsure() {
        let points = (0..<20).map { _ in CGPoint(x: 720, y: 450) }
        #expect(GazeResolver.resolve(points, sigma: CGSize(width: 120, height: 110), screen: screen, windows: [mail, slack]) == nil)
    }

    @Test func aWideErrorStillGivesTheHalfWithoutAWindowItCantTell() throws {
        let small = GazeWindow(id: 3, app: "Notes", title: "", frame: CGRect(x: 1000, y: 300, width: 200, height: 150))
        let points = (0..<10).map { _ in CGPoint(x: 1150, y: 450) }
        let found = try #require(GazeResolver.resolve(points, sigma: CGSize(width: 150, height: 160), screen: screen, windows: [small, slack]))
        #expect(found.region == "right half")
        #expect(found.app == "Slack")
    }

    @Test func theFrontWindowWinsWhereWindowsOverlap() throws {
        let front = GazeWindow(id: 4, app: "Safari", title: "", frame: CGRect(x: 760, y: 100, width: 600, height: 700))
        let found = try #require(GazeResolver.resolve([CGPoint(x: 1060, y: 450)], sigma: CGSize(width: 60, height: 60), screen: screen, windows: [front, slack]))
        #expect(found.app == "Safari" && found.window == "Safari")
    }

    @Test func eyesAreOffByDefaultAndOffSendsNothing() throws {
        let defaults = try #require(UserDefaults(suiteName: "gaze-tests-\(UUID().uuidString)"))
        let eyes = Eyes(defaults: defaults, file: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        #expect(!eyes.enabled)
        #expect(eyes.lookingAt() == nil)
        defaults.set(true, forKey: Eyes.enabledKey)
        #expect(eyes.lookingAt() == nil && eyes.settings == nil)
        eyes.allowed = true
        #expect(eyes.lookingAt() as? String == "unsure")
        #expect(eyes.settings?["on"] as? Bool == true)
    }

    @Test func aCalibrationIsSavedAsNumbersAndReadBack() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "gaze-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let defaults = try #require(UserDefaults(suiteName: "gaze-tests-\(UUID().uuidString)"))
        let fitted = try #require(GazeCalibration.fit(calibrationSamples(), display: 7, now: Date(timeIntervalSince1970: 1_800_000_000)))
        Eyes(defaults: defaults, file: file).save(fitted)
        #expect(Eyes(defaults: defaults, file: file).calibration == fitted)
        let json = try #require(String(data: Data(contentsOf: file), encoding: .utf8))
        #expect(json.contains("\"wx\"") && !json.contains("image"))
    }

    @Test func aCalibrationForADisplayThatsGoneMapsNowhere() throws {
        let defaults = try #require(UserDefaults(suiteName: "gaze-tests-\(UUID().uuidString)"))
        let eyes = Eyes(defaults: defaults, file: FileManager.default.temporaryDirectory.appending(path: "gaze-\(UUID().uuidString).json"))
        eyes.save(try #require(GazeCalibration.fit(calibrationSamples(), display: 0x7FFF_FFF0)))
        #expect(eyes.screen == nil)
        #expect(eyes.recent() == nil)
    }

    /// Recorded frames through the real Vision request: the pupil feature moves with the iris.
    @Test nonisolated func visionReadsThePupilsInWebcamFrames() throws {
        func features(_ name: String) throws -> [Double] {
            let url = try #require(Bundle.module.url(forResource: "Fixtures/gaze-\(name)", withExtension: "jpg"))
            let image = try #require(NSImage(contentsOf: url)?.cgImage(forProposedRect: nil, context: nil, hints: nil))
            return try #require(GazeCamera.face(in: image).flatMap(GazeFeatures.of))
        }
        let left = try features("left"), centre = try features("centre"), right = try features("right")
        #expect(left[0] < centre[0] && centre[0] < right[0], "\(left[0]) \(centre[0]) \(right[0])")
        #expect(right[0] - left[0] > 0.05)
    }
}
