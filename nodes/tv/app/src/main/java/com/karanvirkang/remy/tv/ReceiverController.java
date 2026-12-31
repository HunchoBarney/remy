package com.karanvirkang.remy.tv;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import okhttp3.HttpUrl;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class ReceiverController {
    private static final String BRAIN = "https://remy-brain-staging.gokayakusa.workers.dev";
    private static final String KEYS = "https://jarvis-keys.gokayakusa.workers.dev";
    private final ReceiverActivity ui;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final NodeApi api = new NodeApi(HttpUrl.get(BRAIN), HttpUrl.get(KEYS));
    private final DeviceVault vault;
    private final Runnable expiry = this::checkExpiry;

    private int generation;
    private String launchHint;
    private boolean loaded;
    private boolean redeeming;
    private NodeApi.Identity identity;
    private Link link;
    private ScreenSession.Mac pin;
    private ScreenSession session;
    private LayoutHints layout;
    private RtcReceiver rtc;
    private boolean rendering;
    private boolean verifiedOffer;
    private String retired;
    private final List<RtcReceiver.Candidate> remoteIce = new ArrayList<>();

    ReceiverController(ReceiverActivity ui) {
        this.ui = ui;
        vault = new DeviceVault(ui, BRAIN);
    }

    void start(String launch) {
        int ticket = ++generation;
        loaded = false;
        launchHint = launch;
        ui.status("Opening Remy Screens…");
        io.execute(() -> {
            try {
                NodeApi.Identity stored = vault.load();
                ScreenSession.Mac pinned = vault.pin(stored);
                main.post(() -> {
                    if (ticket != generation) return;
                    loaded = true;
                    identity = stored;
                    pin = pinned;
                    idle();
                    String pending = launchHint;
                    launchHint = null;
                    if (pending != null) launch(pending);
                });
            } catch (DeviceVault.UnsupportedDeviceKey ignored) {
                main.post(() -> {
                    if (ticket == generation) ui.status("This TV doesn’t provide a hardware-backed device key.");
                });
            } catch (IOException | GeneralSecurityException | RuntimeException ignored) {
                main.post(() -> {
                    if (ticket == generation) {
                        loaded = true;
                        relinkRequired();
                    }
                });
            }
        });
    }

    void stop() {
        generation++;
        loaded = false;
        launchHint = null;
        redeeming = false;
        end("viewer_stopped", true, false);
        disconnect();
    }

    void destroy() {
        stop();
        main.removeCallbacksAndMessages(null);
        io.shutdownNow();
    }

    void enroll(String entered) {
        if (!loaded || redeeming || vault.linked(identity) || vault.needsRelink()) return;
        String code = Enrollment.linkCode(entered);
        if (code == null) {
            ui.status("Enter the six-character device link code from your Mac.");
            return;
        }
        redeeming = true;
        ui.config(false, false, null, null);
        ui.status("Requesting a device link…");
        poll(new Enrollment(), code, generation);
    }

    private void poll(Enrollment enrollment, String code, int ticket) {
        if (ticket != generation) return;
        io.execute(() -> {
            try {
                NodeApi.Identity stored = vault.provision(api::mint);
                String fingerprint = Proofs.deviceFingerprint(stored.point);
                NodeApi.Reply reply = api.redeem(stored, code);
                JSONObject body = reply.body();
                JSONObject account = body.optJSONObject("account");
                Enrollment.Result result = enrollment.redeem(reply.status(),
                        "registered".equals(NodeApi.string(body, "device_key")),
                        account != null && NodeApi.string(account, "id") != null,
                        Boolean.TRUE.equals(body.opt("waiting")), NodeApi.integer(body, "expires_at"),
                        NodeApi.string(body, "fingerprint"), fingerprint, wall());
                if (result == Enrollment.Result.REGISTERED) vault.markLinked(stored);
                main.post(() -> {
                    if (ticket != generation) return;
                    identity = stored;
                    if (result == Enrollment.Result.REGISTERED) {
                        redeeming = false;
                        idle();
                        findMac();
                    } else if (result == Enrollment.Result.WAITING) {
                        ui.config(false, false, null, fingerprint);
                        ui.status("Compare the TV fingerprint on your Mac, then choose Allow there.");
                        main.postDelayed(() -> poll(enrollment, code, ticket), 3_000);
                    } else {
                        NodeApi.Refusal refusal = NodeApi.refusal(NodeApi.string(body, "error"));
                        if (refusal != NodeApi.Refusal.OTHER) relinkRequired();
                        else failedEnrollment(reply.status() == 429 ? "Too many attempts. Try again later."
                                : "The device link was refused or expired. Check the code on your Mac.");
                    }
                });
            } catch (NodeApi.RelinkRequired ignored) {
                main.post(() -> {
                    if (ticket == generation) relinkRequired();
                });
            } catch (DeviceVault.UnsupportedDeviceKey ignored) {
                main.post(() -> {
                    if (ticket == generation) failedEnrollment("This TV doesn’t provide a hardware-backed device key.");
                });
            } catch (IOException | GeneralSecurityException | JSONException | RuntimeException ignored) {
                main.post(() -> {
                    if (ticket == generation) failedEnrollment("Couldn’t complete the device link. Try again.");
                });
            }
        });
    }

    private void failedEnrollment(String message) {
        redeeming = false;
        idle();
        ui.status(message);
    }

    void findMac() {
        if (!loaded || !vault.linked(identity) || vault.needsRelink() || session != null) return;
        disconnect();
        ui.status("Looking for Macs in your Remy home…");
        Link current = new Link(true);
        link = current;
        open(current, false);
    }

    void confirmMac(ScreenSession.Mac candidate) {
        if (session != null || link == null || !link.keyed || !link.discovery.isCurrent(candidate)) return;
        try {
            vault.savePin(identity, candidate);
            pin = candidate;
            disconnect();
            idle();
        } catch (IOException | JSONException ignored) {
            ui.status("Couldn’t save the Mac pin. Try again.");
        }
    }

    boolean hasScreenRequest() { return session != null || launchHint != null; }

    void launch(String id) {
        if (!Proofs.sessionId(id)) return;
        if (!loaded) {
            if (launchHint == null) launchHint = id;
            return;
        }
        if (redeeming || session != null || id.equals(retired)) return;
        if (vault.needsRelink()) { idle(); return; }
        if (!vault.linked(identity) || pin == null) {
            ui.status("Link the TV and confirm a Mac before opening a screen.");
            return;
        }
        disconnect();
        session = new ScreenSession(id, pin, elapsed());
        layout = new LayoutHints();
        ui.config(true, false, pin.name(), Proofs.deviceFingerprint(identity.point));
        ui.status("Waiting for the Mac’s screen…");
        checkExpiry();
        Link current = new Link(false);
        link = current;
        open(current, false);
    }

    void hint(String id, String action) {
        if (active(id) && layout.matchesHint(action)) updateLayout();
    }

    void presentationChanged() {
        if (session == null || !rendering || !active(session.id())) return;
        String current = ui.appliedLayout();
        if (current != null && session.layoutApplied(session.id(), current, wall(), elapsed())) {
            send("screen.state", "session", session.id(), "state", current);
        }
        updateLayout();
    }

    void pictureModeChanged() {
        if (layout != null) layout.modeChanged();
        presentationChanged();
    }

    private void updateLayout() {
        if (!rendering || session == null || !active(session.id())) return;
        ui.applyLayout(layout);
        String current = ui.appliedLayout();
        String id = layout.takeResult(current);
        if (id != null) send("screen.state", "session", session.id(), "state", current, "layout_id", id);
    }

    private void open(Link current, boolean retried) {
        NodeApi.Identity key = identity;
        int attempt = ++current.attempt;
        if (!retried) {
            main.postDelayed(() -> {
                if (link == current && !current.keyed) socketFailed(current);
            }, 25_000);
        }
        io.execute(() -> {
            try {
                WebSocket socket = api.open(key, new WebSocketListener() {
                    @Override public void onOpen(WebSocket ws, Response response) {
                        main.post(() -> {
                            if (link != current || current.attempt != attempt) { ws.cancel(); return; }
                            current.socket = ws;
                            try {
                                if (!ws.send(NodeApi.hello().toString())) socketFailed(current);
                            } catch (JSONException ignored) {
                                socketFailed(current);
                            }
                        });
                    }

                    @Override public void onMessage(WebSocket ws, String data) {
                        if (data.length() > 65_536) return;
                        main.post(() -> {
                            if (link != current || current.socket != ws) return;
                            try {
                                message(current, new JSONObject(data));
                            } catch (JSONException ignored) { }
                        });
                    }

                    @Override public void onClosing(WebSocket ws, int code, String reason) {
                        main.post(() -> {
                            if (link != current || current.attempt != attempt) return;
                            if (code == 4003 || code == 4401) relinkRequired();
                            else socketFailed(current);
                        });
                    }

                    @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                        NodeApi.Refusal refusal = NodeApi.refusal(response);
                        if (response != null && response.body() != null) response.body().close();
                        main.post(() -> {
                            if (link != current || current.attempt != attempt) return;
                            if (!retried && refusal == NodeApi.Refusal.RETRY_PROOF) open(current, true);
                            else if (refusal != NodeApi.Refusal.OTHER) relinkRequired();
                            else socketFailed(current);
                        });
                    }
                });
                main.post(() -> {
                    if (link != current || current.attempt != attempt) socket.cancel();
                    else current.socket = socket;
                });
            } catch (NodeApi.RelinkRequired ignored) {
                main.post(() -> {
                    if (link == current) relinkRequired();
                });
            } catch (IOException | JSONException | GeneralSecurityException | RuntimeException ignored) {
                main.post(() -> socketFailed(current));
            }
        });
    }

    private void message(Link current, JSONObject frame) throws JSONException {
        String type = NodeApi.string(frame, "type");
        if (type == null) return;
        if (!current.keyed) {
            boolean canLink = false;
            JSONArray types = frame.optJSONArray("types");
            if ("features".equals(type) && types != null) {
                for (int i = 0; i < types.length(); i++) canLink |= "devices.link".equals(types.opt(i));
            }
            if (current.ready.update(type, canLink)) {
                current.keyed = true;
                if (current.finding) {
                    current.discoveryId = UUID.randomUUID().toString();
                    current.discovery.begin(current.discoveryId);
                    send("screen.devices.get", "id", current.discoveryId);
                    main.postDelayed(() -> {
                        if (link == current && !current.discoveryAnswered) socketFailed(current);
                    }, 8_000);
                } else if (session != null && session.join(true, elapsed())) {
                    send("screen.join", "session", session.id());
                }
            } else if ("features".equals(type) && !canLink) {
                relinkRequired();
            }
            return;
        }
        if (current.finding) {
            if ("screen.devices".equals(type)
                    && current.discovery.receive(NodeApi.string(frame, "id"), frame.optJSONArray("devices"))) {
                current.discoveryAnswered = true;
                ui.status(current.discovery.candidates().isEmpty() ? "No Macs with verified keys were found."
                        : "Choose a Mac, then compare its fingerprint before confirming.");
                ui.candidates(current.discovery.candidates());
                main.postDelayed(() -> {
                    if (link != current) return;
                    disconnect();
                    idle();
                }, 120_000);
            } else if ("error".equals(type) && current.discoveryId != null
                    && current.discoveryId.equals(NodeApi.string(frame, "id"))) {
                disconnect();
                ui.status("Screens discovery is unavailable on this Remy service.");
            }
            return;
        }
        String id = NodeApi.string(frame, "session");
        if (session == null || !session.matches(id)) return;
        if (session.expired(wall(), elapsed())) { checkExpiry(); return; }
        switch (type) {
            case "screen.view" -> view(frame, id);
            case "screen.signal" -> signal(frame, id);
            case "screen.layout" -> {
                if (!active(id)) return;
                String request = NodeApi.string(frame, "layout_id");
                layout.fromBrain(NodeApi.string(frame, "size"), Proofs.sessionId(request) ? request : null);
                updateLayout();
            }
            case "screen.ended" -> end("ended", false, true);
            default -> { }
        }
    }

    private void view(JSONObject frame, String id) {
        JSONObject sender = frame.optJSONObject("sender");
        if (sender == null) sender = new JSONObject();
        ScreenSession.View decision = session.view(id, NodeApi.string(sender, "id"), NodeApi.string(sender, "kind"),
                NodeApi.string(sender, "key"), NodeApi.integer(frame, "expires"), wall(), elapsed());
        if (decision == ScreenSession.View.IGNORED) return;
        if (decision == ScreenSession.View.REJECTED) { end("peer_untrusted", true, false); return; }
        checkExpiry();
        if (!active(id)) return;
        layout.fromBrain(NodeApi.string(frame, "size"));
        List<RtcReceiver.Server> servers = iceServers(frame.optJSONArray("ice_servers"));
        if (servers == null) { end("rtc_failed", true, false); return; }
        try {
            ui.showVideo(true);
            rtc = new RtcReceiver(ui, ui.renderer(), servers, new RtcReceiver.Events() {
                @Override public void answer(String sdp) {
                    if (!active(id)) return;
                    String fingerprint = Proofs.videoFingerprint(sdp);
                    if (fingerprint == null) { end("proof_invalid", true, false); return; }
                    if (!session.answer(id, wall(), elapsed())) return;
                    try {
                        String proof = Proofs.sign(identity.signer, Proofs.screenTranscript(id, fingerprint));
                        send("screen.signal", "session", id,
                                "sdp", NodeApi.json("type", "answer", "sdp", sdp), "proof", proof);
                    } catch (GeneralSecurityException | JSONException ignored) {
                        end("proof_invalid", true, false);
                    }
                }

                @Override public void candidate(RtcReceiver.Candidate candidate) {
                    if (!active(id) || !session.localIce(id, wall(), elapsed())) return;
                    try {
                        Object value = candidate == null ? JSONObject.NULL : NodeApi.json(
                                "candidate", candidate.candidate(), "sdpMid", candidate.mid(),
                                "sdpMLineIndex", candidate.line());
                        send("screen.signal", "session", id, "candidate", value);
                    } catch (JSONException ignored) {
                        end("rtc_failed", true, false);
                    }
                }

                @Override public void failed() {
                    if (active(id)) end("rtc_failed", true, false);
                }

                @Override public void rendering() {
                    if (session == null || !session.mediaStarted(id, wall(), elapsed())) return;
                    rendering = true;
                    checkExpiry();
                    if (session == null) return;
                    ui.status("");
                    presentationChanged();
                }
            });
        } catch (RuntimeException ignored) {
            end("rtc_failed", true, false);
        }
    }

    private void signal(JSONObject frame, String id) {
        String from = NodeApi.string(frame, "from");
        if (rtc == null || !session.signal(id, from, wall(), elapsed())) return;
        if (frame.has("sdp") == frame.has("candidate")) return;
        if (frame.has("sdp")) {
            JSONObject sdp = frame.optJSONObject("sdp");
            if (sdp == null) return;
            String body = NodeApi.string(sdp, "sdp");
            ScreenSession.Offer decision = session.offer(id, from, NodeApi.string(sdp, "type"),
                    body, NodeApi.string(frame, "proof"), wall(), elapsed());
            if (decision == ScreenSession.Offer.INVALID) { end("proof_invalid", true, false); return; }
            if (decision != ScreenSession.Offer.VERIFIED) return;
            verifiedOffer = true;
            rtc.offer(body);
            for (RtcReceiver.Candidate candidate : remoteIce) rtc.candidate(candidate);
            remoteIce.clear();
            return;
        }
        RtcReceiver.Candidate candidate = null;
        if (!frame.isNull("candidate")) {
            JSONObject value = frame.optJSONObject("candidate");
            if (value == null) return;
            String line = NodeApi.string(value, "candidate");
            String mid = NodeApi.string(value, "sdpMid");
            long index = NodeApi.integer(value, "sdpMLineIndex");
            if (line == null || line.isEmpty() || line.length() > 1_000 || line.indexOf('\n') >= 0
                    || line.indexOf('\r') >= 0 || line.indexOf('\0') >= 0
                    || (mid != null && mid.length() > 32) || index > 64 || (mid == null && index < 0)) return;
            candidate = new RtcReceiver.Candidate(line, mid, index < 0 ? null : (int) index);
        }
        if (verifiedOffer) rtc.candidate(candidate);
        else if (remoteIce.size() < 100) remoteIce.add(candidate);
    }

    private static List<RtcReceiver.Server> iceServers(JSONArray servers) {
        if (servers == null || servers.length() > 16) return null;
        List<RtcReceiver.Server> result = new ArrayList<>();
        for (int i = 0; i < servers.length(); i++) {
            JSONObject item = servers.optJSONObject(i);
            if (item == null) return null;
            JSONArray urls = item.optJSONArray("urls");
            if (urls == null || urls.length() == 0 || urls.length() > 16) return null;
            List<String> entries = new ArrayList<>();
            for (int j = 0; j < urls.length(); j++) {
                Object url = urls.opt(j);
                if (!(url instanceof String value) || value.length() > 512
                        || !value.matches("(?:stun|stuns|turn|turns):[^\\s@/#]+")) return null;
                entries.add(value);
            }
            String username = NodeApi.string(item, "username");
            String credential = NodeApi.string(item, "credential");
            if ((username != null && username.length() > 512) || (credential != null && credential.length() > 512)) return null;
            result.add(new RtcReceiver.Server(entries, username, credential));
        }
        return result;
    }

    private void checkExpiry() {
        main.removeCallbacks(expiry);
        if (session == null) return;
        long now = elapsed();
        long remaining = session.remaining(wall(), now);
        if (remaining <= 0) end(session.mediaTimedOut(now) ? "rtc_failed" : "expired", true, rendering);
        else main.postDelayed(expiry, Math.min(remaining, 30_000));
    }

    private void end(String reason, boolean notify, boolean returnToPrevious) {
        if (session == null) return;
        String id = session.id();
        retired = id;
        session = null;
        main.removeCallbacks(expiry);
        if (notify) send("screen.state", "session", id, "state", "ended", "reason", reason);
        disconnect();
        RtcReceiver old = rtc;
        rtc = null;
        if (old != null) {
            try {
                old.close();
            } catch (RuntimeException | LinkageError ignored) { }
        }
        boolean dismiss = returnToPrevious || rendering || ui.isInPictureInPictureMode();
        rendering = false;
        verifiedOffer = false;
        layout = null;
        remoteIce.clear();
        ui.showVideo(false);
        if (dismiss) ui.finish();
        else if (loaded) {
            idle();
            ui.status(switch (reason) {
                case "peer_untrusted", "proof_invalid" -> "The Mac’s screen identity couldn’t be verified.";
                case "rtc_failed" -> "The TV couldn’t open the video.";
                case "expired" -> "The screen request expired. Try again from your Mac.";
                case "disconnected" -> "The screen connection closed.";
                default -> "The screen ended.";
            });
        }
    }

    private void idle() {
        if (vault.needsRelink()) {
            ui.config(false, false, null, null);
            ui.showReset();
            ui.status("This TV needs a new device link.");
            return;
        }
        boolean linked = vault.linked(identity);
        ui.config(linked, true, pin == null ? null : pin.name(),
                identity == null ? null : Proofs.deviceFingerprint(identity.point));
        ui.status(!linked ? "Enter a device link code from your Mac."
                : pin == null ? "Choose and confirm the Mac that may show its screen here."
                : "Ready. Start a screen share from your Mac.");
    }

    private void relinkRequired() {
        redeeming = false;
        vault.requireRelink();
        end("relink_required", false, false);
        disconnect();
        idle();
    }

    void resetLink() {
        if (!loaded || redeeming || !vault.needsRelink()) return;
        redeeming = true;
        int ticket = generation;
        ui.config(false, false, null, null);
        ui.status("Resetting the local device link…");
        io.execute(() -> {
            try {
                vault.reset();
                main.post(() -> {
                    if (generation != ticket) return;
                    identity = null;
                    pin = null;
                    redeeming = false;
                    idle();
                });
            } catch (IOException | GeneralSecurityException | RuntimeException ignored) {
                main.post(() -> {
                    if (generation != ticket) return;
                    redeeming = false;
                    idle();
                    ui.status("Couldn’t reset the local link. Try again.");
                });
            }
        });
    }

    private void socketFailed(Link current) {
        if (link != current) return;
        if (session != null) end("disconnected", false, rendering);
        else {
            disconnect();
            ui.status("Couldn’t open a verified Remy connection.");
        }
    }

    private void disconnect() {
        Link old = link;
        link = null;
        ui.candidates(Collections.emptyList());
        if (old != null && old.socket != null) old.socket.close(1000, null);
    }

    private void send(String type, Object... values) {
        if (link == null || !link.keyed || link.socket == null) return;
        try {
            link.socket.send(NodeApi.json(values).put("type", type).toString());
        } catch (JSONException ignored) { }
    }

    private boolean active(String id) {
        return session != null && session.active(id, wall(), elapsed());
    }

    private static long elapsed() { return SystemClock.elapsedRealtime(); }

    private static long wall() { return System.currentTimeMillis(); }

    private static final class Link {
        final boolean finding;
        final Enrollment.SocketReady ready = new Enrollment.SocketReady();
        final PeerDiscovery discovery = new PeerDiscovery();
        WebSocket socket;
        int attempt;
        String discoveryId;
        boolean discoveryAnswered;
        boolean keyed;

        Link(boolean finding) { this.finding = finding; }
    }
}
