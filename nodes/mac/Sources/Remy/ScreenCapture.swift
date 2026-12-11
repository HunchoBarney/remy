import AppKit
import CoreMedia
import LiveKitWebRTC
import ScreenCaptureKit
import os

final class ScreenFrames: NSObject, SCStreamOutput, SCStreamDelegate {
    private let source: LKRTCVideoSource
    private let capturer: LKRTCVideoCapturer
    private let active = OSAllocatedUnfairLock(initialState: false)
    private let failed: @Sendable () -> Void

    init(source: LKRTCVideoSource, failed: @escaping @Sendable () -> Void) {
        self.source = source
        self.capturer = LKRTCVideoCapturer(delegate: source)
        self.failed = failed
    }

    func enable(_ on: Bool) { active.withLock { $0 = on } }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if active.withLock({ $0 }) { failed() }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid, let image = sample.imageBuffer,
              let values = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = values.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue else { return }
        let time = CMTimeConvertScale(sample.presentationTimeStamp, timescale: 1_000_000_000, method: .default)
        guard time.isNumeric else { return }
        active.withLock { accepting in
            guard accepting else { return }
            let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: image), rotation: ._0, timeStampNs: time.value)
            source.capturer(capturer, didCapture: frame)
        }
    }
}

@MainActor
final class ScreenCapture {
    private let frames: ScreenFrames
    private var stream: SCStream?
    private var stopped = false

    init(source: LKRTCVideoSource, failed: @escaping @Sendable () -> Void) {
        frames = ScreenFrames(source: source, failed: failed)
    }

    static var locallyAvailable: Bool {
        guard CGPreflightScreenCaptureAccess(),
              let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session[kCGSessionOnConsoleKey as String] as? Bool == true && session["CGSSessionScreenIsLocked"] as? Bool != true
    }

    static func permits(bundle: String, name: String, own: String?) -> Bool {
        guard !bundle.isEmpty, bundle != own else { return false }
        let identity = (bundle + " " + name).lowercased()
        return !["remy", "password", "keychain", "1password", "bitwarden", "lastpass", "dashlane", "keepass",
                 "strongbox", "enpass", "keeper", "protonpass", "notificationcenter", "systemsettings",
                 "system preferences", "securityagent", "coreauth", "authorization", "loginwindow",
                 "controlcenter", "usernotification", "screencapture", "sharingview"].contains(where: identity.contains)
    }

    func start() async throws {
        guard Self.locallyAvailable, !stopped else { throw CancellationError() }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard !stopped, Self.locallyAvailable, let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
            throw CancellationError()
        }
        let regular = Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map(\.processIdentifier))
        let applications = content.applications.filter {
            regular.contains($0.processID) && Self.permits(bundle: $0.bundleIdentifier, name: $0.applicationName, own: Bundle.main.bundleIdentifier)
        }
        guard !applications.isEmpty else { throw CancellationError() }
        let filter = SCContentFilter(display: display, including: applications, exceptingWindows: [])
        let config = SCStreamConfiguration()
        let scale = min(1, 1920.0 / Double(display.width))
        config.width = max(2, Int(Double(display.width) * scale) & ~1)
        config.height = max(2, Int(Double(display.height) * scale) & ~1)
        config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.queueDepth = 3
        config.capturesAudio = false
        config.showsCursor = true
        let stream = SCStream(filter: filter, configuration: config, delegate: frames)
        try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: DispatchQueue(label: "remy.screens.frames"))
        self.stream = stream
        frames.enable(true)
        try await stream.startCapture()
        if stopped {
            try? await stream.stopCapture()
            throw CancellationError()
        }
    }

    func stop() {
        stopped = true
        frames.enable(false)
        guard let stream else { return }
        self.stream = nil
        try? stream.removeStreamOutput(frames, type: .screen)
        Task { try? await stream.stopCapture() }
    }
}
