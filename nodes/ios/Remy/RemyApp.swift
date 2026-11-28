import RemyKit
import SwiftUI

@main
struct RemyApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var remy = Remy.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(remy)
                .tint(.coral)
                .task { await remy.start() }
                .onOpenURL { remy.open($0) }
        }
        .onChange(of: scenePhase) { _, phase in remy.scene(active: phase == .active) }
    }
}

struct RootView: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        #if DEBUG
        if Remy.previewScene == "icon" { IconArt() } else { screen }
        #else
        screen
        #endif
    }

    @ViewBuilder private var screen: some View {
        switch remy.phase {
        case .starting: ProgressView()
        case .signedOut: SignInView()
        case .ready: HomeView()
        }
    }
}

/// Home's palette (nodes/mac/Home/src/index.css).
extension ShapeStyle where Self == Color {
    static var coral: Color { Color(red: 0xE8 / 255, green: 0x52 / 255, blue: 0x62 / 255) }
    static var remyPink: Color { Color(red: 0xF7 / 255, green: 0x84 / 255, blue: 0xAA / 255) }
    static var remyBlue: Color { Color(red: 0x50 / 255, green: 0x7E / 255, blue: 0xEC / 255) }
}
