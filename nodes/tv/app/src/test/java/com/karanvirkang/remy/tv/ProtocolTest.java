package com.karanvirkang.remy.tv;

import static org.junit.Assert.*;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;

import org.json.JSONArray;
import org.junit.BeforeClass;
import org.junit.Test;

public class ProtocolTest {
    private static final String SESSION = "644a4984-c63c-4729-890b-7eed16b19778";
    private static final String FP = "AA:".repeat(31) + "1B";
    private static final String SDP = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-256 "
            + FP.toLowerCase(java.util.Locale.ROOT) + "\r\n";
    private static final String MAC = "1234567890abcdef";
    private static KeyPair keys;
    private static String point;
    private static String proof;

    @BeforeClass public static void fixture() throws Exception {
        SecureRandom rng = SecureRandom.getInstance("SHA1PRNG");
        rng.setSeed(Proofs.utf8("local deterministic protocol fixture"));
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"), rng);
        keys = generator.generateKeyPair();
        point = Proofs.point((ECPublicKey) keys.getPublic());
        proof = Proofs.sign(transcript -> {
            Signature signer = Signature.getInstance("SHA256withECDSA");
            signer.initSign(keys.getPrivate(), rng);
            signer.update(transcript);
            return signer.sign();
        }, Proofs.screenTranscript(SESSION, FP));
    }

    @Test public void rawSignatureMatchesStandardEncodingAndExactTranscript() throws Exception {
        assertArrayEquals(Proofs.utf8("remy-screen-v1\n" + SESSION + "\n" + FP), Proofs.screenTranscript(SESSION, FP));
        String nonce = "A".repeat(43);
        String installHash = "4".repeat(64);
        assertArrayEquals(Proofs.utf8("remy-device-v1\nredeem\n" + nonce + "\n" + installHash),
                Proofs.deviceTranscript("redeem", nonce, installHash));

        Signature independent = Signature.getInstance("SHA256withECDSAinP1363Format");
        independent.initVerify(keys.getPublic());
        independent.update(Proofs.utf8("remy-screen-v1\n" + SESSION + "\n" + FP));
        assertTrue(independent.verify(Base64.getUrlDecoder().decode(proof)));
        assertTrue(Proofs.verifyScreen(point, proof, SESSION, SDP));
        assertFalse(Proofs.verifyScreen(point, proof, "other", SDP));
        assertFalse(Proofs.verifyScreen(point, proof + "=", SESSION, SDP));
        assertFalse(Proofs.verifyScreen(point, proof, SESSION, SDP.replace("1b", "1a")));
    }

    @Test public void deviceLinkFingerprintMatchesBrainVectorAndInvalidPointsAreRefused() {
        String vector = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k";
        assertEquals("EDRC-YZAU-6KT4-OQPD", Proofs.deviceFingerprint(vector));
        byte[] offCurve = new byte[65];
        offCurve[0] = 4;
        assertNull(ScreenSession.Mac.parse(MAC, "mac", "Mac", Proofs.encode(offCurve)));
    }

