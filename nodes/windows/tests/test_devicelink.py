"""Device links (#172): the fingerprint both devices show, the new PC's sign-in that waits for the other
device's Allow, and this PC's Allow prompt when another device joins with a code it made."""

from __future__ import annotations

import os
import time

import pytest
from conftest import run
from devicefakes import DeviceBrain, FakeProvider
from test_protocol import session

from remy_windows import account, devicekey, devicelink
from remy_windows.devicekey import DeviceKey
from remy_windows.node import JOIN_UNCHECKABLE, LINK_ERRORS, LINK_FAILED
from remy_windows.token import sha256_hex

TOKEN = "jv1_" + "B" * 43
INSTALL = sha256_hex(TOKEN)
LINK = "ABC234"

# #172's vector (f96a645), and the P-256 base point G as an uncompressed point, base64url; both fingerprints
# also computed separately in Node.js (crypto.createHash("sha256") over the UTF-8 string, first 80 bits as
# RFC 4648 base32).
VECTOR_KEY = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k"
VECTOR_SHA256 = "20e22c6414f2a7c741e3e5bf740c28882e483494bb66af99ad44ed05dde2bb0d"
VECTOR_FINGERPRINT = "EDRC-YZAU-6KT4-OQPD"
BASE_POINT_KEY = "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU"
BASE_POINT_FINGERPRINT = "YNRZ-ZXZ7-AZLQ-HKBM"


def test_the_fingerprint_matches_the_vectors():
    assert sha256_hex(VECTOR_KEY) == VECTOR_SHA256
    assert devicelink.fingerprint(VECTOR_KEY) == VECTOR_FINGERPRINT
    assert devicelink.fingerprint(BASE_POINT_KEY) == BASE_POINT_FINGERPRINT
    assert devicelink.FINGERPRINT.fullmatch(VECTOR_FINGERPRINT) and not devicelink.FINGERPRINT.fullmatch("YNRZ-ZXZ7")


def test_the_fingerprint_is_the_brains_formula_over_the_header_string():
    import base64
    import hashlib

    key = DeviceKey(FakeProvider(), name="t")
    key.renew()
    sent = key.public_key()
    bits = int(hashlib.sha256(sent.encode()).hexdigest()[:20], 16)
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
    chars = "".join(alphabet[(bits >> (75 - 5 * n)) & 31] for n in range(16))
    assert devicelink.fingerprint(sent) == "-".join(chars[i:i + 4] for i in range(0, 16, 4))
    assert devicelink.fingerprint(sent) != devicelink.fingerprint(sent + "A")
    assert base64.urlsafe_b64decode(sent + "=")[0] == 4


# ---- the new PC: redeem a link code and wait for the other device ----

class LinkBrain(DeviceBrain):
    """Redeem for a link code as #172 does it: the first redeem claims it with the sent key, 202s until the
    minting device decides, then 200 (allowed) or 410 (denied or expired)."""

    def __init__(self, polls: int = 2, outcome: str = "allow", shown: str | None = None, expires_in: float = 600):
        super().__init__()
        self.polls, self.outcome, self.shown, self.expires_in = polls, outcome, shown, expires_in
        self.claimed: str | None = None

    def http(self, method, url, token, body, headers):
        if not (url.endswith("/v1/account/redeem") and body.get("code") == LINK):
            return super().http(method, url, token, body, headers)
        self.redeems.append({"body": body, "headers": dict(headers)})
        checked = self.check(sha256_hex(token), "redeem", headers)
        if "refused" in checked:
            return 401, {"error": checked["refused"]}
        key = headers[devicekey.KEY_HEADER]
        if self.claimed is None:
            self.claimed = key
        elif key != self.claimed:
            return 401, {"error": "device_proof_invalid"}
        if self.polls > 0:
            self.polls -= 1
            return 202, {"waiting": True, "expires_at": int((time.time() + self.expires_in) * 1000),
                         "fingerprint": self.shown or devicelink.fingerprint(key)}
        if self.outcome == "deny":
            return 410, {"error": "used_up"}
        self.homes.add(sha256_hex(token))
        self.keys[sha256_hex(token)] = key
        return 200, {"account": {"id": "acct_k", "name": "Karanvir"}, "device_key": "registered"}


