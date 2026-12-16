import Accelerate
import ApplicationServices
import CoreGraphics
import CoreMedia
import CoreVideo
import CryptoKit
import Foundation
import ImageIO
import ScreenCaptureKit
import os

/// ScreenCaptureKit video of the one window a live screen session watches, feeding `WindowStream`: a single-window
/// filter (`desktopIndependentWindow`, so no other window, app or display), no audio, microphone or cursor, 32-bit BGRA
/// in sRGB at the window's native pixels (long edge capped at `maxEdge`), at most 30 frames a second. Each Complete
/// callback hands on its retained pixel buffer and what it says about it; nothing is copied, logged, written or sent,
/// and only the current view's buffer is kept. It never asks for Screen Recording: without the grant already there, the
/// consent gate (`captured`), or when the window is no longer that app's own on-screen window, no stream starts, every
/// read returns nil and the watch keeps sampling as before.
@MainActor
final class WindowVideo: WindowVideoSource {
    /// Off by default; the menu's "Watch the Front Window in Live Sessions" choice, saved per Mac.
    static let enabledKey = "LiveWindowVideo"
    /// The long edge of the stream's frames: a window's native pixels up to this size, scaled to fit above it.
    static let maxEdge = 3072
    /// Callback frames ScreenCaptureKit may queue: the stream holds at most one current view, one waiting frame and
    /// `WindowStream.jobs` jobs' worth of buffers, which leaves the system at least one to render into.
    static let queueDepth = 6
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "window-video")

    private enum Refusal: Error { case grant, window, closed }

    let stream: WindowStream
    private var streams: [UInt64: (capture: SCStream, output: WindowVideoOutput, scale: Double, filter: SCContentFilter)] = [:]
    private var closed: Set<UInt64> = []
    private var focus: WindowFocus?

    var changed: (() -> Void)? {
        get { stream.changed }
        set { stream.changed = newValue }
    }

    /// Only the installed app streams: its embedded driver answers to the same app for macOS's one-time direct capture
    /// alert, so the driver's first capture this session shows it was already answered.
    static var packaged: Bool { CuaDependency.bundledExecutable != nil }

    /// A video for one live screen session when it is turned on; nil keeps the session on its existing sampling.
    static func make(permitted: @escaping @MainActor () -> Bool, defaults: UserDefaults = .standard) -> WindowVideo? {
        packaged && defaults.bool(forKey: enabledKey) ? WindowVideo(permitted: permitted) : nil
    }

    static func option(defaults: UserDefaults = .standard, session: Bool) -> WindowVideoOption {
        WindowVideoOption(chosen: defaults.bool(forKey: enabledKey), screen: CGPreflightScreenCaptureAccess(),
                          accessibility: AXIsProcessTrusted(), packaged: packaged, session: session)
    }

    init(permitted: @escaping @MainActor () -> Bool) {
        stream = WindowStream(permitted: permitted)
        stream.source = self
        stream.visible = Self.onScreen
        Self.prepare(stream)
    }

    /// The app's own identity, encoding and scaling of a stream's views.
    static func prepare(_ stream: WindowStream) {
        stream.identify = { VideoIdentity.of($0, using: SHA256Digest.self) }
        stream.encode = { WindowVideo.encode($0, $1) }
        stream.scale = { WindowVideo.scaled($0, maxEdge: $1) }
    }

    #if DEBUG
    /// A video whose frames come from `source` instead of ScreenCaptureKit, for the DEBUG desktop replay: every read,
    /// identity, encoding, binding and input check is the app's own; only the frames, the one-shot captures and whether
    /// the window is on screen come from the replay. `make` and its packaging and permission gate are unchanged.
    init(permitted: @escaping @MainActor () -> Bool, replaying source: WindowVideoSource, visible: @escaping @MainActor (VideoTarget) -> Bool) {
        stream = WindowStream(permitted: permitted)
        stream.source = source
        stream.visible = visible
        Self.prepare(stream)
    }
    #endif

    /// The watch's current surface: its window, or nil when it has none it may observe. A different focused field,
    /// range, count or caret forgets the last change and view.
    func follow(_ surface: LiveWindow.Surface?) {
        guard let surface else {
            focus = nil
            stream.follow(nil)
            return
        }
        let moved = focus.map { !$0.matches(surface.focus) } ?? false
        focus = surface.focus
        let window = surface.window
        stream.follow(VideoTarget(pid: window.pid, windowID: window.windowID, frame: window.frame), focusChanged: moved)
    }

    /// The watch's own driver capture landed (see `WindowStream.captured`).
    func captured() { stream.captured() }

    func latest(maxAge: Duration) -> VideoObservation? { stream.latest(maxAge: maxAge) }

    func current(after: ContinuousClock.Instant, within: Duration) async -> VideoObservation? {
        await stream.current(after: after, within: within)
    }

    func still(_ view: VideoView, after: ContinuousClock.Instant) -> Bool { stream.still(view, after: after) }

    var available: Bool { stream.available }

    func fresh() async -> VideoObservation? { await stream.fresh() }

    func identity(_ view: VideoView) async -> VideoIdentity? { await stream.identity(view) }

    func encoded(_ view: VideoView, maxEdge: Int = 1280, format: VideoFormat = .png) async -> EncodedView? {
        await stream.encoded(view, maxEdge: maxEdge, format: format)
    }

    func stop() {
        guard stream.active else { return }
        stream.stop()
        focus = nil
        for id in Array(streams.keys) { Task { await close(id) } }
        let report = stream.report
        let p50 = report.latencyP50?.milliseconds ?? -1, p95 = report.latencyP95?.milliseconds ?? -1
        let cadence = report.cadenceP50?.milliseconds ?? -1
        Self.log.notice("window_video frames=\(report.frames, privacy: .public) changes=\(report.changes, privacy: .public) views=\(report.views, privacy: .public) rejected=\(report.rejected, privacy: .public) idle=\(report.idle, privacy: .public) late=\(report.late, privacy: .public) coalesced=\(report.coalesced, privacy: .public) opened=\(report.opened, privacy: .public) refused=\(report.refused, privacy: .public) failed=\(report.failed, privacy: .public) latency_p50_ms=\(p50, privacy: .public) latency_p95_ms=\(p95, privacy: .public) cadence_p50_ms=\(cadence, privacy: .public)")
    }

    func open(_ target: VideoTarget, id: UInt64) async throws {
        defer { closed.remove(id) }
        guard CGPreflightScreenCaptureAccess() else { throw Refusal.grant }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard !closed.contains(id), stream.active, CGPreflightScreenCaptureAccess() else { throw Refusal.closed }
        guard let window = content.windows.first(where: { Int($0.windowID) == target.windowID }),
              let app = window.owningApplication, app.processID == target.pid,
              app.processID != ProcessInfo.processInfo.processIdentifier,
              !NodeTools.passwordManagers.contains(app.bundleIdentifier),
              window.windowLayer == 0, window.isOnScreen else { throw Refusal.window }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = Double(filter.pointPixelScale)
        let expected = VideoExpectation(target: target, scale: scale, maxEdge: Self.maxEdge)
        let output = WindowVideoOutput(id: id, expected: expected, deliver: { [weak stream] in stream?.deliver($0) },
                                       ended: { [weak stream] in stream?.ended($0) })
        let capture = SCStream(filter: filter, configuration: Self.configuration(expected), delegate: output)
        try capture.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
        streams[id] = (capture, output, scale, filter)
        do {
            try await capture.startCapture()
        } catch {
            if streams.removeValue(forKey: id) != nil { output.mailbox.close() }
            throw error
        }
        guard streams[id] != nil else { throw Refusal.closed }
    }

    /// Frames already queued at the old size no longer match and are refused, so nothing is shown until the new size lands.
    func resize(_ target: VideoTarget, id: UInt64) async {
        guard let entry = streams[id] else { return }
        let expected = VideoExpectation(target: target, scale: entry.scale, maxEdge: Self.maxEdge)
        entry.output.expect(expected)
        try? await entry.capture.updateConfiguration(Self.configuration(expected))
    }

    func snapshot(id: UInt64) async -> VideoFrame? {
        guard let entry = streams[id], CGPreflightScreenCaptureAccess() else { return nil }
        let expected = entry.output.expectation
        let started = ContinuousClock.now
        guard let buffer = try? await SCScreenshotManager.captureSampleBuffer(contentFilter: entry.filter,
                                                                               configuration: Self.configuration(expected)),
              streams[id] != nil else { return nil }
        return WindowVideoOutput.still(buffer, stream: id, expected: expected, at: started)
    }

    func close(_ id: UInt64) async {
        guard let entry = streams.removeValue(forKey: id) else {
            closed.insert(id)
            return
        }
        entry.output.mailbox.close()
        try? entry.capture.removeStreamOutput(entry.output, type: .screen)
        try? await entry.capture.stopCapture()
    }

    static func configuration(_ expected: VideoExpectation) -> SCStreamConfiguration {
        let configuration = SCStreamConfiguration()
        configuration.width = expected.width
        configuration.height = expected.height
        configuration.scalesToFit = expected.contentScale < 1
        configuration.preservesAspectRatio = true
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.colorSpaceName = CGColorSpace.sRGB
        configuration.captureDynamicRange = .SDR
        configuration.showsCursor = false
        configuration.capturesAudio = false
        configuration.captureMicrophone = false
        configuration.queueDepth = queueDepth
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        configuration.ignoreShadowsSingleWindow = true
        return configuration
    }

    /// Whether the window is still that app's, on screen in the current Space: a window on another Space can stream
    /// blank Complete frames.
    static func onScreen(_ target: VideoTarget) -> Bool {
        guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(target.windowID)) as? [[CFString: Any]])?.first
        else { return false }
        return (info[kCGWindowNumber] as? Int) == target.windowID && (info[kCGWindowOwnerPID] as? Int32) == target.pid
            && (info[kCGWindowIsOnscreen] as? Bool) == true
    }

    /// `pixels` shrunk with Accelerate (Lanczos) to the same size `VideoBitmap.downscaled` gives, tightly packed BGRA.
    nonisolated static func scaled(_ pixels: VideoPixels, maxEdge: Int) -> VideoBitmap? {
        let width = pixels.width, height = pixels.height
        guard width > 0, height > 0, maxEdge > 0 else { return nil }
        let factor = min(1, Double(maxEdge) / Double(max(width, height)))
        let outWidth = max(1, Int((Double(width) * factor).rounded())), outHeight = max(1, Int((Double(height) * factor).rounded()))
        var out = [UInt8](repeating: 0, count: outWidth * outHeight * 4)
        let scaled = pixels.read { bytes, stride -> Bool in
            guard stride >= width * 4, bytes.count >= stride * (height - 1) + width * 4, let base = bytes.baseAddress else { return false }
            var source = vImage_Buffer(data: UnsafeMutableRawPointer(mutating: base), height: vImagePixelCount(height),
                                       width: vImagePixelCount(width), rowBytes: stride)
            return out.withUnsafeMutableBytes { target -> Bool in
                var destination = vImage_Buffer(data: target.baseAddress, height: vImagePixelCount(outHeight),
                                                width: vImagePixelCount(outWidth), rowBytes: outWidth * 4)
                return vImageScale_ARGB8888(&source, &destination, nil, vImage_Flags(kvImageNoFlags)) == kvImageNoError
            }
        } ?? false
        return scaled ? VideoBitmap(width: outWidth, height: outHeight, bytes: out) : nil
    }

    /// sRGB PNG or JPEG of a downscaled view, in memory only.
    nonisolated static func encode(_ bitmap: VideoBitmap, _ format: VideoFormat) -> Data? {
        let info = CGBitmapInfo(rawValue: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB), let provider = CGDataProvider(data: Data(bitmap.bytes) as CFData),
              let image = CGImage(width: bitmap.width, height: bitmap.height, bitsPerComponent: 8, bitsPerPixel: 32,
                                  bytesPerRow: bitmap.width * 4, space: space, bitmapInfo: info, provider: provider, decode: nil,
                                  shouldInterpolate: false, intent: .defaultIntent) else { return nil }
        let type: CFString, options: [CFString: Any]
        switch format {
        case .png:
            (type, options) = ("public.png" as CFString, [:])
        case .jpeg(let quality):
            (type, options) = ("public.jpeg" as CFString, [kCGImageDestinationLossyCompressionQuality: Double(min(100, max(1, quality))) / 100])
        }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}

