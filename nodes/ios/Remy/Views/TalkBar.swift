import RemyKit
import SwiftUI

/// The bottom of the screen: Remy itself, the talk control. A tap opens
/// Live and another ends it; the character listens, thinks and speaks with
/// the voice. The last few lines of the conversation sit above it.
struct TalkBar: View {
    @Environment(Remy.self) private var remy
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let state = remy.previewVoice ?? remy.voice.state
        let open = state != .idle || remy.voice.isOpen
        VStack(spacing: 12) {
            if showsConversation(open) {
                conversation
                    .transition(reduceMotion ? .opacity : .offset(y: 12).combined(with: .opacity))
            }
            Button {
                if remy.voice.isOpen || remy.voice.latched { remy.voice.end() } else { remy.voice.toggle() }
            } label: {
                RemyCharacter(mood: mood(state))
                    .frame(width: 44, height: 44)
                    .frame(width: 66, height: 66)
                    .contentShape(.circle)
            }
            .buttonStyle(PressScale())
            .glassEffect(.regular.interactive(), in: .circle)
            .sensoryFeedback(.impact(weight: .medium), trigger: open)
            .accessibilityLabel(open ? "Stop talking to Remy" : "Talk to Remy")
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 6)
        .animation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.35, bounce: 0.12), value: showsConversation(open))
        .onChange(of: remy.talkNow) { _, now in
            guard now else { return }
            remy.talkNow = false
            if !remy.voice.isOpen { remy.voice.toggle() }
        }
    }

    private func mood(_ state: PhoneVoice.State) -> RemyCharacter.Mood {
        switch state {
        case .listening: .listening
        case .speaking: .speaking
        case .connecting, .thinking: .thinking
        case .idle: remy.voice.error != nil ? .error : .idle
        }
    }

    private func showsConversation(_ open: Bool) -> Bool { (open && !remy.lines.isEmpty) || remy.voice.error != nil }

    private var conversation: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(remy.lines.suffix(3)) { line in
                Text(line.text)
                    .font(line.who == .you ? .subheadline : .body)
                    .foregroundStyle(line.who == .you ? .muted : .ink)
                    .lineLimit(line.who == .you ? 2 : 6)
                    .frame(maxWidth: .infinity, alignment: line.who == .you ? .trailing : .leading)
            }
            if !remy.voice.partial.isEmpty {
                Text(remy.voice.partial)
                    .font(.subheadline)
                    .foregroundStyle(.faint)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            if let error = remy.voice.error {
                Text(error).font(.footnote).foregroundStyle(.destructive)
            }
        }
        .padding(16)
        .background(.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.hairline))
        .shadow(color: .black.opacity(0.12), radius: 18, y: 6)
    }
}

/// Feedback on the press itself, before the finger lifts.
struct PressScale: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.94 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
