import RemyKit
import SwiftUI

struct SettingsView: View {
    @Environment(Remy.self) private var remy
    @Environment(\.dismiss) private var dismiss
    @State private var installID = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Home", value: remy.account.map { $0.name ?? ($0.id == "owner" ? "Owner" : "Invited") } ?? "—")
                    LabeledContent("Status", value: status)
                }
                Section("This iPhone") {
                    LabeledContent("ID") {
                        Text(installID.prefix(12) + "…").font(.body.monospaced()).foregroundStyle(.secondary)
                    }
                    .contextMenu { Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = installID } }
                }
                Section {
                    LabeledContent("Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { installID = (try? await Services.installID()) ?? "" }
        }
    }

    private var status: String {
        switch remy.connection {
        case .online: "Connected"
        case .connecting: "Connecting"
        case .offline: "Offline"
        case .signedOut: "Signed out"
        }
    }
}
