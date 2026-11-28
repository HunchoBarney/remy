import SwiftUI

/// Home's dither as a band across the top of the screen, fading out under
/// the date, as on the Mac: 36% in light, 26% in dark, at most 12 frames a
/// second, still under Reduce Motion and whenever the app isn't in front.
struct DitherBand: View {
    var height: CGFloat = 340
    /// Talking: the website's hero, at full strength with no fade.
    var full = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 12, paused: reduceMotion || phase != .active)) { timeline in
            let time = reduceMotion ? 40 : timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 20_000)
            GeometryReader { geometry in
                Rectangle()
                    .colorEffect(ShaderLibrary.homeDither(.float2(geometry.size), .float(Float(time)), .float(3),
                                                          .float(scheme == .dark ? 1 : 0)))
            }
        }
        .frame(height: height)
        .opacity(scheme == .dark ? 0.26 : full ? 1 : 0.36)
        .mask(LinearGradient(stops: full ? [.init(color: .black, location: 0), .init(color: .black, location: 1)]
                                         : [.init(color: .black, location: 0), .init(color: .black, location: 100 / height),
                                            .init(color: .clear, location: 320 / height)],
                             startPoint: .top, endPoint: .bottom))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
