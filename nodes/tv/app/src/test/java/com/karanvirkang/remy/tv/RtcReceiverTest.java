package com.karanvirkang.remy.tv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class RtcReceiverTest {
    private static final String SESSION = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    private static final String VIDEO = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:screen\r\n";

    @Test
    public void acceptsActiveVideoOfferAndReceiveOnlyAnswer() {
        assertEquals("screen", RtcReceiver.videoMid(SESSION + VIDEO + "a=sendonly\r\n", true));
        assertEquals("screen", RtcReceiver.videoMid(SESSION + "a=sendrecv\r\n" + VIDEO, true));
        assertEquals("screen", RtcReceiver.videoMid(SESSION + VIDEO + "a=recvonly\r\n", false));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=sendrecv\r\n", false));
    }

    @Test
    public void rejectsNonVideoOrMoreThanOneMediaSectionEvenIfDisabled() {
        String send = "a=sendonly\r\n";
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO.replace("video", "audio") + send, true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + send + VIDEO, true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + send
                + "m=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + send
                + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n", true));
    }

    @Test
    public void rejectsDisabledAmbiguousOrMalformedVideoOffer() {
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO, true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=inactive\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=recvonly\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=sendonly\r\na=inactive:value\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=sendonly\r\na=inactive\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO.replace("video 9", "video 0") + "a=sendonly\r\n", true));
        assertNull(RtcReceiver.videoMid(SESSION + VIDEO + "a=sendonly\r\nm=audio\u0000\r\n", true));
    }
}
