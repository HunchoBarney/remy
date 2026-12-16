#if DEBUG
import CoreGraphics
import CoreVideo
import CryptoKit
import Foundation
import ImageIO
import os

@MainActor
enum DesktopReplay {
    static func run() -> Never {
        guard CommandLine.arguments.count == 2 else { exit(64) }
        Task { @MainActor in
            do {
                let fixture = Fixture()
                try await fixture.start()
                while let line = await Task.detached(operation: { readLine() }).value {
                    guard line.utf8.count <= 6_100_000,
                          let event = try? JSONDecoder().decode(JSONValue.self, from: Data(line.utf8)),
                          try await fixture.receive(event) else { exit(65) }
                    if let tag = event["tag"]?.string { emit("ack", ["tag": tag]) }
                }
                fixture.finish()
                exit(0)
            } catch { exit(70) }
        }
        dispatchMain()
    }

    private nonisolated static func emit(_ type: String, _ fields: [String: Any] = [:]) {
        var packet = fields
        packet["type"] = type
        packet["at_ms"] = ProcessInfo.processInfo.systemUptime * 1000
        guard var bytes = try? JSONSerialization.data(withJSONObject: packet, options: [.withoutEscapingSlashes]) else { exit(70) }
        bytes.append(10)
        FileHandle.standardOutput.write(bytes)
    }

