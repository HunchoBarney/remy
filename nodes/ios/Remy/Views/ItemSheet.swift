import RemyKit
import SwiftUI

/// One item opened: the message as it was written, and the reply Remy drafted,
/// which he can change and send. The Send tap is his yes for that send.
struct ItemSheet: View {
    @Environment(Remy.self) private var remy
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let id: String
    @State private var text = ""
    @State private var edited = false
    @FocusState private var editing: Bool

    var body: some View {
        NavigationStack {
            Group {
                if let item {
                    ScrollView { content(item).padding(20) }
                        .scrollDismissesKeyboard(.interactively)
                        .safeAreaInset(edge: .bottom) { if item.answerable { actions(item) } }
                } else {
                    Text("Sent").font(.headline).foregroundStyle(.secondary)
                        .task { try? await Task.sleep(for: .seconds(0.8)); dismiss() }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { dismiss() } }
                if let item {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu("More", systemImage: "ellipsis") {
                            if let url = item.url.flatMap(URL.init(string:)) {
                                Button("Open in \(appName(item.app))", systemImage: "arrow.up.forward.app") { openURL(url) }
                            }
                            Button("Done", systemImage: "checkmark") { remy.done(item); dismiss() }
                            Button("Later", systemImage: "clock") { remy.snooze(item); dismiss() }
                        }
                    }
                }
            }
        }
        .presentationDragIndicator(.visible)
        .onChange(of: item?.draft, initial: true) { _, draft in if !edited, let draft { text = draft } }
    }

    private var item: FeedItem? { remy.feed.first { $0.id == id } }

    private func content(_ item: FeedItem) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                Avatar(person: item.from, app: item.app)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.from?.name ?? appName(item.app)).font(.headline)
                    Text([appName(item.app), item.verb].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
            Text(item.title).font(.title3.weight(.semibold))
            ForEach(Array((item.thread ?? []).suffix(3).enumerated()), id: \.offset) { _, message in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(message.from.name).font(.subheadline.weight(.semibold))
                        Spacer()
                        Text(message.at.brainDate, style: .relative).font(.footnote).foregroundStyle(.tertiary)
                    }
                    Text(message.text).font(.body)
                }
            }
            if item.thread?.isEmpty ?? true, let snippet = item.snippet {
                Text(snippet).font(.body)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func actions(_ item: FeedItem) -> some View {
        VStack(spacing: 10) {
            TextField("Reply", text: $text, axis: .vertical)
                .lineLimit(2...8)
                .focused($editing)
                .onChange(of: text) { _, _ in if editing { edited = true } }
                .padding(14)
                .glassEffect(.regular, in: .rect(cornerRadius: 20))
            HStack(spacing: 10) {
                if text.isEmpty {
                    Button {
                        remy.draft(item)
                    } label: {
                        Group {
                            if remy.drafting.contains(item.id) { ProgressView() } else { Label("Draft", systemImage: "sparkles") }
                        }.frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glass)
                    .disabled(remy.drafting.contains(item.id))
                }
                Button {
                    remy.send(item, text: text)
                } label: {
                    Group {
                        if remy.sending.contains(item.id) { ProgressView() } else { Text("Send") }
                    }.frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent)
                .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || remy.sending.contains(item.id))
            }
            .controlSize(.large)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }
}
