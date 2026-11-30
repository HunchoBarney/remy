"""The TPM device key (KAR-286, brain #141) with a software provider in place of the TPM: the signed bytes and
header shapes, registration at redeem, the proof on each /v1/node connect, losing the key, and clean logs."""

from __future__ import annotations

import asyncio
import contextlib
import http.server
import logging
import threading

import pytest
from conftest import ScriptedSurface, make_toolbox, run
from devicefakes import DeviceBrain, FakeProvider, unb64
from p256 import G, verify
from websockets.datastructures import Headers
from websockets.http11 import Response

from remy_windows import devicekey, logs
from remy_windows.devicekey import DeviceKey, DeviceKeyError, KeyLost, NoTpm
from remy_windows.fake_brain import FakeBrain
from remy_windows.node import Node
from remy_windows.token import TOKEN_TARGET, dev_token, sha256_hex

TOKEN = "jv1_" + "A" * 43
INSTALL = sha256_hex(TOKEN)


def new_key(provider: FakeProvider | None = None) -> DeviceKey:
    return DeviceKey(provider or FakeProvider(), name="Remy device key test")


def test_signed_bytes_are_the_brains():
    assert devicekey.proof_message("node", "abc", INSTALL) == f"remy-device-v1\nnode\nabc\n{INSTALL}".encode()
    assert devicekey.proof_message("redeem", "abc", INSTALL).split(b"\n")[1] == b"redeem"
    with pytest.raises(ValueError):
        devicekey.proof_message("approve", "abc", INSTALL)


def test_fingerprint_is_172s_format():
    sent = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k"
    assert sha256_hex(sent) == "20e22c6414f2a7c741e3e5bf740c28882e483494bb66af99ad44ed05dde2bb0d"
    assert devicekey.fingerprint(sent) == "EDRC-YZAU-6KT4-OQPD"
    base_point = b"\x04" + G[0].to_bytes(32, "big") + G[1].to_bytes(32, "big")
    assert devicekey.fingerprint(devicekey.b64url(base_point)) == "YNRZ-ZXZ7-AZLQ-HKBM"
    key = new_key()
    key.renew()
    assert key.fingerprint() == devicekey.fingerprint(key.public_key())


def test_headers_are_the_wire_shapes():
    key = new_key()
    key.renew()
    headers = key.headers("node", "nonce123", INSTALL)
    public, proof = headers["X-Remy-Device-Key"], headers["X-Remy-Device-Proof"]
    assert "=" not in public and "=" not in proof
    point = unb64(public)
    assert len(point) == 65 and point[0] == 4
    nonce, signature = proof.split(".")
    assert nonce == "nonce123" and len(unb64(signature)) == 64
    assert verify(point, unb64(signature), devicekey.proof_message("node", "nonce123", INSTALL))
    assert not verify(point, unb64(signature), devicekey.proof_message("redeem", "nonce123", INSTALL))


def test_redeem_creates_and_registers_the_key_on_a_new_install():
    brain, provider = DeviceBrain(), FakeProvider()
    key = new_key(provider)
    answer = devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", key, brain.http)
    assert answer["device_key"] == "registered"
    assert provider.created == 1
    assert brain.keys[INSTALL] == key.public_key()
    assert brain.redeems[0]["body"] == {"code": "GOOD-CODE"}
    assert brain.proofs == [("redeem", True)]


def test_redeem_on_a_used_token_is_relink_required():
    brain = DeviceBrain()
    brain.homes.add(INSTALL)
    answer = devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", new_key(), brain.http)
    assert answer["device_key"] == "relink_required" and INSTALL not in brain.keys


def test_a_wrong_code_registers_nothing():
    brain = DeviceBrain()
    with pytest.raises(DeviceKeyError, match="invalid_code"):
        devicekey.redeem("https://brain", TOKEN, "WRONG", new_key(), brain.http)
    assert brain.keys == {}


def test_redeem_does_not_replay_a_refused_proof():
    brain = DeviceBrain()
    real = brain.http
    spoiled = []

    def http(method, url, token, body, headers):
        if url.endswith("/redeem") and not spoiled:
            spoiled.append(1)
            brain.nonces.clear()
        return real(method, url, token, body, headers)

    with pytest.raises(devicekey.RedeemUncertain):
        devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", new_key(), http)
    assert brain.challenges == 1 and brain.proofs == [("redeem", False)] and not brain.keys


