import AppKit
import AVFoundation
import os

/// Eye tracking: off until he turns it on in Settings. When on, the camera
/// runs only while Remy is listening or working (and while calibrating), and
/// a voice request carries where he was looking as a coarse fact: a window
/// and a part of the screen, or "unsure". Frames never leave GazeCamera.
@MainActor
final class Eyes {
    static let enabledKey = "eyes.enabled"
    /// The seconds of gaze a request looks back over.
    static let lookback: TimeInterval = 3
    /// Display fractions the calibration dots sit at: centre, then the corners.
    static let targets = [CGPoint(x: 0.5, y: 0.5), CGPoint(x: 0.1, y: 0.1), CGPoint(x: 0.9, y: 0.1), CGPoint(x: 0.9, y: 0.9), CGPoint(x: 0.1, y: 0.9)]
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "eyes")

    private let defaults: UserDefaults
    private let file: URL
    private let camera = GazeCamera()
    private(set) var calibration: GazeCalibration?
    private var filter = OneEuroFilter()
    /// Recent smoothed gaze, in display fractions.
    private(set) var trail: [(time: TimeInterval, point: CGPoint)] = []
    private var holds: Set<String> = []
    private var running = false
    private var offTimer: Task<Void, Never>?
    private var calibrator: CalibrationWindow?
    /// The time from turning the camera on to the first readable face, in ms.
    private(set) var firstFaceMs: Int?
    private var startedAt: TimeInterval?
    /// Every frame's face and features, for calibration and the accuracy check.
    var tap: ((FaceSample?, [Double]?) -> Void)?
    /// Settings changed (on, off, calibrated, camera answer).
    var onChange: (() -> Void)?

    init(defaults: UserDefaults = .standard,
         file: URL = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Application Support/Remy/gaze-calibration.json")) {
        self.defaults = defaults
        self.file = file
        if let data = try? Data(contentsOf: file) {
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            calibration = try? decoder.decode(GazeCalibration.self, from: data)
        }
    }

    var enabled: Bool { defaults.bool(forKey: Self.enabledKey) }

    var settings: [String: Any] { ["on": enabled, "calibrated": calibration != nil, "camera": GazeCamera.status] }

    /// The one toggle. Turning it on is what may ask for the camera, and the
    /// first time it then calibrates.
    func setEnabled(_ on: Bool) {
        defaults.set(on, forKey: Self.enabledKey)
        guard on else {
            calibrator?.cancelOperation(nil)
            calibrator = nil
            holds.removeAll()
            stopCamera()
            onChange?()
            return
        }
        Task {
            if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { _ = await AVCaptureDevice.requestAccess(for: .video) }
            onChange?()
            if GazeCamera.authorized, calibration == nil { calibrate() }
        }
    }

    /// The camera follows Remy: on while listening, thinking or acting, off three seconds after.
    func follow(_ state: RemyState) {
        switch state {
        case .listening, .thinking, .acting: hold("remy")
        default: release("remy", after: 3)
        }
    }

    /// Pause Remy: the camera stops now.
    func pause() {
        holds.remove("remy")
        if holds.isEmpty { stopCamera() }
    }

    func hold(_ reason: String) {
        guard enabled else { return }
        offTimer?.cancel()
        holds.insert(reason)
        startCamera()
    }

    func release(_ reason: String, after delay: TimeInterval = 0) {
        holds.remove(reason)
        offTimer?.cancel()
        guard holds.isEmpty, running else { return }
        offTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled, self.holds.isEmpty else { return }
            self.stopCamera()
        }
    }

    private func startCamera() {
        guard !running, GazeCamera.authorized else { return }
        running = true
        startedAt = ProcessInfo.processInfo.systemUptime
        firstFaceMs = nil
        filter.reset()
        trail = []
        Self.log.notice("camera_on")
        camera.start { [weak self] sample in
            Task { @MainActor in self?.receive(sample) }
        }
    }

    private func stopCamera() {
        guard running else { return }
        running = false
        camera.stop()
        trail = []
        Self.log.notice("camera_off")
    }

    func receive(_ sample: FaceSample?) {
        guard running else { return }
        let features = sample.flatMap(GazeFeatures.of)
        if firstFaceMs == nil, features != nil, let startedAt { firstFaceMs = Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1000) }
        tap?(sample, features)
        guard let sample, let features, let calibration, calibration.fits(features) else { return }
        let point = filter(calibration.point(features), at: sample.time)
        trail = trail.filter { sample.time - $0.time <= 2 * Self.lookback } + [(sample.time, point)]
    }

    /// The display the calibration belongs to, in global top-left points, or nil once it's gone.
    var screen: CGRect? {
        guard let calibration else { return nil }
        let bounds = CGDisplayBounds(calibration.display)
        return bounds.isEmpty ? nil : bounds
    }

    /// The last few seconds of gaze in global points, and its error ellipse.
    func recent(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> (points: [CGPoint], sigma: CGSize)? {
        guard let calibration, let screen else { return nil }
        let points = trail.filter { now - $0.time <= Self.lookback }
            .map { CGPoint(x: screen.minX + $0.point.x * screen.width, y: screen.minY + $0.point.y * screen.height) }
        return points.isEmpty ? nil : (points, CGSize(width: calibration.sigmaX * screen.width, height: calibration.sigmaY * screen.height))
    }

    /// What a voice request carries: the coarse fact, "unsure", or nothing when eyes are off.
    func lookingAt() -> Any? {
        guard enabled else { return nil }
        guard let recent = recent(), let screen,
              let found = GazeResolver.resolve(recent.points, sigma: recent.sigma, screen: screen, windows: Self.windows()) else { return "unsure" }
        return found.json
    }

    /// On-screen app windows, front to back, other than Remy's own.
    static func windows() -> [GazeWindow] {
        let own = ProcessInfo.processInfo.processIdentifier
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        return list.compactMap { info in
            guard (info[kCGWindowLayer] as? Int) == 0, (info[kCGWindowOwnerPID] as? Int32) != own, (info[kCGWindowAlpha] as? Double ?? 1) > 0,
                  let id = info[kCGWindowNumber] as? Int, let bounds = info[kCGWindowBounds] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 40, frame.height > 40 else { return nil }
            return GazeWindow(id: id, app: info[kCGWindowOwnerName] as? String ?? "", title: info[kCGWindowName] as? String ?? "", frame: frame)
        }
    }

    // MARK: calibration

    /// Five dots, about ten seconds. Esc leaves the old calibration in place.
    func calibrate(on screen: NSScreen? = NSScreen.main, done: ((Bool) -> Void)? = nil) {
        guard enabled, GazeCamera.authorized, calibrator == nil, let screen,
              let display = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID else { return }
        let model = CalibrationModel(reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        let window = CalibrationWindow(screen: screen, model: model)
        calibrator = window
        hold("calibration")
        var run: Task<Void, Never>?
        var finished = false
        let finish = { [weak self] (ok: Bool) in
            guard !finished else { return }
            finished = true
            run?.cancel()
            window.close()
            guard let self else { return }
            self.calibrator = nil
            self.tap = nil
            self.release("calibration")
            self.onChange?()
            done?(ok)
        }
        model.onClose = { finish(false) }
        model.onRetry = { [weak self] in
            run?.cancel()
            run = Task { await self?.collect(model, display: display, finish: finish) }
        }
        window.show()
        run = Task { await collect(model, display: display, finish: finish) }
    }

    private func collect(_ model: CalibrationModel, display: CGDirectDisplayID, finish: @escaping (Bool) -> Void) async {
        var samples: [GazeCalibration.Sample] = []
        var target: CGPoint?
        tap = { _, features in
            if let target, let features { samples.append(.init(target: target, features: features)) }
        }
        for index in Self.targets.indices {
            target = nil
            model.show(index)
            try? await Task.sleep(for: .seconds(0.5))
            target = Self.targets[index]
            model.hold(for: 1.3)
            try? await Task.sleep(for: .seconds(1.3))
            if Task.isCancelled { return }
        }
        target = nil
        guard let fitted = GazeCalibration.fit(samples, display: display) else {
            Self.log.notice("calibration_failed samples=\(samples.count, privacy: .public)")
            model.phase = .failed
            return
        }
        save(fitted)
        Self.log.notice("calibrated sigma=\(fitted.sigmaX, privacy: .public),\(fitted.sigmaY, privacy: .public)")
        model.phase = .done
        try? await Task.sleep(for: .seconds(0.7))
        finish(true)
    }

    func save(_ fitted: GazeCalibration) {
        calibration = fitted
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? encoder.encode(fitted).write(to: file, options: .atomic)
    }
}