/// SHA-256 for `VideoIdentity`.
struct SHA256Digest: VideoDigest {
    private var hasher = SHA256()

    init() {}

    mutating func update(_ bytes: UnsafeRawBufferPointer) { hasher.update(bufferPointer: bytes) }

    mutating func finish() -> [UInt8] { Array(hasher.finalize()) }
}

/// One stream frame's retained BGRA buffer, read under a read-only lock.
final class StreamPixels: VideoPixels, @unchecked Sendable {
    private let buffer: CVPixelBuffer
    let width: Int
    let height: Int

    init?(_ buffer: CVPixelBuffer) {
        guard !CVPixelBufferIsPlanar(buffer) else { return nil }
        self.buffer = buffer
        width = CVPixelBufferGetWidth(buffer)
        height = CVPixelBufferGetHeight(buffer)
    }

    func read<R>(_ body: (UnsafeRawBufferPointer, Int) throws -> R) rethrows -> R? {
        guard CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        return try body(UnsafeRawBufferPointer(start: base, count: stride * height), stride)
    }
}

/// One stream's callbacks. They run on its own queue and hand at most one waiting frame (`FrameMailbox`) to the main
/// actor; once the stream is closed, nothing more is handed on.
final class WindowVideoOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let id: UInt64
    let queue = DispatchQueue(label: "com.karanvirkang.remy.window-video", qos: .userInteractive)
    let mailbox = FrameMailbox()
    private let lock = NSLock()
    private var expected: VideoExpectation
    private let deliver: @MainActor @Sendable (VideoFrame) -> Void
    private let ended: @MainActor @Sendable (UInt64) -> Void

    init(id: UInt64, expected: VideoExpectation, deliver: @escaping @MainActor @Sendable (VideoFrame) -> Void,
         ended: @escaping @MainActor @Sendable (UInt64) -> Void) {
        self.id = id
        self.expected = expected
        self.deliver = deliver
        self.ended = ended
    }

    var expectation: VideoExpectation {
        lock.lock()
        defer { lock.unlock() }
        return expected
    }

    func expect(_ next: VideoExpectation) {
        lock.lock()
        expected = next
        lock.unlock()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        lock.lock()
        let expected = expected
        lock.unlock()
        guard type == .screen, let frame = Self.frame(sampleBuffer, stream: id, expected: expected), mailbox.put(frame) else { return }
        DispatchQueue.main.async { [mailbox, deliver] in
            guard let frame = mailbox.take() else { return }
            MainActor.assumeIsolated { deliver(frame) }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        mailbox.close()
        DispatchQueue.main.async { [id, ended] in
            MainActor.assumeIsolated { ended(id) }
        }
    }

    /// The frame's status, display time, changed areas and, for a Complete frame, its retained buffer and what the
    /// callback says about it. An empty changed-area list is an empty rect; a missing one is nil.
    static func frame(_ buffer: CMSampleBuffer, stream: UInt64, expected: VideoExpectation) -> VideoFrame? {
        let heard = ContinuousClock.now
        guard buffer.isValid,
              let attachments = (CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = attachments[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return nil }
        let kind: VideoFrame.Status
        switch status {
        case .complete: kind = .complete
        case .idle: kind = .idle
        case .blank: kind = .blank
        case .suspended: kind = .suspended
        case .started: kind = .started
        case .stopped: kind = .stopped
        @unknown default: return nil
        }
        let dirty = (attachments[.dirtyRects] as? [NSDictionary]).map { rects in
            rects.compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }.reduce(CGRect.zero) { $0.isEmpty ? $1 : $0.union($1) }
        }
        var frame = VideoFrame(stream: stream, status: kind, displayed: displayed(attachments[.displayTime] as? UInt64), dirty: dirty, heard: heard)
        if kind == .complete, let image = CMSampleBufferGetImageBuffer(buffer), let pixels = StreamPixels(image) {
            func number(_ key: SCStreamFrameInfo) -> Double? { (attachments[key] as? NSNumber)?.doubleValue }
            func rect(_ key: SCStreamFrameInfo) -> CGRect? {
                (attachments[key] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
            }
            frame.pixels = pixels
            frame.info = VideoFrameInfo(expected: expected, bgra: CVPixelBufferGetPixelFormatType(image) == kCVPixelFormatType_32BGRA,
                                        contentScale: number(.contentScale), scaleFactor: number(.scaleFactor),
                                        contentRect: rect(.contentRect), screenRect: rect(.screenRect))
        }
        return frame
    }

    /// A one-shot capture as a Complete frame: its pixels, captured after `at` (when it counts as shown and heard, never
    /// later), with whatever the buffer says about them.
    static func still(_ buffer: CMSampleBuffer, stream: UInt64, expected: VideoExpectation, at: ContinuousClock.Instant) -> VideoFrame? {
        guard buffer.isValid, let image = CMSampleBufferGetImageBuffer(buffer), let pixels = StreamPixels(image) else { return nil }
        let attachments = (CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first ?? [:]
        func number(_ key: SCStreamFrameInfo) -> Double? { (attachments[key] as? NSNumber)?.doubleValue }
        func rect(_ key: SCStreamFrameInfo) -> CGRect? {
            (attachments[key] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
        }
        var frame = VideoFrame(stream: stream, status: .complete, displayed: at, dirty: nil, heard: at)
        frame.pixels = pixels
        frame.info = VideoFrameInfo(expected: expected, bgra: CVPixelBufferGetPixelFormatType(image) == kCVPixelFormatType_32BGRA,
                                    contentScale: number(.contentScale), scaleFactor: number(.scaleFactor),
                                    contentRect: rect(.contentRect), screenRect: rect(.screenRect))
        return frame
    }

    private static let timebase: mach_timebase_info_data_t = {
        var info = mach_timebase_info_data_t()
        _ = mach_timebase_info(&info)
        return info
    }()

    /// When a frame with this host (`mach_absolute_time`) display time was on screen, on the watch's clock.
    static func displayed(_ host: UInt64?) -> ContinuousClock.Instant {
        let now = ContinuousClock.now, current = mach_absolute_time()
        guard let host, host > 0, host <= current, timebase.denom > 0 else { return now }
        let scaled = (current - host).multipliedReportingOverflow(by: UInt64(timebase.numer))
        guard !scaled.overflow else { return now - .seconds(3600) }
        return now - .nanoseconds(Int64(clamping: scaled.partialValue / UInt64(timebase.denom)))
    }
}