def test_redeem_with_another_key_registered_preserves_it_without_replay():
    brain = DeviceBrain()
    other = new_key()
    other.renew()
    brain.keys[INSTALL] = other.public_key()
    with pytest.raises(devicekey.RedeemUncertain):
        devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", new_key(), brain.http)
    assert brain.challenges == 1 and len(brain.redeems) == 1 and brain.keys[INSTALL] == other.public_key()


def test_no_tpm_fails_clearly_with_no_software_fallback():
    brain, provider = DeviceBrain(), FakeProvider(tpm=False)
    with pytest.raises(NoTpm, match="TPM 2.0"):
        devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", new_key(provider), brain.http)
    assert brain.challenges == 0 and brain.redeems == [] and provider.keys == {}


def test_every_redeem_makes_a_fresh_key_so_a_planted_one_never_registers():
    brain, provider = DeviceBrain(), FakeProvider()
    key = new_key(provider)
    key.renew()
    planted = key.public_key()
    answer = devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", key, brain.http)
    assert answer["device_key"] == "registered"
    assert brain.keys[INSTALL] == key.public_key() != planted
    assert all(r["headers"]["X-Remy-Device-Key"] != planted for r in brain.redeems)
    assert provider.created == 2
    provider.dead.add(key.name)
    devicekey.redeem("https://brain", "jv1_" + "B" * 43, "GOOD-CODE", key, brain.http)
    assert provider.created == 3 and key.name not in provider.dead


def test_a_refused_token_at_challenge_is_signed_out():
    key = new_key()
    key.renew()
    refuse = lambda *_: (401, {"error": "unknown_install"})  # noqa: E731
    with pytest.raises(devicekey.SignedOut):
        devicekey.node_headers("https://brain", TOKEN, key, refuse)
    with pytest.raises(devicekey.SignedOut):
        devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", key, refuse)


def test_a_revoked_token_at_challenge_shows_signed_out_and_stops_retrying():
    async def body():
        device, key, token = DeviceBrain(), new_key(), dev_token()
        key.renew()
        calls = []

        def http(method, url, token_, body_, headers):
            calls.append(url)
            return 401, {"error": "unknown_install"}

        async with node_session(key, device, token, http=http) as (brain, node, surface):
            await brain.until(lambda: node.state == "revoked")
            await asyncio.sleep(1.5)
            assert len(calls) == 1 and brain.connects == 0 and "offline" not in surface.states
    run(body())


def test_connect_proof_needs_a_key_and_a_brain_that_does_device_keys():
    brain, provider = DeviceBrain(), FakeProvider()
    key = new_key(provider)
    assert devicekey.node_headers("https://brain", TOKEN, key, brain.http) == {}
    assert brain.challenges == 0 and provider.created == 0
    assert devicekey.node_headers("https://brain", TOKEN, new_key(FakeProvider(tpm=False)), brain.http) == {}
    key.renew()
    brain.has_routes = False
    assert devicekey.node_headers("https://brain", TOKEN, key, brain.http) == {}
    brain.has_routes = True
    headers = devicekey.node_headers("https://brain", TOKEN, key, brain.http)
    assert brain.check(INSTALL, "node", headers) == {"unregistered": key.public_key()}


def test_a_refused_challenge_is_an_error_not_a_bare_connect():
    key = new_key()
    key.renew()
    for status, body in ((429, {"error": "rate_limited"}), (503, {"error": "unavailable"}), (200, {"nonce": "a.b"})):
        with pytest.raises(DeviceKeyError):
            devicekey.node_headers("https://brain", TOKEN, key, lambda *_: (status, body))


def test_http_base():
    assert devicekey.http_base("wss://remy-brain-staging.example.dev/v1/node") == "https://remy-brain-staging.example.dev"
    assert devicekey.http_base("ws://127.0.0.1:5555/v1/node") == "http://127.0.0.1:5555"
    with pytest.raises(ValueError):
        devicekey.http_base("ftp://x/v1/node")


def test_http_follows_no_redirect_with_the_token():
    seen: list[str | None] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            seen.append(self.headers.get("Authorization"))
            self.send_response(302 if self.path == "/v1/device/challenge" else 200)
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = do_POST

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        status, _ = devicekey.brain_request("POST", f"http://127.0.0.1:{server.server_port}/v1/device/challenge", TOKEN, None, {})
    finally:
        server.shutdown()
    assert status == 302 and len(seen) == 1


