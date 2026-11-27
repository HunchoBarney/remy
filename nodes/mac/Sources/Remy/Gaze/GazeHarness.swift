#if DEBUG
import AppKit
import AVFoundation
import SwiftUI

/// Debug builds only.
///
///     Remy --gaze-shots <dir>       the calibration overlay's states as PNGs, light and dark (no camera)
///     Remy --gaze-check <dir> [--distance-cm 55]
///
/// --gaze-check is the owner-present accuracy test (scripts/gaze-check.sh runs
/// it under its own bundle id): calibration, a 3×3 grid, the grid again after
/// leaning back, two side-by-side panels, then an optional dim-light grid. It
/// writes gaze-check.json (numbers only) and prints a summary.
@MainActor
enum GazeHarness {
    static func shots(_ arguments: [String]) -> Never {
        guard let index = arguments.firstIndex(of: "--gaze-shots"), arguments.indices.contains(index + 1) else { print("usage: --gaze-shots <dir>"); exit(2) }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        _ = NSApplication.shared
        let states: [(String, CalibrationModel)] = [
            ("1-first-dot", CalibrationModel(reduceMotion: false, phase: .dot(0), held: 0.25)),
            ("2-corner-dot", CalibrationModel(reduceMotion: false, phase: .dot(2), held: 0.7)),
            ("3-reduce-motion", CalibrationModel(reduceMotion: true, phase: .dot(1), held: 1)),
            ("4-done", CalibrationModel(reduceMotion: false, phase: .done)),
            ("5-failed", CalibrationModel(reduceMotion: false, phase: .failed)),
        ]
        for (name, model) in states {
            for dark in [false, true] {
                let view = NSHostingView(rootView: CalibrationView(model: model))
                view.frame = CGRect(x: 0, y: 0, width: 1440, height: 900)
                view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                let window = NSWindow(contentRect: view.frame, styleMask: [.borderless], backing: .buffered, defer: false)
                window.contentView = view
                view.layoutSubtreeIfNeeded()
                guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
                view.cacheDisplay(in: view.bounds, to: rep)
                try? rep.representation(using: .png, properties: [:])?.write(to: dir.appending(path: "calibration-\(name)-\(dark ? "dark" : "light").png"))
            }
        }
        print("wrote \(states.count * 2) shots to \(dir.path)")
        exit(0)
    }

    static func check(_ arguments: [String]) -> Never {
        guard let index = arguments.firstIndex(of: "--gaze-check"), arguments.indices.contains(index + 1) else { print("usage: --gaze-check <dir> [--distance-cm 55]"); exit(2) }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        let distance = arguments.firstIndex(of: "--distance-cm").flatMap { arguments.indices.contains($0 + 1) ? Double(arguments[$0 + 1]) : nil } ?? 55
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let check = GazeCheck(dir: dir, distanceCm: distance)
        Task { await check.run() }
        app.run()
        exit(0)
    }
}

@MainActor
final class GazeCheckModel: ObservableObject {
    enum Phase: Equatable { case prompt(String), grid(CGPoint), panels(cue: Int), blank }
    @Published var phase: Phase = .blank
    var onKey: ((UInt16) -> Void)?
}

struct GazeCheckView: View {
    @ObservedObject var model: GazeCheckModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { geo in
            ZStack {
                scheme == .dark ? Color(white: 0.1) : Color(white: 0.965)
                switch model.phase {
                case .prompt(let text):
                    Text(text).font(.system(size: 17, weight: .medium)).multilineTextAlignment(.center)
                case .grid(let target):
                    Path { path in
                        for i in 1...2 {
                            path.move(to: CGPoint(x: geo.size.width * Double(i) / 3, y: 0)); path.addLine(to: CGPoint(x: geo.size.width * Double(i) / 3, y: geo.size.height))
                            path.move(to: CGPoint(x: 0, y: geo.size.height * Double(i) / 3)); path.addLine(to: CGPoint(x: geo.size.width, y: geo.size.height * Double(i) / 3))
                        }
                    }
                    .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
                    Circle().fill(Color.accentColor).frame(width: 14, height: 14)
                        .position(x: target.x * geo.size.width, y: target.y * geo.size.height)
                case .panels(let cue):
                    HStack(spacing: 24) {
                        ForEach(0..<2) { side in
                            RoundedRectangle(cornerRadius: 12).fill(Color.secondary.opacity(0.08))
                                .overlay(alignment: .top) { Text(side == 0 ? "Left" : "Right").font(.system(size: 13, weight: .semibold)).padding(12) }
                                .overlay { if cue == side { Circle().fill(Color.accentColor).frame(width: 14, height: 14) } }
                        }
                    }
                    .padding(24)
                case .blank:
                    EmptyView()
                }
            }
        }
        .ignoresSafeArea()
    }
}

