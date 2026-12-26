import AppKit
import RemyBuddy
import SwiftUI

extension EnvironmentValues {
    /// A fixed point in the first-run demos, for the harness's stills and film; nil plays them live.
    @Entry var onboardingDemoTime: Double? = nil
}

/// The four agent colours, from the Remy mark.
enum AgentColor {
    static let red = Color(red: 0xE8 / 255, green: 0x52 / 255, blue: 0x62 / 255)
    static let green = Color(red: 0xB8 / 255, green: 0xDC / 255, blue: 0x36 / 255)
    static let blue = Color(red: 0x50 / 255, green: 0x7E / 255, blue: 0xEC / 255)
    static let pink = Color(red: 0xF7 / 255, green: 0x84 / 255, blue: 0xAA / 255)
}

/// The mark and the wordmark, small, where a title would sit.
struct RemyBrand: View {
    var body: some View {
        HStack(spacing: 6) {
            RemyFace(size: 18)
            Text("Remy").font(.system(size: 13, weight: .semibold))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Remy")
    }
}

// MARK: dither

/// Home's dither band: React Bits' Dither (reactbits.dev/backgrounds/dither,
/// MIT + Commons Clause, David Haz) with Home's settings, its field and
/// palette passes ported to the CPU at one cell per 3 points. It drifts at
/// 8 frames a second while the window is key, and stays still under Reduce
/// Motion. A still band, for a window that opens over the app like Home's sheets, never moves.
struct DitherBand: View {
    var still = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var activeState
    @Environment(\.onboardingDemoTime) private var fixed
    @State private var start = Date()

