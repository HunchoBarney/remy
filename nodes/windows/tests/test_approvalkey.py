"""Run D-1 against a loopback brain, a fake Hello key manager and a fake consent verifier."""

import asyncio
import time

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from conftest import FakeDesktop, run
from devicefakes import DeviceBrain, FakeProvider, unb64
from remy_windows import account, approvalkey, config, devicekey, node as node_module, policy
from remy_windows.token import dev_token, sha256_hex
from test_confirm import ACTION, TARGET, confirm
from test_protocol import session

INSTALL = "9" * 64
NONCE = approvalkey.b64url(bytes(range(32)))
CLICK = {"action": {"type": "click", "x": 10, "y": 10}}


class FakeConsentVerifier:
    def __init__(self, enabled=True):
        self.enabled = enabled

    async def available(self):
        return self.enabled


class FakeKeyCredentialManager:
    def __init__(self, failure=None):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.failure = failure
        self.opens = []
        self.signed = []
        self.entered = asyncio.Event()

    async def open(self, name, create):
        self.opens.append((name, create))
        return self

    def public_key(self):
        return self.key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)

    async def sign(self, data):
        self.signed.append(data)
        self.entered.set()
        if self.failure == "wait":
            await asyncio.Future()
        if self.failure == "cancel":
            return None
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048) if self.failure == "wrong" else self.key
        return key.sign(data, padding.PKCS1v15(), hashes.SHA256())


def payment(*, id="k1", nonce=NONCE, target=TARGET, **fields):
    expires = int(time.time() * 1000) + 60_000
    return confirm(id=id, tier="payment", target=target, expires_at=expires,
                   approval={"nonce": nonce, "expires": expires, "target": target, "action": ACTION}, **fields)


def use_hello(node, *, failure=None, available=True):
    manager = FakeKeyCredentialManager(failure)
    node.approval_key = approvalkey.ApprovalKey("Remy approval key test", manager, FakeConsentVerifier(available))
    node._approval_install = INSTALL
    return manager


@pytest.mark.parametrize("failure", ["not set up", "cancel", "wrong"])
def test_no_payment_yes_without_a_good_hello_signature(failure):
    async def body():
        async with session("yes") as (brain, node, surface, _):
            manager = use_hello(node, failure=failure, available=failure != "not set up")
            await brain.send(payment(prompt="Pay $20 to Sam?"))
            [answer] = await brain.until(lambda: brain.messages("confirm.answer"))
            assert answer == {"type": "confirm.answer", "id": "k1", "action": ACTION, "yes": False}
            assert "Windows Hello" in surface.notices[-1]
            assert bool(manager.signed) == (failure != "not set up")
    run(body())


def test_payment_signs_exact_brain_challenge_once_and_replay_is_declined():
    async def body():
        async with session("yes") as (brain, node, surface, _):
            manager = use_hello(node)
            message = payment(prompt="Pay $20 to Sam?")
            await brain.send(message)
            [answer] = await brain.until(lambda: brain.messages("confirm.answer", "k1"))
            assert answer["yes"] is True and answer["action"] == ACTION and answer["source"] == "tap"
            expected = f"remy-approve-v1\nk1\n{NONCE}\n{INSTALL}\n{TARGET}\n{message['expires_at']}\n{ACTION}".encode()
            assert manager.signed == [expected]
            assert manager.opens == [("Remy approval key test", False)]
            manager.key.public_key().verify(unb64(answer["signature"]), expected, padding.PKCS1v15(), hashes.SHA256())
            await brain.send({**message, "id": "k2"})
            [replay] = await brain.until(lambda: brain.messages("confirm.answer", "k2"))
            assert replay["yes"] is False and "signature" not in replay
            assert manager.signed == [expected] and len(surface.asked) == 1
    run(body())


@pytest.mark.parametrize("change", [{"tier": "ordinary"}, {"action": "b" * 64}, {"target": "b" * 64}, {"expires_at": 1}])
def test_inconsistent_challenge_never_opens_a_prompt(change):
    async def body():
        async with session("yes") as (brain, node, surface, _):
            manager = use_hello(node)
            await brain.send({**payment(), **change})
            [answer] = await brain.until(lambda: brain.messages("confirm.answer"))
            assert answer["yes"] is False and not surface.asked and not manager.opens
    run(body())


