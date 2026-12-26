#if DEBUG
import AppKit
import AVFoundation
import SwiftUI

/// Debug builds only.
///
///     Remy --gaze-shots <dir>       the calibration overlay's and the button marks' states as PNGs, light and dark (no camera)
///     Remy --gaze-check <dir> [--distance-cm 55]
///
/// --gaze-check is the owner-present accuracy test (scripts/gaze-check.sh runs
/// it under its own bundle id): calibration, a 3×3 grid, the grid again after
/// leaning back, two side-by-side panels, 12 "click this" trials on a toolbar
/// of 8 buttons, then an optional dim-light grid. It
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
        let toolbar: [(String, GazeCheckModel.Phase)] = [
            ("buttons-1-ring", .toolbar(cue: 5, ring: 5, badges: [], current: nil)),
            ("buttons-2-badges", .toolbar(cue: 6, ring: nil, badges: [5, 6, 7], current: nil)),
            ("buttons-3-next", .toolbar(cue: 6, ring: nil, badges: [5, 6, 7], current: 1)),
        ]
        for (name, phase) in toolbar {
            for dark in [false, true] {
                let model = GazeCheckModel()
                model.phase = phase
                let view = NSHostingView(rootView: GazeCheckView(model: model))
                view.frame = CGRect(x: 0, y: 0, width: 1440, height: 900)
                view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                let window = NSWindow(contentRect: view.frame, styleMask: [.borderless], backing: .buffered, defer: false)
                window.contentView = view
                view.layoutSubtreeIfNeeded()
                guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
                view.cacheDisplay(in: view.bounds, to: rep)
                try? rep.representation(using: .png, properties: [:])?.write(to: dir.appending(path: "\(name)-\(dark ? "dark" : "light").png"))
            }
        }
        print("wrote \((states.count + toolbar.count) * 2) shots to \(dir.path)")
        exit(0)
    }

    static func check(_ arguments: [String]) -> Never {
        guard let index = arguments.firstIndex(of: "--gaze-check"), arguments.indices.contains(index + 1) else { print("usage: --gaze-check <dir> [--distance-cm 55]"); exit(2) }
        let dir = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
        let distance = arguments.firstIndex(of: "--distance-cm").flatMap { arguments.indices.contains($0 + 1) ? Double(arguments[$0 + 1]) : nil } ?? 55
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        guard let check = GazeCheck(dir: dir, distanceCm: distance) else {
            print("Couldn't open the gaze check's settings.")
            exit(2)
        }
        Task { await check.run() }
        app.run()
        exit(0)
    }
}

@MainActor
final class GazeCheckModel: ObservableObject {
    enum Phase: Equatable {
        case prompt(String), grid(CGPoint), panels(cue: Int), blank
        /// The toolbar trial: the cued button, the ring's button, and the badged buttons in number order.
        case toolbar(cue: Int, ring: Int?, badges: [Int], current: Int?)
    }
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
                case .toolbar(let cue, let ring, let badges, let current):
                    let origin = GazeToolbar.origin(in: geo.size)
                    let frames = GazeToolbar.frames.map { $0.offsetBy(dx: origin.x, dy: origin.y) }
                    GazeToolbarView(cue: cue).frame(width: GazeToolbar.window.width, height: GazeToolbar.window.height)
                        .position(x: origin.x + GazeToolbar.window.width / 2, y: origin.y + GazeToolbar.window.height / 2)
                    GazeMarks(model: GazeMarksModel(highlight: ring.map { frames[$0] }, badges: badges.map { frames[$0] }, current: current), reduceMotion: true)
                case .blank:
                    EmptyView()
                }
            }
        }
        .ignoresSafeArea()
    }
}

/// The owner test's toolbar: eight icon buttons at a real macOS toolbar's
/// size (32×28 pt, 8 pt apart, in three groups) across an 1100 pt window.
enum GazeToolbar {
    static let buttons: [(name: String, symbol: String)] = [
        ("Back", "chevron.left"), ("Forward", "chevron.right"), ("Sidebar", "sidebar.left"),
        ("Reply", "arrowshape.turn.up.left"), ("Reply All", "arrowshape.turn.up.left.2"),
        ("Archive", "archivebox"), ("Trash", "trash"), ("Flag", "flag"),
    ]
    static let window = CGSize(width: 1100, height: 640)
    /// In the window's own top-left points.
    static let frames: [CGRect] = [84, 124, 164, 514, 554, 972, 1012, 1052].map { CGRect(x: $0, y: 12, width: 32, height: 28) }

    static func origin(in screen: CGSize) -> CGPoint {
        CGPoint(x: ((screen.width - window.width) / 2).rounded(), y: ((screen.height - window.height) / 2).rounded())
    }
}

