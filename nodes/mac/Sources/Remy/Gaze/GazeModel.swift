import CoreGraphics
import Foundation

/// One face from one camera frame, in image pixels with a top-left origin.
/// Nothing else about the frame is kept.
struct FaceSample: Sendable, Equatable {
    var leftEye: [CGPoint]
    var rightEye: [CGPoint]
    var leftPupil: CGPoint
    var rightPupil: CGPoint
    /// Head pose in radians, as Vision reports it.
    var yaw: Double
    var pitch: Double
    var face: CGRect
    var imageSize: CGSize
    var time: TimeInterval
}

/// What the regression reads from a face: where each pupil sits between its
/// eye corners, how open the eyes are, the head's pose and where the face is
/// in the frame (its width stands in for distance).
enum GazeFeatures {
    static let names = ["pupil x", "pupil y", "openness", "yaw", "pitch", "face x", "face y", "face width"]
    /// The smallest spread each feature is scaled by, so a feature that barely
    /// moved during calibration can't blow up when the head later moves.
    static let minimumSpread = [0.01, 0.01, 0.02, 0.02, 0.02, 0.02, 0.02, 0.01]

    struct Eye {
        var x: Double
        var y: Double
        var openness: Double
        var width: Double
    }

    /// The pupil's offset from the midpoint of the eye corners, in eye widths,
    /// along the corner axis (x) and across it (y).
    static func eye(_ contour: [CGPoint], pupil: CGPoint) -> Eye? {
        guard contour.count >= 4, let a = contour.min(by: { $0.x < $1.x }), let b = contour.max(by: { $0.x < $1.x }) else { return nil }
        let width = Double(hypot(b.x - a.x, b.y - a.y))
        guard width > 4 else { return nil }
        let ux = Double(b.x - a.x) / width, uy = Double(b.y - a.y) / width
        let dx = Double(pupil.x) - Double(a.x + b.x) / 2, dy = Double(pupil.y) - Double(a.y + b.y) / 2
        let across = contour.map { -Double($0.x - a.x) * uy + Double($0.y - a.y) * ux }
        let height = (across.max() ?? 0) - (across.min() ?? 0)
        return Eye(x: (dx * ux + dy * uy) / width, y: (-dx * uy + dy * ux) / width, openness: height / width, width: width)
    }

    /// The feature vector, or nil when the face can't be read: an eye too
    /// small or closed (a blink), or the head turned too far.
    static func of(_ sample: FaceSample) -> [Double]? {
        guard let left = eye(sample.leftEye, pupil: sample.leftPupil), let right = eye(sample.rightEye, pupil: sample.rightPupil),
              left.width >= 8, right.width >= 8, abs(sample.yaw) < 0.45,
              sample.imageSize.width > 0, sample.imageSize.height > 0 else { return nil }
        let openness = (left.openness + right.openness) / 2
        guard openness > 0.12 else { return nil }
        let w = Double(sample.imageSize.width), h = Double(sample.imageSize.height)
        return [(left.x + right.x) / 2, (left.y + right.y) / 2, openness, sample.yaw, sample.pitch,
                Double(sample.face.midX) / w, Double(sample.face.midY) / h, Double(sample.face.width) / w]
    }
}

/// A person's map from features to a point on the display they calibrated on,
/// in display fractions (0 to 1 across, 0 to 1 down). It holds only numbers.
struct GazeCalibration: Codable, Equatable {
    var mean: [Double]
    var spread: [Double]
    /// Ridge weights for x and y; index 0 is the bias.
    var wx: [Double]
    var wy: [Double]
    /// Expected error, one standard deviation, in display fractions.
    var sigmaX: Double
    var sigmaY: Double
    /// The median face width while calibrating, to notice a posture it never saw.
    var faceWidth: Double
    var display: UInt32
    var created: Date

    struct Sample {
        var target: CGPoint
        var features: [Double]
    }

    func point(_ features: [Double]) -> CGPoint {
        let z = [1.0] + features.indices.map { (features[$0] - mean[$0]) / spread[$0] }
        let x = zip(z, wx).reduce(0) { $0 + $1.0 * $1.1 }, y = zip(z, wy).reduce(0) { $0 + $1.0 * $1.1 }
        return CGPoint(x: min(max(x, -0.2), 1.2), y: min(max(y, -0.2), 1.2))
    }