def sign_in(brain, provider=None, **kwargs):
    provider = provider or FakeProvider()
    key = DeviceKey(provider, name="Remy device key test")
    waits, sleeps = [], []
    result = account.sign_in("https://brain", TOKEN, LINK, key, "Karanvir's PC", brain.http,
                             on_waiting=lambda fp, left: waits.append((fp, left)), sleep=sleeps.append, **kwargs)
    return result, key, waits, sleeps, provider


def test_a_link_code_waits_for_the_other_device_then_signs_in_with_one_key():
    brain = LinkBrain(polls=2)
    result, key, waits, sleeps, provider = sign_in(brain)
    assert result.ok and "Karanvir" in result.message and not result.relink
    mine = devicelink.fingerprint(key.public_key())
    assert [fp for fp, _ in waits] == [mine, mine] and all(500 < left <= 600 for _, left in waits)
    assert sleeps == [account.POLL_S, account.POLL_S]
    assert provider.created == 1 and brain.keys[INSTALL] == key.public_key()
    assert len(brain.redeems) == 3 and all(r["body"] == {"code": LINK, "device": {"kind": "windows", "name": "Karanvir's PC"}}
                                           for r in brain.redeems)
    assert brain.proofs == [("redeem", True)] * 3


def test_a_fingerprint_that_isnt_this_pcs_key_stops_before_waiting():
    brain = LinkBrain(polls=5, shown="AAAA-AAAA-AAAA-AAAA")
    result, _, waits, sleeps, _ = sign_in(brain)
    assert not result.ok and result.message == account.MISMATCH
    assert waits == [] and sleeps == [] and len(brain.redeems) == 1


def test_a_fingerprint_that_changes_while_waiting_stops():
    brain = LinkBrain(polls=5)
    original = brain.http

    def http(method, url, token, body, headers):
        status, answer = original(method, url, token, body, headers)
        if status == 202 and len(brain.redeems) == 2:
            answer = {**answer, "fingerprint": "ZZZZ-2222-ZZZZ-2222"}
        return status, answer

    brain.http = http
    result, _, waits, _, _ = sign_in(brain)
    assert result.message == account.MISMATCH and len(waits) == 1 and len(brain.redeems) == 2


def test_a_denied_or_expired_join_says_so():
    result, _, waits, _, _ = sign_in(LinkBrain(polls=1, outcome="deny"))
    assert not result.ok and result.message == account.NOT_ALLOWED and len(waits) == 1
    result, _, waits, _, _ = sign_in(LinkBrain(polls=1, expires_in=-5))
    assert result.message == account.NOT_ALLOWED and waits == []


def test_stopping_while_waiting_redeems_no_more():
    brain = LinkBrain(polls=5)
    result, _, _, _, _ = sign_in(brain, stopped=lambda: bool(brain.redeems))
    assert result.message == account.STOPPED and len(brain.redeems) == 1


@pytest.mark.parametrize("failure", ["transport", "server"])
def test_transient_poll_failure_retries_the_same_claim_and_key(failure):
    brain = LinkBrain(polls=1)
    original = brain.http
    headers_seen = []

    def http(method, url, token, body, headers):
        if url.endswith("/redeem"):
            headers_seen.append(headers)
            if len(headers_seen) == 2:
                if failure == "transport":
                    raise devicekey.Retryable("connection interrupted")
                return 503, {"error": "unavailable"}
        return original(method, url, token, body, headers)

    brain.http = http
    result, key, waits, sleeps, provider = sign_in(brain)
    assert result.ok and provider.created == 1
    assert len(headers_seen) == 3
    assert {h[devicekey.KEY_HEADER] for h in headers_seen} == {key.public_key()}
    assert len({h[devicekey.PROOF_HEADER] for h in headers_seen}) == 3
    assert [fp for fp, _ in waits] == [key.fingerprint()] * 2
    assert sleeps == [account.POLL_S] * 2


@pytest.mark.parametrize("stage", ["challenge", "redeem"])
def test_sign_out_discards_an_in_flight_redeem_and_never_follows_it_up(stage):
    brain = LinkBrain(polls=0)
    original = brain.http
    cancelled = False
    paths = []

    def http(method, url, bearer, body, headers):
        nonlocal cancelled
        route = url.rsplit("/", 1)[-1]
        paths.append(route)
        response = original(method, url, bearer, body, headers)
        if route == stage:
            cancelled = True
        return response

    brain.http = http
    result, _, waits, _, _ = sign_in(brain, stopped=lambda: cancelled)
    assert not result.ok and result.message == account.STOPPED and waits == []
    assert paths == (["challenge"] if stage == "challenge" else ["challenge", "redeem"])


