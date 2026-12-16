import Foundation

/// The BGRA pixels of one stream frame, readable only inside `WindowStream` and the jobs it runs for its current view.
protocol VideoPixels: AnyObject, Sendable {
    var width: Int { get }
    var height: Int { get }
    /// Calls `body` with the 32-bit BGRA bytes and the row stride while they are readable; nil when they can't be read.
    func read<R>(_ body: (UnsafeRawBufferPointer, Int) throws -> R) rethrows -> R?
}

/// Which stream and which of its scope epochs a view belongs to.
struct VideoScope: Hashable, Sendable {
    let stream: UInt64
    let epoch: Int
}

/// Where a view's pixels sit: the followed window's frame in global points and the view's native pixel size.
struct VideoGeometry: Equatable, Sendable {
    let window: CGRect
    let width: Int
    let height: Int

    var scale: Double { Double(width) / Double(window.width) }

    func pixel(for point: CGPoint) -> CGPoint {
        CGPoint(x: (Double(point.x) - Double(window.minX)) * scale, y: (Double(point.y) - Double(window.minY)) * scale)
    }

    func point(forPixel pixel: CGPoint) -> CGPoint {
        CGPoint(x: Double(window.minX) + Double(pixel.x) / scale, y: Double(window.minY) + Double(pixel.y) / scale)
    }
}

/// One trusted frame of the followed window, as a token: it carries no pixels, so holding views retains no buffers.
struct VideoView: Hashable, Sendable {
    let scope: VideoScope
    let sequence: Int
    let presented: ContinuousClock.Instant
    let target: VideoTarget
    let geometry: VideoGeometry

    func hash(into hasher: inout Hasher) {
        hasher.combine(scope)
        hasher.combine(sequence)
    }
}

/// A view and the last stream callback that proved its content was still what the window shows.
struct VideoObservation: Equatable, Sendable {
    let view: VideoView
    let verified: ContinuousClock.Instant
}

/// The exact content of a view: a digest of its width, height and each row's visible BGRA bytes (never row padding).
struct VideoIdentity: Hashable, Sendable {
    let width: Int
    let height: Int
    let digest: [UInt8]
}

/// What computes `VideoIdentity.digest`: SHA-256 in the app.
protocol VideoDigest {
    init()
    mutating func update(_ bytes: UnsafeRawBufferPointer)
    mutating func finish() -> [UInt8]
}

extension VideoIdentity {
    static func of<D: VideoDigest>(_ pixels: VideoPixels, using _: D.Type) -> VideoIdentity? {
        let width = pixels.width, height = pixels.height
        guard width > 0, height > 0 else { return nil }
        return pixels.read { bytes, stride -> VideoIdentity? in
            guard stride >= width * 4, bytes.count >= stride * (height - 1) + width * 4 else { return nil }
            var digest = D()
            let header = [UInt64(width).littleEndian, UInt64(height).littleEndian]
            header.withUnsafeBytes { digest.update($0) }
            for row in 0..<height {
                digest.update(UnsafeRawBufferPointer(rebasing: bytes[(row * stride)..<(row * stride + width * 4)]))
            }
            return VideoIdentity(width: width, height: height, digest: digest.finish())
        } ?? nil
    }
}

enum VideoFormat: Hashable, Sendable {
    case png
    case jpeg(quality: Int)
}

/// Tightly packed 32-bit BGRA pixels, what an encoder receives.
struct VideoBitmap: Equatable, Sendable {
    let width: Int
    let height: Int
    let bytes: [UInt8]