    var body: some View {
        let dark = colorScheme == .dark
        GeometryReader { geometry in
            let cols = Int(geometry.size.width / Dither.cell) + 1
            let rows = Int(geometry.size.height / Dither.cell) + 1
            TimelineView(.animation(minimumInterval: 1.0 / 8, paused: still || fixed != nil || reduceMotion || activeState != .key)) { context in
                let time = fixed ?? (still || reduceMotion ? 0 : context.date.timeIntervalSince(start))
                if let image = Dither.image(cols: cols, rows: rows, time: time, dark: dark) {
                    Image(decorative: image, scale: 1)
                        .resizable()
                        .interpolation(.none)
                        .frame(width: CGFloat(cols) * Dither.cell, height: CGFloat(rows) * Dither.cell)
                }
            }
        }
        .clipped()
        .opacity(dark ? 0.26 : 0.36)
        .mask(LinearGradient(stops: [.init(color: .black, location: 0.3), .init(color: .clear, location: 0.95)],
                             startPoint: .top, endPoint: .bottom))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

enum Dither {
    static let cell: CGFloat = 3
    private static let scale = 3.2, waveSpeed = 0.03, waveFrequency = 2.4, waveAmplitude = 0.32, brightness = 0.18
    private static let colors: [UInt32] = [0xF784AA, 0xE85262, 0x507EEC, 0xB8DC36]
    private static let bayer8: [Double] = [
        0, 48, 12, 60, 3, 51, 15, 63, 32, 16, 44, 28, 35, 19, 47, 31, 8, 56, 4, 52, 11, 59, 7, 55, 40, 24, 36, 20, 43, 27, 39, 23,
        2, 50, 14, 62, 1, 49, 13, 61, 34, 18, 46, 30, 33, 17, 45, 29, 10, 58, 6, 54, 9, 57, 5, 53, 42, 26, 38, 22, 41, 25, 37, 21,
    ].map { $0 / 64 }

    static func image(cols: Int, rows: Int, time: Double, dark: Bool) -> CGImage? {
        let palette = [dark ? 0x1D1E22 : 0xFFFFFF] + colors
        let steps = Double(palette.count - 1)
        let aspect = Double(cols) / Double(rows)
        var bytes = [UInt8](repeating: 255, count: cols * rows * 4)
        for row in 0..<rows {
            let y = rows - 1 - row
            for col in 0..<cols {
                let u = (Double(col) / Double(cols) - 0.5) * aspect
                let v = Double(y) / Double(rows) - 0.5
                let f = min(max(pattern(u / scale, v / scale, time) + brightness, 0), 1)
                var level = f + (bayer8[(y % 8) * 8 + col % 8] - 0.25) / steps
                let edge = min(max((level - 0.45) / 0.35, 0), 1)
                level = min(max(level - 0.2 * (1 - edge * edge * (3 - 2 * edge)), 0), 1)
                let color = palette[Int((level * steps + 0.5).rounded(.down))]
                let at = (row * cols + col) * 4
                bytes[at] = UInt8((color >> 16) & 0xFF)
                bytes[at + 1] = UInt8((color >> 8) & 0xFF)
                bytes[at + 2] = UInt8(color & 0xFF)
            }
        }
        guard let provider = CGDataProvider(data: Data(bytes) as CFData), let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        return CGImage(width: cols, height: rows, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: cols * 4,
                       space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }

    private static func pattern(_ x: Double, _ y: Double, _ time: Double) -> Double {
        let warp = fbm(x - time * waveSpeed, y - time * waveSpeed)
        return fbm(x + warp, y + warp)
    }

    private static func fbm(_ x: Double, _ y: Double) -> Double {
        var value = 0.0, amp = 1.0, x = x, y = y
        for _ in 0..<4 {
            value += amp * abs(noise(x, y))
            x *= waveFrequency
            y *= waveFrequency
            amp *= waveAmplitude
        }
        return value
    }

    /// Classic Perlin noise, as the shader's cnoise (Stefan Gustavson, MIT).
    private static func noise(_ x: Double, _ y: Double) -> Double {
        func mod289(_ v: Double) -> Double { v - (v / 289).rounded(.down) * 289 }
        func permute(_ v: Double) -> Double { mod289((v * 34 + 1) * v) }
        func gradient(_ i: Double) -> (Double, Double) {
            var gx = (i / 41 - (i / 41).rounded(.down)) * 2 - 1
            let gy = abs(gx) - 0.5
            gx -= (gx + 0.5).rounded(.down)
            let norm = 1.79284291400159 - 0.85373472095314 * (gx * gx + gy * gy)
            return (gx * norm, gy * norm)
        }
        let x0 = x.rounded(.down), y0 = y.rounded(.down)
        let ix0 = mod289(x0), ix1 = mod289(x0 + 1), iy0 = mod289(y0), iy1 = mod289(y0 + 1)
        let fx0 = x - x0, fy0 = y - y0, fx1 = fx0 - 1, fy1 = fy0 - 1
        let g00 = gradient(permute(permute(ix0) + iy0)), g10 = gradient(permute(permute(ix1) + iy0))
        let g01 = gradient(permute(permute(ix0) + iy1)), g11 = gradient(permute(permute(ix1) + iy1))
        let n00 = g00.0 * fx0 + g00.1 * fy0, n10 = g10.0 * fx1 + g10.1 * fy0
        let n01 = g01.0 * fx0 + g01.1 * fy1, n11 = g11.0 * fx1 + g11.1 * fy1
        func fade(_ t: Double) -> Double { t * t * t * (t * (t * 6 - 15) + 10) }
        let fx = fade(fx0), fy = fade(fy0)
        let a = n00 + (n10 - n00) * fx, b = n01 + (n11 - n01) * fx
        return 2.3 * (a + (b - a) * fy)
    }
}

// MARK: agent cursor

/// The Cua driver's agent cursor (cursor-overlay/assets/build_default_theme.py,
/// MIT, (c) 2025 Cua AI, Inc.), as Home draws it: its path on a 128 canvas,
/// the eight-stroke glow and the 5-unit white edge, in the agent's colour.
struct AgentCursor: View {
    let color: Color
    var size: CGFloat = 28

    /// Where the tip sits, as a fraction of the canvas.
    static let tip = UnitPoint(x: 45.0 / 128, y: 33.0 / 128)
    private static let glow: [(CGFloat, Double)] = [(44, 2), (36, 2.4), (29, 3), (23, 3.8), (18, 4.8), (14, 6), (10, 7.5), (7, 9.5)]

    var body: some View {
        let unit = size / 128
        ZStack {
            ForEach(Self.glow, id: \.0) { width, opacity in
                CursorShape().stroke(color.opacity(opacity / 100), style: StrokeStyle(lineWidth: width * unit, lineJoin: .round))
            }
            CursorShape().fill(color)
            CursorShape().stroke(.white, style: StrokeStyle(lineWidth: 5 * unit, lineJoin: .round))
        }
        .frame(width: size, height: size)
    }
}

struct CursorShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = rect.width / 128
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: rect.minX + x * s, y: rect.minY + y * s) }
        var path = Path()
        path.move(to: p(55, 30))
        path.addCurve(to: p(43, 41), control1: p(48, 28), control2: p(42, 33))
        path.addLine(to: p(64, 98))
        path.addCurve(to: p(77, 99), control1: p(67, 106), control2: p(73, 106))
        path.addLine(to: p(86, 79))
        path.addCurve(to: p(95, 70), control1: p(88, 75), control2: p(91, 72))
        path.addLine(to: p(108, 63))
        path.addCurve(to: p(107, 50), control1: p(115, 59), control2: p(114, 53))
        path.addLine(to: p(55, 30))
        path.closeSubpath()
        return path
    }
}

