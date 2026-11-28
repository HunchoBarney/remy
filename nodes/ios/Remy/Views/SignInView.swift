import RemyKit
import SwiftUI

/// The first screen: the code from the Mac's QR (the Camera opens Remy with
/// it filled in), an invite code, or an owner code.
struct SignInView: View {
    @Environment(Remy.self) private var remy
    @FocusState private var focused: Bool
    @State private var installID = ""

    var body: some View {
        VStack(spacing: 28) {
            Spacer()
            RemyOrb(state: .idle)
                .frame(width: 96, height: 96)
            VStack(spacing: 8) {
                Text("Remy").font(.largeTitle.bold())
                Text(remy.waitingForAllow ? "Tap Allow on your Mac if it shows" : "Scan the code on your Mac, or type it.")
                    .contentTransition(.opacity)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            if remy.waitingForAllow, let fingerprint = remy.fingerprint {
                Text(fingerprint)
                    .font(.title2.monospaced().weight(.medium))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .background(.fill.tertiary, in: .rect(cornerRadius: 16))
                    .accessibilityLabel("This iPhone's fingerprint, \(fingerprint)")
                    .transition(.opacity)
            } else {
                codeField
            }
            if let error = remy.signInError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .transition(.opacity)
            }
            Spacer()
            Button {
                Task { await remy.signIn() }
            } label: {
                Group {
                    if remy.signingIn { ProgressView() } else { Text("Join") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(remy.code.trimmingCharacters(in: .whitespaces).isEmpty || remy.signingIn)
            if !installID.isEmpty {
                Menu {
                    Button("Copy this iPhone's ID", systemImage: "doc.on.doc") { UIPasteboard.general.string = installID }
                } label: {
                    Text("iPhone ID \(installID.prefix(12))…")
                        .font(.footnote.monospaced())
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(24)
        .animation(.easeOut(duration: 0.2), value: remy.signInError)
        .animation(.easeOut(duration: 0.2), value: remy.waitingForAllow)
        .task { installID = (try? await Services.installID()) ?? "" }
    }

    private var codeField: some View {
        @Bindable var remy = remy
        return TextField("Code", text: $remy.code)
            .font(.title2.monospaced().weight(.medium))
            .multilineTextAlignment(.center)
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .textContentType(.oneTimeCode)
            .submitLabel(.join)
            .focused($focused)
            .onSubmit { Task { await remy.signIn() } }
            .padding(.vertical, 14)
            .background(.fill.tertiary, in: .rect(cornerRadius: 16))
            .accessibilityLabel("Sign-in code")
    }
}
