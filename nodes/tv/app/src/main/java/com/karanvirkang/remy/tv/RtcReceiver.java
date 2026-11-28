package com.karanvirkang.remy.tv;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import java.util.logging.Level;
import java.util.logging.Logger;

import org.webrtc.DataChannel;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.Logging;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RendererCommon;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceViewRenderer;
import org.webrtc.VideoTrack;

/**
 * One verified offer per receiver. Call from the main thread; events arrive on
 * that thread, and local candidates follow the answer callback.
 */
public final class RtcReceiver implements AutoCloseable {
    public record Server(List<String> urls, String username, String credential) {
        @Override public String toString() { return "ICE server"; }
    }
    public record Candidate(String candidate, String mid, Integer line) {
        @Override public String toString() { return "ICE candidate"; }
    }

    public interface Events {
        void answer(String sdp);
        void candidate(Candidate candidate);
        void failed();
        void rendering();
    }

    private static final int MAX_PENDING_CANDIDATES = 128;
    private static boolean initialized;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Context context;
    private final SurfaceViewRenderer renderer;
    private final List<Server> servers;
    private final Events events;
    private final List<Candidate> remotePending = new ArrayList<>();
    private final List<Candidate> localPending = new ArrayList<>();
    private EglBase egl;
    private PeerConnectionFactory factory;
    private PeerConnection peer;
    private VideoTrack track;
    private String mid;
    private boolean rendererInitialized;
    private boolean closed;
    private boolean remoteSet;
    private boolean remoteEnded;
    private boolean answerSent;
    private boolean rendered;

    public RtcReceiver(Context context, SurfaceViewRenderer renderer, List<Server> servers, Events events) {
        requireMain();
        this.context = context.getApplicationContext();
        this.renderer = renderer;
        this.servers = new ArrayList<>(servers);
        this.events = events;
    }

