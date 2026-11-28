import SwiftUI

/// The Remy mark on its own, for windows that show Remy in place (first
/// run): the same model and motion as the buddy, driven by a state and a
/// voice level.
public struct RemyFace: View {
    @State private var model: BuddyModel
    private let state: BuddyState
    private let level: Double

    public init(size: CGFloat, state: BuddyState = .idle, level: Double = 0) {
        _model = State(initialValue: BuddyModel(size: size))
        self.state = state
        self.level = level
    }

    public var body: some View {
        RemyMark(model: model)
            .frame(width: model.size, height: model.size)
            .onChange(of: state, initial: true) { model.state = state }
            .onChange(of: level) { model.level = min(max(level, 0), 1) }
            .accessibilityHidden(true)
    }
}
