package com.karanvirkang.remy.tv;

final class LayoutHints {
    private String desired = "full";
    private boolean restoreFull;
    private boolean smallRequested;
    private boolean enteringPip;
    private boolean exitingPip;
    private String requestId;

    void fromBrain(String size) { fromBrain(size, null); }

    void fromBrain(String size, String id) {
        if (!"small".equals(size) && !"full".equals(size)) return;
        if (id == null && size.equals(desired)) return;
        requestId = id;
        restoreFull = "full".equals(size);
        if (!restoreFull) smallRequested = false;
        desired = size;
    }

    boolean matchesHint(String action) { return desired.equals(action); }

    boolean wantsSmall() { return "small".equals(desired); }

    boolean trySmall(boolean resumed, boolean inPip) {
        if (!wantsSmall() || !resumed || inPip || smallRequested || enteringPip || exitingPip) return false;
        smallRequested = true;
        enteringPip = true;
        return true;
    }

    void smallRequestResult(boolean accepted) {
        if (!accepted) enteringPip = false;
    }

    void fullRequestFailed() { exitingPip = false; }

    void modeChanged() { enteringPip = exitingPip = false; }

    boolean takeFullTransition(boolean inPip) {
        if (!restoreFull || enteringPip || exitingPip) return false;
        restoreFull = false;
        exitingPip = inPip;
        return inPip;
    }

    String takeResult(String applied) {
        if (requestId == null || applied == null || enteringPip || exitingPip) return null;
        if (!applied.equals(desired) && (wantsSmall() ? !smallRequested : restoreFull)) return null;
        String id = requestId;
        requestId = null;
        return id;
    }
}