    @Test public void rejectsConflictingMalformedOrMixedSdpFingerprintsAndMedia() {
        assertEquals(FP, Proofs.videoFingerprint(SDP));
        assertEquals(FP, Proofs.videoFingerprint(SDP + "a=fingerprint:sha-256 " + FP + "\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + "a=fingerprint:sha-256 " + FP.replace("1B", "0F") + "\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + "a=fingerprint:sha-384 " + FP + "\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + " a=fingerprint:sha-256 " + FP + "\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + "a=fingerprint:sha-256 1234\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
        assertNull(Proofs.videoFingerprint(SDP + "m=audio 0 UDP/TLS/RTP/SAVPF 0\r\n"));
        assertNull(Proofs.videoFingerprint(SDP.replace("\n", "")));
    }

    @Test public void pendingEnrollmentAndAnUnkeyedSocketDoNotAuthorizeJoin() {
        assertEquals("AB2CD3", Enrollment.linkCode("ab2-cd3"));
        assertNull(Enrollment.linkCode("A0B2CD"));
        assertNull(Enrollment.linkCode("AB2CD346"));
        Enrollment enrollment = new Enrollment();
        assertEquals(Enrollment.Result.WAITING,
                enrollment.redeem(202, true, true, true, 1000, "same", "same", 10));
        assertEquals(Enrollment.Result.REJECTED,
                enrollment.redeem(200, false, true, false, 0, null, "same", 11));
        assertEquals(Enrollment.Result.REJECTED,
                enrollment.redeem(202, false, false, true, 1000, "wrong", "same", 20));
        assertEquals(Enrollment.Result.REGISTERED,
                enrollment.redeem(200, true, true, false, 0, null, "same", 21));
        assertEquals(Enrollment.Result.REJECTED,
                enrollment.redeem(200, true, true, false, 0, null, "same", 1000));

        ScreenSession session = session();
        Enrollment.SocketReady socket = new Enrollment.SocketReady();
        assertFalse(session.join(socket.update("ready", false), 11));
        assertFalse(session.join(socket.update("features", false), 12));
        assertTrue(session.join(socket.update("features", true), 13));
        assertFalse(session.join(true, 14));
    }

    @Test public void onlyCorrelatedScreenDeviceListsOfferCurrentMacCandidates() throws Exception {
        PeerDiscovery discovery = new PeerDiscovery();
        JSONArray devices = new JSONArray()
                .put(NodeApi.json("id", MAC, "kind", "mac", "name", "Studio Mac", "key", point))
                .put(NodeApi.json("id", "ffffffffffffffff", "kind", "tv", "key", point));
        discovery.begin("request");
        assertFalse(discovery.receive("wrong", devices));
        assertTrue(discovery.candidates().isEmpty());
        assertTrue(discovery.receive("request", devices));
        ScreenSession.Mac candidate = discovery.candidates().get(0);
        assertEquals("Studio Mac", candidate.name());
        assertFalse(discovery.isCurrent(new ScreenSession.Mac(candidate.id(), candidate.name(), candidate.key())));
        assertTrue(discovery.isCurrent(candidate));
        discovery.begin("refresh");
        assertFalse(discovery.isCurrent(candidate));
        devices.put(NodeApi.json("id", MAC, "kind", "mac", "key", point));
        assertTrue(discovery.receive("refresh", devices));
        assertTrue(discovery.candidates().isEmpty());
    }

    @Test public void viewAndSignalingRequireTheExactSessionPinnedPeerAndDirection() {
        ScreenSession session = session();
        assertEquals(ScreenSession.View.IGNORED, session.view(SESSION, MAC, "mac", point, 9000, 3000, 11));
        assertTrue(session.join(true, 12));
        assertEquals(ScreenSession.View.IGNORED, session.view("mismatch", MAC, "mac", point, 9000, 3000, 13));
        assertEquals(ScreenSession.View.REJECTED, session.view(SESSION, "other", "mac", point, 9000, 3000, 13));
        assertEquals(ScreenSession.View.REJECTED, session.view(SESSION, MAC, "mac", "rotated", 9000, 3000, 13));
        assertEquals(ScreenSession.View.ACCEPTED, session.view(SESSION, MAC, "mac", point, 9000, 3000, 14));
        assertFalse(session.signal(SESSION, "viewer", 3000, 15));
        assertFalse(session.signal("other", "source", 3000, 15));
        assertTrue(session.signal(SESSION, "source", 3000, 15));
        assertEquals(ScreenSession.Offer.IGNORED, session.offer(SESSION, "source", "answer", SDP, proof, 3000, 16));
        assertEquals(ScreenSession.Offer.INVALID, session.offer(SESSION, "source", "offer", SDP, "bad", 3000, 17));
        assertFalse(session.answer(SESSION, 3000, 18));
        assertFalse(session.localIce(SESSION, 3000, 18));
        assertEquals(ScreenSession.Offer.VERIFIED, session.offer(SESSION, "source", "offer", SDP, proof, 3000, 19));
        assertEquals(ScreenSession.Offer.IGNORED, session.offer(SESSION, "source", "offer", SDP, proof, 3000, 20));
        assertTrue(session.answer(SESSION, 3000, 21));
        assertFalse(session.answer(SESSION, 3000, 22));
        assertTrue(session.localIce(SESSION, 3000, 22));
        assertFalse(session.localIce("other", 3000, 22));
        assertFalse(session.localIce(SESSION, 9000, 23));
    }

    @Test public void sessionExpiresOnEitherClockAndAppliedLayoutsAreIdempotent() {
        ScreenSession stale = session();
        assertFalse(stale.join(true, 10 + ScreenSession.JOIN_MS));
        ScreenSession current = session();
        assertTrue(current.join(true, 11));
        assertEquals(ScreenSession.View.ACCEPTED, current.view(SESSION, MAC, "mac", point,
                Long.MAX_VALUE, 5000, 20));
        assertEquals(ScreenSession.FIRST_FRAME_MS, current.remaining(5000, 20));
        assertEquals(ScreenSession.Offer.VERIFIED, current.offer(SESSION, "source", "offer", SDP, proof, 5000, 20));
        assertTrue(current.answer(SESSION, 5000, 20));
        assertTrue(current.mediaStarted(SESSION, 5000, 20));
        assertEquals(ScreenSession.MAX_MS, current.remaining(5000, 20));
        assertTrue(current.expired(5000 + ScreenSession.MAX_MS, 20));
        assertTrue(current.expired(1, 20 + ScreenSession.MAX_MS));
        assertTrue(current.layoutApplied(SESSION, "small", 5000, 21));
        assertFalse(current.layoutApplied(SESSION, "small", 5001, 22));
        assertFalse(current.layoutApplied("other", "full", 5001, 23));
        assertTrue(current.layoutApplied(SESSION, "full", 5001, 24));
    }

    @Test public void acceptedSessionsWithoutVideoExpireAndLateFramesCannotReviveThem() {
        ScreenSession current = session();
        assertTrue(current.join(true, 11));
        assertEquals(ScreenSession.View.ACCEPTED,
                current.view(SESSION, MAC, "mac", point, Long.MAX_VALUE, 5000, 20));
        assertFalse(current.mediaStarted(SESSION, 5000, 20));
        assertEquals(ScreenSession.Offer.VERIFIED, current.offer(SESSION, "source", "offer", SDP, proof, 5000, 21));
        assertTrue(current.answer(SESSION, 5000, 22));
        long deadline = 20 + ScreenSession.FIRST_FRAME_MS;
        assertFalse(current.expired(5000, deadline - 1));
        assertTrue(current.mediaTimedOut(deadline));
        assertTrue(current.expired(5000, deadline));
        assertFalse(current.mediaStarted(SESSION, 5000, deadline));
    }

    @Test public void resizeReportsTheObservedModeAfterRefusalOrTransition() {
        LayoutHints layout = new LayoutHints();
        layout.fromBrain("small", "declined");
        assertNull(layout.takeResult("full"));
        assertTrue(layout.trySmall(true, false));
        assertNull(layout.takeResult("full"));
        layout.smallRequestResult(false);
        assertEquals("declined", layout.takeResult("full"));
        assertNull(layout.takeResult("full"));

        layout.fromBrain("small", "retry");
        assertTrue(layout.trySmall(true, false));
        layout.smallRequestResult(true);
        assertNull(layout.takeResult("small"));
        layout.modeChanged();
        assertEquals("retry", layout.takeResult("small"));
    }

    @Test public void aNewResizeWaitsForAnOppositeTransitionInsteadOfConfirmingTheOldMode() {
        LayoutHints layout = new LayoutHints();
        layout.fromBrain("small", "enter");
        assertTrue(layout.trySmall(true, false));
        layout.smallRequestResult(true);

        layout.fromBrain("full", "leave");
        assertNull(layout.takeResult("full"));
        layout.modeChanged();
        assertTrue(layout.takeFullTransition(true));

        layout.fromBrain("small", "stay-small");
        assertFalse(layout.trySmall(true, true));
        assertNull(layout.takeResult("small"));
        layout.modeChanged();
        assertNull(layout.takeResult("full"));
        assertTrue(layout.trySmall(true, false));
        layout.smallRequestResult(true);
        layout.modeChanged();
        assertEquals("stay-small", layout.takeResult("small"));
    }

    @Test public void adbNeverSetsTheDesiredLayoutOrAppliesClose() {
        LayoutHints layout = new LayoutHints();
        assertFalse(layout.matchesHint("small"));
        assertFalse(layout.wantsSmall());
        assertFalse(layout.takeFullTransition(true));
        layout.fromBrain("small");
        assertFalse(layout.matchesHint("full"));
        assertFalse(layout.matchesHint("close"));
        assertTrue(layout.wantsSmall());
        assertFalse(layout.takeFullTransition(true));
        layout.fromBrain("full");
        assertTrue(layout.matchesHint("full"));
        assertTrue(layout.takeFullTransition(true));
        layout.fromBrain("full");
        assertFalse(layout.takeFullTransition(true));
    }

    @Test public void fullWaitsForAnInFlightPipEntryInsteadOfDiscardingAuthority() {
        LayoutHints layout = new LayoutHints();
        layout.fromBrain("small");
        assertTrue(layout.trySmall(true, false));
        layout.smallRequestResult(true);
        assertFalse(layout.trySmall(true, false));
        layout.fromBrain("full");
        assertFalse(layout.takeFullTransition(false));
        layout.modeChanged();
        assertTrue(layout.takeFullTransition(true));
        assertFalse(layout.takeFullTransition(true));
    }

    private static ScreenSession session() {
        return new ScreenSession(SESSION, new ScreenSession.Mac(MAC, "Mac", point), 10);
    }
}