    public void offer(String verifiedSdp) {
        requireMain();
        if (closed) return;
        if (mid != null || (mid = videoMid(verifiedSdp, true)) == null) {
            post(this::fail);
            return;
        }
        try {
            initialize(context);
            egl = EglBase.create();
            rendererInitialized = true;
            renderer.init(egl.getEglBaseContext(), null);
            renderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT);
            renderer.addFrameListener(unused -> post(() -> {
                rendered = true;
                if (answerSent) events.rendering();
            }), 0f);

            PeerConnectionFactory.Options options = new PeerConnectionFactory.Options();
            options.disableNetworkMonitor = true;
            factory = PeerConnectionFactory.builder()
                    .setOptions(options)
                    .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext()))
                    .createPeerConnectionFactory();

            List<PeerConnection.IceServer> iceServers = new ArrayList<>();
            for (Server server : servers) {
                iceServers.add(PeerConnection.IceServer.builder(server.urls())
                        .setUsername(server.username() == null ? "" : server.username())
                        .setPassword(server.credential() == null ? "" : server.credential())
                        .createIceServer());
            }
            PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(iceServers);
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            peer = factory.createPeerConnection(config, new PeerObserver());
            if (peer == null) {
                post(this::fail);
                return;
            }
            peer.setAudioPlayout(false);
            peer.setAudioRecording(false);
            peer.setRemoteDescription(new SdpStep(null, this::remoteDescriptionSet),
                    new SessionDescription(SessionDescription.Type.OFFER, verifiedSdp));
        } catch (RuntimeException | LinkageError ignored) {
            post(this::fail);
        }
    }

    /**
     * A null candidate ends remote trickling. The Java API has no native
     * end-of-candidates call, so the marker is consumed here.
     */
    public void candidate(Candidate candidate) {
        requireMain();
        if (closed || remoteEnded) return;
        if (candidate == null) {
            remoteEnded = true;
        } else if (remoteSet) {
            addRemoteCandidate(candidate);
        } else if (remotePending.size() < MAX_PENDING_CANDIDATES) {
            remotePending.add(candidate);
        } else {
            post(this::fail);
        }
    }

    private static void initialize(Context context) {
        if (initialized) return;
        try {
            Class.forName(Logging.class.getName(), true, Logging.class.getClassLoader());
        } catch (ClassNotFoundException e) {
            throw new IllegalStateException(e);
        }
        Logger.getLogger(Logging.class.getName()).setLevel(Level.OFF);
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
                .setEnableInternalTracer(false)
                .setNativeLibraryLoader(name -> {
                    System.loadLibrary(name);
                    Logging.enableLogToDebugOutput(Logging.Severity.LS_NONE);
                    return true;
                })
                .setInjectableLogger((message, severity, tag) -> {}, Logging.Severity.LS_NONE)
                .createInitializationOptions());
        initialized = true;
    }

    static String videoMid(String sdp, boolean offer) {
        if (sdp == null || sdp.length() > 65536) return null;
        String[] lines = sdp.split("\r\n|\n", -1);
        if (!lines[0].equals("v=0")) return null;
        boolean video = false;
        String mid = null;
        String sessionDirection = null;
        String mediaDirection = null;
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            if (i == lines.length - 1 && line.isEmpty()) break;
            if (line.length() < 3 || line.charAt(1) != '='
                    || line.charAt(0) < 'a' || line.charAt(0) > 'z') return null;
            for (int j = 2; j < line.length(); j++) {
                if (Character.isISOControl(line.charAt(j))) return null;
            }
            if (line.startsWith("m=")) {
                if (video) return null;
                String[] media = line.substring(2).split(" +");
                if (media.length < 4 || !media[0].equals("video")
                        || !media[1].matches("[0-9]{1,5}")
                        || Integer.parseInt(media[1]) <= 0 || Integer.parseInt(media[1]) > 65535
                        || !media[2].equals("UDP/TLS/RTP/SAVPF")) return null;
                video = true;
            } else if (line.startsWith("a=mid:")) {
                if (!video || mid != null) return null;
                mid = line.substring(6);
                if (!mid.matches("[A-Za-z0-9_.-]{1,64}")) return null;
            } else if (line.startsWith("a=")) {
                String attribute = line.split("[: ]", 2)[0];
                if (attribute.equals("a=sendonly") || attribute.equals("a=sendrecv")
                        || attribute.equals("a=recvonly") || attribute.equals("a=inactive")) {
                    if (!line.equals(attribute)) return null;
                    if (video) {
                        if (mediaDirection != null) return null;
                        mediaDirection = attribute;
                    } else {
                        if (sessionDirection != null) return null;
                        sessionDirection = attribute;
                    }
                }
            }
        }
        String direction = mediaDirection != null ? mediaDirection : sessionDirection;
        if (offer ? ("a=sendonly".equals(direction) || "a=sendrecv".equals(direction))
                : "a=recvonly".equals(direction)) return mid;
        return null;
    }

    private void remoteDescriptionSet() {
        List<RtpTransceiver> transceivers = peer.getTransceivers();
        if (transceivers.size() != 1) {
            fail();
            return;
        }
        RtpTransceiver video = transceivers.get(0);
        if (video.getMediaType() != MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO
                || !mid.equals(video.getMid())
                || !(video.getReceiver().track() instanceof VideoTrack receivedTrack)
                || !video.setDirection(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY)) {
            fail();
            return;
        }
        track = receivedTrack;
        track.addSink(renderer);
        remoteSet = true;
        for (Candidate candidate : remotePending) addRemoteCandidate(candidate);
        remotePending.clear();
        peer.createAnswer(new SdpStep(this::answerCreated, null), new MediaConstraints());
    }

    private void answerCreated(SessionDescription answer) {
        if (answer.type != SessionDescription.Type.ANSWER || !mid.equals(videoMid(answer.description, false))) {
            fail();
            return;
        }
        peer.setLocalDescription(new SdpStep(null, () -> {
            events.answer(answer.description);
            if (closed) return;
            answerSent = true;
            for (Candidate candidate : localPending) {
                events.candidate(candidate);
                if (closed) return;
            }
            localPending.clear();
            if (rendered) events.rendering();
        }), answer);
    }

    private void addRemoteCandidate(Candidate candidate) {
        if (candidate.candidate() != null && candidate.candidate().startsWith("candidate:")
                && (candidate.mid() == null || mid.equals(candidate.mid()))
                && (candidate.line() == null || candidate.line() == 0)) {
            peer.addIceCandidate(new IceCandidate(mid, 0, candidate.candidate()));
        }
    }

    private void post(Runnable action) {
        main.post(() -> {
            if (!closed) action.run();
        });
    }

    private void fail() {
        close();
        events.failed();
    }

    @Override
    public void close() {
        requireMain();
        if (closed) return;
        closed = true;
        remotePending.clear();
        localPending.clear();
        try {
            if (track != null) track.removeSink(renderer);
        } finally {
            try {
                if (peer != null) peer.dispose();
            } finally {
                try {
                    if (factory != null) factory.dispose();
                } finally {
                    try {
                        if (rendererInitialized) renderer.release();
                    } finally {
                        if (egl != null) egl.release();
                    }
                }
            }
        }
    }

    private static void requireMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("RTC receiver must run on the main thread");
        }
    }

    private final class SdpStep implements SdpObserver {
        private final Consumer<SessionDescription> created;
        private final Runnable set;

        SdpStep(Consumer<SessionDescription> created, Runnable set) {
            this.created = created;
            this.set = set;
        }

        @Override public void onCreateSuccess(SessionDescription sdp) {
            post(() -> created.accept(sdp));
        }

        @Override public void onSetSuccess() {
            post(set);
        }

        @Override public void onCreateFailure(String unused) {
            post(RtcReceiver.this::fail);
        }

        @Override public void onSetFailure(String unused) {
            post(RtcReceiver.this::fail);
        }
    }

    private final class PeerObserver implements PeerConnection.Observer {
        @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            if (state == PeerConnection.PeerConnectionState.FAILED) post(RtcReceiver.this::fail);
        }

        @Override public void onIceCandidate(IceCandidate candidate) {
            post(() -> {
                Candidate local = new Candidate(candidate.sdp, candidate.sdpMid, candidate.sdpMLineIndex);
                if (answerSent) {
                    events.candidate(local);
                } else if (localPending.size() < MAX_PENDING_CANDIDATES) {
                    localPending.add(local);
                } else {
                    fail();
                }
            });
        }

        @Override public void onDataChannel(DataChannel channel) {
            main.post(() -> {
                channel.dispose();
                if (!closed) fail();
            });
        }

        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onRenegotiationNeeded() {}
    }
}