    /// Whether this face sits where it sat while calibrating (within 25% in size).
    func fits(_ features: [Double]) -> Bool {
        guard features.count == GazeFeatures.names.count, faceWidth > 0 else { return false }
        return abs(features[7] / faceWidth - 1) <= 0.25
    }

    /// A ridge regression over standardised features. It needs at least four
    /// distinct targets with five usable frames each.
    static func fit(_ samples: [Sample], display: UInt32, lambda: Double = 1, now: Date = Date()) -> GazeCalibration? {
        let n = GazeFeatures.names.count
        let usable = samples.filter { $0.features.count == n && $0.features.allSatisfy(\.isFinite) }
        let groups = Dictionary(grouping: usable) { "\($0.target.x),\($0.target.y)" }.values.filter { $0.count >= 5 }
        guard groups.count >= 4 else { return nil }
        let rows = groups.flatMap { $0 }
        let mean = (0..<n).map { j in rows.reduce(0) { $0 + $1.features[j] } / Double(rows.count) }
        let spread = (0..<n).map { j in
            max(GazeFeatures.minimumSpread[j], (rows.reduce(0) { $0 + pow($1.features[j] - mean[j], 2) } / Double(rows.count)).squareRoot())
        }
        let x = rows.map { r in [1.0] + (0..<n).map { (r.features[$0] - mean[$0]) / spread[$0] } }
        guard let wx = ridge(x, rows.map { Double($0.target.x) }, lambda), let wy = ridge(x, rows.map { Double($0.target.y) }, lambda) else { return nil }
        var calibration = GazeCalibration(mean: mean, spread: spread, wx: wx, wy: wy, sigmaX: 0, sigmaY: 0,
                                          faceWidth: median(rows.map { $0.features[7] }), display: display, created: now)
        // Error: each target's median miss (bias) plus the frame-to-frame scatter around it.
        var bias: [(Double, Double)] = [], scatter: [(Double, Double)] = []
        for group in groups {
            let points = group.map { calibration.point($0.features) }
            let mx = median(points.map { Double($0.x) }), my = median(points.map { Double($0.y) })
            bias.append((mx - Double(group[0].target.x), my - Double(group[0].target.y)))
            scatter += points.map { (Double($0.x) - mx, Double($0.y) - my) }
        }
        let rms = { (values: [Double]) in (values.reduce(0) { $0 + $1 * $1 } / Double(max(values.count, 1))).squareRoot() }
        calibration.sigmaX = max(0.04, (pow(rms(bias.map(\.0)), 2) + pow(rms(scatter.map(\.0)), 2)).squareRoot())
        calibration.sigmaY = max(0.05, (pow(rms(bias.map(\.1)), 2) + pow(rms(scatter.map(\.1)), 2)).squareRoot())
        return calibration
    }

    /// Solves (XᵀX + λI)w = Xᵀy, leaving the bias unpenalised.
    static func ridge(_ x: [[Double]], _ y: [Double], _ lambda: Double) -> [Double]? {
        let k = x.first?.count ?? 0
        var a = [[Double]](repeating: [Double](repeating: 0, count: k + 1), count: k)
        for (row, target) in zip(x, y) {
            for i in 0..<k {
                for j in 0..<k { a[i][j] += row[i] * row[j] }
                a[i][k] += row[i] * target
            }
        }
        for i in 1..<k { a[i][i] += lambda }
        for c in 0..<k {
            guard let p = (c..<k).max(by: { abs(a[$0][c]) < abs(a[$1][c]) }), abs(a[p][c]) > 1e-12 else { return nil }
            a.swapAt(c, p)
            for r in 0..<k where r != c {
                let f = a[r][c] / a[c][c]
                for j in c...k { a[r][j] -= f * a[c][j] }
            }
        }
        return (0..<k).map { a[$0][k] / a[$0][$0] }
    }

    static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        guard !sorted.isEmpty else { return 0 }
        return sorted.count % 2 == 1 ? sorted[sorted.count / 2] : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
    }
}

/// The One Euro filter (Casiez et al., CHI 2012): smooth while the eyes rest,
/// quick when they jump.
struct OneEuroFilter {
    var minCutoff = 1.0
    var beta = 0.7
    var derivativeCutoff = 1.0
    private var last: (time: TimeInterval, value: CGPoint, velocity: CGPoint)?

    init(minCutoff: Double = 1.0, beta: Double = 0.7) {
        self.minCutoff = minCutoff
        self.beta = beta
    }