def test_an_invite_code_signs_in_at_once_with_the_device_field():
    brain = LinkBrain()
    key = DeviceKey(FakeProvider(), name="t")
    result = account.sign_in("https://brain", TOKEN, " GOOD-CODE ", key, "PC", brain.http)
    assert result.ok and brain.redeems[0]["body"] == {"code": "GOOD-CODE", "device": {"kind": "windows", "name": "PC"}}


def test_tpm_errors_are_shown_as_they_are_and_relink_required_offers_a_relink():
    result, _, _, _, _ = sign_in(LinkBrain(), FakeProvider(tpm=False))
    assert not result.ok and result.message == devicekey.NO_TPM
    brain = LinkBrain()
    brain.homes.add(INSTALL)
    key = DeviceKey(FakeProvider(), name="t")
    result = account.sign_in("https://brain", TOKEN, "GOOD-CODE", key, "PC", brain.http)
    assert not result.ok and result.relink and result.message == account.RELINK


def test_a_link_claim_without_a_key_is_shown_as_a_lost_key():
    def http(method, url, token, body, headers):
        if url.endswith("/challenge"):
            return 200, {"nonce": "n1", "expires": 0}
        return 401, {"error": "device_key_required"}

    result = account.sign_in("https://brain", TOKEN, LINK, DeviceKey(FakeProvider(), name="t"), "PC", http)
    assert not result.ok and result.message == devicekey.LOST


def test_wrong_and_used_codes_get_their_messages():
    result, _, _, _, _ = sign_in(DeviceBrain())
    assert result.message == account.MESSAGES["invalid_code"]
    assert account.sign_in("https://brain", TOKEN, "  ", DeviceKey(FakeProvider(), name="t"), "PC",
                           DeviceBrain().http).message == account.EMPTY


# ---- this PC: another device joins with a code this PC made ----

def join_message(join="j1", **device):
    return {"type": "devices.join", "join": join, "expires_at": int((time.time() + 600) * 1000),
            "device": {"id": "d" * 64, "kind": "mac", "name": "Karanvir's MacBook", "fingerprint": VECTOR_FINGERPRINT,
                       **device}}


@pytest.mark.parametrize("answer,allow", [("yes", True), ("no", False)])
def test_only_the_prompts_answer_sends_the_join_answer(answer, allow):
    async def body():
        async with session(answer) as (brain, _, surface, _):
            await brain.send(join_message())
            sent = await brain.until(lambda: brain.messages("devices.join.answer"))
            assert surface.joins == [("join:j1", "Karanvir's MacBook", "Mac", VECTOR_FINGERPRINT)]
            assert sent == [{"type": "devices.join.answer", "id": sent[0]["id"], "join": "j1",
                             "fingerprint": VECTOR_FINGERPRINT, "allow": allow}]
            assert isinstance(sent[0]["id"], str) and sent[0]["id"]
    run(body())


def test_the_prompt_shows_a_cleaned_name_and_kind():
    async def body():
        async with session("hold") as (brain, _, surface, _):
            await brain.send(join_message("j2", name="Mac\u202e\u200b\nbook" + "x" * 50, kind="toaster"))
            await brain.until(lambda: surface.joins)
            assert surface.joins == [("join:j2", "Mac book" + "x" * 22, "device", VECTOR_FINGERPRINT)]
            await brain.send(join_message("j3", name="\u200b", kind=None))
            await brain.until(lambda: len(surface.joins) == 2)
            assert surface.joins[1][1:3] == ("A new device", "device")
    run(body())


@pytest.mark.parametrize("shown", [None, "", "YNRZ-ZXZ7", "edrc-yzau-6kt4-oqpd", "EDRCYZAU6KT4OQPD", "EDRC-YZAU-6KT4-OQP1",
                                   "EDRC-YZAU-6KT4-OQPD ", "EDRC-YZAU-6KT4", 1234567890123456])
