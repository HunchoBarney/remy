import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import Testing
@testable import Remy

/// The macOS half of the latest-frame path with real CoreVideo buffers and ImageIO, and no capture: the SHA-256 identity
/// of a locked CVPixelBuffer, the encoder's exact PNG pixels, and the stream configuration. No permission is used.
struct WindowVideoPixelTests {
    private final class Padded: VideoPixels, @unchecked Sendable {
        let width: Int
        let height: Int
        let stride: Int
        let bytes: [UInt8]

        init(width: Int, height: Int, padding: Int, fill: (Int, Int) -> [UInt8]) {
            self.width = width
            self.height = height
            stride = width * 4 + padding
            var bytes = [UInt8](repeating: 0xA5, count: stride * height)
            for y in 0..<height {
                for x in 0..<width { bytes.replaceSubrange(y * stride + x * 4..<y * stride + x * 4 + 4, with: fill(x, y)) }
            }
            self.bytes = bytes
        }

        func read<R>(_ body: (UnsafeRawBufferPointer, Int) throws -> R) rethrows -> R? {
            try bytes.withUnsafeBytes { try body($0, stride) }
        }
    }

    private static func pattern(_ x: Int, _ y: Int) -> [UInt8] { [UInt8(x & 0xFF), UInt8(y & 0xFF), UInt8((x + y) & 0xFF), 255] }

    private static func buffer(width: Int, height: Int, format: OSType = kCVPixelFormatType_32BGRA) throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
        #expect(CVPixelBufferCreate(kCFAllocatorDefault, width, height, format, attributes, &made) == kCVReturnSuccess)
        let buffer = try #require(made)
        guard format == kCVPixelFormatType_32BGRA else { return buffer }
        CVPixelBufferLockBaseAddress(buffer, [])
        let base = try #require(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        for y in 0..<height {
            for x in 0..<width {
                for (i, value) in pattern(x, y).enumerated() { base[y * stride + x * 4 + i] = value }
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        return buffer
    }

    @Test func aCoreVideoBufferHasTheSameIdentityAsItsPixelsWithAnyPadding() throws {
        let native = try Self.buffer(width: 130, height: 41)
        let pixels = try #require(StreamPixels(native))
        #expect(pixels.width == 130 && pixels.height == 41)
        let identity = try #require(VideoIdentity.of(pixels, using: SHA256Digest.self))
        #expect(identity.digest.count == 32)
        let padded = Padded(width: 130, height: 41, padding: 24, fill: Self.pattern)
        #expect(VideoIdentity.of(padded, using: SHA256Digest.self) == identity)
        let changed = Padded(width: 130, height: 41, padding: 24) { x, y in x == 64 && y == 20 ? [0, 0, 0, 255] : Self.pattern(x, y) }
        #expect(VideoIdentity.of(changed, using: SHA256Digest.self) != identity)
        let planar = try Self.buffer(width: 64, height: 32, format: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        #expect(StreamPixels(planar) == nil)
    }

    @Test func theEncoderWritesExactSRGBPixelsAtTheDownscaledSize() throws {
        let native = try Self.buffer(width: 128, height: 80)
        let pixels = try #require(StreamPixels(native))
        let bitmap = try #require(VideoBitmap.downscaled(pixels, maxEdge: 64))
        let png = try #require(WindowVideo.encode(bitmap, .png))
        let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
        let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        #expect(image.width == 64 && image.height == 40)
        var rgba = [UInt8](repeating: 0, count: 64 * 40 * 4)
        let drawn = rgba.withUnsafeMutableBytes { raw -> Bool in
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: raw.baseAddress, width: 64, height: 40, bitsPerComponent: 8, bytesPerRow: 64 * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 64, height: 40))
            return true
        }
        #expect(drawn)
        let at = (3 * 64 + 5) * 4
        let bgra = Array(bitmap.bytes[at..<at + 4])
        #expect(Array(rgba[at..<at + 4]) == [bgra[2], bgra[1], bgra[0], 255])
        let jpeg = try #require(WindowVideo.encode(bitmap, .jpeg(quality: 70)))
        #expect(jpeg.prefix(2) == Data([0xFF, 0xD8]))
    }

    @MainActor
    @Test func theStreamIsConfiguredForOneOpaqueSRGBWindowWithoutCursorOrSound() {
        let target = VideoTarget(pid: 9, windowID: 10, frame: CGRect(x: 0, y: 0, width: 800, height: 500))
        let native = WindowVideo.configuration(VideoExpectation(target: target, scale: 2, maxEdge: WindowVideo.maxEdge))
        #expect(native.width == 1600 && native.height == 1000)
        #expect(!native.scalesToFit)
        #expect(native.pixelFormat == kCVPixelFormatType_32BGRA)
        #expect(native.colorSpaceName == CGColorSpace.sRGB)
        #expect(!native.showsCursor && !native.capturesAudio && !native.captureMicrophone)
        #expect(native.queueDepth == WindowVideo.queueDepth)
        let huge = WindowVideo.configuration(VideoExpectation(target: VideoTarget(pid: 9, windowID: 10, frame: CGRect(x: 0, y: 0, width: 3000, height: 1500)),
                                                              scale: 2, maxEdge: WindowVideo.maxEdge))
        #expect(huge.width == 3072 && huge.height == 1536 && huge.scalesToFit)
    }
}