    mutating func reset() { last = nil }

    mutating func callAsFunction(_ value: CGPoint, at time: TimeInterval) -> CGPoint {
        guard let previous = last, time > previous.time else {
            last = (time, value, .zero)
            return value
        }
        let dt = time - previous.time
        let alpha = { (cutoff: Double) in 1 / (1 + 1 / (2 * Double.pi * cutoff * dt)) }
        let a = alpha(derivativeCutoff)
        let raw = CGPoint(x: (value.x - previous.value.x) / dt, y: (value.y - previous.value.y) / dt)
        let velocity = CGPoint(x: a * raw.x + (1 - a) * previous.velocity.x, y: a * raw.y + (1 - a) * previous.velocity.y)
        let speed = Double(hypot(velocity.x, velocity.y))
        let b = alpha(minCutoff + beta * speed)
        let smoothed = CGPoint(x: b * value.x + (1 - b) * previous.value.x, y: b * value.y + (1 - b) * previous.value.y)
        last = (time, smoothed, velocity)
        return smoothed
    }
}

/// A window the gaze can land on, front to back, in global top-left points.
struct GazeWindow: Equatable {
    var id: Int
    var app: String
    var title: String
    var frame: CGRect
    var pid: Int32 = 0
}

/// The coarse fact a voice request carries: which window and which part of
/// the screen he was looking at, and how sure the Mac is.
struct LookingAt: Equatable {
    var app: String?
    var window: String?
    var windowID: Int?
    /// "left half", "top right" and the like.
    var region: String?
    var confidence: Double

    var json: [String: Any] {
        var out: [String: Any] = ["confidence": (confidence * 100).rounded() / 100]
        if let app { out["app"] = app }
        if let window { out["window"] = window }
        if let region { out["region"] = region }
        return out
    }
}

enum GazeResolver {
    /// How sure a window or region has to be before it's reported.
    static let threshold = 0.6

    /// Spreads each gaze point over its error ellipse, sees which window (the
    /// topmost one at each spot) and which part of the screen holds that
    /// probability, and averages over the points. Nil means unsure.
    static func resolve(_ points: [CGPoint], sigma: CGSize, screen: CGRect, windows: [GazeWindow]) -> LookingAt? {
        guard !points.isEmpty, screen.width > 0, screen.height > 0 else { return nil }
        // An even grid, so no sample sits exactly on the point and a boundary splits it evenly.
        let steps = [-1.75, -1.25, -0.75, -0.25, 0.25, 0.75, 1.25, 1.75]
        let weights = steps.map { exp(-$0 * $0 / 2) }
        let total = weights.reduce(0, +) * weights.reduce(0, +) * Double(points.count)
        var byWindow: [Int: Double] = [:]
        var halves = [String: Double](), quadrants = [String: Double]()
        for point in points {
            for (i, dx) in steps.enumerated() {
                for (j, dy) in steps.enumerated() {
                    let w = weights[i] * weights[j]
                    let p = CGPoint(x: point.x + dx * sigma.width, y: point.y + dy * sigma.height)
                    if let window = windows.first(where: { $0.frame.contains(p) }) { byWindow[window.id, default: 0] += w }
                    guard screen.contains(p) else { continue }
                    let right = p.x >= screen.midX, bottom = p.y >= screen.midY
                    halves[right ? "right half" : "left half", default: 0] += w
                    quadrants["\(bottom ? "bottom" : "top") \(right ? "right" : "left")", default: 0] += w
                }
            }
        }
        let window = byWindow.max { $0.value < $1.value }.map { (id: $0.key, share: $0.value / total) }
        let quadrant = quadrants.max { $0.value < $1.value }.map { (name: $0.key, share: $0.value / total) }
        let half = halves.max { $0.value < $1.value }.map { (name: $0.key, share: $0.value / total) }
        let region = quadrant.flatMap { $0.share >= threshold ? $0 : nil } ?? half.flatMap { $0.share >= threshold ? $0 : nil }
        let seen = window.flatMap { found in found.share >= threshold ? windows.first { $0.id == found.id }.map { ($0, found.share) } : nil }
        guard region != nil || seen != nil else { return nil }
        return LookingAt(app: seen?.0.app, window: seen.map { $0.0.title.isEmpty ? $0.0.app : $0.0.title }, windowID: seen?.0.id,
                         region: region?.name, confidence: seen?.1 ?? region?.share ?? 0)
    }
}
