"""The brain link: one outbound WebSocket to the brain's GET /v1/node, the
hello, each call run as its own task, consent, and reconnects with backoff.
Calls are never replayed, so a dropped socket ends every call in flight.

Consent has two shapes. A call from this PC's own request asks with the tap
prompt on this PC and sends `asking {id}` only to extend the call's timeout.
A call from another device's request (it carries `from`) never asks here: it
sends `asking {id, prompt}`, the brain asks on the requesting device, and
only a top-level `approval {id, yes}` for a call held in that question
answers it. While such a run acts, the PC shows "Remy is working from <from>".

A confirm the brain relays here for a step this PC asked another device to
take (`remote: true`, the PC as requester) is shown on the same prompt, which
only the person's own hardware input can answer. Only a tap on Yes sends
`confirm.answer {id, yes: true, action}`, echoing `action` exactly. A
payment needs an additional Windows Hello signature over a brain challenge. A malformed confirm
is declined, an expired one closes, and an answer for an id that isn't open
does nothing. A spoken yes never counts.

Each connect carries a fresh proof from this PC's TPM device key when it has
one (devicekey.py). The brain refusing it (401 device_proof_*) gets one retry
with a new challenge, then the node waits in relink_required: the key is gone
and only signing in again with a new code fixes it."""

from __future__ import annotations

import asyncio
import json
import logging
import random
import re
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable
from urllib.parse import urlsplit

from websockets.asyncio.client import connect as _connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import approvalkey, devicekey, devicelink
from .surface import Surface
from .token import USER_AGENT, RegistrationError, sha256_hex
from .tools import TOOLS, Call, Result, ToolBox, failed, strip_reserved

log = logging.getLogger("remy.node")

PROMPT_TIMEOUT_S = 290
REPLACED_RETRY_S = 300  # after 4000, one more try this much later; then only the tray's Reconnect
REMOTE_IDLE_S = 30  # the "working from" indicator goes once a remote run has had no call for this long
CLOSE_REPLACED, CLOSE_REVOKED, CLOSE_WRONG_DEVICE = 4000, 4003, 4400
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
CONFIRM_MAX_S = 300  # a relayed confirm stays up at most this long, whatever its expires_at says
CONFIRM_PROMPT_MAX = 300
DEVICE_NAME_MAX = 30
LOCAL_CHALLENGE_TIMEOUT_S = 5
ASKING_KINDS = {"send", "delete", "other", "pay"}
SHA256_HEX = re.compile(r"[0-9a-f]{64}")
APPROVAL_NONCE = re.compile(r"[A-Za-z0-9_-]{43}")
APPROVAL_ID = re.compile(r"[A-Za-z0-9_:-]{1,128}")
HELLO_NEEDED = "Needs Windows Hello: Remy didn't approve this payment."
JOIN_UNCHECKABLE = "A device asked to join your home without a security code to compare, so Remy didn't answer."
LINK_ERRORS = {
    "no_account": "This PC isn't in a Remy home yet, so it can't add devices.",
    "rate_limited": "That's the most link codes for this hour. Try again later.",
    "device_key_required": "This PC needs its security key to add devices. Sign in to Remy again.",
}
LINK_FAILED = "Remy can't make a link code right now. Try again in a minute."


