import RemyKit
import SwiftUI

/// One item opened, as the Mac Home opens it: a centred card over the
/// dimmed screen, grown out of the row. The message as it was written and
/// the reply Remy drafted, which he can change and send. Send is his yes.
struct ItemCard: View {
    @Environment(Remy.self) private var remy
    @Environment(\.openURL) private var openURL
    let item: FeedItem
    let close: () -> Void
    @State private var text = ""
    @State private var edited = false
    @FocusState private var editing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 10) {
                Avatar(person: item.from, app: item.app, size: 36)
                VStack(alignment: .leading, spacing: 1) {
                    Text(item.from?.name ?? appName(item.app)).font(.headline).foregroundStyle(.ink)
                    Text([appName(item.app), item.verb].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.subheadline).foregroundStyle(.muted)
                }
                Spacer()
                Menu {
                    if let url = item.url.flatMap(URL.init(string:)) {
                        Button("Open in \(appName(item.app))", systemImage: "arrow.up.forward.app") { openURL(url) }
                    }
                    Button("Done", systemImage: "checkmark") { remy.done(item) }
                    Button("Later", systemImage: "clock") { remy.snooze(item) }
                } label: {
                    Image(systemName: "ellipsis").foregroundStyle(.muted).frame(width: 32, height: 32)
                }
                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(.muted)
                        .frame(width: 30, height: 30)
                        .background(.well, in: .circle)
                }
                .accessibilityLabel("Close")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(item.title).font(.title3.weight(.semibold)).foregroundStyle(.ink)
                    ForEach(Array((item.thread ?? []).suffix(3).enumerated()), id: \.offset) { _, message in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(message.from.name).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
                                Spacer()
                                Text(message.at.brainDate, style: .relative).font(.footnote).foregroundStyle(.faint)
                            }
                            Text(message.text).font(.body).foregroundStyle(.ink)
                        }
                    }
                    if item.thread?.isEmpty ?? true, let snippet = item.snippet {
                        Text(snippet).font(.body).foregroundStyle(.ink)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 300)
            if item.answerable { reply }
        }
        .padding(18)
        .background(.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.hairline))
        .shadow(color: .black.opacity(0.2), radius: 30, y: 14)
        .onChange(of: item.draft, initial: true) { _, draft in if !edited, let draft { text = draft } }
    }

    private var reply: some View {
        VStack(alignment: .trailing, spacing: 10) {
            TextField("Reply", text: $text, axis: .vertical)
                .lineLimit(2...6)
                .focused($editing)
                .onChange(of: text) { _, _ in if editing { edited = true } }
                .foregroundStyle(.ink)
                .padding(12)
                .background(.well, in: .rect(cornerRadius: 10))
            HStack(spacing: 6) {
                if text.isEmpty {
                    Button {
                        remy.draft(item)
                    } label: {
                        if remy.drafting.contains(item.id) { ProgressView().controlSize(.small) } else { Text("Draft") }
                    }
                    .buttonStyle(PillButtonStyle())
                    .disabled(remy.drafting.contains(item.id))
                }
                Button {
                    remy.send(item, text: text)
                } label: {
                    if remy.sending.contains(item.id) { ProgressView().controlSize(.small) } else { Text("Send") }
                }
                .buttonStyle(RaisedButtonStyle())
                .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || remy.sending.contains(item.id))
            }
        }
    }
}
