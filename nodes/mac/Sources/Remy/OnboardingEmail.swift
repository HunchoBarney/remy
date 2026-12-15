import SwiftUI

/// The email step (KAR-439): Gmail's sign-in until it connects, then its
/// read-only scan, counted live from the brain's scan frames (KAR-432).
enum EmailPhase: Equatable {
    case choose
    case signingIn
    case failed(String)
    case connected(ScanProgress.Scan?)
    /// Connected, but the brain refused Try again from this connection.
    case refused(ScanProgress.Scan?, String)

    var connected: Bool {
        switch self {
        case .connected, .refused: true
        default: false
        }
    }

    var scan: ScanProgress.Scan? {
        switch self {
        case .connected(let scan), .refused(let scan, _): scan
        default: nil
        }
    }
}

/// What the email step says. Counts are the brain's own; there's no total,
/// so nothing here claims how far along the read is.
enum EmailCopy {
    static let reads = "Strongly recommended. Remy reads the last two weeks of mail, read-only, to find what needs you."
    static let approval = "Remy never sends, deletes or changes anything without your OK."
    static let skipped = "Without email, Remy can't find what needs you."

    static func headline(_ phase: EmailPhase) -> String {
        switch phase {
        case .choose, .failed: "Connect your email"
        case .signingIn: "Finish signing in to Gmail"
        case .refused(let scan, _): headline(.connected(scan))
        case .connected(nil): "Gmail is connected"
        case .connected(let scan?):
            switch scan.state {
            case .failed: "Couldn't read your mail"
            default: counts(read: scan.read, found: scan.found)
            }
        }
    }

    static func line(_ phase: EmailPhase) -> String {
        switch phase {
        case .choose: reads
        case .signingIn: "Google's sign-in opened in your browser. Come back here when you're done."
        case .failed(let why), .refused(_, let why): why
        case .connected(nil): "What needs you will show on Home."
        case .connected(let scan?):
            switch scan.state {
            case .running: "Reading the last \(days(scan.windowDays)), read-only. Continue any time; Remy keeps going."
            case .done where scan.found > 0: "Done. \(things(scan.found)) for you on Home."
            case .done: "Nothing needs you from the last \(days(scan.windowDays))."
            case .partial where scan.found > 0: "Some mail couldn't be read. \(things(scan.found)) for you on Home."
            case .partial: "Some mail couldn't be read."
            case .failed: scan.retry ? "Gmail is connected. Try again to read the last \(days(scan.windowDays))." : "Gmail is connected, but Remy couldn't read it this time."
            }
        }
    }

    /// The picker's line: the scan still going, what it found, or nothing to go on.
    static func watching(_ scan: ScanProgress.Scan?) -> String {
        guard let scan else { return "Pick what matters to you. Change it any time in Home." }
        switch scan.state {
        case .running: return "Looking through your last \(days(scan.windowDays))… \(counts(read: scan.read, found: 0))."
        case .done, .partial: return scan.foundBy.isEmpty ? "Pick what matters to you. Change it any time in Home." : "Marked from what Remy found in your mail. Change any of them."
        case .failed: return "Pick what matters to you. Change it any time in Home."
        }
    }

    static func isError(_ phase: EmailPhase) -> Bool {
        switch phase {
        case .failed, .refused: true
        default: false
        }
    }

    /// Whether the step offers Try again on the scan.
    static func retries(_ phase: EmailPhase) -> Bool {
        guard case .connected(let scan?) = phase, scan.retry else { return false }
        return scan.state == .partial || scan.state == .failed
    }

    /// "896 emails read · 1 thing for you".
    static func counts(read: Int, found: Int) -> String {
        let emails = read == 1 ? "1 email read" : "\(read.formatted()) emails read"
        return found > 0 ? "\(emails) · \(things(found)) for you" : emails
    }

    static func things(_ count: Int) -> String {
        count == 1 ? "1 thing" : "\(count.formatted()) things"
    }