final class GazeCheckWindow: NSWindow {
    let model: GazeCheckModel
    init(screen: NSScreen, model: GazeCheckModel) {
        self.model = model
        super.init(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        level = .screenSaver
        isReleasedWhenClosed = false
        contentView = NSHostingView(rootView: GazeCheckView(model: model))
        setFrame(screen.frame, display: false)
    }
    override var canBecomeKey: Bool { true }
    override func keyDown(with event: NSEvent) { model.onKey?(event.keyCode) }
}

/// The owner-present accuracy test, about three minutes.
@MainActor
final class GazeCheck {
    private let dir: URL
    private let distanceCm: Double
    private let defaults = UserDefaults(suiteName: "com.karanvirkang.remy.gazecheck")!
    private lazy var eyes = Eyes(defaults: defaults, file: dir.appending(path: "calibration.json"))
    private let model = GazeCheckModel()
    private var window: GazeCheckWindow?
    private var faces = 0
    private var frames = 0
    private var trials: [[String: Any]] = []
    private var key: CheckedContinuation<UInt16, Never>?

    init(dir: URL, distanceCm: Double) {
        self.dir = dir
        self.distanceCm = distanceCm
    }

    func run() async {
        defaults.set(true, forKey: Eyes.enabledKey)
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { _ = await AVCaptureDevice.requestAccess(for: .video) }
        guard GazeCamera.authorized, let screen = NSScreen.main else { finish("The camera isn't allowed for RemyGazeCheck.") }
        let calibrated = await withCheckedContinuation { done in eyes.calibrate(on: screen) { done.resume(returning: $0) } }
        guard calibrated else { finish("Calibration didn't finish.") }
        let window = GazeCheckWindow(screen: screen, model: model)
        self.window = window
        model.onKey = { [weak self] code in self?.key?.resume(returning: code); self?.key = nil }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        eyes.tap = { [weak self] sample, features in
            self?.frames += 1
            if sample != nil, features != nil { self?.faces += 1 }
        }
        let cpu0 = Self.cpuSeconds(), wall0 = ProcessInfo.processInfo.systemUptime
        eyes.hold("check")
        try? await Task.sleep(for: .seconds(1))
        await grid("seated")
        if await ask("Lean back about 10 cm and turn your head a little.\nPress Space to go on, Esc to stop.") {
            await grid("leaned back")
            if await ask("Two panels next: look at the one with the dot.\nPress Space.") {
                await panels()
                if await ask("Dim the lights for one more grid, then press Space.\nEsc finishes here.") { await grid("dim") }
            }
        }
        let cpu = (Self.cpuSeconds() - cpu0) / max(ProcessInfo.processInfo.systemUptime - wall0, 1)
        eyes.release("check")
        report(cpu: cpu, wall: ProcessInfo.processInfo.systemUptime - wall0)
    }

    private func ask(_ text: String) async -> Bool {
        model.phase = .prompt(text)
        let code = await withCheckedContinuation { key = $0 }
        return code != 53
    }

    private var sigma: CGSize {
        guard let calibration = eyes.calibration, let screen = eyes.screen else { return CGSize(width: 100, height: 100) }
        return CGSize(width: calibration.sigmaX * screen.width, height: calibration.sigmaY * screen.height)
    }

    private func points(since start: TimeInterval) -> [CGPoint] {
        guard let screen = eyes.screen else { return [] }
        return eyes.trail.filter { $0.time >= start + 0.6 && $0.time <= start + 2 }
            .map { CGPoint(x: screen.minX + $0.point.x * screen.width, y: screen.minY + $0.point.y * screen.height) }
    }

    private func grid(_ condition: String) async {
        guard let screen = eyes.screen else { return }
        let cells = (0..<9).flatMap { [$0, $0] }.shuffled()
        for cell in cells {
            let target = CGPoint(x: (Double(cell % 3) + 0.5) / 3, y: (Double(cell / 3) + 0.5) / 3)
            model.phase = .grid(target)
            let start = ProcessInfo.processInfo.systemUptime
            try? await Task.sleep(for: .seconds(2))
            let seen = points(since: start)
            var trial: [String: Any] = ["task": "grid", "condition": condition, "cell": cell, "samples": seen.count]
            if !seen.isEmpty {
                let mean = CGPoint(x: seen.map(\.x).reduce(0, +) / Double(seen.count), y: seen.map(\.y).reduce(0, +) / Double(seen.count))
                let fx = (mean.x - screen.minX) / screen.width, fy = (mean.y - screen.minY) / screen.height
                let guess = min(2, max(0, Int(fy * 3))) * 3 + min(2, max(0, Int(fx * 3)))
                let errorPt = hypot(mean.x - (screen.minX + target.x * screen.width), mean.y - (screen.minY + target.y * screen.height))
                trial["guess"] = guess
                trial["right"] = fx >= 0.5
                trial["bottom"] = fy >= 0.5
                let error = degrees(errorPt)
                if error.isFinite { trial["error_deg"] = (error * 10).rounded() / 10 }
                trial["unsure"] = GazeResolver.resolve(seen, sigma: sigma, screen: screen, windows: []) == nil
            }
            trials.append(trial)
        }
    }

