import AppKit
#if DEBUG
import AVFoundation
#endif
import os

/// Eye tracking: off until he turns it on in Settings. When on, the camera
/// runs only while Remy is listening or working (and while calibrating), and
/// a voice request carries where he was looking as a coarse fact: a window
/// and a part of the screen, or "unsure". Frames never leave GazeCamera.
@MainActor
final class Eyes {
    static let enabledKey = "eyes.enabled"
    /// The seconds of gaze a request looks back over.
    nonisolated static let lookback: TimeInterval = 3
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
    /// Reads a window's pressable targets (pid, window id). RemyApp gives it
    /// cua-driver's window read; without it, gaze stays at the window level.
    var read: ((Int32, Int) async -> [GazeTarget])?
    /// The seconds of gaze a "click this" snaps over.
    static let snapLookback: TimeInterval = 1.5
    private let overlay = GazeOverlay()
    private var watcher: Task<Void, Never>?
    /// The last read of the window under his gaze.
    private var targets: (window: Int, at: TimeInterval, targets: [GazeTarget])?
    /// The target the ring is on, and one his gaze has just moved to.
    private var shown: GazeTarget?
    private var pending: (target: GazeTarget?, since: TimeInterval)?
    /// Numbered badges waiting for his pick.
    private var choice: (targets: [GazeTarget], current: Int?, json: [String: Any], at: TimeInterval)?
    /// Answers already given, by request id, since a request can arrive twice.
    private var answered: [String: GazeReply] = [:]
    #if DEBUG
    private var cameraObservers: [NSObjectProtocol] = []

    isolated deinit {
        for observer in cameraObservers { NotificationCenter.default.removeObserver(observer) }
    }
    #endif