    private static func days(_ window: Int) -> String {
        window == 14 || window <= 0 ? "two weeks" : window == 1 ? "day" : "\(window) days"
    }
}

/// The email step's stage: Gmail and Outlook as two equal rows, then, once
/// Gmail connects, its read in the same place. The swap is a 220 ms
/// ease-out crossfade with a slight settle, opacity only under Reduce Motion.
struct EmailStage: View {
    static let width: CGFloat = 380

    let model: Onboarding

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let phase = model.emailPhase
        ZStack {
            if phase.connected {
                ScanCard(scan: phase.scan)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.98)))
            } else {
                ProviderPicker(phase: phase) { model.connectEmail() }
                    .disabled(model.apps.catalog == .loading)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.98)))
            }
        }
        .frame(width: Self.width)
        .animation(.easeOut(duration: 0.22), value: phase.connected)
    }
}

/// Gmail connects now; Outlook is dimmed and Coming soon until it's verified.
private struct ProviderPicker: View {
    /// Gmail's Connect, where the demo cursor presses.
    static let target = CGPoint(x: EmailStage.width - 52, y: 30)
    static let gmail = AppConnections.App(slug: "gmail", name: "Gmail", logo: URL(string: "https://logos.composio.dev/api/gmail"), ready: false)
    static let outlook = AppConnections.App(slug: "outlook", name: "Outlook", logo: URL(string: "https://logos.composio.dev/api/outlook"), ready: false)

    let phase: EmailPhase
    let connect: @MainActor () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            DemoPlayer(timeline: Demo.timeline(from: CGPoint(x: EmailStage.width + 30, y: 120), to: Self.target, leaves: true)) { frame in
                VStack(spacing: 0) {
                    gmailRow(press: phase == .choose ? (1 - frame.press) / 0.14 : 0)
                    Divider().padding(.leading, 56)
                    outlookRow
                }
                .modifier(EmailCard())
                .overlay(alignment: .topLeading) {
                    if phase == .choose { CursorLayer(frame: frame, color: AgentColor.red) }
                }
            }
            Label(EmailCopy.approval, systemImage: "hand.raised")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .padding(.leading, 4)
        }
    }

    private func gmailRow(press: Double) -> some View {
        HStack(spacing: 12) {
            AppLogo(app: Self.gmail, size: 30)
            VStack(alignment: .leading, spacing: 1) {
                Text("Gmail").font(.system(size: 13, weight: .semibold))
                Text("Google account").font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if phase == .signingIn {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("In browser…")
                }
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(minWidth: 76, minHeight: 24)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Signing in to Gmail in your browser")
            } else {
                Button(action: connect) {
                    Text(phase == .choose ? "Connect" : "Try again")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.white)
                        .frame(minWidth: 76, minHeight: 24)
                        .background(Color.accentColor.mix(with: .black, by: 0.2 * min(max(press, 0), 1)), in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.defaultAction)
                .accessibilityLabel(phase == .choose ? "Connect Gmail" : "Try connecting Gmail again")
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 58)
    }

    private var outlookRow: some View {
        HStack(spacing: 12) {
            AppLogo(app: Self.outlook, size: 30).saturation(0).opacity(0.55)
            VStack(alignment: .leading, spacing: 1) {
                Text("Outlook").font(.system(size: 13, weight: .semibold))
                Text("Microsoft account").font(.system(size: 11))
            }
            .foregroundStyle(.secondary)
            Spacer(minLength: 8)
            Text("Coming soon")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.tertiary)
                .frame(minWidth: 76, minHeight: 24)
                .background(Color.primary.opacity(0.05), in: Capsule())
        }
        .padding(.horizontal, 14)
        .frame(height: 58)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Outlook, coming soon")
    }
}

