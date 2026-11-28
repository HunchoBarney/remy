import RemyKit
import SwiftUI

/// The bottom of Home: the last few lines of the conversation and the orb.
/// Hold the orb to talk; tap it to talk hands-free, and tap again to stop.
struct TalkBar: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var typing = false
    @State private var text = ""
    @State private var downAt: Date?
    @State private var wasLatched = false
    @FocusState private var focused: Bool

    var body: some View {
        let voice = remy.voice
        VStack(spacing: 12) {
            if showsConversation {
                conversation
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
            HStack(spacing: 14) {
                if typing {
                    TextField("Ask Remy", text: $text)
                        .submitLabel(.send)
                        .focused($focused)
                        .onSubmit { remy.type(text); text = "" }
                        .padding(.horizontal, 18)
                        .frame(height: 52)
                        .glassEffect(.regular, in: .capsule)
                    Button("Talk", systemImage: "waveform") { typing = false; focused = false }
                        .labelStyle(.iconOnly)
                        .frame(width: 52, height: 52)
                        .glassEffect(.regular.interactive(), in: .circle)
                } else {
                    Button("Type", systemImage: "keyboard") { typing = true; focused = true }
                        .labelStyle(.iconOnly)
                        .frame(width: 52, height: 52)
                        .glassEffect(.regular.interactive(), in: .circle)
                    Spacer()
                    orb(voice)
                    Spacer()
                    Button("Stop", systemImage: "xmark") { remy.stop() }
                        .labelStyle(.iconOnly)
                        .frame(width: 52, height: 52)
                        .glassEffect(.regular.interactive(), in: .circle)
                        .opacity(voice.isOpen || !remy.working.isEmpty ? 1 : 0)
                        .disabled(!(voice.isOpen || !remy.working.isEmpty))
                }
            }
            .foregroundStyle(.primary)
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 6)
        .animation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.35, bounce: 0.15), value: showsConversation)
        .animation(.snappy(duration: 0.25), value: typing)
        .onChange(of: remy.talkNow) { _, now in
            guard now else { return }
            remy.talkNow = false
            typing = false
            if !voice.hearing { voice.press(); voice.latch() }
        }
    }

    private var showsConversation: Bool { remy.voice.isOpen || !remy.working.isEmpty || remy.voice.error != nil }

    private var conversation: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(remy.lines.suffix(3)) { line in
                Text(line.text)
                    .font(line.who == .you ? .subheadline : .body)
                    .foregroundStyle(line.who == .you ? .secondary : .primary)
                    .lineLimit(line.who == .you ? 2 : 6)
                    .frame(maxWidth: .infinity, alignment: line.who == .you ? .trailing : .leading)
            }
            if !remy.voice.partial.isEmpty {
                Text(remy.voice.partial)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            if let step = remy.working.values.first {
                Text(step).font(.footnote).foregroundStyle(.tertiary)
            }
            if let error = remy.voice.error {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    private func orb(_ voice: PhoneVoice) -> some View {
        RemyOrb(state: voice.state)
            .frame(width: 76, height: 76)
            .scaleEffect(voice.hearing && !reduceMotion ? 1.12 : 1)
            .animation(.spring(duration: 0.3, bounce: 0.35), value: voice.hearing)
            .overlay {
                if voice.state == .connecting { ProgressView().tint(.white) }
            }
            .contentShape(.circle)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard downAt == nil else { return }
                        downAt = .now
                        wasLatched = voice.latched
                        if !wasLatched { voice.press() }
                    }
                    .onEnded { _ in
                        let held = Date.now.timeIntervalSince(downAt ?? .now)
                        downAt = nil
                        if wasLatched { voice.toggle() } else if held < 0.3 { voice.latch() } else { voice.release() }
                    }
            )
            .sensoryFeedback(.impact(weight: .medium), trigger: voice.hearing)
            .accessibilityElement()
            .accessibilityLabel("Talk to Remy")
            .accessibilityValue(voice.hearing ? "Listening" : "")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { voice.toggle() }
    }
}