    private final class Wire: LiveTransport, LivePlayback, LiveSessionCreating, @unchecked Sendable {
        private let stream = AsyncStream<LiveTransportEvent>.makeStream()
        private let playing = OSAllocatedUnfairLock(initialState: true)
        var incoming: AsyncStream<LiveTransportEvent> { stream.stream }
        var playsAudio: Bool {
            get { playing.withLock { $0 } }
            set {
                let changed = playing.withLock { old -> Bool in
                    defer { old = newValue }
                    return old != newValue
                }
                if changed { emit("playback", ["enabled": newValue]) }
            }
        }
        func offer() async throws -> String { "fixture" }
        func createSession(offer: String, config: LiveSessionConfig) async throws -> LiveSessionAnswer {
            LiveSessionAnswer(id: "synthetic", sdp: "fixture")
        }
        func accept(answer: String) async throws {
            feed(Data(#"{"type":"session.started","session":{"id":"synthetic"}}"#.utf8))
        }
        func feed(_ data: Data) { stream.continuation.yield(.message(data)) }
        func send(_ message: Data) throws {
            let frame = try JSONSerialization.jsonObject(with: message) as? [String: Any] ?? [:]
            emit("live", ["event": frame])
            if frame["type"] as? String == "session.close" { close() }
        }
        func close() {
            stream.continuation.yield(.closed(nil))
            stream.continuation.finish()
        }
    }

    /// The replay's stand-in for ScreenCaptureKit: whether the stream opens, and its one-shot captures of the window.
    @MainActor
    private final class VideoFeed: WindowVideoSource {
        var running: UInt64?
        var refuse = false
        var snapshots = true
        var pixels: (VideoTarget) -> VideoPixels? = { _ in nil }
        private var target: VideoTarget?

        func open(_ target: VideoTarget, id: UInt64) async throws {
            if refuse {
                emit("video", ["event": "refused"])
                throw CancellationError()
            }
            running = id
            self.target = target
            emit("video", ["event": "opened"])
        }

        func resize(_ target: VideoTarget, id: UInt64) async { if id == running { self.target = target } }

        func close(_ id: UInt64) async { if id == running { running = nil } }

        func snapshot(id: UInt64) async -> VideoFrame? {
            guard snapshots, id == running, let target else { return nil }
            let at = ContinuousClock.now
            guard let pixels = pixels(target) else { return nil }
            var frame = VideoFrame(stream: id, status: .complete, displayed: at, dirty: nil, heard: at)
            frame.pixels = pixels
            frame.info = Fixture.info(target)
            emit("video", ["event": "snapshot"])
            return frame
        }
    }

    @MainActor
    private final class Fixture {
        struct Surface {
            let app: String
            let target: ObservedWindow
            let png: String
            let sensitive: Bool
            let focus: WindowFocus
            /// Areas (window points) the replayed app vouches are only its interface chrome.
            var chrome: [CGRect] = []
        }

        private let wire = Wire()
        private let voice = Voice(broker: HostedLiveSessions(baseURL: URL(fileURLWithPath: "/dev/null"),
                                  installToken: { throw CancellationError() }, send: { _ in throw CancellationError() }))
        private lazy var brain = BrainLink(tools: NodeTools(), requiresReceipts: false) { [weak self] tools, name, args in
            guard let self else { return .failed("Replay ended.") }
            return await self.execute(tools, name, args)
        }
        private var surfaces: [Int: Surface] = [:]
        private var front: Int?
        private var permitted = false
        private var quiet = false
        private var completions: [String: CheckedContinuation<NodeResult, Never>] = [:]
        /// The session's window video (`session.video`): its frames, one-shot captures, whether a point is covered and the
        /// posting of pointer input come from the replay; the stream, views, reader, binding and input checks are the app's.
        private var video: WindowVideo?
        private var feed: VideoFeed?
        private var covered = false
        private var target: ObservedWindow? {
            guard permitted, let front, let surface = surfaces[front], !surface.sensitive else { return nil }
            return surface.target
        }

        private var activeSurface: LiveWindow.Surface? {
            guard let target, let surface = surfaces[target.windowID] else { return nil }
            return (target, surface.focus)
        }

        func start() async throws {
            brain.frames = { emit("wire", ["frame": $0]) }
            brain.onDesktopChanged = { [weak self] active in
                emit("session", ["active": active])
                if active { self?.voice.screenSessionStarted() } else { self?.voice.sleep() }
            }
            brain.onReply = { [weak self] id, text, state, _, quiet, marks in
                emit("reply", ["id": id, "text": text, "state": state])
                self?.voice.reply(to: id, text: text, quiet: quiet, brain: marks)
            }
            brain.onRunEnded = { [weak self] in self?.voice.cancelRequest($0) }
            voice.desktopActive = { [weak self] in self?.brain.desktop?.authorized == true }
            voice.holdOpen = { [weak self] in self?.brain.hasDesktopWork == true }
            voice.onLiveListening = { [weak self] in if !$0 { self?.brain.desktop?.stop() } }
            voice.onEndDesktop = { [weak self] in self?.brain.desktop?.stop() }
            voice.quietRoom = { [weak self] _ in self?.quiet == true }
            voice.onInputHold = { [weak self] hold in
                emit("hold", ["value": hold])
                self?.brain.holdDesktopInput(hold)
            }
            voice.onStop = { [weak self] in self?.brain.stopSingleDesktopRun() == true }
            voice.onInterrupt = { [weak self] in self?.brain.interruptVoice($0) == true }
            voice.onEarlyFocus = { [weak self] id, name in
                guard let self, !Task.isCancelled, self.brain.desktop?.authorized == true, self.focus(name, id: id) else { return }
                self.brain.focusedDuringSpeech(id, app: name)
            }
            voice.onRequest = { [weak self] id, text, aside, trust in
                guard let self, case let .final(quiet, confirmation) = trust else { return }
                self.brain.recordRequest(id)
                self.brain.submitVoice(id, text: text, quiet: quiet, confirmation: confirmation,
                                       fields: ["apps": self.surfaces.values.map(\.app).sorted(), "aside": aside])
            }
            try await voice.replaySession(wire)
            emit("boot", ["protocol": "remy-desktop-replay-v1", "hello": [
                "type": "hello", "device": "mac", "screen": true, "runs": true, "time_zone": "UTC", "tools": [],
                "capabilities": [LiveWindow.capability, LiveWindow.outdatedCapability, BrainLink.receiptsCapability, BrainLink.pipelineCapability],
            ] as [String: Any]])
        }

        func finish() {
            brain.disconnect(message: "Replay ended.")
            voice.sleep()
            wire.close()
        }

        private func focus(_ app: String, id: String) -> Bool {
            let choices = surfaces.values.filter { !$0.sensitive && $0.app.caseInsensitiveCompare(app) == .orderedSame }
            guard permitted, choices.count == 1, let surface = choices.first else { return false }
            front = surface.target.windowID
            emit("focus", ["run": id, "app": surface.app, "pid": surface.target.pid, "window_id": surface.target.windowID])
            return target == surface.target
        }

        func receive(_ event: JSONValue) async throws -> Bool {
            switch event["type"]?.string {
            case "permissions":
                permitted = event["screen"]?.bool == true && event["control"]?.bool == true
                if !permitted { brain.desktop?.stop() }
            case "window":
                guard let app = event["app"]?.string, let png = event["png"]?.string,
                      let raw = event["pid"]?.integer, let pid = Int32(exactly: raw), pid > 0,
                      let id = event["window_id"]?.integer, id > 0,
                      let w = event["width"]?.integer, let h = event["height"]?.integer else { return false }
                let frame = CGRect(x: event["x"]?.integer ?? 0, y: event["y"]?.integer ?? 0, width: w, height: h)
                let target = ObservedWindow(pid: pid, windowID: id, frame: frame)
                guard WindowImage(window: target, png: png, captured: .now) != nil else { return false }
                var focus = WindowFocus()
                if let field = event["field"]?.string, !field.isEmpty {
                    focus.field = field as NSString
                    focus.characters = event["characters"]?.integer
                    if let values = event["caret"]?.array?.compactMap(\.double), values.count == 4 {
                        focus.caret = CGRect(x: frame.minX + values[0], y: frame.minY + values[1], width: values[2], height: values[3])
                    }
                    if let content = event["content"]?.string { focus.content = SHA256.hash(data: Data(content.utf8)) }
                    if let range = event["selection"]?.array {
                        guard range.count == 2, let location = range[0].integer, let length = range[1].integer else { return false }
                        focus.selection = NSRange(location: location, length: length)
                        guard focus.editable else { return false }
                    }
                }
                let chrome = (event["chrome"]?.array ?? []).compactMap { box -> CGRect? in
                    guard let v = box.array?.compactMap(\.double), v.count == 4 else { return nil }
                    return CGRect(x: frame.minX + v[0], y: frame.minY + v[1], width: v[2], height: v[3])
                }
                surfaces[id] = Surface(app: app, target: target, png: png, sensitive: event["sensitive"]?.bool == true, focus: focus, chrome: chrome)
                if event["front"]?.bool != false { front = id }
                if let shown = event["video"]?.string ?? (video != nil ? "changed" : nil), front == id, self.target == target {
                    switch shown {
                    case "changed": stream(.complete, dirty: CGRect(x: 0, y: 0, width: w, height: h), pixels: true)
                    case "unmarked": stream(.complete, dirty: .zero, pixels: true)
                    case "none": break
                    default: return false
                    }
                }
                if event["ax"]?.bool == true, front == id { brain.desktop?.wake() }
            case "session":
                if event["active"]?.bool == true {
                    let ms = event["lifetime_ms"]?.integer ?? 180_000
                    guard (1...180_000).contains(ms) else { return false }
                    var video: WindowVideo?, reader: FrameReader?
                    if event["video"]?.bool == true {
                        let feed = VideoFeed()
                        feed.snapshots = event["snapshots"]?.bool ?? true
                        feed.pixels = { [weak self] target in self?.pixels(target) }
                        let made = WindowVideo(permitted: { [weak self] in self?.permitted == true }, replaying: feed,
                                               visible: { [weak self] target in self?.target.map { $0.pid == target.pid && $0.windowID == target.windowID } == true })
                        (self.feed, self.video, video, reader) = (feed, made, made, made.liveFrames.map { FrameReader($0) })
                    }
                    let watch = LiveWindow(permitted: { [weak self] in self?.permitted == true },
                                           current: { [weak self] in
                                               let surface = self?.activeSurface
                                               video?.follow(surface)
                                               return surface
                                           }, lifetime: .milliseconds(ms),
                                           incidental: { [weak self] window, area in
                                               self?.surfaces[window.windowID]?.chrome.contains { $0.insetBy(dx: -1, dy: -1).contains(area) } == true
                                           },
                                           capture: { [weak self] target in
                                               let started = ContinuousClock.now
                                               if let reader, let image = await reader.look(target) {
                                                   emit("sample", ["pid": target.pid, "window_id": target.windowID, "binding": false, "source": "video",
                                                                   "ms": Self.ms(ContinuousClock.now - started)])
                                                   return image
                                               }
                                               return self?.sample(target, binding: false, since: started)
                                           })
                    watch.frames = reader
                    if let video {
                        video.changed = { [weak watch] in watch?.wake() }
                        _ = watch.listen { [weak video] _ in video?.captured() }
                        watch.release = { video.stop() }
                    }
                    if !brain.beginDesktop(watch) { emit("session", ["active": false, "refused": true]) }
                } else { brain.desktop?.stop() }
            case "brain":
                guard let frame = event["frame"], let type = frame["type"]?.string,
                      ["ready", "features", "request.receipt", "call", "cancel", "reply", "status", "run.stopped", "ended"].contains(type) else { return false }
                if type == "features", frame["types"]?.array?.contains(.string("scan.connect")) == true { return false }
                brain.handle(frame)
            case "video":
                guard let video, let feed else { return false }
                switch event["event"]?.string {
                case "idle": stream(.idle, dirty: nil, pixels: false)
                case "unmarked": stream(.complete, dirty: .zero, pixels: false)
                case "rejected": stream(.complete, dirty: nil, pixels: true, rejected: true)
                case "blank": stream(.blank, dirty: nil, pixels: false)
                case "ended": if let id = feed.running { video.stream.ended(id) }
                case "refuse": feed.refuse = event["value"]?.bool == true
                case "snapshots": feed.snapshots = event["value"]?.bool == true
                default: return false
                }
            case "cover": covered = event["value"]?.bool == true
            case "quiet": quiet = event["value"]?.bool == true
            case "audio":
                guard let level = event["level"]?.double, (0...1).contains(level),
                      let ms = event["ms"]?.integer, (1...4000).contains(ms) else { return false }
                voice.replayAudio(Float(level), milliseconds: ms)
            case "live":
                guard let incoming = event["event"] else { return false }
                let data = try JSONEncoder().encode(incoming)
                guard try LiveSessionEvent.decode(data) != nil else { return false }
                wire.feed(data)
            case "typed":
                guard let text = event["text"]?.string, let id = event["id"]?.string else { return false }
                brain.recordRequest(id)
                brain.submit(id, ["type": "request", "id": id, "text": text, "via": "typed"])
            case "effect":
                guard let id = event["id"]?.string else { return false }
                let ok = event["ok"]?.bool == true
                let result = NodeResult(ok: ok, text: event["text"]?.string, consent: event["consent"]?.string,
                                        error: ok ? nil : "Synthetic input was not confirmed.", unsure: event["unsure"]?.bool == true)
                completions.removeValue(forKey: id)?.resume(returning: result)
            case "stop": brain.stopRun(event["run"]?.string)
            case "disconnect": finish()
            case "stats":
                var stats: [String: Any] = ["samples": brain.desktop?.samples ?? 0, "changes": brain.desktop?.changes ?? 0,
                                            "active": brain.desktop?.active == true, "working": voice.working.sorted()]
                if let video {
                    let report = video.stream.report
                    stats["video"] = ["frames": report.frames, "views": report.views, "rejected": report.rejected, "idle": report.idle,
                                      "snapshots": report.snapshots, "snapshot_views": report.snapshotViews, "opened": report.opened,
                                      "refused": report.refused, "failed": report.failed]
                    if let counts = brain.desktop?.frames?.counts {
                        stats["looks"] = ["callback": counts.callback, "still": counts.still, "driver": counts.none, "reused": counts.reused]
                    }
                }
                emit("stats", stats)
            default: return false
            }
            return true
        }

        private func sample(_ expected: ObservedWindow, binding: Bool, since: ContinuousClock.Instant = .now) -> WindowImage? {
            guard target == expected, let surface = surfaces[expected.windowID], !Task.isCancelled else { return nil }
            let image = WindowImage(window: expected, png: surface.png, captured: .now)
            emit("sample", ["pid": expected.pid, "window_id": expected.windowID, "binding": binding, "source": "driver",
                            "ms": Self.ms(ContinuousClock.now - since)])
            return image
        }

        private static func ms(_ duration: Duration) -> Double {
            (Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15 * 100).rounded() / 100
        }

        /// One callback of the replay's stream for the front window: its pixels are the window's current PNG drawn into a BGRA
        /// buffer at the stream's configured size, described as the system describes an accepted frame (or, `rejected`,
        /// at another scale).
        private func stream(_ status: VideoFrame.Status, dirty: CGRect?, pixels: Bool, rejected: Bool = false) {
            guard let video, let feed, let id = feed.running, let target else { return }
            let now = ContinuousClock.now
            var frame = VideoFrame(stream: id, status: status, displayed: now, dirty: dirty, heard: now)
            let videoTarget = VideoTarget(pid: target.pid, windowID: target.windowID, frame: target.frame)
            if pixels, let buffer = self.pixels(videoTarget) {
                frame.pixels = buffer
                frame.info = Self.info(videoTarget, rejected: rejected)
            }
            emit("video", ["event": "\(status)", "pixels": frame.pixels != nil, "rejected": rejected])
            video.stream.deliver(frame)
        }

        static func info(_ target: VideoTarget, rejected: Bool = false) -> VideoFrameInfo {
            let expected = VideoExpectation(target: target, scale: 1, maxEdge: WindowVideo.maxEdge)
            return VideoFrameInfo(expected: expected, bgra: true, contentScale: expected.contentScale, scaleFactor: rejected ? 2 : 1,
                                  contentRect: CGRect(x: 0, y: 0, width: expected.width, height: expected.height), screenRect: target.frame)
        }

        /// The front window's current PNG as stream pixels, at the configured size.
        private func pixels(_ target: VideoTarget) -> VideoPixels? {
            guard let surface = surfaces[target.windowID], surface.target.pid == target.pid, let data = Data(base64Encoded: surface.png),
                  let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
            let expected = VideoExpectation(target: target, scale: 1, maxEdge: WindowVideo.maxEdge)
            var made: CVPixelBuffer?
            guard CVPixelBufferCreate(nil, expected.width, expected.height, kCVPixelFormatType_32BGRA,
                                      [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made) == kCVReturnSuccess,
                  let buffer = made, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: expected.width, height: expected.height,
                                          bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
            else { return nil }
            context.interpolationQuality = .none
            context.draw(image, in: CGRect(x: 0, y: 0, width: expected.width, height: expected.height))
            return StreamPixels(buffer)
        }

        private func execute(_ tools: NodeTools, _ name: String, _ args: [String: JSONValue]) async -> NodeResult {
            guard let run = tools.run?.id, let control = tools.windowControl, brain.desktop?.authorized == true,
                  !Task.isCancelled else { return .failed("Outside the fixture.") }
            if name == "open_app", let app = args["name"]?.string, focus(app, id: run), let target {
                return NodeResult(text: "Focused \(app).", windowContext: brain.desktop?.context(for: target.pid))
            }
            guard name == "computer", args["live_desktop"]?.bool == true else { return .failed("Unsupported fixture tool.") }
            do {
                let live: @MainActor () -> Bool = { [weak self] in !Task.isCancelled && self?.brain.desktop?.authorized == true }
                return try await control.perform(args, bind: { [self] in
                    try tools.claim($0.pid)
                    return sample($0, binding: true)
                }, rebind: { [self] source in
                    try tools.claim(source.window.pid)
                    guard source.frame != nil else { return sample(source.window, binding: true) }
                    let started = ContinuousClock.now
                    let bound = await videoInput(run: run, action: .null)?.rebind(source, action: args["action"]?["type"]?.string ?? "")
                    emit("bind", ["source": "video", "bound": bound != nil, "ms": Self.ms(ContinuousClock.now - started)])
                    return bound
                }, act: { [self] action, image in
                    if image.frame != nil {
                        guard let input = videoInput(run: run, action: action) else { return .stale }
                        let x = action["x"]?.double ?? 0, y = action["y"]?.double ?? 0
                        let point = VideoInput.point(x, y, in: image)
                        switch action["type"]?.string ?? "" {
                        case "click", "double_click":
                            let button = action["button"]?.string ?? "left"
                            return await input.pointer(.click(point, count: action["type"]?.string == "double_click" ? 2 : 1,
                                                              button: ["right", "middle"].contains(button) ? button : "left"), image: image, live: live)
                        case "scroll":
                            let dy = action["scroll_y"]?.double ?? 0, dx = action["scroll_x"]?.double ?? 0
                            return await input.pointer(.scroll(point, dx: Int(dx / 100), dy: Int(dy / 100)), image: image, live: live)
                        case "move": return await input.pointer(.move(point), image: image, live: live)
                        case "drag":
                            let path = (action["path"]?.array ?? []).compactMap { p -> CGPoint? in
                                guard let x = p["x"]?.double ?? p.array?.first?.double, let y = p["y"]?.double ?? p.array?.last?.double else { return nil }
                                return VideoInput.point(x, y, in: image)
                            }
                            guard path.count >= 2 else { return .failed("A drag needs two points.") }
                            return await input.pointer(.drag(path), image: image, live: live)
                        case "type", "keypress":
                            guard await input.cleared(image, live: live) else { return .stale }
                        default: return .stale
                        }
                    }
                    let id = UUID().uuidString
                    let expiry = Task { [weak self] in
                        do { try await Task.sleep(for: .seconds(4)) } catch { return }
                        self?.cancel(id)
                    }
                    defer { expiry.cancel() }
                    return await withTaskCancellationHandler {
                        await withCheckedContinuation { reply in
                            completions[id] = reply
                            emit("input", ["id": id, "run": run, "pid": image.window.pid, "window_id": image.window.windowID,
                                           "action": action.foundation, "source": "driver"])
                        }
                    } onCancel: {
                        Task { @MainActor [weak self] in self?.cancel(id) }
                    }
                })
            } catch { return .failed("Synthetic window unavailable.") }
        }

        /// The app's own video input checks, with the replay's grants, cover check and posting.
        private func videoInput(run: String, action: JSONValue) -> VideoInput? {
            guard let watch = brain.desktop, let reader = watch.frames else { return nil }
            return VideoInput(reader: reader, watch: watch, granted: { [weak self] in self?.permitted == true },
                              uncovered: { [weak self] _, _ in self?.covered == false },
                              post: { [weak self] input in
                                  guard let self, let target = self.target else { return false }
                                  emit("input", ["id": UUID().uuidString, "run": run, "pid": target.pid, "window_id": target.windowID,
                                                 "action": action.foundation, "source": "video", "points": input.points.map { [$0.x, $0.y] }])
                                  return true
                              })
        }

        private func cancel(_ id: String) {
            guard let pending = completions.removeValue(forKey: id) else { return }
            emit("cancelled", ["id": id])
            pending.resume(returning: .unsure("Synthetic dispatch not confirmed."))
        }
    }
}
#endif
