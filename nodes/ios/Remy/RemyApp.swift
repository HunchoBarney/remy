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
                .tint(.ink)
                .task { await remy.start() }
                .onOpenURL { remy.open($0) }
        }
        .onChange(of: scenePhase) { _, phase in remy.scene(active: phase == .active) }
    }
}

struct RootView: View {
    @Environment(Remy.self) private var remy

    var body: some View {
        switch remy.phase {
        case .starting: ProgressView()
        case .signedOut: SignInView()
        case .ready: Shell()
        }
    }
}