    init(defaults: UserDefaults = .standard,
         file: URL = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Application Support/Remy/gaze-calibration.json")) {
        self.defaults = defaults
        self.file = file
        #if DEBUG
        for name in [AVCaptureDevice.wasConnectedNotification, AVCaptureDevice.wasDisconnectedNotification] {
            let observer = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.cameraChanged() }
            }
            cameraObservers.append(observer)
        }
        #endif
        if let data = try? Data(contentsOf: file) {
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            calibration = try? decoder.decode(GazeCalibration.self, from: data)
        }
    }

    /// Eye tracking is shelved (owner, 2026-11-28: "let's scrap eye tracking
    /// for now"). While this is false no Mac gets it, whatever the brain
    /// sends: no Labs row, no camera ask, no calibration and no looking_at.
    /// Set it to true to bring it back.
    static let shipped = false

    /// Whether this Mac gets eye tracking at all (the brain's "eyes" feature):
    /// the owner always, testers when the owner test has passed. Without it
    /// Settings has no Eyes row and nothing runs.
    var allowed = false {
        didSet {
            guard allowed != oldValue else { return }
            if !allowed { pause() }
            onChange?()
        }
    }
    /// Snapping to buttons (the brain's "eyes.buttons" feature). Without it,
    /// gaze stays at the window and half level.
    var buttons = false {
        didSet { if !buttons { stopWatching(); clearChoice() } }
    }

    var enabled: Bool { allowed && defaults.bool(forKey: Self.enabledKey) }

    /// Nil when this Mac doesn't get eye tracking.
    var settings: [String: Any]? {
        allowed ? ["on": defaults.bool(forKey: Self.enabledKey), "calibrated": calibration != nil, "camera": GazeCamera.status] : nil
    }

    /// What the feedback report carries about eyes: settings and counts, never frames, points or screen text.
    var diagnostics: [String: Any] {
        ["allowed": allowed, "buttons": buttons, "on": enabled, "calibrated": calibration != nil, "camera": GazeCamera.status,
         "sigma": calibration.map { [($0.sigmaX * 1000).rounded() / 1000, ($0.sigmaY * 1000).rounded() / 1000] } ?? [], "counts": counts]
    }
    /// Camera sessions, frames, readable faces, calibrations and what requests carried, since launch.
    private(set) var counts: [String: Int] = [:]
    /// The last time Remy wanted the camera, there was none to read (no camera, or the lid closed).
    private var noCamera = false

    /// The one toggle. Turning it on is what may ask for the camera, and the
    /// first time it then calibrates.
    func setEnabled(_ on: Bool) {
        guard allowed else { return }
        defaults.set(on, forKey: Self.enabledKey)
        guard on else {
            pause()
            onChange?()
            return
        }
        Task {
            #if DEBUG
            if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { _ = await AVCaptureDevice.requestAccess(for: .video) }
            #endif
            onChange?()
            if GazeCamera.authorized, calibration == nil { calibrate() }
        }
    }

    /// A camera came or went (plugged in, unplugged, the lid opened or
    /// closed): Settings and the menu show what's there now.
    func cameraChanged() {
        if GazeCamera.hasDevice { noCamera = false }
        if allowed { onChange?() }
    }

    /// The camera follows Remy: on while listening, thinking or acting, off three seconds after.
    func follow(_ state: RemyState) {
        switch state {
        case .listening:
            hold("remy")
            watch()
        case .thinking, .acting:
            hold("remy")
            stopWatching()
        default:
            release("remy", after: 3)
            stopWatching()
        }
    }

    /// Pause Remy: calibration ends and the camera stops now.
    func pause() {
        stopWatching()
        clearChoice()
        calibrator?.cancelOperation(nil)
        calibrator = nil
        holds.removeAll()
        stopCamera()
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
        noCamera = !GazeCamera.hasDevice
        guard !noCamera else { return }
        running = true
        counts["camera_sessions", default: 0] += 1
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
        counts["frames", default: 0] += 1
        if features != nil { counts["face_frames", default: 0] += 1 }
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
    func recent(over lookback: TimeInterval = Eyes.lookback, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> (points: [CGPoint], sigma: CGSize)? {
        guard let calibration, let screen else { return nil }
        let points = trail.filter { now - $0.time <= lookback }
            .map { CGPoint(x: screen.minX + $0.point.x * screen.width, y: screen.minY + $0.point.y * screen.height) }
        return points.isEmpty ? nil : (points, CGSize(width: calibration.sigmaX * screen.width, height: calibration.sigmaY * screen.height))
    }

    /// What a voice request carries: the coarse fact, "unsure", or nothing
    /// when eyes are off. When he points with a word ("click this") or names
    /// a target near his gaze, it also carries the target his gaze snapped
    /// to, or puts numbered badges on the few it fell between.
    func lookingAt(_ text: String = "") -> Any? {
        guard enabled, !noCamera else { return nil }
        clearChoice()
        counts["requests", default: 0] += 1
        let windows = Self.windows()
        guard let recent = recent(), let screen,
              let found = GazeResolver.resolve(recent.points, sigma: recent.sigma, screen: screen, windows: windows) else {
            counts["unsure", default: 0] += 1
            return "unsure"
        }
        counts[found.windowID == nil ? "regions" : "windows", default: 0] += 1
        var json = found.json
        guard buttons, let near = self.recent(over: Self.snapLookback), let cached = targets, cached.window == found.windowID,
              let window = windows.first(where: { $0.id == cached.window }) else { return json }
        let (snap, named) = GazeSnapper.snap(cached.targets, points: near.points, sigma: near.sigma, said: text)
        guard named || GazeSnapper.points(text) else { return json }
        json["pid"] = Int(window.pid)
        json["window_id"] = window.id
        switch snap {
        case .one(let target, let confidence):
            counts["targets", default: 0] += 1
            json["target"] = target.json().merging(["confidence": confidence]) { $1 }
        case .several(let several):
            counts["badges", default: 0] += 1
            json["candidates"] = several.enumerated().map { $1.json($0 + 1) }
            let at = ProcessInfo.processInfo.systemUptime
            choice = (several, nil, json, at)
            showMarks()
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(30))
                if self?.choice?.at == at { self?.clearChoice() }
            }
        case .none:
            break
        }
        return json
    }

    /// His answer while the numbered badges are up: "next" steps the ring on
    /// (answered here, never sent to the brain); a number, or "this one"
    /// after stepping, picks that target for the request he made.
    func reply(id: String, text: String) -> GazeReply? {
        if let done = answered[id] { return done }
        guard var choice else { return nil }
        let answer = GazeSnapper.answer(text) ?? choice.current.flatMap { GazeSnapper.pointsAlone(text) ? .number($0 + 1) : nil }
        if answered.count > 20 { answered.removeAll() }
        switch answer {
        case .next?:
            let current = ((choice.current ?? -1) + 1) % choice.targets.count
            choice.current = current
            self.choice = choice
            counts["nexts", default: 0] += 1
            showMarks()
            let label = choice.targets[current].label.prefix(40)
            let reply = GazeReply.next(label.isEmpty ? "Number \(current + 1)." : "Number \(current + 1): \(label).")
            answered[id] = reply
            return reply
        case .number(let n)? where choice.targets.indices.contains(n - 1):
            var json = choice.json
            json.removeValue(forKey: "candidates")
            json["target"] = choice.targets[n - 1].json(n)
            json["picked"] = n
            counts["picks", default: 0] += 1
            clearChoice()
            answered[id] = .pick(json)
            return .pick(json)
        default:
            return nil
        }
    }

    // MARK: snapping while he speaks

    private func watch() {
        guard watcher == nil, enabled, buttons, calibration != nil, read != nil else { return }
        watcher = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, !Task.isCancelled else { return }
                await self.tick()
            }
        }
    }

    private func stopWatching() {
        watcher?.cancel()
        watcher = nil
        shown = nil
        pending = nil
        showMarks()
    }

    /// Reads the window under his gaze when it changes (or every 10 s), and
    /// moves the ring to the target his last moment of gaze snaps to.
    private func tick() async {
        guard let near = recent(over: 0.6) else { return mark(nil) }
        let mean = CGPoint(x: near.points.map(\.x).reduce(0, +) / Double(near.points.count), y: near.points.map(\.y).reduce(0, +) / Double(near.points.count))
        guard let window = Self.windows().first(where: { $0.frame.contains(mean) }) else { return mark(nil) }
        if targets?.window != window.id || ProcessInfo.processInfo.systemUptime - (targets?.at ?? 0) > 10, let read {
            let found = await read(window.pid, window.id)
            targets = (window.id, ProcessInfo.processInfo.systemUptime, found)
            guard watcher != nil else { return }
        }
        guard case .one(let target, _) = GazeSnapper.snap(targets?.targets ?? [], points: near.points, sigma: near.sigma).snap else { return mark(nil) }
        mark(target)
    }

    /// The ring changes only after the gaze holds a new target (or nothing)
    /// for 0.3 s, so it doesn't flicker between neighbours.
    private func mark(_ target: GazeTarget?) {
        let now = ProcessInfo.processInfo.systemUptime
        if target == shown {
            pending = nil
        } else if let waiting = pending, waiting.target == target {
            guard now - waiting.since >= 0.3 else { return }
            shown = target
            pending = nil
        } else {
            pending = (target, now)
            return
        }
        showMarks()
    }

    private func showMarks() {
        guard let display = calibration?.display else { return }
        if let choice {
            overlay.show(highlight: nil, badges: choice.targets.map(\.frame), current: choice.current, on: display)
        } else {
            overlay.show(highlight: watcher == nil ? nil : shown?.frame, on: display)
        }
    }

    private func clearChoice() {
        guard choice != nil else { return }
        choice = nil
        showMarks()
    }

    /// On-screen app windows, front to back, other than Remy's own.
    static func windows() -> [GazeWindow] {
        let own = ProcessInfo.processInfo.processIdentifier
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        return list.compactMap { info in
            guard (info[kCGWindowLayer] as? Int) == 0, (info[kCGWindowOwnerPID] as? Int32) != own, (info[kCGWindowAlpha] as? Double ?? 1) > 0,
                  let id = info[kCGWindowNumber] as? Int, let bounds = info[kCGWindowBounds] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 40, frame.height > 40 else { return nil }
            return GazeWindow(id: id, app: info[kCGWindowOwnerName] as? String ?? "", title: info[kCGWindowName] as? String ?? "", frame: frame,
                              pid: info[kCGWindowOwnerPID] as? Int32 ?? 0)
        }
    }

    // MARK: calibration

    /// Five dots, about ten seconds. Esc leaves the old calibration in place.
    func calibrate(on screen: NSScreen? = NSScreen.main, done: ((Bool) -> Void)? = nil) {
        guard enabled, GazeCamera.authorized, GazeCamera.hasDevice, calibrator == nil, let screen,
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
            counts["calibration_failures", default: 0] += 1
            model.phase = .failed
            return
        }
        save(fitted)
        counts["calibrations", default: 0] += 1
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