    /// `pixels` shrunk by area averaging until the long edge is at most `maxEdge` (copied as they are when they fit).
    static func downscaled(_ pixels: VideoPixels, maxEdge: Int) -> VideoBitmap? {
        let width = pixels.width, height = pixels.height
        guard width > 0, height > 0, maxEdge > 0 else { return nil }
        let factor = min(1, Double(maxEdge) / Double(max(width, height)))
        let outWidth = max(1, Int((Double(width) * factor).rounded())), outHeight = max(1, Int((Double(height) * factor).rounded()))
        return pixels.read { bytes, stride -> VideoBitmap? in
            guard stride >= width * 4, bytes.count >= stride * (height - 1) + width * 4 else { return nil }
            var out = [UInt8](repeating: 0, count: outWidth * outHeight * 4)
            out.withUnsafeMutableBufferPointer { target in
                for y in 0..<outHeight {
                    let y0 = y * height / outHeight, y1 = max(y0 + 1, (y + 1) * height / outHeight)
                    for x in 0..<outWidth {
                        let x0 = x * width / outWidth, x1 = max(x0 + 1, (x + 1) * width / outWidth)
                        var b = 0, g = 0, r = 0, a = 0
                        for sy in y0..<y1 {
                            var at = sy * stride + x0 * 4
                            for _ in x0..<x1 {
                                b += Int(bytes[at]); g += Int(bytes[at + 1]); r += Int(bytes[at + 2]); a += Int(bytes[at + 3])
                                at += 4
                            }
                        }
                        let count = (y1 - y0) * (x1 - x0), half = count / 2, o = (y * outWidth + x) * 4
                        target[o] = UInt8((b + half) / count)
                        target[o + 1] = UInt8((g + half) / count)
                        target[o + 2] = UInt8((r + half) / count)
                        target[o + 3] = UInt8((a + half) / count)
                    }
                }
            }
            return VideoBitmap(width: outWidth, height: outHeight, bytes: out)
        } ?? nil
    }
}

/// A view encoded on demand: sRGB, area-averaged to the requested long edge.
struct EncodedView: Sendable {
    let view: VideoView
    let format: VideoFormat
    let data: Data
    let width: Int
    let height: Int

    var scale: Double { Double(width) / Double(view.geometry.window.width) }
}

/// What a stream was configured to deliver for its window, stamped on each frame by the callback.
struct VideoExpectation: Equatable, Sendable {
    let width: Int
    let height: Int
    /// Pixels per point of the source (the filter's `pointPixelScale`).
    let scale: Double
    /// The scale the stream applies to fit the window into `width` x `height`: 1 unless the long edge was capped.
    let contentScale: Double
    /// The window's size in points.
    let size: CGSize

    init(target: VideoTarget, scale: Double, maxEdge: Int) {
        let pixels = target.outputSize(scale: scale, edge: Int.max / 4)
        let capped = target.outputSize(scale: scale, edge: maxEdge)
        width = capped.width
        height = capped.height
        self.scale = max(1, scale)
        contentScale = Double(max(capped.width, capped.height)) / Double(max(pixels.width, pixels.height))
        size = target.frame.size
    }
}

/// What a Complete callback said about its frame, beside its pixels.
struct VideoFrameInfo: Equatable, Sendable {
    let expected: VideoExpectation
    let bgra: Bool
    let contentScale: Double?
    let scaleFactor: Double?
    let contentRect: CGRect?
    let screenRect: CGRect?

    /// Whether `pixels` are exactly the configured whole window: BGRA at the configured size, not shrunk or cropped, at
    /// the source's scale. `contentRect` may come in pixels or points. `screenRect` is kept for diagnostics only: its
    /// meaning for a single-window filter (window or display) is for the Mac to confirm, and window moves already end
    /// the scope through `follow`.
    func accepts(_ pixels: VideoPixels) -> Bool {
        guard contentScale != nil, scaleFactor != nil, contentRect != nil else { return false }
        return acceptsStill(pixels)
    }

    /// The same check for a one-shot capture through the stream's filter and configuration, whose buffer may not describe
    /// itself: BGRA at exactly the configured size, and whatever it does say must match.
    func acceptsStill(_ pixels: VideoPixels) -> Bool {
        guard bgra, pixels.width == expected.width, pixels.height == expected.height else { return false }
        if let contentScale, abs(contentScale - expected.contentScale) > 0.01 { return false }
        if let scaleFactor, abs(scaleFactor - expected.scale) > 0.001 { return false }
        guard let contentRect else { return true }
        guard abs(Double(contentRect.minX)) <= 1, abs(Double(contentRect.minY)) <= 1 else { return false }
        let units: [Double] = [1, expected.contentScale * expected.scale]
        return units.contains { unit in
            let width = Double(contentRect.width) * unit, height = Double(contentRect.height) * unit
            return abs(width - Double(expected.width)) <= 1 && abs(height - Double(expected.height)) <= 1
        }
    }
}
