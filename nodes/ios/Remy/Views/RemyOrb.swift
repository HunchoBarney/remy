import Orb
import SwiftUI

/// Remy's mark and talk button: metasidd/Orb (MIT), tuned to what the voice
/// is doing. Reduce Motion keeps the colours and drops the movement.
struct RemyOrb: View {
    var state: PhoneVoice.State
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        OrbView(configuration: configuration)
            .id(reduceMotion ? "still" : "moving")
    }

    private var configuration: OrbConfiguration {
        let live = state == .listening || state == .speaking
        return OrbConfiguration(
            backgroundColors: [.coral, .remyPink, .remyBlue],
            glowColor: .white,
            coreGlowIntensity: live ? 1.3 : state == .idle ? 0.7 : 1.0,
            showBackground: true,
            showWavyBlobs: !reduceMotion,
            showParticles: !reduceMotion && live,
            showGlowEffects: !reduceMotion,
            showShadow: true,
            speed: state == .idle ? 20 : live ? 70 : 40
        )
    }
}
