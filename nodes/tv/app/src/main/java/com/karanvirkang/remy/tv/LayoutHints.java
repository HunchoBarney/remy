package com.karanvirkang.remy.tv;

final class LayoutHints {
    private String desired = "full";
    private boolean restoreFull;
    private boolean smallRequested;
    private boolean enteringPip;

    void fromBrain(String size) {
        if (!"small".equals(size) && !"full".equals(size)) return;
        if (size.equals(desired)) return;
        restoreFull = "full".equals(size);
        if (!restoreFull) smallRequested = false;
        desired = size;
    }

    boolean matchesHint(String action) { return desired.equals(action); }

    boolean wantsSmall() { return "small".equals(desired); }

    boolean trySmall(boolean resumed, boolean inPip) {
        if (!wantsSmall() || !resumed || inPip || smallRequested || enteringPip) return false;
        smallRequested = true;
        enteringPip = true;
        return true;
    }

    void smallRequestResult(boolean accepted) {
        if (!accepted) enteringPip = false;
    }

    void modeChanged() { enteringPip = false; }

    boolean takeFullTransition(boolean inPip) {
        if (!restoreFull || (!inPip && enteringPip)) return false;
        restoreFull = false;
        return inPip;
    }
}
