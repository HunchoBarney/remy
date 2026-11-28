import RemyKit
import SwiftUI

/// The first screen: Remy itself, under Home's dither, and the code from the
/// Mac's QR (the Camera opens Remy with it filled in), an invite code, or an
/// owner code. While a device link waits for the Allow on the Mac, the code
/// gives way to this iPhone's fingerprint for him to match.
struct SignInView: View {
    @Environment(Remy.self) private var remy
    @FocusState private var focused: Bool
    @State private var installID = ""

    var body: some View {
        ZStack(alignment: .top) {
            Color.page.ignoresSafeArea()
            DitherBand(height: 420).ignoresSafeArea(edges: .top)
            VStack(spacing: 24) {
                Spacer()
                RemyCharacter(mood: remy.waitingForAllow ? .thinking : .idle)
                    .frame(width: 112, height: 112)
                VStack(spacing: 6) {
                    Text("Remy")
                        .font(.system(size: 34, weight: .bold))
                        .tracking(-0.7)
                        .foregroundStyle(.ink)
                    Text(remy.waitingForAllow ? "Tap Allow on your Mac if it shows" : "Scan the code on your Mac, or type it.")
                        .contentTransition(.opacity)
                        .font(.subheadline)
                        .foregroundStyle(.muted)
                        .multilineTextAlignment(.center)
                }
                if remy.waitingForAllow, let fingerprint = remy.fingerprint {
                    Text(fingerprint)
                        .font(.title2.monospaced().weight(.medium))
                        .foregroundStyle(.ink)
                        .frame(maxWidth: .infinity)
                        .frame(height: 56)
                        .homeCard(radius: 14)
                        .accessibilityLabel("This iPhone's fingerprint, \(fingerprint)")
                        .transition(.opacity)
                } else {
                    codeField
                }
                if let error = remy.signInError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(.destructive)
                        .multilineTextAlignment(.center)
                        .transition(.opacity)
                }
                Spacer()
                Button {
                    Task { await remy.signIn() }
                } label: {
                    if remy.signingIn { ProgressView().tint(.page) } else { Text("Join") }
                }
                .buttonStyle(RaisedButtonStyle(wide: true))
                .disabled(remy.code.trimmingCharacters(in: .whitespaces).isEmpty || remy.signingIn)
                if !installID.isEmpty {
                    Menu {
                        Button("Copy this iPhone's ID", systemImage: "doc.on.doc") { UIPasteboard.general.string = installID }
                    } label: {
                        Text("iPhone ID \(installID.prefix(12))…")
                            .font(.footnote.monospaced())
                            .foregroundStyle(.faint)
                    }
                }
            }
            .padding(24)
        }
        .animation(.easeOut(duration: 0.2), value: remy.signInError)
        .animation(.easeOut(duration: 0.2), value: remy.waitingForAllow)
        .task { installID = (try? await Services.installID()) ?? "" }
    }

    private var codeField: some View {
        @Bindable var remy = remy
        return TextField("Code", text: $remy.code)
            .font(.title2.monospaced().weight(.medium))
            .foregroundStyle(.ink)
            .multilineTextAlignment(.center)
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .textContentType(.oneTimeCode)
            .submitLabel(.join)
            .focused($focused)
            .onSubmit { Task { await remy.signIn() } }
            .frame(height: 56)
            .homeCard(radius: 14)
            .accessibilityLabel("Sign-in code")
    }
}
