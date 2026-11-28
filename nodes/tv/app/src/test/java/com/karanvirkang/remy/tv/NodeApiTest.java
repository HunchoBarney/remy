package com.karanvirkang.remy.tv;

import static org.junit.Assert.*;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.json.JSONObject;
import org.junit.Test;

public class NodeApiTest {
    @Test public void mintAndRedeemUseSeparateBearerScopesAndFreshProofs() throws Exception {
        try (MockWebServer keys = new MockWebServer(); MockWebServer brain = new MockWebServer()) {
            Fixture fixture = new Fixture();
            NodeApi api = new NodeApi(brain.url("/"), keys.url("/"));
            keys.enqueue(json(201, NodeApi.json("token", fixture.token)));
            assertEquals(fixture.token, api.mint("a".repeat(32)));
            RecordedRequest mint = keys.takeRequest(5, TimeUnit.SECONDS);
            assertEquals("POST", mint.getMethod());
            assertEquals("/v1/installs", mint.getPath());
            assertNull(mint.getHeader("Authorization"));
            assertEquals("a".repeat(32), new JSONObject(mint.getBody().readUtf8()).getString("device"));

            brain.enqueue(challenge(1));
            brain.enqueue(json(401, NodeApi.json("error", "device_proof_invalid")));
            brain.enqueue(challenge(2));
            brain.enqueue(json(202, NodeApi.json("waiting", true)));
            assertEquals(202, api.redeem(fixture.identity, "AB2CD3").status());
            for (int i = 1; i <= 2; i++) {
                fixture.checkChallenge(brain.takeRequest(5, TimeUnit.SECONDS));
                RecordedRequest redeem = brain.takeRequest(5, TimeUnit.SECONDS);
                assertEquals("POST", redeem.getMethod());
                assertEquals("/v1/account/redeem", redeem.getPath());
                fixture.checkProof(redeem, "redeem", nonce(i));
                JSONObject body = new JSONObject(redeem.getBody().readUtf8());
                assertEquals("AB2CD3", body.getString("code"));
                assertEquals("tv", body.getJSONObject("device").getString("kind"));
            }
        }
    }

    @Test public void socketUpgradeAndHelloUseTheTvViewOnlyContract() throws Exception {
        try (MockWebServer brain = new MockWebServer()) {
            Fixture fixture = new Fixture();
            NodeApi api = new NodeApi(brain.url("/"), brain.url("/"));
            BlockingQueue<String> received = new LinkedBlockingQueue<>();
            brain.enqueue(challenge(3));
            brain.enqueue(new MockResponse().withWebSocketUpgrade(new WebSocketListener() {
                @Override public void onMessage(WebSocket ws, String data) {
                    received.add(data);
                    ws.close(1000, null);
                }
            }));
            WebSocket socket = api.open(fixture.identity, new WebSocketListener() {
                @Override public void onOpen(WebSocket socket, Response response) {
                    try {
                        socket.send(NodeApi.hello().toString());
                    } catch (Exception unexpected) {
                        socket.cancel();
                    }
                }

                @Override public void onClosing(WebSocket ws, int code, String reason) {
                    ws.close(1000, null);
                }
            });
            try {
                fixture.checkChallenge(brain.takeRequest(5, TimeUnit.SECONDS));
                RecordedRequest upgrade = brain.takeRequest(5, TimeUnit.SECONDS);
                assertEquals("GET", upgrade.getMethod());
                assertEquals("/v1/node", upgrade.getPath());
                fixture.checkProof(upgrade, "node", nonce(3));
                JSONObject hello = new JSONObject(received.poll(5, TimeUnit.SECONDS));
                assertEquals("hello", hello.getString("type"));
                assertEquals("tv", hello.getJSONObject("device").getString("kind"));
                assertEquals(0, hello.getJSONArray("tools").length());
                assertTrue(hello.getJSONObject("screens").getBoolean("view"));
                assertFalse(hello.getJSONObject("screens").has("send"));
            } finally {
                socket.cancel();
            }
        }
    }

    @Test public void upgradeReadsTheWorkersExactProofFailureWithoutRetryingTransientErrors() throws Exception {
        try (MockWebServer brain = new MockWebServer()) {
            Fixture fixture = new Fixture();
            NodeApi api = new NodeApi(brain.url("/"), brain.url("/"));
            BlockingQueue<NodeApi.Refusal> complete = new LinkedBlockingQueue<>();
            brain.enqueue(challenge(4));
            brain.enqueue(new MockResponse().setResponseCode(401).setBody("device_proof_invalid\n"));
            WebSocket socket = api.open(fixture.identity, new WebSocketListener() {
                @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                    complete.add(NodeApi.refusal(response));
                }
            });
            try {
                assertEquals(NodeApi.Refusal.RETRY_PROOF, complete.poll(5, TimeUnit.SECONDS));
                assertEquals(NodeApi.Refusal.RELINK, NodeApi.refusal("Unknown install"));
                assertEquals(NodeApi.Refusal.RELINK, NodeApi.refusal("device_key_required"));
                assertEquals(NodeApi.Refusal.OTHER, NodeApi.refusal("unavailable"));
            } finally {
                socket.cancel();
            }
        }
    }

    private static MockResponse json(int status, JSONObject body) {
        return new MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json")
                .setBody(body.toString());
    }

    private static MockResponse challenge(int index) throws Exception {
        return json(200, NodeApi.json("nonce", nonce(index), "expires", System.currentTimeMillis() + 60_000));
    }

    private static String nonce(int index) {
        byte[] nonce = new byte[32];
        nonce[0] = (byte) index;
        return Proofs.encode(nonce);
    }

    private static final class Fixture {
        final String token = "jv1_" + Proofs.encode(new byte[32]);
        final NodeApi.Identity identity;

        Fixture() throws Exception {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
            generator.initialize(new ECGenParameterSpec("secp256r1"));
            KeyPair pair = generator.generateKeyPair();
            identity = new NodeApi.Identity(token, Proofs.point((ECPublicKey) pair.getPublic()), transcript -> {
                Signature signer = Signature.getInstance("SHA256withECDSA");
                signer.initSign(pair.getPrivate());
                signer.update(transcript);
                return signer.sign();
            });
        }

        void checkChallenge(RecordedRequest request) {
            assertNotNull(request);
            assertEquals("POST", request.getMethod());
            assertEquals("/v1/device/challenge", request.getPath());
            assertEquals("Bearer " + token, request.getHeader("Authorization"));
            assertNull(request.getHeader("X-Remy-Device-Proof"));
        }

        void checkProof(RecordedRequest request, String purpose, String nonce) {
            assertNotNull(request);
            assertEquals("Bearer " + token, request.getHeader("Authorization"));
            assertEquals(identity.point, request.getHeader("X-Remy-Device-Key"));
            String[] proof = request.getHeader("X-Remy-Device-Proof").split("\\.");
            assertEquals(nonce, proof[0]);
            assertTrue(Proofs.verify(identity.point, proof[1],
                    Proofs.utf8("remy-device-v1\n" + purpose + "\n" + nonce + "\n" + identity.install)));
        }
    }
}