def test_clear_while_hello_is_open_cancels_signing():
    async def body():
        async with session("yes") as (brain, node, surface, _):
            manager = use_hello(node, failure="wait")
            await brain.send(payment())
            await manager.entered.wait()
            task = node.confirms["k1"].signing
            await brain.send({"type": "confirm.cleared", "id": "k1"})
            await brain.until(lambda: task.cancelled())
            assert not brain.messages("confirm.answer") and "confirm:k1" in surface.closed
    run(body())


@pytest.mark.parametrize("ack", ["signed", "wrong action", "clear"])
def test_local_payment_never_executes_until_the_matching_verified_ack(ack):
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Checkout"
        async with session("hold", desktop) as (brain, node, surface, _):
            taps = []
            surface.ask = lambda *args: taps.append(args[-1])
            manager = use_hello(node)
            await brain.send({"type": "features", "types": ["approval.local"]})
            call = await brain.call("computer", CLICK)
            asking = await brain.asking(call)
            assert asking["kind"] == "pay" and asking["approval"] == "windows_hello"
            await brain.send({"type": "approval", "id": call, "yes": True})
            await brain.send(payment(remote=False, call=call, target=INSTALL, prompt=asking["prompt"]))
            await brain.until(lambda: taps)
            assert not desktop.actions and not manager.signed
            taps[0](True)
            [answer] = await brain.until(lambda: brain.messages("confirm.answer"))
            assert answer["yes"] and answer["signature"] and not desktop.actions
            if ack == "clear":
                await brain.send({"type": "confirm.cleared", "id": "k1"})
            else:
                await brain.send({"type": "approval", "id": call, "confirm": "k1", "yes": True,
                                  "action": ACTION if ack == "signed" else "0" * 64})
            result = await brain.result(call)
            assert result["ok"] == bool(desktop.actions) == (ack == "signed")
    run(body())


@pytest.mark.parametrize("label,origin,kind,marker", [
    ("", None, "other", None),
    ("Checkout", None, "pay", "windows_hello"),
    ("Checkout", "Mac", "pay", None),
    ("Grant", "Mac", "pay", None),
    ("Send", "Mac", "send", None),
])
def test_wire_kind_distinguishes_ordinary_local_consent_from_payment(label, origin, kind, marker):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        async with session("hold", desktop) as (brain, node, surface, _):
            use_hello(node)
            await brain.send({"type": "features", "types": ["approval.local"]})
            call = await brain.call("computer", CLICK, origin=origin)
            asking = await brain.asking(call)
            assert asking["kind"] == kind and asking.get("approval") == marker
            if not label:
                assert surface.asked and not desktop.actions
            else:
                assert not surface.asked
            await brain.send({"type": "cancel", "id": call})
    run(body())


def test_local_payment_ignores_a_challenge_and_ack_after_the_hold_times_out(monkeypatch):
    monkeypatch.setattr(node_module, "LOCAL_CHALLENGE_TIMEOUT_S", 0.1)

    async def body():
        desktop = FakeDesktop()
        desktop.label = "Checkout"
        async with session("yes", desktop) as (brain, node, surface, _):
            manager = use_hello(node)
            await brain.send({"type": "features", "types": ["approval.local"]})
            call = await brain.call("computer", CLICK)
            asking = await brain.asking(call)
            assert (await brain.result(call))["error"] == "declined"
            await brain.send(payment(remote=False, call=call, target=INSTALL, prompt=asking["prompt"]))
            await brain.send({"type": "approval", "id": call, "confirm": "k1", "action": ACTION, "yes": True})
            assert (await brain.run_call("list_windows"))["ok"]
            assert not surface.asked and not manager.opens and not desktop.actions
            assert not brain.messages("confirm.answer")
            assert "Windows Hello" in surface.notices[-1]
    run(body())


def test_local_payment_normalizes_the_space_at_the_prompt_limit(monkeypatch):
    text = "Pay " + "x" * 295
    monkeypatch.setattr(policy, "question", lambda *_: text + " at checkout?")

    async def body():
        desktop = FakeDesktop()
        desktop.label = "Checkout"
        async with session("yes", desktop) as (brain, node, _, _):
            use_hello(node)
            await brain.send({"type": "features", "types": ["approval.local"]})
            call = await brain.call("computer", CLICK)
            asking = await brain.asking(call)
            assert asking["prompt"] == text and len(text) == 299
            await brain.send(payment(remote=False, call=call, target=INSTALL, prompt=asking["prompt"]))
            [answer] = await brain.until(lambda: brain.messages("confirm.answer"))
            assert answer["yes"] and answer["signature"]
            await brain.send({"type": "approval", "id": call, "confirm": "k1", "action": ACTION, "yes": True})
            assert (await brain.result(call))["ok"]
    run(body())


