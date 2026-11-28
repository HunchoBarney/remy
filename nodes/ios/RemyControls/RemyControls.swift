import AppIntents
import SwiftUI
import WidgetKit

@main
struct RemyControls: WidgetBundle {
    var body: some Widget {
        TalkControl()
    }
}

/// The Control Center and Lock Screen button that opens Remy listening.
struct TalkControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.karanvirkang.remy.ios.talk") {
            ControlWidgetButton(action: TalkToRemyIntent()) {
                Label("Talk to Remy", systemImage: "waveform")
            }
        }
        .displayName("Talk to Remy")
        .description("Opens Remy, listening.")
    }
}
