import SwiftUI

/// Remy's character: the four-armed mark, alive. Its geometry below is
/// copied from the Mac's nodes/mac/Sources/RemyBuddy/RemyMark.swift, and its
/// motion follows Home's remy-character.tsx: the arms reach with the voice
/// while listening or speaking, a wave runs round them while thinking, the
/// eyes take each state's pose, blink every few seconds and glance aside at
/// rest. Reduce Motion keeps only the pose changes and the blink.
struct RemyCharacter: View {
    enum Mood: Equatable { case idle, listening, thinking, speaking, done, error }

    var mood: Mood = .idle
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var blinking = false
    @State private var look = 0.0

    var body: some View {
        let moving = !reduceMotion && [.listening, .speaking, .thinking].contains(mood)
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !moving)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            GeometryReader { geometry in
                let unit = geometry.size.width / 100
                ZStack {
                    ForEach(Arm.allCases) { arm in
                        let reach = moving ? reach(arm, at: t) * unit : 0
                        ArmShape(arm: arm, press: 0)
                            .fill(arm.color)
                            .offset(x: arm.direction.x * reach, y: arm.direction.y * reach)
                    }
                    Circle()
                        .fill(scheme == .dark ? Color.black : .white)
                        .scaleEffect(0.38)
                    EyesShape(pose: blinking ? pose.closed : pose)
                        .fill(.ink)
                    SignalArc(radius: 50, start: -56, sweep: 22)
                        .stroke(.ink, style: StrokeStyle(lineWidth: 4 * unit, lineCap: .round))
                        .opacity(mood == .listening ? 1 : 0)
                }
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .animation(transition, value: mood)
        .task(id: mood) { await live() }
        .accessibilityHidden(true)
    }

    private var pose: EyePose {
        switch mood {
        case .idle: .looking(look)
        case .listening, .speaking: .listening
        case .thinking: .thinking
        case .done: .done
        case .error: .error
        }
    }

    private var transition: Animation {
        if reduceMotion { return .easeInOut(duration: 0.2) }
        switch mood {
        case .listening, .speaking: return .spring(duration: 0.4, bounce: 0.3)
        case .done, .error: return .timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
        default: return .timingCurve(0.77, 0, 0.175, 1, duration: 0.24)
        }
    }

    /// How far, in grid units, an arm stands out: the top arm leads the
    /// voice and the bottom follows least; thinking runs a wave round them.
    private func reach(_ arm: Arm, at t: Double) -> Double {
        let weights = [1.0, 0.8, 0.6, 0.8]
        switch mood {
        case .listening, .speaking:
            let pace = mood == .listening ? 1.7 : 2.6
            let level = 0.5 + 0.5 * sin(2 * .pi * pace * t + Double(arm.rawValue) * 0.6) * sin(2 * .pi * 0.43 * t + 1.3)
            return level * 5.5 * weights[arm.rawValue]
        case .thinking:
            return 2.6 * sin(2 * .pi * 0.85 * t - Double(arm.rawValue) * .pi / 2)
        default:
            return 0
        }
    }

    /// Blinks every 3.5 to 7 s; at rest, glances aside every 9 to 16 s.
    private func live() async {
        guard mood != .done, mood != .error else { return }
        var glanceAt = Date.now.addingTimeInterval(.random(in: 9...16))
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(.random(in: 3.5...7)))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? .linear(duration: 0.1) : .timingCurve(0.77, 0, 0.175, 1, duration: 0.07)) { blinking = true }
            try? await Task.sleep(for: .milliseconds(reduceMotion ? 100 : 70))
            withAnimation(reduceMotion ? .linear(duration: 0.1) : .timingCurve(0.23, 1, 0.32, 1, duration: 0.13)) { blinking = false }
            guard mood == .idle, !reduceMotion, Date.now > glanceAt else { continue }
            withAnimation(.timingCurve(0.77, 0, 0.175, 1, duration: 0.24)) { look = Bool.random() ? -2.6 : 2.6 }
            try? await Task.sleep(for: .seconds(.random(in: 0.6...1.1)))
            withAnimation(.timingCurve(0.77, 0, 0.175, 1, duration: 0.24)) { look = 0 }
            glanceAt = Date.now.addingTimeInterval(.random(in: 9...16))
        }
    }
}