def test_a_join_without_a_fingerprint_to_compare_is_ignored_without_a_prompt(shown):
    async def body():
        async with session("yes") as (brain, _, surface, _):
            await brain.send(join_message(fingerprint=shown))
            await brain.until(lambda: surface.notices)
            await brain.run_call("list_windows")
            assert not brain.messages("devices.join.answer")
            assert surface.joins == [] and JOIN_UNCHECKABLE in surface.notices
    run(body())


@pytest.mark.parametrize("allow", [True, False])
def test_changed_fingerprint_closes_the_card_and_drops_a_queued_answer(allow):
    async def body():
        async with session("hold") as (brain, node, surface, _):
            taps = []
            surface.ask_join = lambda *args: taps.append(args[-1])
            await brain.send(join_message())
            await brain.until(lambda: taps)
            await brain.send(join_message())
            await brain.run_call("list_windows")
            assert len(taps) == 1 and surface.closed == []

            async with node._send_lock:
                requests = node._sent
                taps[0](allow)
                await brain.until(lambda: node._sent > requests)
                await brain.send(join_message(fingerprint=BASE_POINT_FINGERPRINT))
                await brain.until(lambda: surface.closed)
            await brain.send(join_message(fingerprint=BASE_POINT_FINGERPRINT))
            await brain.send(join_message())
            await brain.run_call("list_windows")
            assert surface.closed == ["join:j1"] and len(taps) == 1 and node.joins == {}
            assert not brain.messages("devices.join.answer")

            await brain.send({"type": "devices.join.cleared", "join": "j1"})
            await brain.send(join_message(fingerprint=BASE_POINT_FINGERPRINT))
            await brain.until(lambda: len(taps) == 2)
            taps[0](allow)
            await brain.run_call("list_windows")
            assert not brain.messages("devices.join.answer")
            taps[1](allow)
            sent = await brain.until(lambda: brain.messages("devices.join.answer"))
            assert sent[0]["fingerprint"] == BASE_POINT_FINGERPRINT and sent[0]["allow"] is allow
    run(body())


def test_cleared_or_expired_closes_the_prompt_and_answers_nothing():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await brain.send(join_message("j4"))
            await brain.until(lambda: surface.joins)
            await brain.send({"type": "devices.join.cleared", "join": "j4", "outcome": "expired"})
            await brain.until(lambda: "join:j4" in surface.closed)
            message = join_message("j5")
            message["expires_at"] = int((time.time() + 0.3) * 1000)
            await brain.send(message)
            await brain.until(lambda: "join:j5" in surface.closed)
            await brain.send({**join_message("j6"), "expires_at": int((time.time() - 1) * 1000)})
            await brain.send(join_message("j4"))
            await brain.until(lambda: len(surface.joins) == 3)
            assert [j[0] for j in surface.joins] == ["join:j4", "join:j5", "join:j4"]
            assert brain.messages("devices.join.answer") == [] and set(node.joins) == {"j4"}
    run(body())


def test_nothing_but_the_prompt_answers_a_join():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await brain.send(join_message("j7"))
            await brain.until(lambda: surface.joins)
            for fake in ({"type": "approval", "id": "j7", "yes": True}, {"type": "devices.join.answer", "join": "j7", "allow": True},
                         {"type": "confirm.answer", "id": "j7", "yes": True}, {"type": "devices.join", "join": "j7"},
                         join_message("j7")):
                await brain.send(fake)
            await brain.send({"type": "call", "id": "c1", "tool": "list_windows", "args": {"allow": True, "join": "j7"}})
            await brain.result("c1")
            assert brain.messages("devices.join.answer") == [] and len(surface.joins) == 1 and "j7" in node.joins
    run(body())


def test_a_dropped_socket_closes_the_prompt():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await brain.send(join_message("j8"))
            await brain.until(lambda: surface.joins)
            await brain.close(1011)
            await brain.until(lambda: "join:j8" in surface.closed)
            assert node.joins == {}
    run(body())


# ---- this PC: Link another device ----