// MARK: demos

/// One frame of a step's demo: the cursor's tip in the mock's points, how
/// pressed it is, and how far the mock's control has turned on.
struct DemoFrame {
    var x = 0.0
    var y = 0.0
    var shown = 0.0
    var press = 1.0
    var on = 0.0
}

enum Demo {
    /// The cursor glides in on a slight arc once the step has landed, presses,
    /// and the control answers on release. With leaves, it then steps aside.
    static func timeline(from: CGPoint, to: CGPoint, leaves: Bool = false) -> KeyframeTimeline<DemoFrame> {
        KeyframeTimeline(initialValue: DemoFrame(x: from.x, y: from.y)) {
            KeyframeTrack(\.shown) {
                LinearKeyframe(0, duration: 0.3)
                LinearKeyframe(1, duration: 0.25, timingCurve: .easeOut)
                LinearKeyframe(1, duration: 0.95)
                LinearKeyframe(leaves ? 0 : 1, duration: 0.25, timingCurve: .easeOut)
            }
            KeyframeTrack(\.x) {
                LinearKeyframe(from.x, duration: 0.3)
                LinearKeyframe(to.x, duration: 0.9, timingCurve: .bezier(startControlPoint: UnitPoint(x: 0.77, y: 0), endControlPoint: UnitPoint(x: 0.175, y: 1)))
            }
            KeyframeTrack(\.y) {
                LinearKeyframe(from.y, duration: 0.3)
                LinearKeyframe(to.y, duration: 0.9, timingCurve: .bezier(startControlPoint: UnitPoint(x: 0.45, y: 0), endControlPoint: UnitPoint(x: 0.1, y: 1)))
            }
            KeyframeTrack(\.press) {
                LinearKeyframe(1, duration: 1.28)
                LinearKeyframe(0.86, duration: 0.08, timingCurve: .easeOut)
                SpringKeyframe(1, duration: 0.3, spring: .snappy)
            }
            KeyframeTrack(\.on) {
                LinearKeyframe(0, duration: 1.36)
                SpringKeyframe(1, duration: 0.35, spring: .snappy)
            }
        }
    }
}

/// Plays a demo once when its step appears and holds the last frame. Reduce
/// Motion and the harness jump straight to a frame instead.
struct DemoPlayer<Content: View>: View {
    let timeline: KeyframeTimeline<DemoFrame>
    @ViewBuilder let content: (DemoFrame) -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.onboardingDemoTime) private var fixed
    @State private var start = Date()
    @State private var playing = true

    var body: some View {
        if let fixed {
            content(timeline.value(time: fixed))
        } else if reduceMotion {
            content(timeline.value(time: timeline.duration))
        } else {
            TimelineView(.animation(paused: !playing)) { context in
                content(timeline.value(time: context.date.timeIntervalSince(start)))
            }
            .task {
                start = .now
                try? await Task.sleep(for: .seconds(timeline.duration + 0.1))
                playing = false
            }
        }
    }
}

