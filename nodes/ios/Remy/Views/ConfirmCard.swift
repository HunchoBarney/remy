import RemyKit
import SwiftUI

/// The question Remy holds a step on. His tap here, on this iPhone, is the yes.
struct ConfirmCard: View {
    @Environment(Remy.self) private var remy
    let confirm: Confirm

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(confirm.prompt)
                .font(.body)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("No") { remy.answer(yes: false) }
                    .buttonStyle(.glass)
                Button {
                    remy.answer(yes: true)
                } label: {
                    Text(title).frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent)
            }
            .controlSize(.large)
            .disabled(remy.answering)
            Text(confirm.expires, style: .relative)
                .font(.footnote)
                .monospacedDigit()
                .foregroundStyle(.tertiary)
        }
        .padding(.vertical, 6)
        .sensoryFeedback(.warning, trigger: confirm.id)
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
