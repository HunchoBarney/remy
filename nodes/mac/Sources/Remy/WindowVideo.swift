import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import os

/// ScreenCaptureKit video of the one window a live screen session watches, feeding `WindowStream`: a single-window
/// filter (`desktopIndependentWindow`, so no other window, app or display), no audio, microphone or cursor, at most
/// 30 frames a second and the minimum queue of three. Each callback reads only the frame's status, display time and
/// changed areas; its pixels are never read, kept, written or sent. It never asks for Screen Recording: without the
/// grant already there, or when the window is no longer that app's own on-screen window, no stream starts and the
/// watch keeps sampling as before.
@MainActor
final class WindowVideo: WindowVideoSource {
    /// Off by default; the menu's "Watch the Front Window in Live Sessions" choice, saved per Mac.
    static let enabledKey = "LiveWindowVideo"
    /// The long edge of the stream's frames: only their changed areas are read, so it stays small.
    static let edge = 640
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "window-video")

    private enum Refusal: Error { case grant, window, closed }

    let stream: WindowStream
    private var streams: [UInt64: (capture: SCStream, output: WindowVideoOutput, scale: Double)] = [:]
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
    }

    /// The watch's current surface: its window, or nil when it has none it may observe. A different focused field,
    /// range, count or caret forgets the last change.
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

    func stop() {
        guard stream.active else { return }
        stream.stop()
        focus = nil
        for id in Array(streams.keys) { Task { await close(id) } }
        let report = stream.report
        let p50 = report.latencyP50?.milliseconds ?? -1, p95 = report.latencyP95?.milliseconds ?? -1
        let cadence = report.cadenceP50?.milliseconds ?? -1
        Self.log.notice("window_video frames=\(report.frames, privacy: .public) changes=\(report.changes, privacy: .public) idle=\(report.idle, privacy: .public) late=\(report.late, privacy: .public) coalesced=\(report.coalesced, privacy: .public) opened=\(report.opened, privacy: .public) refused=\(report.refused, privacy: .public) failed=\(report.failed, privacy: .public) latency_p50_ms=\(p50, privacy: .public) latency_p95_ms=\(p95, privacy: .public) cadence_p50_ms=\(cadence, privacy: .public)")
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
        let output = WindowVideoOutput(id: id, deliver: { [weak stream] in stream?.deliver($0) },
                                       ended: { [weak stream] in stream?.ended($0) })
        let capture = SCStream(filter: filter, configuration: Self.configuration(target, scale: scale), delegate: output)
        try capture.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
        streams[id] = (capture, output, scale)
        do {
            try await capture.startCapture()
        } catch {
            if streams.removeValue(forKey: id) != nil { output.mailbox.close() }
            throw error
        }
        guard streams[id] != nil else { throw Refusal.closed }
    }

    func resize(_ target: VideoTarget, id: UInt64) async {
        guard let entry = streams[id] else { return }
        try? await entry.capture.updateConfiguration(Self.configuration(target, scale: entry.scale))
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

    static func configuration(_ target: VideoTarget, scale: Double) -> SCStreamConfiguration {
        let size = target.outputSize(scale: scale, edge: edge)
        let configuration = SCStreamConfiguration()
        configuration.width = size.width
        configuration.height = size.height
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.showsCursor = false
        configuration.capturesAudio = false
        configuration.captureMicrophone = false
        configuration.queueDepth = 3
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        configuration.ignoreShadowsSingleWindow = true
        return configuration
    }
}

/// One stream's callbacks. They run on its own queue and hand at most one waiting frame (`FrameMailbox`) to the main
/// actor; once the stream is closed, nothing more is handed on.
final class WindowVideoOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let id: UInt64
    let queue = DispatchQueue(label: "com.karanvirkang.remy.window-video", qos: .userInteractive)
    let mailbox = FrameMailbox()
    private let deliver: @MainActor @Sendable (VideoFrame) -> Void
    private let ended: @MainActor @Sendable (UInt64) -> Void

    init(id: UInt64, deliver: @escaping @MainActor @Sendable (VideoFrame) -> Void, ended: @escaping @MainActor @Sendable (UInt64) -> Void) {
        self.id = id
        self.deliver = deliver
        self.ended = ended
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let frame = Self.frame(sampleBuffer, stream: id), mailbox.put(frame) else { return }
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

    /// The frame's status, display time and changed areas from its attachments; the image buffer is never touched.
    static func frame(_ buffer: CMSampleBuffer, stream: UInt64) -> VideoFrame? {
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
        let dirty = (attachments[.dirtyRects] as? [NSDictionary] ?? [])
            .compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
            .reduce(nil as CGRect?) { $0?.union($1) ?? $1 }
        return VideoFrame(stream: stream, status: kind, displayed: displayed(attachments[.displayTime] as? UInt64), dirty: dirty)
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
