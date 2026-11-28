package com.karanvirkang.remy.tv;

import java.security.GeneralSecurityException;

final class ScreenSession {
    static final long JOIN_MS = 30_000;
    static final long FIRST_FRAME_MS = 30_000;
    static final long MAX_MS = 4 * 60 * 60 * 1000;
    enum View { IGNORED, REJECTED, ACCEPTED }
    enum Offer { IGNORED, INVALID, VERIFIED }

    record Mac(String id, String name, String key) {
        static Mac parse(String id, String kind, String name, String key) {
            if (!"mac".equals(kind) || id == null || !id.matches("[0-9a-f]{16}")) return null;
            try {
                Proofs.publicKey(key);
                String safeName = name == null || !name.matches("[\\p{L}\\p{N} '’. _()-]{1,40}") ? "Mac" : name;
                return new Mac(id, safeName, key);
            } catch (GeneralSecurityException ignored) {
                return null;
            }
        }
    }

    private final Mac pin;
    private final String id;
    private final long joinDeadline;
    private boolean joined;
    private long elapsedDeadline;
    private long wallDeadline;
    private long firstFrameDeadline;
    private boolean offerVerified;
    private boolean answerSent;
    private String appliedLayout;

    ScreenSession(String id, Mac pin, long elapsedNow) {
        if (!Proofs.sessionId(id) || pin == null) throw new IllegalArgumentException();
        this.id = id;
        this.pin = pin;
        this.joinDeadline = elapsedNow + JOIN_MS;
    }

    String id() { return id; }

    boolean matches(String incoming) { return id.equals(incoming); }

    boolean join(boolean keyedReady, long elapsedNow) {
        if (!keyedReady || joined || elapsedNow >= joinDeadline) return false;
        joined = true;
        return true;
    }

    View view(String incoming, String senderId, String senderKind, String senderKey,
              long expires, long wallNow, long elapsedNow) {
        if (!joined || elapsedDeadline != 0 || !matches(incoming) || elapsedNow >= joinDeadline) return View.IGNORED;
        if (!"mac".equals(senderKind) || !pin.id().equals(senderId) || !pin.key().equals(senderKey)
                || expires <= wallNow) return View.REJECTED;
        elapsedDeadline = elapsedNow + Math.min(MAX_MS, expires - wallNow);
        wallDeadline = Math.min(expires, wallNow + MAX_MS);
        firstFrameDeadline = elapsedNow + FIRST_FRAME_MS;
        return View.ACCEPTED;
    }

    boolean expired(long wallNow, long elapsedNow) {
        return remaining(wallNow, elapsedNow) <= 0;
    }

    long remaining(long wallNow, long elapsedNow) {
        if (elapsedDeadline == 0) return joinDeadline - elapsedNow;
        long lifetime = Math.min(elapsedDeadline - elapsedNow, wallDeadline - wallNow);
        return firstFrameDeadline == 0 ? lifetime : Math.min(lifetime, firstFrameDeadline - elapsedNow);
    }

    boolean mediaTimedOut(long elapsedNow) {
        return firstFrameDeadline != 0 && elapsedNow >= firstFrameDeadline;
    }

    boolean mediaStarted(String incoming, long wallNow, long elapsedNow) {
        if (!answerSent || firstFrameDeadline == 0 || !active(incoming, wallNow, elapsedNow)) return false;
        firstFrameDeadline = 0;
        return true;
    }

    boolean active(String incoming, long wallNow, long elapsedNow) {
        return elapsedDeadline != 0 && matches(incoming) && !expired(wallNow, elapsedNow);
    }

    boolean signal(String incoming, String from, long wallNow, long elapsedNow) {
        return "source".equals(from) && active(incoming, wallNow, elapsedNow);
    }

    Offer offer(String incoming, String from, String type, String sdp, String proof, long wallNow, long elapsedNow) {
        if (!signal(incoming, from, wallNow, elapsedNow) || !"offer".equals(type) || offerVerified) return Offer.IGNORED;
        if (!Proofs.verifyScreen(pin.key(), proof, id, sdp)) return Offer.INVALID;
        offerVerified = true;
        return Offer.VERIFIED;
    }

    boolean answer(String incoming, long wallNow, long elapsedNow) {
        if (!offerVerified || answerSent || !active(incoming, wallNow, elapsedNow)) return false;
        answerSent = true;
        return true;
    }

    boolean localIce(String incoming, long wallNow, long elapsedNow) {
        return answerSent && active(incoming, wallNow, elapsedNow);
    }

    boolean layoutApplied(String incoming, String size, long wallNow, long elapsedNow) {
        if (!active(incoming, wallNow, elapsedNow) || !("small".equals(size) || "full".equals(size))
                || size.equals(appliedLayout)) return false;
        appliedLayout = size;
        return true;
    }
}