/// The cursor, drawn over a mock with its tip at the frame's point.
struct CursorLayer: View {
    let frame: DemoFrame
    let color: Color
    var size: CGFloat = 26

    var body: some View {
        AgentCursor(color: color, size: size)
            .scaleEffect(frame.press, anchor: AgentCursor.tip)
            .offset(x: frame.x - AgentCursor.tip.x * size, y: frame.y - AgentCursor.tip.y * size)
            .opacity(frame.shown)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
    }
}

// MARK: mocks

/// A small mock of a macOS window: a card with the window's own material,
/// edge and shadow.
private struct MockCard: ViewModifier {
    var radius: CGFloat = 12

    func body(content: Content) -> some View {
        content
            .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Color.primary.opacity(0.1)))
            .shadow(color: .black.opacity(0.12), radius: 14, y: 6)
            .shadow(color: .black.opacity(0.08), radius: 1, y: 0.5)
    }
}

/// A macOS switch the demo can turn.
struct MockSwitch: View {
    let on: Double

    var body: some View {
        Capsule()
            .fill(Color.primary.opacity(0.12))
            .overlay(Capsule().fill(Color.accentColor).opacity(on))
            .overlay(alignment: .leading) {
                Circle()
                    .fill(.white)
                    .shadow(color: .black.opacity(0.25), radius: 1, y: 0.5)
                    .padding(2)
                    .offset(x: 14 * on)
            }
            .frame(width: 32, height: 18)
    }
}

/// The System Settings pane a permission lives in, with Remy's switch.
struct SettingsMock: View {
    static let size = CGSize(width: 300, height: 140)
    /// The switch's knob while off, where the cursor presses.
    static let target = CGPoint(x: 248, y: 109)

    let pane: String
    let symbol: String
    let tint: Color
    let detail: String
    let row: String
    let on: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 5) {
                ForEach(0..<3, id: \.self) { _ in Circle().fill(Color.primary.opacity(0.14)).frame(width: 7, height: 7) }
            }
            .frame(height: 7)
            HStack(spacing: 8) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 22, height: 22)
                    .background(tint, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                Text(pane).font(.system(size: 13, weight: .semibold))
            }
            .frame(height: 22)
            .padding(.top, 10)
            Text(detail)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .frame(height: 14)
                .padding(.top, 8)
            HStack(spacing: 8) {
                RemyFace(size: 18)
                Text(row).font(.system(size: 12))
                Spacer(minLength: 0)
                MockSwitch(on: on)
            }
            .padding(.horizontal, 12)
            .frame(height: 40)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .padding(.top, 10)
        }
        .padding(14)
        .frame(width: Self.size.width, height: Self.size.height, alignment: .topLeading)
        .modifier(MockCard())
    }
}

/// macOS's own prompt, for the permissions that still have one.
struct PromptMock: View {
    static let size = CGSize(width: 280, height: 158)
    /// The Allow button.
    static let target = CGPoint(x: 232, y: 131)

    let title: String
    let detail: String
    /// How far the cursor has pressed Allow.
    let press: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            RemyFace(size: 34)
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .lineLimit(2)
                .frame(height: 32, alignment: .topLeading)
                .padding(.top, 8)
            Text(detail)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .frame(height: 14, alignment: .leading)
                .padding(.top, 2)
            HStack(spacing: 8) {
                Text("Don’t Allow")
                    .frame(maxWidth: .infinity, minHeight: 26)
                    .background(Color.primary.opacity(0.08), in: Capsule())
                Text("Allow")
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 26)
                    .background(Color.accentColor.mix(with: .black, by: 0.2 * min(max(press, 0), 1)), in: Capsule())
            }
            .font(.system(size: 12, weight: .medium))
            .padding(.top, 10)
        }
        .padding(16)
        .frame(width: Self.size.width, height: Self.size.height, alignment: .topLeading)
        .modifier(MockCard(radius: 18))
    }
}