def confirm_seconds_left(expires_at: Any, now: float, limit: float = CONFIRM_MAX_S) -> float | None:
    """How long a relayed confirm may stay up: until expires_at (epoch seconds or milliseconds, or an
    ISO 8601 time), at most limit. None when it's missing, unreadable or already past."""
    if isinstance(expires_at, bool):
        return None
    if isinstance(expires_at, (int, float)):
        at = expires_at / 1000 if expires_at > 1e11 else float(expires_at)
    elif isinstance(expires_at, str):
        try:
            at = datetime.fromisoformat(expires_at.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    else:
        return None
    left = at - now
    return min(left, limit) if left > 0 else None


def asking_kind(question: str) -> str:
    """The kind an asking tells the brain (policy.Ask.kind); a question that doesn't carry one is "pay"."""
    kind = getattr(question, "kind", "pay")
    return kind if kind in ASKING_KINDS else "pay"


def asking_fields(question: str) -> dict[str, str]:
    """What an asking says about its step: kind, the front app, and the page host when there is one."""
    fields = {"kind": asking_kind(question), "app": str(getattr(question, "app", "") or "")}
    if host := getattr(question, "host", None):
        fields["host"] = str(host)
    return fields


def plain_prompt(text: str, limit: int = CONFIRM_PROMPT_MAX) -> str:
    """Text the brain relays (a prompt, a device name) as one line of plain text: no control or format
    characters (so no bidi overrides or zero-width characters), at most limit characters."""
    kept = "".join(" " if c in "\r\n\t" else c for c in text if unicodedata.category(c) not in ("Cc", "Cf")
                   or c in "\r\n\t")
    return " ".join(kept.split())[:limit].rstrip()


def check_brain_url(url: str) -> str:
    """wss:// for the brain; plain ws:// only to this PC's loopback (the fake brain)."""
    parts = urlsplit(url)
    if parts.scheme == "wss" or (parts.scheme == "ws" and parts.hostname in LOOPBACK):
        return url
    raise ValueError("The brain URL must be wss:// (ws:// only for 127.0.0.1).")


def is_loopback(url: str) -> bool:
    return urlsplit(url).hostname in LOOPBACK


@dataclass
class LocalApproval:
    question: str
    answered: asyncio.Future[bool]
    challenge: asyncio.Event
    challenge_deadline: float
    confirm_id: str | None = None
    signed: tuple[str, float] | None = None


@dataclass
class Confirm:
    action: str
    expiry: asyncio.TimerHandle
    payload: bytes | None = None
    signing: asyncio.Task | None = None
    local: LocalApproval | None = None


class connect(_connect):
    """websockets' connect, following no redirects: on a cross-origin redirect it would send the
    Authorization header, and with it the install token, to the other origin."""

    def process_redirect(self, exc: Exception) -> Exception:
        return exc


class Node:
    def __init__(self, url: str, token: Callable[[], str], toolbox: ToolBox, surface: Surface,
                 name: str, time_zone: str, ssl_context: Any = None,
                 device_key: devicekey.DeviceKey | None = None, http: devicekey.Http = devicekey.brain_request,
                 approval_key: approvalkey.ApprovalKey | None = None):
        self.url = check_brain_url(url)
        self.token = token
        self.toolbox = toolbox
        self.surface = surface
        self.name = name
        self.time_zone = time_zone
        self.ssl_context = ssl_context
        self.device_key = device_key
        self.approval_key = approval_key
        self._approval_install: str | None = None
        self._seen_nonces: dict[str, int] = {}
        self._local_approval_enabled = False
        self._local_approvals: dict[str, LocalApproval] = {}
        self.http = http
        self._proof_retried = False
        self._fingerprint = ""
        self.ws = None
        self.state = "connecting"
        self.calls: dict[str, tuple[Call, asyncio.Task]] = {}
        self.approvals: dict[str, asyncio.Future[bool]] = {}
        self.remote_runs: dict[str, str] = {}
        self._remote_idle: dict[str, asyncio.TimerHandle] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self._send_lock = asyncio.Lock()
        self._stopping = False
        self._wake: asyncio.Event | None = None
        self._connection: asyncio.Task | None = None
        self._replaced = 0
        self.confirms: dict[str, Confirm] = {}
        self.can_link = False  # the brain lists devices.link in features (only on a keyed socket)
        self.link_requests: set[str] = set()
        self.joins: dict[str, tuple[str, asyncio.TimerHandle]] = {}
        self._conflicted_joins: set[str] = set()
        self._sent = 0
        self.asking_calls: set[str] = set()
        self.on_brain: Callable[[dict[str, Any]], None] | None = None

    def hello(self) -> dict[str, Any]:
        return {"type": "hello", "device": {"kind": "windows", "name": self.name, "remote": True}, "tools": TOOLS,
                "time_zone": self.time_zone, "runs": True}

    def _set_state(self, state: str, detail: str = "") -> None:
        if state != self.state:
            log.info("state %s", state)
        was = self.state
        self.state = state
        self.surface.set_state(state, detail)
        if was == "connected" and state != "connected" and self.on_brain:
            self.on_brain({"type": "offline"})

    # ------------------------------------------------------------ connection

    async def run_forever(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        delay = 1.0
        while not self._stopping:
            self._wake.clear()
            self._connection = asyncio.create_task(self._connect_once(delay))
            try:
                wait, delay = await self._connection
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
                delay = 1.0
                continue
            finally:
                self._connection = None
            if self._stopping:
                break
            try:
                await asyncio.wait_for(self._wake.wait(), None if wait is None else wait * random.uniform(0.8, 1.2))
                delay = 1.0
            except asyncio.TimeoutError:
                pass

    async def _connect_once(self, delay: float) -> tuple[float | None, float]:
        """One connection; returns (seconds to wait before the next, or None to wait for reconnect_now,
        and the next backoff)."""
        url, key = self.url, self.device_key
        self._set_state("connecting")
        try:
            token = self.token()
        except RegistrationError as error:
            log.warning("no install token: %s", error)
            self._set_state("error", "Couldn't register this PC with Remy")
            return delay, min(delay * 2, 300)
        fingerprint = sha256_hex(token)[:12]
        if fingerprint != self._fingerprint:
            self._fingerprint = fingerprint
            self.surface.set_fingerprint(fingerprint)
        headers = {"Authorization": f"Bearer {token}"}
        if key is not None:
            try:
                headers.update(await asyncio.to_thread(devicekey.node_headers, devicekey.http_base(url), token,
                                                       key, self.http))
            except devicekey.SignedOut:
                log.info("brain refused the install token at challenge")
                self._set_state("revoked")
                return 600, delay
            except devicekey.DeviceKeyError as error:
                log.info("device proof failed: %s", type(error).__name__)
                self._set_state("offline")
                return delay, min(delay * 2, 60)
        kwargs: dict[str, Any] = {"additional_headers": headers,
                                  "open_timeout": 15, "ping_interval": 20, "max_size": 8 * 2**20,
                                  "user_agent_header": USER_AGENT}
        if self.url != url:
            return 0, delay
        if urlsplit(url).scheme == "wss":
            kwargs["ssl"] = self.ssl_context
        try:
            async with connect(url, **kwargs) as ws:
                if self.url != url:
                    return 0, delay
                self.ws = ws
                self._approval_install = sha256_hex(token) if devicekey.PROOF_HEADER in headers else None
                await self._send(self.hello())
                ready = False
                async for raw in ws:
                    message = json.loads(raw)
                    if message.get("type") == "ready" and not ready:
                        ready = True
                        delay = 1.0
                        self._proof_retried = False
                        self._replaced = 0
                        self._set_state("connected")
                    self._handle(message)
        except InvalidStatus as error:
            status = error.response.status_code
            body = error.response.body.decode("utf-8", "replace") if error.response.body else ""
            log.warning("brain refused the connection: %s", status)
            if status == 403 and "invite_required" in body:
                self._set_state("invite_required")
                return 60, delay
            if status == 401 and "device_proof_invalid" in body and not self._proof_retried:
                self._proof_retried = True
                return 0, delay
            if status == 401 and any(refusal in body for refusal in
                                     ("device_proof_invalid", "device_proof_required", "device_key_required")):
                log.warning("brain refused the device key; sign in again")
                self._proof_retried = False
                self._set_state(devicekey.RELINK)
                return None, delay
            self._set_state("error", f"HTTP {status}")
            return delay, min(delay * 2, 60)
        except ConnectionClosed as error:
            code = error.rcvd.code if error.rcvd else None
            log.info("brain closed the connection: %s", code)
            if code == CLOSE_REVOKED:
                self._set_state("revoked")
                return 600, delay
            if code == CLOSE_WRONG_DEVICE:
                self._stopping = True
                self._set_state("wrong_device")
                return 0, delay
            if code == CLOSE_REPLACED:
                self._replaced += 1
                self._set_state("replaced")
                return (REPLACED_RETRY_S if self._replaced == 1 else None), delay
            self._set_state("offline")
            return delay, min(delay * 2, 30)
        except (OSError, asyncio.TimeoutError, json.JSONDecodeError) as error:
            log.info("connection failed: %s", type(error).__name__)
            self._set_state("offline")
            return delay, min(delay * 2, 30)
        finally:
            self.ws = None
            self._drop_all()
        self._set_state("offline")
        return delay, min(delay * 2, 30)

    async def _send(self, message: dict[str, Any], guard: Callable[[], bool] | None = None) -> None:
        ws = self.ws
        if ws is None:
            return
        async with self._send_lock:
            if self.ws is not ws or (guard is not None and not guard()):
                return
            try:
                await ws.send(json.dumps(message))
            except ConnectionClosed:
                pass

    def _drop_all(self) -> None:
        self._approval_install = None
        self._local_approval_enabled = False
        for call_id in list(self.calls):
            self._cancel(call_id)
        for confirm_id in list(self.confirms):
            self._close_confirm(confirm_id)
        for join in list(self.joins):
            self._close_join(join)
        self._conflicted_joins.clear()
        self.link_requests.clear()
        if self.can_link:
            self.can_link = False
            self.surface.set_can_link(False)
        self.surface.hide_all()
        for run in list(self.remote_runs):
            self._hide_remote(run)

    # ------------------------------------------------------------ messages

    def _handle(self, message: dict[str, Any]) -> None:
        kind = message.get("type")
        if kind == "call":
            args = message.get("args")
            origin = message.get("from")
            if origin is not None and not isinstance(origin, str):
                origin = "other device"
            call = Call(id=str(message.get("id")), tool=str(message.get("tool")),
                        args=strip_reserved(args) if isinstance(args, dict) else {},
                        run=message.get("run"), label=message.get("label"), slot=message.get("slot"),
                        origin=plain_prompt(origin, DEVICE_NAME_MAX) or "other device" if isinstance(origin, str) else None)
            if call.origin:
                if idle := self._remote_idle.pop(call.run_key, None):
                    idle.cancel()
                if call.run_key not in self.remote_runs:
                    self.remote_runs[call.run_key] = call.origin
                    self.surface.show_remote(call.run_key, call.origin)
            task = asyncio.create_task(self._run_call(call))
            self.calls[call.id] = (call, task)
        elif kind == "approval":
            call_id = str(message.get("id"))
            local = self._local_approvals.get(call_id)
            if local is not None and not local.answered.done() and local.confirm_id is not None:
                if message.get("confirm") == local.confirm_id:
                    signed = local.signed
                    local.answered.set_result(message.get("yes") is True and signed is not None
                                              and message.get("action") == signed[0]
                                              and signed[1] > asyncio.get_running_loop().time())
            waiting = self.approvals.get(call_id)
            if waiting is not None and not waiting.done():
                waiting.set_result(message.get("yes") is True)
        elif kind == "confirm" and message.get("remote") is True:
            self._confirm(message)
        elif kind == "confirm" and message.get("tier") == "payment":
            call_id = message.get("call")
            if message.get("remote") is False and isinstance(call_id, str):
                local = self._local_approvals.get(call_id)
                if (local is not None and local.confirm_id is None
                        and asyncio.get_running_loop().time() < local.challenge_deadline):
                    self._confirm(message, local)
            elif isinstance(message.get("id"), str):
                self.surface.notice(HELLO_NEEDED)
                self._answer_confirm(message["id"], False, message.get("action"))
        elif kind == "confirm.cleared" and isinstance(message.get("id"), str):
            self._close_confirm(message["id"])
        elif kind == "cancel":
            self._cancel(str(message.get("id")))
        elif kind == "ended":
            self._end_run(str(message.get("id")))
        elif kind == "features":
            types = message.get("types")
            self._local_approval_enabled = isinstance(types, list) and "approval.local" in types
            can = isinstance(types, list) and "devices.link" in types
            if can != self.can_link:
                self.can_link = can
                self.surface.set_can_link(can)
        elif kind == "devices.link":
            self._link_minted(message)
        elif kind == "error" and isinstance(message.get("id"), str) and message["id"] in self.link_requests:
            self.link_requests.discard(message["id"])
            error = message.get("error")
            self.surface.link_failed(LINK_ERRORS.get(error, LINK_FAILED) if isinstance(error, str) else LINK_FAILED)
        elif kind == "devices.join":
            self._join(message)
        elif kind == "devices.join.cleared" and isinstance(message.get("join"), str):
            self._close_join(message["join"])
            self._conflicted_joins.discard(message["join"])
        if kind in ("reply", "status", "ended") and self.on_brain:
            self.on_brain(message)
        # ready, activity, quick, place, weather and anything newer need nothing here.

    # ------------------------------------------------------------ device links (the PC adds a device, #172)

    def _next_id(self, prefix: str) -> str:
        self._sent += 1
        return f"{prefix}{self._sent}"

    def link_device(self) -> None:
        """Ask the brain for a link code (thread-safe). Offered only while features lists devices.link."""
        if self.loop is None:
            return

        def mint() -> None:
            if self.can_link and self.ws is not None:
                request = self._next_id("link")
                self.link_requests.add(request)
                asyncio.ensure_future(self._send({"type": "devices.link", "id": request}))

        self.loop.call_soon_threadsafe(mint)

    def _link_minted(self, message: dict[str, Any]) -> None:
        request = message.get("id")
        if not isinstance(request, str) or request not in self.link_requests:
            return
        self.link_requests.discard(request)
        code = message.get("code")
        left = confirm_seconds_left(message.get("expires_at"), time.time(), devicelink.LINK_MAX_S)
        if not isinstance(code, str) or not devicelink.LINK_CODE.fullmatch(code) or left is None:
            self.surface.link_failed(LINK_FAILED)
            return
        self.surface.show_link_code(code, left)

    def _join(self, message: dict[str, Any]) -> None:
        """devices.join {join, device: {id, kind?, name, fingerprint}, expires_at}: another install redeemed
        this PC's link code. Only the person's own tap on the Allow prompt answers it (the prompt takes
        hardware input only). The answer echoes the exact fingerprint shown on that prompt."""
        join, device = message.get("join"), message.get("device")
        if not isinstance(join, str) or not join or len(join) > 200 or join in self._conflicted_joins:
            return
        shown = device.get("fingerprint") if isinstance(device, dict) else None
        if offer := self.joins.get(join):
            if isinstance(device, dict) and "fingerprint" in device and shown != offer[0]:
                self._conflicted_joins.add(join)
                self._close_join(join)
            return
        left = confirm_seconds_left(message.get("expires_at"), time.time(), devicelink.LINK_MAX_S)
        if left is None:
            return
        if not isinstance(shown, str) or not devicelink.FINGERPRINT.fullmatch(shown):
            self.surface.notice(JOIN_UNCHECKABLE)
            log.info("ignored a join without a fingerprint to compare")
            return
        name = plain_prompt(device["name"], DEVICE_NAME_MAX) if isinstance(device.get("name"), str) else ""
        kind = devicelink.KINDS.get(device.get("kind"), "device") if isinstance(device.get("kind"), str) else "device"
        loop = asyncio.get_running_loop()
        offer = self.joins[join] = (shown, loop.call_later(left, self._close_join, join))

        def answered(allow: bool) -> None:
            loop.call_soon_threadsafe(self._answer_join, join, offer, allow is True)

        self.surface.ask_join(f"join:{join}", name or "A new device", kind, shown, answered)

    def _answer_join(self, join: str, offer: tuple[str, asyncio.TimerHandle], allow: bool) -> None:
        def still_offered() -> bool:
            if self.joins.get(join) is not offer or offer[1].when() <= asyncio.get_running_loop().time():
                return False
            self.joins.pop(join)
            offer[1].cancel()
            return True

        asyncio.ensure_future(self._send({"type": "devices.join.answer", "id": self._next_id("join"),
                                          "join": join, "fingerprint": offer[0], "allow": allow}, guard=still_offered))

    def _close_join(self, join: str) -> None:
        offer = self.joins.pop(join, None)
        if offer is None:
            return
        offer[1].cancel()
        self.surface.close_prompt(f"join:{join}")

    # ------------------------------------------------------------ relayed confirms (the PC as requester)

    def _answer_confirm(self, confirm_id: str, yes: bool, action: Any, tapped: bool = False) -> None:
        """tapped: the person's own tap on the prompt answered (source "tap"); otherwise the node declined
        it itself. A spoken yes never answers a relayed confirm."""
        answer: dict[str, Any] = {"type": "confirm.answer", "id": confirm_id, "yes": yes}
        if tapped:
            answer["source"] = "tap"
        if isinstance(action, str):
            answer["action"] = action
        asyncio.ensure_future(self._send(answer))

    def _confirm(self, message: dict[str, Any], local: LocalApproval | None = None) -> None:
        confirm_id, action, prompt, target = (message.get(k) for k in ("id", "action", "prompt", "target"))
        if not isinstance(confirm_id, str) or not confirm_id or confirm_id in self.confirms:
            return
        device = plain_prompt(message["device"], DEVICE_NAME_MAX) if isinstance(message.get("device"), str) else ""
        now = time.time()
        expires = message.get("expires_at")
        left = confirm_seconds_left(expires, now)
        shown = plain_prompt(prompt) if isinstance(prompt, str) else ""
        tier = message.get("tier")
        payment = tier == "payment"
        if (tier not in ("ordinary", "payment") or not shown or left is None or not isinstance(action, str)
                or not SHA256_HEX.fullmatch(action) or not isinstance(target, str) or not SHA256_HEX.fullmatch(target)
                or (not payment and "approval" in message)):
            if payment:
                self.surface.notice(HELLO_NEEDED)
            self._answer_confirm(confirm_id, False, action)
            log.info("declined a relayed confirm the PC couldn't read whole")
            return
        payload = None
        if payment:
            approval = message.get("approval")
            nonce = approval.get("nonce") if isinstance(approval, dict) else None
            install = self._approval_install
            self._seen_nonces = {n: exp for n, exp in self._seen_nonces.items() if exp > now * 1000}
            if (self.approval_key is None or install is None or not APPROVAL_ID.fullmatch(confirm_id)
                    or not isinstance(nonce, str) or not APPROVAL_NONCE.fullmatch(nonce)
                    or type(expires) is not int or not 0 < expires - now * 1000 <= (CONFIRM_MAX_S + 30) * 1000
                    or approval.get("expires") != expires or approval.get("action") != action
                    or approval.get("target") != target or len(prompt) > CONFIRM_PROMPT_MAX
                    or (local is not None and (target != install or shown != local.question))
                    or nonce in self._seen_nonces or len(self._seen_nonces) >= 128):
                self.surface.notice(HELLO_NEEDED)
                self._answer_confirm(confirm_id, False, action)
                return
            self._seen_nonces[nonce] = expires
            payload = f"remy-approve-v1\n{confirm_id}\n{nonce}\n{install}\n{target}\n{expires}\n{action}".encode()
        loop = asyncio.get_running_loop()
        expiry = loop.call_later(left, self._close_confirm, confirm_id)
        entry = self.confirms[confirm_id] = Confirm(action, expiry, payload, local=local)
        if local is not None:
            local.confirm_id = confirm_id
            local.challenge.set()

        def answered(yes: bool) -> None:
            loop.call_soon_threadsafe(self._confirm_answered, confirm_id, yes is True, entry)

        self.surface.ask_confirm(f"confirm:{confirm_id}", shown, "this PC" if local else device or "another device", answered)

    def _confirm_answered(self, confirm_id: str, yes: bool, shown: Confirm | None = None) -> None:
        entry = self.confirms.get(confirm_id)
        if (entry is None or (shown is not None and entry is not shown) or entry.signing is not None
                or entry.expiry.when() <= asyncio.get_running_loop().time()):
            return
        if yes and entry.payload is not None:
            entry.signing = asyncio.create_task(self._sign_payment(confirm_id, entry))
            return
        self._close_confirm(confirm_id)
        self._answer_confirm(confirm_id, yes, entry.action, tapped=True)

    async def _sign_payment(self, confirm_id: str, entry: Confirm) -> None:
        def live() -> bool:
            return self.confirms.get(confirm_id) is entry and entry.expiry.when() > asyncio.get_running_loop().time()

        def sending() -> bool:
            if not live():
                return False
            if signature and entry.local is not None:
                entry.local.signed = (entry.action, entry.expiry.when())
            return True

        key, payload = self.approval_key, entry.payload
        if not live():
            return
        try:
            with self.toolbox.hold_input():
                signature = await key.sign(payload) if key and payload else None
            if not live():
                return
            answer = {"type": "confirm.answer", "id": confirm_id, "action": entry.action, "yes": bool(signature)}
            if signature:
                answer.update(source="tap", signature=signature)
            else:
                self.surface.notice(HELLO_NEEDED)
            await self._send(answer, guard=sending)
        finally:
            if self.confirms.get(confirm_id) is entry:
                if entry.local is None or entry.local.signed is None:
                    entry.signing = None
                    self._close_confirm(confirm_id)

    def _close_confirm(self, confirm_id: str) -> None:
        entry = self.confirms.pop(confirm_id, None)
        if entry is None:
            return
        entry.expiry.cancel()
        if entry.signing is not None:
            entry.signing.cancel()
        if entry.local is not None and not entry.local.answered.done():
            entry.local.answered.set_result(False)
        self.surface.close_prompt(f"confirm:{confirm_id}")

    def _cancel(self, call_id: str) -> None:
        entry = self.calls.pop(call_id, None)
        if entry:
            log.info("call %s cancelled", entry[0].tool)
            entry[0].stopped = True
            entry[1].cancel()
        self.surface.close_prompt(call_id)

    def _end_run(self, run: str) -> None:
        for call_id, (call, _) in list(self.calls.items()):
            if call.run == run:
                self._cancel(call_id)
        self.surface.hide_cursor(run)
        self._hide_remote(run)

    def _hide_remote(self, run: str) -> None:
        if idle := self._remote_idle.pop(run, None):
            idle.cancel()
        if self.remote_runs.pop(run, None) is not None:
            self.surface.hide_remote(run)

    def _settled(self, call: Call) -> None:
        """A remote run's call is done: its indicator stays while the run keeps calling."""
        run = call.run_key
        if call.origin and run in self.remote_runs and not any(c.run_key == run for c, _ in self.calls.values()):
            if idle := self._remote_idle.pop(run, None):
                idle.cancel()
            self._remote_idle[run] = asyncio.get_running_loop().call_later(REMOTE_IDLE_S, self._hide_remote, run)

    async def _run_call(self, call: Call) -> None:
        started = time.monotonic()
        try:
            result = await self.toolbox.run(call, lambda question: self._ask(call, question))
        except asyncio.CancelledError:
            self._settled(call)
            return
        except Exception as error:
            log.exception("call %s failed", call.tool)
            result = failed(f"The PC couldn't do that: {type(error).__name__}.")
        if self.calls.pop(call.id, None) is None:
            self._settled(call)
            return
        self._settled(call)
        outcome = "ok" if result.ok else ("declined" if result.error == "declined" else "refused/failed")
        log.info("call %s %s in %d ms", call.tool, outcome, (time.monotonic() - started) * 1000)
        await self._send(result.message(call.id))

    async def _ask(self, call: Call, question: str) -> bool:
        loop = asyncio.get_running_loop()
        answered: asyncio.Future[bool] = loop.create_future()
        if call.origin:
            self.approvals[call.id] = answered
            await self._send({"type": "asking", "id": call.id, "prompt": str(question), **asking_fields(question)})
            log.info("call %s asking the requesting device", call.tool)
            try:
                return await asyncio.wait_for(answered, PROMPT_TIMEOUT_S)
            except asyncio.TimeoutError:
                return False
            finally:
                self.approvals.pop(call.id, None)

        if getattr(question, "explicit_payment", False):
            return await self._ask_local_payment(call, question)

        def answer(yes: bool) -> None:
            loop.call_soon_threadsafe(lambda: answered.done() or answered.set_result(yes))

        fields = asking_fields(question)
        if fields["kind"] == "pay":
            fields["kind"] = "other"
        await self._send({"type": "asking", "id": call.id, **fields})
        log.info("call %s asking", call.tool)
        self.asking_calls.add(call.id)
        self.surface.ask(call.id, question, call.label or "Remy", call.slot or 0, answer)
        if self.on_brain:
            self.on_brain({"type": "asking", "id": call.id, "run": call.run})
        try:
            return await asyncio.wait_for(answered, PROMPT_TIMEOUT_S)
        except asyncio.TimeoutError:
            return False
        finally:
            self.asking_calls.discard(call.id)
            self.surface.close_prompt(call.id)

    async def _ask_local_payment(self, call: Call, question: str) -> bool:
        shown = plain_prompt(question)
        if not self._local_approval_enabled or self.approval_key is None or self._approval_install is None or not shown:
            self.surface.notice(HELLO_NEEDED)
            return False
        loop = asyncio.get_running_loop()
        local = self._local_approvals[call.id] = LocalApproval(
            shown, loop.create_future(), asyncio.Event(), loop.time() + LOCAL_CHALLENGE_TIMEOUT_S)
        try:
            async with asyncio.timeout_at(local.challenge_deadline):
                await self._send({"type": "asking", "id": call.id, "prompt": shown, **asking_fields(question),
                                  "approval": "windows_hello"})
                await local.challenge.wait()
            return await asyncio.wait_for(local.answered, PROMPT_TIMEOUT_S)
        except TimeoutError:
            self.surface.notice(HELLO_NEEDED)
            return False
        finally:
            self._local_approvals.pop(call.id, None)
            if local.confirm_id is not None:
                self._close_confirm(local.confirm_id)

    def request(self, request_id: str, text: str) -> bool:
        """A request the person spoke on this PC (asyncio thread). Its words
        never relax consent. False when there's no brain to send it to."""
        if self.ws is None or self.state != "connected":
            return False
        asyncio.ensure_future(self._send({"type": "request", "id": request_id, "text": text, "via": "voice"}))
        return True

    # ------------------------------------------------------------ from the tray (any thread)

    def stop_runs(self, run: str | None = None) -> None:
        """Stop a run, or every run on this PC: tell the brain and stop our calls."""
        if self.loop is None:
            return

        def stop() -> None:
            message: dict[str, Any] = {"type": "stop"}
            if run:
                message["run"] = run
            asyncio.ensure_future(self._send(message))
            if run is None:
                for confirm_id in list(self.confirms):
                    self._close_confirm(confirm_id)
            for call_id, (call, _) in list(self.calls.items()):
                if run is None or call.run == run:
                    self._cancel(call_id)
            self.surface.hide_all() if run is None else self.surface.hide_cursor(run)
            for remote in [r for r in self.remote_runs if run is None or r == run]:
                self._hide_remote(remote)
            log.info("stop sent")

        self.loop.call_soon_threadsafe(stop)

    def reconnect_now(self) -> None:
        """Connect again at once (the tray's Reconnect, after another copy of this install took over)."""
        if self.loop is None:
            return

        def wake() -> None:
            self._replaced = 0
            if self._wake is not None:
                self._wake.set()

        self.loop.call_soon_threadsafe(wake)

    def restart_connection(self) -> None:
        """On the brain loop: invalidate the current connection, including an unfinished handshake."""
        self.ws = None
        self._set_state("connecting")
        self._drop_all()
        self._proof_retried = False
        self._replaced = 0
        if self._connection is not None:
            self._connection.cancel()
        if self._wake is not None:
            self._wake.set()

    def shutdown(self) -> None:
        self._stopping = True
        if self.loop is None:
            return

        self.loop.call_soon_threadsafe(self.restart_connection)


__all__ = ["Node", "Result", "check_brain_url", "is_loopback"]