// MARK: - The mark's geometry, from nodes/mac/Sources/RemyBuddy/RemyMark.swift

enum Arm: Int, CaseIterable, Identifiable {
    case top, right, bottom, left

    var id: Int { rawValue }

    /// The way the arm points, in view coordinates.
    var direction: CGPoint {
        switch self {
        case .top: CGPoint(x: 0, y: -1)
        case .right: CGPoint(x: 1, y: 0)
        case .bottom: CGPoint(x: 0, y: 1)
        case .left: CGPoint(x: -1, y: 0)
        }
    }

    var color: Color {
        switch self {
        case .top: Color(red: 0xE8 / 255, green: 0x52 / 255, blue: 0x62 / 255)
        case .right: Color(red: 0xB8 / 255, green: 0xDC / 255, blue: 0x36 / 255)
        case .bottom: Color(red: 0x50 / 255, green: 0x7E / 255, blue: 0xEC / 255)
        case .left: Color(red: 0xF7 / 255, green: 0x84 / 255, blue: 0xAA / 255)
        }
    }
}

/// Both eyes on the brand grid. Each eye is an ellipse whose lower half can
/// flip upward, so the open eye morphs into the done arc as one shape.
struct EyePose: Hashable {
    var dx = 0.0
    var cy = 48.4
    var rx = 4.3
    var ryTop = 5.6
    var ryBottom = 5.6

    static let rest = EyePose()
    static let listening = EyePose(cy: 47.55, rx: 4.57, ryTop: 6.545, ryBottom: 6.545)
    static let thinking = EyePose(dx: -2.2, cy: 46.4, rx: 4.1, ryTop: 5.2, ryBottom: 5.2)
    static func working(leading: Bool) -> EyePose { EyePose(dx: leading ? -3.6 : 3.6, ryTop: 5.15, ryBottom: 5.15) }
    static let done = EyePose(cy: 49.24, ryTop: 4.2, ryBottom: -2.39)
    static let error = EyePose(cy: 49.8, ryTop: 2.6, ryBottom: 4.4)

    static func looking(_ dx: Double) -> EyePose { EyePose(dx: dx) }

    var closed: EyePose {
        var pose = self
        pose.ryTop *= 0.1
        pose.ryBottom *= 0.1
        return pose
    }
}

struct EyesShape: Shape {
    var pose: EyePose

    var animatableData: AnimatablePair<AnimatablePair<Double, Double>, AnimatablePair<Double, AnimatablePair<Double, Double>>> {
        get { .init(.init(pose.dx, pose.cy), .init(pose.rx, .init(pose.ryTop, pose.ryBottom))) }
        set {
            pose = EyePose(
                dx: newValue.first.first, cy: newValue.first.second, rx: newValue.second.first,
                ryTop: newValue.second.second.first, ryBottom: newValue.second.second.second
            )
        }
    }

    func path(in rect: CGRect) -> Path {
        let k = 0.5523
        let (cy, rx, top, bottom) = (pose.cy, pose.rx, pose.ryTop, pose.ryBottom)
        var path = Path()
        for cx in [42 + pose.dx, 58 + pose.dx] {
            path.move(to: CGPoint(x: cx - rx, y: cy))
            path.addCurve(to: CGPoint(x: cx, y: cy - top), control1: CGPoint(x: cx - rx, y: cy - k * top), control2: CGPoint(x: cx - k * rx, y: cy - top))
            path.addCurve(to: CGPoint(x: cx + rx, y: cy), control1: CGPoint(x: cx + k * rx, y: cy - top), control2: CGPoint(x: cx + rx, y: cy - k * top))
            path.addCurve(to: CGPoint(x: cx, y: cy + bottom), control1: CGPoint(x: cx + rx, y: cy + k * bottom), control2: CGPoint(x: cx + k * rx, y: cy + bottom))
            path.addCurve(to: CGPoint(x: cx - rx, y: cy), control1: CGPoint(x: cx - k * rx, y: cy + bottom), control2: CGPoint(x: cx - rx, y: cy + k * bottom))
            path.closeSubpath()
        }
        return path.applying(MarkGeometry.transform(rect))
    }
}

