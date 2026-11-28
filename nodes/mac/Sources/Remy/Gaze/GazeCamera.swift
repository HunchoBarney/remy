#if DEBUG
import AVFoundation
#endif
import CoreGraphics
import Foundation
import Vision

/// The built-in camera, read only while Remy is listening, acting or
/// calibrating. Each frame goes through one Vision face-landmarks request in
/// memory and is dropped; only the FaceSample numbers leave this class.
final class GazeCamera: NSObject, @unchecked Sendable {
    #if DEBUG
    /// Frames per second it reads. The camera may deliver more; the rest are skipped.
    static let rate = 10.0

    private let queue = DispatchQueue(label: "com.karanvirkang.remy.gaze")
    private var session: AVCaptureSession?
    private var onSample: (@Sendable (FaceSample?) -> Void)?
    private var lastRead: TimeInterval = 0

    static var authorized: Bool { AVCaptureDevice.authorizationStatus(for: .video) == .authorized }
    /// A camera it can read now: none on a Mac without one, or with the lid
    /// closed and no external camera.
    private static var device: AVCaptureDevice? {
        AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera, .external], mediaType: .video, position: .unspecified)
            .devices.first { $0.isConnected && !$0.isSuspended }
    }

    static var hasDevice: Bool { device != nil }

    static var status: String {
        if device == nil { return "unavailable" }
        return switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: "allowed"
        case .denied, .restricted: "denied"
        default: "ask"
        }
    }

    /// Starts reading frames; each one reports a face, or nil when none is usable.
    func start(_ onSample: @escaping @Sendable (FaceSample?) -> Void) {
        queue.async {
            self.onSample = onSample
            guard self.session == nil, Self.authorized,
                  let device = Self.device,
                  let input = try? AVCaptureDeviceInput(device: device) else { return }
            let session = AVCaptureSession()
            session.sessionPreset = .vga640x480
            let output = AVCaptureVideoDataOutput()
            output.alwaysDiscardsLateVideoFrames = true
            output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange]
            output.setSampleBufferDelegate(self, queue: self.queue)
            guard session.canAddInput(input), session.canAddOutput(output) else { return }
            session.addInput(input)
            session.addOutput(output)
            if (try? device.lockForConfiguration()) != nil {
                let frame = CMTime(value: 1, timescale: CMTimeScale(Self.rate))
                if device.activeFormat.videoSupportedFrameRateRanges.contains(where: { $0.minFrameDuration <= frame && frame <= $0.maxFrameDuration }) {
                    device.activeVideoMinFrameDuration = frame
                }
                device.unlockForConfiguration()
            }
            self.session = session
            session.startRunning()
        }
    }

    func stop() {
        queue.async {
            self.session?.stopRunning()
            self.session = nil
            self.onSample = nil
        }
    }

    #else
    static let authorized = false
    static let hasDevice = false
    static let status = "unavailable"
    func start(_ onSample: @escaping @Sendable (FaceSample?) -> Void) {}
    func stop() {}
    #endif

    /// One Vision landmarks request on a still, for recorded frames in tests.
    static func face(in image: CGImage, at time: TimeInterval = 0) -> FaceSample? {
        face(VNImageRequestHandler(cgImage: image, orientation: .up), size: CGSize(width: image.width, height: image.height), at: time)
    }

    private static func face(_ handler: VNImageRequestHandler, size: CGSize, at time: TimeInterval) -> FaceSample? {
        let request = VNDetectFaceLandmarksRequest()
        try? handler.perform([request])
        guard let face = request.results?.max(by: { $0.boundingBox.width < $1.boundingBox.width }), let marks = face.landmarks,
              let leftEye = marks.leftEye, let rightEye = marks.rightEye,
              let leftPupil = marks.leftPupil?.pointsInImage(imageSize: size).first,
              let rightPupil = marks.rightPupil?.pointsInImage(imageSize: size).first else { return nil }
        let flip = { (p: CGPoint) in CGPoint(x: p.x, y: size.height - p.y) }
        let box = VNImageRectForNormalizedRect(face.boundingBox, Int(size.width), Int(size.height))
        return FaceSample(leftEye: leftEye.pointsInImage(imageSize: size).map(flip), rightEye: rightEye.pointsInImage(imageSize: size).map(flip),
                          leftPupil: flip(leftPupil), rightPupil: flip(rightPupil),
                          yaw: face.yaw?.doubleValue ?? 0, pitch: face.pitch?.doubleValue ?? 0,
                          face: CGRect(x: box.minX, y: size.height - box.maxY, width: box.width, height: box.height),
                          imageSize: size, time: time)
    }
}

#if DEBUG
extension GazeCamera: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastRead >= 0.9 / Self.rate, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lastRead = now
        onSample?(Self.face(VNImageRequestHandler(cvPixelBuffer: pixels, orientation: .up),
                            size: CGSize(width: CVPixelBufferGetWidth(pixels), height: CVPixelBufferGetHeight(pixels)), at: now))
    }
}
#endif
