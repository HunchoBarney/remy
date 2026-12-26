import AppKit
import RemyBuddy
import SwiftUI

struct OnboardingView: View {
    /// The whole window, title bar included: the brand sits in the title bar beside the close button.
    static let size = CGSize(width: 520, height: 410)
    static let titleBar: CGFloat = 32
    private static let privacyPolicy = URL(string: "https://remy-website.gokayakusa.workers.dev/privacy")

    @Bindable var model: Onboarding
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var codeFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                RemyBrand()
                Spacer(minLength: 16)
                if model.shown.count > 1 { names }
            }
            .frame(height: Self.titleBar)
            .padding(.leading, 34)
            .padding(.trailing, 16)
            ZStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 0) {
                    stage.frame(maxWidth: .infinity, minHeight: tall ? 240 : 200, maxHeight: tall ? 240 : 200)
                    copy.padding(.top, 22)
                }
                .id(model.index)
                .transition(reduceMotion ? .opacity : .asymmetric(
                    insertion: .opacity.combined(with: .offset(x: 28)),
                    removal: .opacity.combined(with: .offset(x: -28))))
            }
            .frame(maxWidth: .infinity, alignment: .top)
            Spacer(minLength: 0)
            footer
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(alignment: .top) { DitherBand().frame(height: 250) }
        .ignoresSafeArea()
        .animation(reduceMotion ? .easeOut(duration: 0.18) : .spring(duration: 0.42, bounce: 0), value: model.index)
    }

    private var tall: Bool { model.step == .watch || model.step == .apps || model.step == .devices }

    private var face: RemyState {
        guard model.step == .hello else { return .idle }
        if case .error = model.voice { return model.voice }
        return model.heard ? .done : model.voice
    }

    // MARK: stage

    @ViewBuilder private var stage: some View {
        switch model.step {
        case .signIn where model.recoveryMessage != nil:
            InviteTicket(code: $model.code, focused: $codeFocused, press: 0) { Task { await model.redeem() } }
        case .signIn:
            DemoPlayer(timeline: Demo.timeline(from: CGPoint(x: 340, y: 150), to: InviteTicket.target, leaves: true)) { frame in
                InviteTicket(code: $model.code, focused: $codeFocused, press: frame.on) { Task { await model.redeem() } }
                    .disabled(model.waitingForAllow)
                    .overlay(alignment: .topLeading) { CursorLayer(frame: frame, color: AgentColor.red) }
            }
        case .privacy:
            VStack(alignment: .leading, spacing: 15) {
                if model.appOnly {
                    Label("Chat sends your questions to Remy.", systemImage: "text.bubble")
                    Label("Calendar access is optional.", systemImage: "calendar")
                } else {
                    Label("The wake phrase is checked on this Mac.", systemImage: "waveform")
                    Label("Live voice sends audio to the voice service.", systemImage: "mic")
                }
                Label("You choose which apps to connect.", systemImage: "square.grid.2x2")
            }
            .font(.system(size: 13, weight: .medium))
            .padding(20)
            .frame(width: 360, alignment: .leading)
            .background(.background, in: RoundedRectangle(cornerRadius: 12))
        case .permission(let permission):
            PermissionDemo(permission: permission, prompts: model.prompts(permission),
                           granted: model.granted.contains(permission) || (permission == .screenRecording && model.screenNeedsRestart))
                .accessibilityHidden(true)
                .allowsHitTesting(false)
        case .email:
            EmailStage(model: model)
        case .watch:
            WatchStage(picks: model.watch, found: model.watchFound, locationShared: model.locationShared)
        case .apps:
            DemoPlayer(timeline: Demo.timeline(from: CGPoint(x: AppGrid.width + 30, y: 170), to: AppGrid.target, leaves: true)) { frame in
                AppGrid(apps: model.apps, press: (1 - frame.press) / 0.14)
                    .overlay(alignment: .topLeading) {
                        if model.apps.query.isEmpty, model.apps.catalog == .loaded {
                            CursorLayer(frame: frame, color: AgentColor.blue)
                        }
                    }
            }
        case .devices:
            DemoPlayer(timeline: Demo.timeline(from: CGPoint(x: DevicesStage.width + 30, y: 200), to: DevicesStage.target, leaves: true)) { frame in
                DevicesStage(links: model.devices, tv: model.tv, tvEnabled: model.tvEnabled, press: (1 - frame.press) / 0.14)
                    .overlay(alignment: .topLeading) { CursorLayer(frame: frame, color: AgentColor.green) }
            }
        case .hello:
            HelloStage(state: face, level: model.level, heard: model.heard)
        }
    }

    // MARK: copy

    private var copy: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(headline).font(.system(size: 22, weight: .semibold))
                .contentTransition(model.step == .email && !reduceMotion ? .numericText() : .opacity)
                .animation(model.step == .email ? .easeOut(duration: 0.22) : nil, value: headline)
            Text(line).font(.system(size: 13)).foregroundStyle(lineIsError ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                .contentTransition(.opacity)
                .animation(model.step == .email ? .easeOut(duration: 0.22) : nil, value: line)
            if case .permission(let permission) = model.step {
                let allowed = model.granted.contains(permission)
                let needsRestart = permission == .screenRecording && model.screenNeedsRestart
                status(allowed ? "Allowed" : needsRestart ? "Restart required" : waiting(permission), done: allowed)
                    .padding(.top, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 32)
    }

    private var headline: String {
        switch model.step {
        case .signIn: model.recoveryMessage == nil ? "Welcome to Remy" : model.recoveryNeedsInvite ? "Recover your sign-in" : "Sign in to Remy"
        case .privacy: "Privacy on your Mac"
        case .permission(let permission): permission.headline
        case .email: EmailCopy.headline(model.emailPhase)
        case .watch: "What should Remy keep an eye on?"
        case .apps: "Connect your apps"
        case .devices: "Add your devices"
        case .hello:
            model.heard ? "Remy heard the wake phrase" : model.wakeEnabled ? "Say “Hey Remy”" : "Wake listening is off"
        }
    }

    private var line: String {
        switch model.step {
        case .signIn:
            model.waitingForAllow
                ? model.waitingFingerprint.map { "Check that your other device shows \($0), then tap Allow there." } ?? "Now tap Allow on your other device to add this Mac."
                : model.codeError ?? model.recoveryMessage ?? "Enter the code from your invite, or from Remy on another device."
        case .privacy: model.appOnly ? "You can change crash reporting in Settings." : "You can turn off crash reports in the Remy menu."
        case .permission(.screenRecording) where model.screenNeedsRestart:
            model.screenRestartError ?? "Screen Recording is allowed in System Settings. Restart Remy to use it. Setup will pick up here."
        case .permission(let permission): permission.line
        case .email: EmailCopy.line(model.emailPhase)
        case .watch: EmailCopy.watching(model.emailScan)
        case .apps: model.apps.note ?? "Connect the apps you live in. Remy only touches them when you ask."
        case .devices: "Use Remy on your other devices too. You can add them later in Home."
        case .hello:
            if case .error(let why) = model.voice { why ?? "Remy can't hear you." }
            else if model.heard { "That checks the wake phrase. It doesn’t test a command." }
            else if !model.wakeEnabled { "Turn on Listen for “Hey Remy” in the menu to try it, or skip this check." }
            else { "Say just “Hey Remy” to check the wake phrase." }
        }
    }

    private var lineIsError: Bool {
        switch model.step {
        case .signIn: model.codeError != nil
        case .permission(.screenRecording): model.screenRestartError != nil
        case .email: EmailCopy.isError(model.emailPhase)
        case .hello: if case .error = model.voice { true } else { false }
        default: false
        }
    }

    private func waiting(_ permission: Permission) -> String {
        model.asked.contains(permission) ? "Waiting for System Settings" : "Not allowed"
    }

    private func status(_ text: String, done: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: done ? "checkmark.circle.fill" : "circle.dashed")
                .foregroundStyle(done ? Color.green : Color.secondary)
                .contentTransition(.symbolEffect(.replace))
                .symbolEffect(.bounce, options: .nonRepeating, isActive: done && !reduceMotion)
            Text(text).contentTransition(.opacity)
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: done)
        .accessibilityElement(children: .combine)
    }

    // MARK: footer

    private var footer: some View {
        HStack(spacing: 10) {
            if model.step == .signIn, !model.waitingForAllow {
                Link(model.recoveryNeedsInvite && model.recoveryMessage != nil ? "Get help with a new invite" : "No code? Get help",
                     destination: Feedback.support)
                    .font(.callout)
            } else if model.step == .privacy, let privacyPolicy = Self.privacyPolicy {
                Link("Privacy policy", destination: privacyPolicy)
                    .font(.callout)
            } else if model.step == .email, !model.emailPhase.connected {
                Text(EmailCopy.skipped)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer()
            switch model.step {
            case .signIn where model.waitingForAllow:
                Button("Cancel") { model.cancelWaiting() }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                Button {} label: {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("Waiting for Allow")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(true)
            case .signIn:
                Button {
                    Task { await model.redeem() }
                } label: {
                    if model.redeeming { ProgressView().controlSize(.small).frame(width: 64) } else {
                        Text(model.recoveryMessage == nil ? "Continue" : "Sign in").frame(minWidth: 64)
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(model.code.trimmingCharacters(in: .whitespaces).isEmpty || model.redeeming)
            case .privacy:
                Button("Continue") { model.advance() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .permission(.screenRecording) where model.screenNeedsRestart:
                Button("Not now") { model.skipPermission() }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                Button("Restart Remy") { model.restartRemy() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .permission(let permission):
                if model.granted.contains(permission) {
                    Button("Continue") { model.advance() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("Not now") { model.skipPermission() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                    Button(model.prompts(permission) ? "Allow" : "Open System Settings") { Task { await model.allow(permission) } }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                }
            case .email where model.emailPhase.connected:
                if case .refused = model.emailPhase {
                    Button("Connect Gmail again") { model.connectEmailAgain() }
                } else if EmailCopy.retries(model.emailPhase) {
                    Button("Try again") { model.retryScan() }
                }
                Button("Continue") { model.advance() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .email:
                Button("Skip for now") { model.skipEmail() }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
            case .watch:
                Button("Continue") { model.advance() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .apps:
                if !model.apps.anyConnected {
                    Button("Not now") { model.advance() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                }
                Button("Continue") { model.advance() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .devices:
                if !model.devices.anyAdded(tv: model.tv) {
                    Button("Not now") { model.advance() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                }
                Button("Continue") { model.advance() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            case .hello:
                if model.heard {
                    Button("Done") { model.finish() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("Skip") { model.finish() }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .controlSize(.large)
        .padding(.horizontal, 32)
        .padding(.bottom, 24)
    }

    /// Every step by name, the current one highlighted, so the whole path shows from the first screen.
    private var names: some View {
        let sections = model.shown.reduce(into: [Onboarding.Step]()) { list, step in
            if list.last?.name != step.name { list.append(step) }
        }
        let current = sections.firstIndex { $0.name == model.step.name } ?? 0
        func row(short: Bool) -> some View {
            HStack(spacing: 12) {
                ForEach(Array(sections.enumerated()), id: \.offset) { offset, step in
                    Text(short ? step.shortName : step.name)
                        .font(.system(size: 11, weight: offset == current ? .semibold : .regular))
                        .foregroundStyle(offset == current ? AnyShapeStyle(.primary) : offset < current ? AnyShapeStyle(.secondary) : AnyShapeStyle(.tertiary))
                        .lineLimit(1)
                        .fixedSize()
                }
            }
        }
        return ViewThatFits(in: .horizontal) {
            row(short: false)
            row(short: true)
        }
        .accessibilityElement()
        .accessibilityLabel("Step \(current + 1) of \(sections.count), \(sections[current].name)")
    }
}

/// Sign-in: the invite as a ticket holding the real code field, marked with
/// the mark's four colours. The cursor shows where to type, then steps aside.
private struct InviteTicket: View {
    static let target = CGPoint(x: 58, y: 60)

    @Binding var code: String
    var focused: FocusState<Bool>.Binding
    let press: Double
    let submit: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    HStack(spacing: 3) {
                        ForEach([AgentColor.red, AgentColor.green, AgentColor.blue, AgentColor.pink], id: \.self) { Circle().fill($0).frame(width: 5, height: 5) }
                    }
                    Text("INVITE CODE")
                        .font(.system(size: 10, weight: .semibold))
                        .tracking(1.2)
                        .foregroundStyle(.secondary)
                }
                .frame(height: 12)
                TextField("REMY-XXXX-XXXX", text: $code)
                    .accessibilityLabel("Sign-in code")
                    .textFieldStyle(.plain)
                    .font(.system(size: 15, design: .monospaced))
                    .focused(focused)
                    .onSubmit(submit)
                    .onAppear { focused.wrappedValue = true }
                    .padding(.horizontal, 10)
                    .frame(width: 260, height: 32)
                    .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Color.accentColor.opacity(focused.wrappedValue ? 0.9 : 0.25 + 0.5 * press), lineWidth: focused.wrappedValue ? 2 : 1))
            }
            .padding(.leading, 22)
            .padding(.trailing, 28)
            .padding(.vertical, 22)
        }
        .frame(width: 310, height: 98)
        .background(Color(nsColor: .windowBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.primary.opacity(0.1)))
        .shadow(color: .black.opacity(0.12), radius: 14, y: 6)
        .shadow(color: .black.opacity(0.08), radius: 1, y: 0.5)
    }
}

/// A permission step: the prompt or Settings pane the user is about to see,
/// with the cursor in the step's colour doing what they'll do. Once macOS
/// says yes, the control turns on and the cursor leaves.
private struct PermissionDemo: View {
    let permission: Permission
    let prompts: Bool
    let granted: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let prompt = prompts && [.microphone, .automation].contains(permission)
        let size = prompt ? PromptMock.size : SettingsMock.size
        let target = prompt ? PromptMock.target : SettingsMock.target
        DemoPlayer(timeline: Demo.timeline(from: CGPoint(x: size.width + 50, y: size.height + 30), to: target)) { frame in
            mock(prompt: prompt, on: granted ? 1 : frame.on, press: granted ? 0 : (1 - frame.press) / 0.14)
                .overlay(alignment: .topLeading) {
                    CursorLayer(frame: frame, color: color).opacity(granted ? 0 : 1)
                }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.18) : .spring(duration: 0.35, bounce: 0), value: granted)
    }

    @ViewBuilder private func mock(prompt: Bool, on: Double, press: Double) -> some View {
        if prompt {
            switch permission {
            case .automation: PromptMock(title: "“Remy” wants access to control “System Events”.", detail: "So it can change settings when you ask.", press: press)
            case .location: PromptMock(title: "“Remy” would like to use your current location.", detail: "So it can answer local questions.", press: press)
            default: PromptMock(title: "“Remy” would like to access the microphone.", detail: "It listens for “Hey Remy”.", press: press)
            }
        } else {
            switch permission {
            case .microphone:
                SettingsMock(pane: "Microphone", symbol: "mic.fill", tint: .orange, detail: "Allow the apps below to use the microphone.", row: "Remy", on: on)
            case .accessibility:
                SettingsMock(pane: "Accessibility", symbol: "accessibility", tint: .blue, detail: "Allow the apps below to control your computer.", row: "Remy", on: on)
            case .screenRecording:
                SettingsMock(pane: "Screen & System Audio Recording", symbol: "record.circle", tint: .red, detail: "Allow the apps below to record the screen.", row: "Remy", on: on)
            case .automation:
                SettingsMock(pane: "Automation", symbol: "gearshape.2.fill", tint: .gray, detail: "Allow Remy to control these apps.", row: "System Events", on: on)
            case .location:
                SettingsMock(pane: "Location Services", symbol: "location.fill", tint: .blue, detail: "Allow the apps below to use your location.", row: "Remy", on: on)
            }
        }
    }

    private var color: Color {
        switch permission {
        case .microphone: AgentColor.green
        case .accessibility: AgentColor.blue
        case .screenRecording: AgentColor.pink
        case .automation: AgentColor.red
        case .location: AgentColor.green
        }
    }
}

/// The last step: Remy itself, listening, with the mark's four colours as
/// its voice meter. The meter follows the voice level directly, unanimated.
private struct HelloStage: View {
    let state: RemyState
    let level: Double
    let heard: Bool

    var body: some View {
        VStack(spacing: 18) {
            RemyFace(size: 76, state: state, level: level)
            HStack(spacing: 5) {
                ForEach(Array(zip([AgentColor.red, AgentColor.green, AgentColor.blue, AgentColor.pink], [0.7, 1, 0.85, 0.6]).enumerated()), id: \.offset) { _, bar in
                    Capsule()
                        .fill(bar.0)
                        .frame(width: 6, height: heard ? 6 : 6 + 22 * min(max(level, 0), 1) * bar.1)
                }
            }
            .frame(height: 28)
        }
    }
}