struct GazeToolbarView: View {
    var cue: Int
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 16, style: .continuous).fill(scheme == .dark ? Color(white: 0.17) : .white)
                .shadow(color: .black.opacity(0.18), radius: 20, y: 8)
            HStack(spacing: 8) {
                ForEach([Color(red: 1, green: 0.37, blue: 0.34), Color(red: 1, green: 0.74, blue: 0.18), Color(red: 0.16, green: 0.79, blue: 0.25)], id: \.self) {
                    Circle().fill($0).frame(width: 12, height: 12)
                }
            }
            .offset(x: 20, y: 20)
            Rectangle().fill(Color.secondary.opacity(0.15)).frame(height: 1).offset(y: 52)
            ForEach(GazeToolbar.buttons.indices, id: \.self) { i in
                let frame = GazeToolbar.frames[i]
                Image(systemName: GazeToolbar.buttons[i].symbol)
                    .font(.system(size: 15, weight: .regular))
                    .foregroundStyle(.secondary)
                    .frame(width: frame.width, height: frame.height)
                    .overlay(alignment: .bottom) { if i == cue { Circle().fill(Color.accentColor).frame(width: 5, height: 5).offset(y: 8) } }
                    .position(x: frame.midX, y: frame.midY)
                    .accessibilityLabel(GazeToolbar.buttons[i].name)
            }
        }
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
    private let defaults: UserDefaults
    private lazy var eyes = Eyes(defaults: defaults, file: dir.appending(path: "calibration.json"))
    private let model = GazeCheckModel()
    private var window: GazeCheckWindow?
    private var faces = 0
    private var frames = 0
    private var trials: [[String: Any]] = []
    private var key: CheckedContinuation<UInt16, Never>?

    init?(dir: URL, distanceCm: Double) {
        guard let defaults = UserDefaults(suiteName: "com.karanvirkang.remy.gazecheck") else { return nil }
        self.defaults = defaults
        self.dir = dir
        self.distanceCm = distanceCm
    }

    func run() async {
        defaults.set(true, forKey: Eyes.enabledKey)
        eyes.allowed = true
        eyes.buttons = true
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
                if await ask("A toolbar next. Look at the button with the dot under it and press Space: that's your “click this”.\nIf numbers appear, press the number of the one you meant. Space to start.") { await buttons() }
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

    /// Twelve "click this" trials on the toolbar: every button once, four twice.
    /// The ring follows the snapped button live, as it does while Remy
    /// listens. Space takes the last 1.5 s of gaze; a tie puts up badges and
    /// he presses the number he meant.
    private func buttons() async {
        guard let screen = eyes.screen else { return }
        let origin = GazeToolbar.origin(in: screen.size)
        let targets = GazeToolbar.frames.indices.map { i in
            GazeTarget(token: "fixture:\(i)", role: "button", label: GazeToolbar.buttons[i].name,
                       frame: GazeToolbar.frames[i].offsetBy(dx: screen.minX + origin.x, dy: screen.minY + origin.y))
        }
        let cues = (Array(0..<8) + Array((0..<8).shuffled().prefix(4))).shuffled()
        for cue in cues {
            model.phase = .toolbar(cue: cue, ring: nil, badges: [], current: nil)
            let ring = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(200))
                    guard let self, !Task.isCancelled else { return }
                    let near = self.points(over: 0.6)
                    let found: GazeTarget? = if case .one(let t, _) = GazeSnapper.snap(targets, points: near, sigma: self.sigma).snap { t } else { nil }
                    self.model.phase = .toolbar(cue: cue, ring: found.flatMap { targets.firstIndex(of: $0) }, badges: [], current: nil)
                }
            }
            var code = await nextKey()
            while code != 49 && code != 53 { code = await nextKey() }
            ring.cancel()
            if code == 53 { return }
            let seen = points(over: 1.5)
            let mean = seen.isEmpty ? nil : CGPoint(x: seen.map(\.x).reduce(0, +) / Double(seen.count), y: seen.map(\.y).reduce(0, +) / Double(seen.count))
            var trial: [String: Any] = ["task": "buttons", "cue": GazeToolbar.buttons[cue].name, "samples": seen.count,
                                        "raw_hit": mean.map { targets[cue].frame.contains($0) } ?? false]
            switch GazeSnapper.snap(targets, points: seen, sigma: sigma, said: "click this").snap {
            case .one(let t, _):
                trial["snap"] = "one"
                trial["first_try"] = t == targets[cue]
                trial["after_badges"] = t == targets[cue]
            case .several(let several):
                trial["snap"] = "several"
                trial["badges"] = several.count
                trial["first_try"] = false
                model.phase = .toolbar(cue: cue, ring: nil, badges: several.compactMap { targets.firstIndex(of: $0) }, current: nil)
                var picked: Int?
                while picked == nil {
                    let key = await nextKey()
                    if key == 53 { break }
                    if let n = [18: 1, 19: 2, 20: 3, 21: 4][key], n <= several.count { picked = n }
                }
                trial["after_badges"] = picked.map { several[$0 - 1] == targets[cue] } ?? false
            case .none:
                trial["snap"] = "none"
                trial["first_try"] = false
                trial["after_badges"] = false
            }
            trials.append(trial)
        }
    }

    private func nextKey() async -> UInt16 { await withCheckedContinuation { key = $0 } }

    private func points(over seconds: TimeInterval) -> [CGPoint] {
        guard let screen = eyes.screen else { return [] }
        let now = ProcessInfo.processInfo.systemUptime
        return eyes.trail.filter { now - $0.time <= seconds }
            .map { CGPoint(x: screen.minX + $0.point.x * screen.width, y: screen.minY + $0.point.y * screen.height) }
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
        let buttonRows = trials.filter { $0["task"] as? String == "buttons" }
        if !buttonRows.isEmpty {
            summary["buttons"] = [
                "raw_gaze": rate(buttonRows) { $0["raw_hit"] as? Bool },
                "snapped_first_try": rate(buttonRows) { $0["first_try"] as? Bool },
                "after_badges": rate(buttonRows) { $0["after_badges"] as? Bool },
                "badges_shown": rate(buttonRows) { ($0["snap"] as? String).map { $0 == "several" } },
                "no_winner": rate(buttonRows) { ($0["snap"] as? String).map { $0 == "none" } },
            ] as [String: Any]
        }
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