@pytest.mark.parametrize("failure", [None, "cancel"])
def test_sign_in_only_sends_a_valid_hello_registration_on_redeem(failure):
    brain = DeviceBrain()
    manager = FakeKeyCredentialManager(failure)
    hello = approvalkey.ApprovalKey(config.approval_key_name(config.PRODUCTION_BRAIN), manager, FakeConsentVerifier())
    token = dev_token()

    result = account.sign_in("http://localhost", token, "GOOD-CODE", devicekey.DeviceKey(FakeProvider()), "PC",
                             http=brain.http, approval=lambda nonce, install: run(hello.registration(nonce, install, lambda: False)))
    assert result.ok
    [redeem] = brain.redeems
    assert manager.opens == [(config.approval_key_name(config.PRODUCTION_BRAIN), True)]
    assert config.approval_key_name(config.PRODUCTION_BRAIN) != config.key_name(config.PRODUCTION_BRAIN)
    assert config.approval_key_name(config.PRODUCTION_BRAIN) != config.approval_key_name(config.STAGING_BRAIN)
    if failure:
        assert "approval_key" not in redeem["body"]
        return
    sent = redeem["body"]["approval_key"]
    nonce = redeem["headers"][devicekey.PROOF_HEADER].split(".")[0]
    assert sent["alg"] == "rs256"
    expected = f"remy-approval-register-v1\n{nonce}\n{sha256_hex(token)}\nrs256\n{sent['key']}".encode()
    public = serialization.load_der_public_key(unb64(sent["key"]))
    public.verify(unb64(sent["signature"]), expected, padding.PKCS1v15(), hashes.SHA256())


@pytest.mark.parametrize("status", ["trusted", "invalid", "pending", None])
def test_approval_enrollment_status_comes_from_the_brain(status):
    brain = DeviceBrain()

    def http(method, url, token, body, headers):
        code, reply = brain.http(method, url, token, body, headers)
        if url.endswith("/redeem") and status is not None:
            reply = {**reply, "approval_key": status}
        return code, reply

    answer = account.sign_in("http://localhost", dev_token(), "GOOD-CODE", devicekey.DeviceKey(FakeProvider()),
                             "PC", http=http, approval=lambda nonce, install: None)
    assert answer.ok and answer.approval_key == (status or "missing")
    if answer.approval_key != "trusted":
        assert "Windows Hello" in account.APPROVAL_NOTICES[answer.approval_key]


@pytest.mark.parametrize("failure", [None, "cancel"])
def test_expired_device_proof_retries_with_a_fresh_hello_proof_unless_cancelled(failure):
    brain = DeviceBrain()
    manager = FakeKeyCredentialManager(failure)
    hello = approvalkey.ApprovalKey("Remy approval key test", manager, FakeConsentVerifier())

    def http(method, url, token, body, headers):
        if url.endswith("/redeem") and not brain.redeems:
            brain.redeems.append({"body": body, "headers": headers})
            return 401, {"error": "device_proof_invalid"}
        return brain.http(method, url, token, body, headers)

    token = dev_token()
    result = account.sign_in("http://localhost", token, "GOOD-CODE", devicekey.DeviceKey(FakeProvider()),
                             "PC", http=http, approval=lambda n, i: run(hello.registration(n, i, lambda: False)))
    assert result.ok and len(brain.redeems) == 2
    nonces = [redeem["headers"][devicekey.PROOF_HEADER].split(".")[0] for redeem in brain.redeems]
    assert nonces[0] != nonces[1]
    if failure:
        assert len(manager.signed) == 1 and all("approval_key" not in r["body"] for r in brain.redeems)
        assert result.approval_key == "missing"
        return
    for nonce, redeem in zip(nonces, brain.redeems):
        sent = redeem["body"]["approval_key"]
        message = f"remy-approval-register-v1\n{nonce}\n{sha256_hex(token)}\nrs256\n{sent['key']}".encode()
        manager.key.public_key().verify(unb64(sent["signature"]), message, padding.PKCS1v15(), hashes.SHA256())