def test_relink_forgets_the_token_and_the_key():
    class Store:
        def __init__(self):
            self.values = {TOKEN_TARGET: TOKEN}

        def delete(self, target):
            self.values.pop(target, None)

    store, provider = Store(), FakeProvider()
    key = new_key(provider)
    key.renew()
    devicekey.relink(key, store)
    assert TOKEN_TARGET not in store.values and not key.present()
    devicekey.relink(new_key(FakeProvider(tpm=False)), Store())


def test_logs_never_hold_the_key_or_a_proof(caplog):
    caplog.set_level(logging.DEBUG)
    brain = DeviceBrain()
    key = new_key()
    devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", key, brain.http)
    headers = devicekey.node_headers("https://brain", TOKEN, key, brain.http)
    proof = headers["X-Remy-Device-Proof"]
    for secret in (key.public_key(), proof, proof.split(".")[1], TOKEN):
        assert secret not in caplog.text
    formatter = logs.RedactingFormatter("%(message)s")
    line = formatter.format(logging.makeLogRecord({"msg": f"oops {key.public_key()} {proof}"}))
    assert key.public_key() not in line and proof.split(".")[1] not in line


# ---------------------------------------------------------------- the node's connect


class ProofBrain(FakeBrain):
    """The fake brain, checking each /v1/node upgrade's device proof the way #141's route() does."""

    def __init__(self, device: DeviceBrain, **kwargs):
        super().__init__(**kwargs)
        self.device = device
        self.proof_refusals: list[str] = []

    async def _admit(self, connection, request):
        refused = await super()._admit(connection, request)
        if refused is not None:
            return refused
        reason = self.device.node_refusal(self._token(request), request.headers)
        if reason is None:
            return None
        self.proof_refusals.append(reason)
        await self._notify()
        return Response(401, "Unauthorized", Headers({"Content-Type": "text/plain"}), f"{reason}\n".encode())


@contextlib.asynccontextmanager
async def node_session(key: DeviceKey, device: DeviceBrain, token: str, http=None):
    brain = ProofBrain(device)
    url = await brain.start()
    brain.tokens.add(token)
    surface = ScriptedSurface()
    node = Node(url, lambda: token, make_toolbox(surface), surface, "Karanvir's PC", "America/Los_Angeles",
                device_key=key, http=http or device.http)
    task = asyncio.create_task(node.run_forever())
    try:
        yield brain, node, surface
    finally:
        node._stopping = True
        task.cancel()
        with contextlib.suppress(BaseException):
            await task
        await brain.stop()


def test_connect_carries_a_proof_and_never_registers():
    async def body():
        device, key, token = DeviceBrain(), new_key(), dev_token()
        key.renew()
        async with node_session(key, device, token) as (brain, node, _):
            await brain.wait_connected()
            assert device.proofs == [("node", True)] and device.keys == {}
    run(body())


def test_a_registered_install_connects_with_its_key_and_a_fresh_nonce_each_time():
    async def body():
        device, key, token = DeviceBrain(), new_key(), dev_token()
        devicekey.redeem("http://brain", token, "GOOD-CODE", key, device.http)
        async with node_session(key, device, token) as (brain, node, _):
            await brain.wait_connected()
            await brain.close(1011, "restart")
            await brain.until(lambda: brain.connects == 2 and node.state == "connected")
            assert [p for p in device.proofs if p[0] == "node"] == [("node", True), ("node", True)]
            assert device.nonces == {}
    run(body())


def test_a_lost_key_stops_in_relink_required():
    async def body():
        device, token = DeviceBrain(), dev_token()
        registered = new_key()
        devicekey.redeem("http://brain", token, "GOOD-CODE", registered, device.http)
        async with node_session(new_key(), device, token) as (brain, node, surface):
            await brain.until(lambda: node.state == "relink_required")
            await asyncio.sleep(1.5)
            assert brain.proof_refusals == ["device_proof_required"] and brain.connects == 0
            assert "relink_required" in surface.states
    run(body())


def test_another_key_gets_one_retry_then_relink_required():
    async def body():
        device, token = DeviceBrain(), dev_token()
        devicekey.redeem("http://brain", token, "GOOD-CODE", new_key(), device.http)
        other = new_key()
        other.renew()
        async with node_session(other, device, token) as (brain, node, _):
            await brain.until(lambda: node.state == "relink_required")
            await asyncio.sleep(1.5)
            assert brain.proof_refusals == ["device_proof_invalid", "device_proof_invalid"] and brain.connects == 0
    run(body())


def test_the_relink_state_has_tray_text():
    from remy_windows import ui

    assert "Sign in to Remy again" in ui.STATE_TEXT[devicekey.RELINK] and devicekey.RELINK in ui.STATE_TONES
