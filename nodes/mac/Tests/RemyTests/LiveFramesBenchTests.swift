import CoreVideo
import CryptoKit
import Foundation
import Testing
@testable import Remy

/// Apple-side cost of the video's on-demand work on this Mac, with real IOSurface buffers and no capture: the identity
/// digest, the area-averaged downscale, ImageIO PNG and JPEG, and the watch's own view check. Opt-in (REMY_FRAME_BENCH=1);
/// it writes one JSON line per case to $TMPDIR/remy-frame-bench.jsonl and asserts nothing about speed.
struct LiveFramesBenchTests {
    private static func buffer(width: Int, height: Int, document: Bool) throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
        #expect(CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, attributes, &made) == kCVReturnSuccess)
        let buffer = try #require(made)
        CVPixelBufferLockBaseAddress(buffer, [])
        let base = try #require(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        var seed: UInt32 = 0x9E3779B9
        for y in 0..<height {
            for x in 0..<width {
                let o = y * stride + x * 4
                if document {
                    seed = seed &* 1_664_525 &+ 1_013_904_223
                    let ink = (y % 28) < 16 && (x % 9) < 6 && (seed >> 28) < 9
                    let value: UInt8 = ink ? 30 : (y < 90 ? 236 : 255)
                    base[o] = value; base[o + 1] = value; base[o + 2] = value; base[o + 3] = 255
                } else {
                    base[o] = UInt8(x & 0xFF); base[o + 1] = UInt8(y & 0xFF); base[o + 2] = UInt8((x ^ y) & 0xFF); base[o + 3] = 255
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        return buffer
    }

    private static func time<T>(_ runs: Int, _ work: () -> T?) -> (ms: [Double], value: T?) {
        var times: [Double] = [], value: T?
        for _ in 0..<runs {
            let start = ContinuousClock.now
            value = work()
            times.append(Double((ContinuousClock.now - start).components.attoseconds) / 1e15 + Double((ContinuousClock.now - start).components.seconds) * 1000)
        }
        return (times.sorted(), value)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMY_FRAME_BENCH"] == "1"),
          arguments: [(2560, 1600, true), (2560, 1600, false), (3024, 1890, true), (1440, 900, true)])
    func measureTheVideosOnDemandWork(_ width: Int, _ height: Int, _ document: Bool) async throws {
        try await Task.detached(priority: .userInitiated) { try Self.measure(width, height, document) }.value
    }

    private static func measure(_ width: Int, _ height: Int, _ document: Bool) throws {
        let native = try Self.buffer(width: width, height: height, document: document)
        let pixels = try #require(StreamPixels(native))
        let runs = 9
        let identity = Self.time(runs) { VideoIdentity.of(pixels, using: SHA256Digest.self) }
        let scaled = Self.time(3) { VideoBitmap.downscaled(pixels, maxEdge: 1280) }
        let accelerated = Self.time(runs) { WindowVideo.scaled(pixels, maxEdge: 1280) }
        let bitmap = try #require(accelerated.value ?? nil)
        #expect(bitmap.width == (scaled.value ?? nil)?.width && bitmap.height == (scaled.value ?? nil)?.height)
        let png = Self.time(runs) { WindowVideo.encode(bitmap, .png) }
        let jpeg = Self.time(runs) { WindowVideo.encode(bitmap, .jpeg(quality: 80)) }
        let data = try #require(png.value ?? nil)
        let window = ObservedWindow(pid: 50, windowID: 301, frame: CGRect(x: 0, y: 0, width: Double(width) / 2, height: Double(height) / 2))
        let frame = LiveFrame(scope: "1.1", sequence: 1, verified: .now, window: window)
        let identityData = Data((identity.value ?? nil)?.digest ?? [1])
        let view = Self.time(runs) { WindowImage(window: window, png: data.base64EncodedString(), frame: frame, identity: identityData) }
        #expect(view.value != nil)
        let p50 = { (t: [Double]) in (t[t.count / 2] * 100).rounded() / 100 }
        let row: [String: Any] = ["width": width, "height": height, "content": document ? "document" : "gradient",
                                  "encoded": [bitmap.width, bitmap.height], "png_bytes": data.count, "jpeg_bytes": (jpeg.value ?? nil)?.count ?? 0,
                                  "identity_ms": p50(identity.ms), "area_average_ms": p50(scaled.ms), "accelerate_scale_ms": p50(accelerated.ms), "png_ms": p50(png.ms), "jpeg_ms": p50(jpeg.ms),
                                  "view_ms": p50(view.ms), "runs": runs]
        let line = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) + Data("\n".utf8)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("remy-frame-bench-2.jsonl")
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(line)
            try handle.close()
        } else {
            try line.write(to: url)
        }
    }
}