/// One coloured arm: its wedge of the square, clipped to the Pillow outline
/// and cut by the diagonal gaps and the ring around the face. A press pulls
/// the arm's end in by up to 3 units, as in the brand's working state.
struct ArmShape: Shape {
    let arm: Arm
    var press: Double

    var animatableData: Double {
        get { press }
        set { press = newValue }
    }

    func path(in rect: CGRect) -> Path {
        let region = press == 0 ? MarkGeometry.restingArms[arm.rawValue] : MarkGeometry.arm(arm, press: press)
        return Path(region).applying(MarkGeometry.transform(rect))
    }
}

/// The "Hey Remy" signal arc, centred on the mark.
struct SignalArc: Shape {
    let radius: Double
    let start: Double
    let sweep: Double

    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRelativeArc(center: CGPoint(x: 50, y: 50), radius: radius, startAngle: .degrees(start), delta: .degrees(sweep))
        return path.applying(MarkGeometry.transform(rect))
    }
}

enum MarkGeometry {
    static func transform(_ rect: CGRect) -> CGAffineTransform {
        CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: rect.width / 100, y: rect.height / 100)
    }

    nonisolated(unsafe) static let wedges: [CGPath] = [
        [CGPoint(x: 0, y: 0), CGPoint(x: 100, y: 0)],
        [CGPoint(x: 100, y: 0), CGPoint(x: 100, y: 100)],
        [CGPoint(x: 100, y: 100), CGPoint(x: 0, y: 100)],
        [CGPoint(x: 0, y: 100), CGPoint(x: 0, y: 0)],
    ].map { edge in
        let path = CGMutablePath()
        path.addLines(between: edge + [CGPoint(x: 50, y: 50)])
        path.closeSubpath()
        return path
    }

    nonisolated(unsafe) static let gaps: CGPath = {
        func band(_ from: CGPoint, _ to: CGPoint) -> CGPath {
            let line = CGMutablePath()
            line.addLines(between: [from, to])
            return line.copy(strokingWithWidth: 2.4, lineCap: .butt, lineJoin: .miter, miterLimit: 10)
        }
        let ring = CGPath(ellipseIn: CGRect(x: 29, y: 29, width: 42, height: 42), transform: nil)
        return band(CGPoint(x: 0, y: 0), CGPoint(x: 100, y: 100))
            .union(band(CGPoint(x: 100, y: 0), CGPoint(x: 0, y: 100)))
            .union(ring)
    }()

    /// Each arm's region, cut from the outline by its wedge, the diagonal
    /// gaps and the ring around the face.
    static func arm(_ arm: Arm, press: Double) -> CGPath {
        outline(arm: arm, press: press)
            .intersection(wedges[arm.rawValue])
            .subtracting(gaps)
    }

    /// The arms at rest, cut once: most frames draw them unpressed, and
    /// the cut is the costly part.
    nonisolated(unsafe) static let restingArms: [CGPath] = Arm.allCases.map { arm($0, press: 0) }

    /// The Pillow outline with one arm pressed in.
    static func outline(arm: Arm, press: Double) -> CGPath {
        let top = arm == .top ? press : 0
        let right = arm == .right ? press : 0
        let bottom = arm == .bottom ? press : 0
        let left = arm == .left ? press : 0
        let corners: [(x: Double, y: Double, radius: Double)] = [
            (30, 4 + top, 10), (70, 4 + top, 10), (70, 30, 9),
            (96 - right, 30, 10), (96 - right, 70, 10), (70, 70, 9),
            (70, 96 - bottom, 10), (30, 96 - bottom, 10), (30, 70, 9),
            (4 + left, 70, 10), (4 + left, 30, 10), (30, 30, 9),
        ]
        let path = CGMutablePath()
        let last = corners[corners.count - 1]
        path.move(to: CGPoint(x: (last.x + corners[0].x) / 2, y: (last.y + corners[0].y) / 2))
        for (index, corner) in corners.enumerated() {
            let next = corners[(index + 1) % corners.count]
            path.addArc(tangent1End: CGPoint(x: corner.x, y: corner.y), tangent2End: CGPoint(x: next.x, y: next.y), radius: corner.radius)
        }
        path.closeSubpath()
        return path
    }
}
