package com.karanvirkang.remy.tv;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.concurrent.TimeUnit;

import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class NodeApi {
    private static final MediaType JSON = MediaType.get("application/json");
    private final HttpUrl brain;
    private final HttpUrl keys;
    private final OkHttpClient client = new OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .callTimeout(10, TimeUnit.SECONDS)
            .pingInterval(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .build();

    NodeApi(HttpUrl brain, HttpUrl keys) {
        this.brain = brain;
        this.keys = keys;
    }

    static final class Identity {
        private final String token;
        final String install;
        final String point;
        final Proofs.Signer signer;

        Identity(String token, String point, Proofs.Signer signer) {
            if (!isToken(token)) throw new IllegalArgumentException();
            this.token = token;
            this.install = Proofs.hashHex(token);
            this.point = point;
            this.signer = signer;
        }
    }

    record Reply(int status, JSONObject body) {
        @Override public String toString() { return "HTTP " + status; }
    }

    enum Refusal { RETRY_PROOF, RELINK, OTHER }
    static final class RelinkRequired extends IOException { }

    static boolean isToken(String token) {
        return token != null && token.matches("jv1_[A-Za-z0-9_-]{43}");
    }

    String mint(String device) throws IOException, JSONException {
        Reply reply = post(keys, "/v1/installs", null, json("device", device), null);
        String token = string(reply.body(), "token");
        if (reply.status() != 201 || !isToken(token)) throw new IOException("install refused");
        return token;
    }

    Reply redeem(Identity identity, String code) throws IOException, JSONException, GeneralSecurityException {
        JSONObject body = json("code", code, "device", device());
        Reply reply = post(brain, "/v1/account/redeem", identity, body, proof(identity, "redeem"));
        if (reply.status() == 401 && "device_proof_invalid".equals(string(reply.body(), "error"))) {
            return post(brain, "/v1/account/redeem", identity, body, proof(identity, "redeem"));
        }
        return reply;
    }

    WebSocket open(Identity identity, WebSocketListener listener)
            throws IOException, JSONException, GeneralSecurityException {
        String proof = proof(identity, "node");
        Request request = request(brain, "/v1/node", identity, proof).build();
        return client.newWebSocket(request, listener);
    }

    static Refusal refusal(Response response) {
        if (response == null || (response.code() != 401 && response.code() != 403 && response.code() != 410)) {
            return Refusal.OTHER;
        }
        try {
            return refusal(readBounded(response.body()).trim());
        } catch (IOException ignored) {
            return Refusal.OTHER;
        }
    }

    static Refusal refusal(String code) {
        if (code == null) return Refusal.OTHER;
        return switch (code) {
            case "device_proof_invalid" -> Refusal.RETRY_PROOF;
            case "Unknown install", "unknown_install", "invite_required", "device_key_required",
                    "device_proof_required", "moved" -> Refusal.RELINK;
            default -> Refusal.OTHER;
        };
    }

    static JSONObject hello() throws JSONException {
        return json("type", "hello", "device", device(), "tools", new JSONArray(), "screens", json("view", true));
    }

    private String proof(Identity identity, String purpose)
            throws IOException, JSONException, GeneralSecurityException {
        Reply challenge = post(brain, "/v1/device/challenge", identity, new JSONObject(), null);
        if (refusal(string(challenge.body(), "error")) == Refusal.RELINK) throw new RelinkRequired();
        String nonce = string(challenge.body(), "nonce");
        long expiry = integer(challenge.body(), "expires");
        if (challenge.status() != 200 || Proofs.decode(nonce, 32) == null || expiry <= System.currentTimeMillis()) {
            throw new IOException("challenge refused");
        }
        return nonce + "." + Proofs.sign(identity.signer, Proofs.deviceTranscript(purpose, nonce, identity.install));
    }

    private Reply post(HttpUrl origin, String path, Identity identity, JSONObject data, String proof)
            throws IOException, JSONException {
        Request request = request(origin, path, identity, proof)
                .post(RequestBody.create(data.toString(), JSON))
                .build();
        try (Response response = client.newCall(request).execute()) {
            String body = readBounded(response.body());
            JSONObject parsed;
            try {
                parsed = new JSONObject(body);
            } catch (JSONException error) {
                if (response.isSuccessful()) throw error;
                parsed = new JSONObject();
            }
            return new Reply(response.code(), parsed);
        }
    }

    private static Request.Builder request(HttpUrl origin, String path, Identity identity, String proof) {
        Request.Builder request = new Request.Builder().url(origin.resolve(path)).header("User-Agent", "Remy-TV/1");
        if (identity != null) request.header("Authorization", "Bearer " + identity.token);
        if (proof != null) request.header("X-Remy-Device-Key", identity.point).header("X-Remy-Device-Proof", proof);
        return request;
    }

    private static String readBounded(ResponseBody body) throws IOException {
        if (body == null) return "";
        if (body.source().request(16_385)) throw new IOException("oversized response");
        return body.string();
    }

    private static JSONObject device() throws JSONException {
        return json("kind", "tv", "name", "Remy TV");
    }

    static JSONObject json(Object... keyValues) throws JSONException {
        JSONObject result = new JSONObject();
        for (int i = 0; i < keyValues.length; i += 2) result.put((String) keyValues[i], keyValues[i + 1]);
        return result;
    }

    static String string(JSONObject json, String key) {
        Object result = json.opt(key);
        return result instanceof String ? (String) result : null;
    }

    static long integer(JSONObject json, String key) {
        Object value = json.opt(key);
        return value instanceof Integer || value instanceof Long ? ((Number) value).longValue() : -1;
    }
}