    private func panels() async {
        guard let screen = eyes.screen else { return }
        let left = GazeWindow(id: 1, app: "Left", title: "Left", frame: CGRect(x: screen.minX + 24, y: screen.minY + 24, width: screen.width / 2 - 36, height: screen.height - 48))
        let right = GazeWindow(id: 2, app: "Right", title: "Right", frame: left.frame.offsetBy(dx: screen.width / 2 - 12, dy: 0))
        for cue in (0..<10).map({ $0 % 2 }).shuffled() {
            model.phase = .panels(cue: cue)
            let start = ProcessInfo.processInfo.systemUptime
            try? await Task.sleep(for: .seconds(2))
            let found = GazeResolver.resolve(points(since: start), sigma: sigma, screen: screen, windows: [left, right])
            trials.append(["task": "panels", "cue": cue == 0 ? "Left" : "Right", "guess": found?.app ?? "unsure"])
        }
    }

    /// On-screen points to degrees at the measured distance.
    private func degrees(_ points: Double) -> Double {
        guard let calibration = eyes.calibration, let screen = eyes.screen else { return .nan }
        let mmPerPoint = CGDisplayScreenSize(calibration.display).width / screen.width
        return atan(points * mmPerPoint / (distanceCm * 10)) * 180 / .pi
    }

    private func report(cpu: Double, wall: Double) {
        let grid = trials.filter { $0["task"] as? String == "grid" }
        func rate(_ rows: [[String: Any]], _ hit: ([String: Any]) -> Bool?) -> [String: Any] {
            let scored = rows.compactMap(hit)
            return ["n": scored.count, "hit": scored.isEmpty ? 0 : Double(scored.filter { $0 }.count) / Double(scored.count)]
        }
        func cellHit(_ row: [String: Any]) -> Bool? { (row["cell"] as? Int).map { $0 == row["guess"] as? Int } }
        func halfHit(_ row: [String: Any]) -> Bool? {
            guard let cell = row["cell"] as? Int, cell % 3 != 1 else { return nil }
            guard let right = row["right"] as? Bool else { return false }
            return right == (cell % 3 == 2)
        }
        func quadrantHit(_ row: [String: Any]) -> Bool? {
            guard let cell = row["cell"] as? Int, [0, 2, 6, 8].contains(cell) else { return nil }
            guard let right = row["right"] as? Bool, let bottom = row["bottom"] as? Bool else { return false }
            return right == (cell % 3 == 2) && bottom == (cell / 3 == 2)
        }
        func region(_ cell: Int) -> String { cell == 4 ? "centre" : [0, 2, 6, 8].contains(cell) ? "corner" : "edge" }
        var summary: [String: Any] = [:]
        for condition in Set(grid.compactMap { $0["condition"] as? String }) {
            let rows = grid.filter { $0["condition"] as? String == condition }
            let errors = rows.compactMap { $0["error_deg"] as? Double }.filter(\.isFinite).sorted()
            summary[condition] = [
                "grid_3x3": rate(rows, cellHit), "quadrants": rate(rows, quadrantHit), "halves": rate(rows, halfHit),
                "by_region": Dictionary(uniqueKeysWithValues: ["centre", "edge", "corner"].map { name in (name, rate(rows.filter { region($0["cell"] as? Int ?? -1) == name }, cellHit)) }),
                "unsure": rate(rows) { $0["unsure"] as? Bool ?? true },
                "median_error_deg": errors.isEmpty ? NSNull() : errors[errors.count / 2],
            ] as [String: Any]
        }
        let panelRows = trials.filter { $0["task"] as? String == "panels" }
        summary["panels"] = rate(panelRows) { $0["cue"] as? String == $0["guess"] as? String }
        summary["panels_unsure"] = rate(panelRows) { $0["guess"] as? String == "unsure" }
        summary["fps"] = (Double(frames) / max(wall, 1) * 10).rounded() / 10
        summary["face_frames"] = frames == 0 ? 0 : Double(faces) / Double(frames)
        summary["cpu_percent_of_one_core"] = (cpu * 1000).rounded() / 10
        summary["first_face_ms"] = eyes.firstFaceMs ?? -1
        summary["distance_cm"] = distanceCm
        if let calibration = eyes.calibration { summary["calibration_sigma"] = [calibration.sigmaX, calibration.sigmaY] }
        let out: [String: Any] = ["summary": summary, "trials": trials]
        if let data = try? JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: dir.appending(path: "gaze-check.json"))
            print(String(data: (try? JSONSerialization.data(withJSONObject: summary, options: [.prettyPrinted, .sortedKeys])) ?? Data(), encoding: .utf8) ?? "")
        }
        finish(nil)
    }

    private func finish(_ problem: String?) -> Never {
        if let problem { print(problem) }
        window?.close()
        exit(problem == nil ? 0 : 1)
    }

    private static func cpuSeconds() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        return Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) + Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e6
    }
}
#endif