/// Gmail's read: an abstract inbox, no mail of the person's, swept by a soft
/// band while the brain reads (no total, so no bar), its first rows marked
/// as things are found. The band stops under Reduce Motion.
private struct ScanCard: View {
    let scan: ScanProgress.Scan?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.onboardingDemoTime) private var fixed

    private static let rows: [(CGFloat, CGFloat)] = [(78, 220), (104, 180), (64, 236), (92, 160)]
    private static let rowHeight: CGFloat = 26

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            inbox
                .padding(.vertical, 8)
                .accessibilityHidden(true)
            Divider()
            Text("Last \(scan.map { $0.windowDays > 0 ? $0.windowDays : 14 } ?? 14) days · read-only")
                .font(.system(size: 11))
                .foregroundStyle(.tertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .frame(height: 28)
        }
        .modifier(EmailCard())
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(spacing: 10) {
            AppLogo(app: ProviderPicker.gmail, size: 22)
            Text("Gmail").font(.system(size: 13, weight: .semibold))
            Spacer(minLength: 8)
            status
        }
        .padding(.horizontal, 14)
        .frame(height: 42)
    }

    @ViewBuilder private var status: some View {
        HStack(spacing: 5) {
            switch scan?.state {
            case .running?:
                ProgressView().controlSize(.mini)
                Text("Reading")
            case .done?:
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text("Done")
            case .partial?:
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange)
                Text("Partly read")
            case .failed?:
                Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
                Text("Couldn't read")
            case nil:
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text("Connected")
            }
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(.secondary)
        .contentTransition(.opacity)
        .animation(.easeOut(duration: 0.2), value: scan?.state)
        .accessibilityElement(children: .combine)
    }

    private var inbox: some View {
        let found = min(scan?.found ?? 0, Self.rows.count - 1)
        let dim = scan?.state == .failed
        return VStack(spacing: 0) {
            ForEach(Array(Self.rows.enumerated()), id: \.offset) { index, widths in
                row(widths, marked: index < found)
                    .opacity(dim || (scan?.state == .partial && index == Self.rows.count - 1) ? 0.35 : 1)
                    .animation(reduceMotion ? .easeOut(duration: 0.18) : .spring(duration: 0.42, bounce: 0), value: index < found)
            }
        }
        .overlay { if scan?.state == .running, !reduceMotion { band } }
        .clipped()
    }

    private func row(_ widths: (CGFloat, CGFloat), marked: Bool) -> some View {
        HStack(spacing: 10) {
            Circle()
                .fill(marked ? AgentColor.blue : Color.primary.opacity(0.1))
                .frame(width: 8, height: 8)
            Capsule().fill(Color.primary.opacity(marked ? 0.28 : 0.12)).frame(minWidth: 0, maxWidth: widths.0).frame(height: 5)
            Capsule().fill(Color.primary.opacity(marked ? 0.16 : 0.07)).frame(minWidth: 0, maxWidth: widths.1).frame(height: 5)
            Spacer(minLength: 0)
            if marked {
                Text("For you")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(AgentColor.blue)
                    .lineLimit(1)
                    .fixedSize()
                    .layoutPriority(1)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: Self.rowHeight)
        .background(AgentColor.blue.opacity(marked ? 0.08 : 0))
    }

    /// The reading band, a soft sweep top to bottom every 1.6 s. A fixed demo time holds it still for stills.
    private var band: some View {
        TimelineView(.animation(paused: fixed != nil)) { context in
            let height = Self.rowHeight * CGFloat(Self.rows.count)
            let time = fixed ?? context.date.timeIntervalSinceReferenceDate
            let phase = CGFloat(time.truncatingRemainder(dividingBy: 1.6) / 1.6)
            LinearGradient(colors: [.clear, Color.accentColor.opacity(0.1), .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: 40)
                .offset(y: -40 + phase * (height + 40))
                .frame(maxHeight: .infinity, alignment: .top)
        }
        .allowsHitTesting(false)
    }
}

private struct EmailCard: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.primary.opacity(0.1)))
            .shadow(color: .black.opacity(0.1), radius: 12, y: 5)
            .shadow(color: .black.opacity(0.06), radius: 1, y: 0.5)
    }
}