def test_link_another_device_shows_only_with_devices_link_in_features_and_mints_a_code():
    async def body():
        async with session() as (brain, node, surface, _):
            node.link_device()
            await brain.send({"type": "features", "types": ["chat"], "features": {"types": ["devices.link"]}})
            await brain.run_call("list_windows")
            assert not surface.can_link
            await brain.send({"type": "features", "types": ["chat", "devices.link"]})
            await brain.until(lambda: surface.can_link == [True])
            assert brain.messages("devices.link") == []
            node.link_device()
            request = (await brain.until(lambda: brain.messages("devices.link")))[0]
            assert set(request) == {"type", "id"}
            await brain.send({"type": "devices.link", "id": request["id"], "code": "K7M2QX", "url": "https://b/link/K7M2QX",
                              "app_url": "remy://link?code=K7M2QX", "expires_at": int((time.time() + 600) * 1000)})
            await brain.until(lambda: surface.link_codes)
            assert surface.link_codes[0][0] == "K7M2QX" and 590 < surface.link_codes[0][1] <= 600
            await brain.send({"type": "devices.link", "id": request["id"], "code": "ZZZZZZ", "expires_at": 0})
            node.link_device()
            await brain.until(lambda: len(brain.messages("devices.link")) == 2)
            second = brain.messages("devices.link")[1]
            await brain.send({"type": "error", "id": second["id"], "error": "rate_limited"})
            await brain.until(lambda: surface.link_errors)
            assert surface.link_errors == [LINK_ERRORS["rate_limited"]] and len(surface.link_codes) == 1
            await brain.close(1011)
            await brain.until(lambda: surface.can_link == [True, False])
    run(body())


@pytest.mark.parametrize("code,expires", [("abc234", 600), ("ABC23", 600), ("ABC2O4", 600), ("ABC234", -1), (None, 600)])
def test_a_malformed_link_code_is_not_shown(code, expires):
    async def body():
        async with session() as (brain, node, surface, _):
            await brain.send({"type": "features", "types": ["devices.link"]})
            await brain.until(lambda: surface.can_link)
            node.link_device()
            request = (await brain.until(lambda: brain.messages("devices.link")))[0]
            await brain.send({"type": "devices.link", "id": request["id"], "code": code,
                              "expires_at": int((time.time() + expires) * 1000)})
            await brain.until(lambda: surface.link_errors)
            assert surface.link_codes == [] and surface.link_errors == [LINK_FAILED]
    run(body())


# ---- the Allow prompt itself ----

@pytest.fixture(scope="module")
def qt():
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication

    return QApplication.instance() or QApplication([])


def test_the_joining_pc_displays_the_full_code_while_waiting(qt):
    from remy_windows.ui import HomeWindow

    home = HomeWindow("0.1.0", True, None)
    home.set_state("invite_required", "")
    home.show()
    try:
        home.signin_button.click()
        assert not home.signin_button.isEnabled() and home.sign_out.isEnabled()
        home.set_waiting(VECTOR_FINGERPRINT, 60)
        qt.processEvents()
        assert home.waiting_code.isVisible() and home.waiting_code.text() == VECTOR_FINGERPRINT
        assert "Approve on your other device" in home.signin_message.text()
        assert home.waiting_code.contentsRect().width() >= home.waiting_code.fontMetrics().horizontalAdvance(
            VECTOR_FINGERPRINT)
        home.set_redeem_result(False, "The other device declined.")
        assert home.waiting_code.isHidden()
    finally:
        home.hide()


def test_the_allow_prompt_is_the_consent_prompt_with_the_fingerprint(qt):
    from remy_windows.ui import PersonOnly, PromptWindow, QtSurface

    surface = QtSurface(on_stop=lambda run=None: None, on_quit=lambda: None)
    answers = []
    surface._on_ask_join("join:j1", "Karanvir's MacBook", "Mac", VECTOR_FINGERPRINT, answers.append)
    window = surface.prompts["join:j1"]
    assert isinstance(window, PromptWindow) and isinstance(window, PersonOnly)
    assert window.fingerprint.text() == VECTOR_FINGERPRINT
    assert window.yes.text() == "Allow" and window.no.text() == "Don't allow"
    assert len(surface.prompt_rects()) == 1
    window.settle(True)
    assert answers == []
    window.shown_at -= PromptWindow.ARM_S + 0.1
    window.settle(True)
    assert answers == [True] and surface.prompts == {}
    surface._on_ask_join("join:j2", "PC", "Windows PC", VECTOR_FINGERPRINT, answers.append)
    surface._on_close("join:j2")
    assert answers == [True] and surface.prompts == {}
    surface.tray.hide()
