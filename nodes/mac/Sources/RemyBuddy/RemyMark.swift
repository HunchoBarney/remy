import SwiftUI
import ThinkingOrbsKit

/// The Remy mark (the Pillow D-pad with Drops eyes), drawn from the brand
/// geometry on a 100 x 100 grid so each part can move on its own.
struct RemyMark: View {
    let model: BuddyModel

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let dark = colorScheme == .dark
        let ink = Color.remyInk(dark: dark)
        let eyes = model.blinking || model.eyesHidden ? model.eyes.closed : model.eyes
        let unit = model.size / 100
        TimelineView(.animation(paused: model.waving == 0)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            ZStack {
                ForEach(Arm.allCases) { arm in
                    let reach = reach(arm, at: t) * unit
                    ArmShape(arm: arm, press: model.presses[arm.rawValue])
                        .fill(arm.color)
                        .offset(x: arm.direction.x * reach, y: arm.direction.y * reach)
                }
                Circle()
                    .fill(dark ? Color.black : Color.white)
                    .scaleEffect(0.38)
                if model.reduceMotion {
                    EyesShape(pose: eyes).fill(ink).id(eyes).transition(.opacity)
                        .opacity(model.eyesHidden ? 0 : 1)
                } else {
                    EyesShape(pose: eyes).fill(ink)
                        .opacity(model.eyesHidden ? 0 : 1)
                }
                if let orb = model.orb {
                    ThinkingOrb(state: orb, size: .px20, displaySize: model.size * 0.32)
                        .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
                if model.motion == .character, let icon = model.appIcon {
                    Image(nsImage: icon)
                        .resizable()
                        .frame(width: model.size * 0.26, height: model.size * 0.26)
                        .shadow(color: .black.opacity(0.25), radius: 1.5, y: 0.5)
                        .position(x: model.size * 0.85, y: model.size * 0.85)
                        .transition(.opacity.combined(with: .scale(scale: 0.8, anchor: .topLeading)))
                }
                SignalArc(radius: 50, start: -56, sweep: 22)
                    .stroke(ink, style: StrokeStyle(lineWidth: 4 * unit, lineCap: .round))
                    .opacity(model.signal ? 1 : 0)
                if model.state == .listening, model.motion == .orb {
                    SignalArc(radius: 59, start: -53, sweep: 16)
                        .stroke(ink, style: StrokeStyle(lineWidth: 4 * unit, lineCap: .round))
                        .opacity(min(1, model.level * 1.8))
                        .transaction { $0.animation = nil }
                }
            }
        }
    }

    /// How far, in grid units, an arm stands out from its place: it reaches
    /// with the voice while listening, top arm first, and a wave runs round
    /// the arms while thinking.
    private func reach(_ arm: Arm, at t: Double) -> Double {
        guard model.motion == .character, !model.reduceMotion else { return 0 }
        let weights = [1.0, 0.8, 0.6, 0.8]
        let voice = model.shownLevel * model.listening * 5.5 * weights[arm.rawValue]
        let wave = model.waving * 2.6 * sin(2 * .pi * 0.85 * t - Double(arm.rawValue) * .pi / 2)
        return voice + wave
    }
}

extension Color {
    /// Eyes, the signal arc and text: ink on light, paper on dark.
    static func remyInk(dark: Bool) -> Color {
        dark ? Color(red: 0xF5 / 255, green: 0xF5 / 255, blue: 0xF7 / 255) : Color(red: 0x1B / 255, green: 0x1E / 255, blue: 0x26 / 255)
    }
}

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
    static let working = EyePose(dx: 3.6, ryTop: 5.15, ryBottom: 5.15)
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
        let region = MarkGeometry.outline(arm: arm, press: press)
            .intersection(MarkGeometry.wedges[arm.rawValue])
            .subtracting(MarkGeometry.gaps)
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
