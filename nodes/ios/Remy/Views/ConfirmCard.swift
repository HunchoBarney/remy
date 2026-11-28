import RemyKit
import SwiftUI

/// The step Remy holds for his yes, as the Mac Home's card: what it is,
/// where, the time left, then Send and Not now. A tap here is the yes; only
/// a purchase also asks for Face ID, marked by its glyph.
struct ConfirmCard: View {
    @Environment(Remy.self) private var remy
    let confirm: Confirm

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle().fill(.coral).frame(width: 6, height: 6)
                Text("Needs your yes").font(.runde(15, .medium, relativeTo: .subheadline)).foregroundStyle(.ink)
                if let place {
                    Text("· " + place).font(.runde(15, relativeTo: .subheadline)).foregroundStyle(.muted).lineLimit(1)
                }
                Spacer(minLength: 6)
                (Text("Cancels in ") + Text(timerInterval: Date.now...max(confirm.expires, .now), countsDown: true))
                    .font(.runde(13, relativeTo: .footnote))
                    .monospacedDigit()
                    .foregroundStyle(.muted)
            }
            Text(confirm.prompt)
                .font(.runde(22, .semibold, relativeTo: .title3))
                .tracking(-0.4)
                .foregroundStyle(.ink)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                Button { remy.answer(confirm, yes: true) } label: {
                    HStack(spacing: 6) {
                        if confirm.approval != nil { Image(systemName: "faceid") }
                        Text(title)
                    }
                }
                .buttonStyle(RaisedButtonStyle())
                Button("Not now") { remy.answer(confirm, yes: false) }
                    .buttonStyle(QuietButtonStyle())
            }
            .disabled(remy.answering)
        }
        .padding(16)
        .background(.well, in: .rect(cornerRadius: 24))
        .accessibilityElement(children: .contain)
        .sensoryFeedback(.warning, trigger: confirm.id)
    }

    private var place: String? {
        let parts = [confirm.app.map(appName), confirm.remote ? confirm.device.map { "on your " + Remy.deviceLabel($0) } : nil].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var title: String {
        switch confirm.kind {
        case .send: "Send"
        case .delete: "Delete"
        case .pay: "Pay"
        case .other: "Yes"
        }
    }
}
