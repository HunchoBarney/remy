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
payment needs Windows Hello (KAR-292), so it's declined. A malformed confirm
is declined, an expired one closes, and an answer for an id that isn't open
does nothing. A spoken yes never counts.

Each connect carries a fresh proof from this PC's TPM device key when it has
one (devicekey.py). The brain refusing it (401 device_proof_*) gets one retry
with a new challenge, then the node waits in relink_required: the key is gone
and only signing in again with a new code fixes it."""

from __future__ import annotations

import asyncio
import errno
import json
import logging
import os
import random
import re
import ssl
import time
import unicodedata
from datetime import datetime
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

from websockets.asyncio.client import connect as _connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus

from . import devicekey, devicelink
from .surface import Surface
from .token import USER_AGENT, RegistrationError, sha256_hex
from .tools import NO_LIVE_VIEW, STALE_FRAME, TOOLS, Call, Result, ToolBox, failed, needs_live_view, strip_reserved
from .voice.intent import is_correction, is_rejection, is_stop

log = logging.getLogger("remy.node")

PROMPT_TIMEOUT_S = 290
REVISION_S = 15
REPLACED_RETRY_S = 300  # after 4000, one more try this much later; then only the tray's Reconnect
REMOTE_IDLE_S = 30
REMOTE_WAITING = "Waiting for the next step on this PC."
REMOTE_IDLE = "No recent step on this PC. Remy is waiting for the next update."
READY_TIMEOUT_S = 15
LINK_RESPONSE_S = 20
LINK_LIMIT_WINDOW_S = 3600
CLOSE_REPLACED, CLOSE_REVOKED, CLOSE_WRONG_DEVICE = 4000, 4003, 4400
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
CONFIRM_MAX_S = 300  # a relayed confirm stays up at most this long, whatever its expires_at says
CONFIRM_PROMPT_MAX = 300
DEVICE_NAME_MAX = 30
ASKING_KINDS = {"send", "delete", "other", "pay"}
SHA256_HEX = re.compile(r"[0-9a-f]{64}")
HELLO_NEEDED = "Needs Windows Hello: approving a payment from this PC isn't available yet."
JOIN_UNCHECKABLE = "A device asked to join your home without a security code to compare, so Remy didn't answer."
LINK_ERRORS = {
    "no_account": "Remy couldn't confirm this PC's home. Finish signing in before linking another device.",
    "rate_limited": "This PC has reached its limit for making link codes. Remy didn't send an exact reset time.",
    "device_key_required": "This connection didn't prove this PC's security key. Repair sign-in before linking another device.",
}
LINK_FAILED = "Remy couldn't confirm whether it made a link code. It won't send the request again."
LINK_NOT_MADE = "No link code was made. You can retry when Remy is connected."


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
    return " ".join(kept.split())[:limit]


def check_brain_url(url: str) -> str:
    """wss:// for the brain; plain ws:// only to this PC's loopback (the fake brain)."""
    parts = urlsplit(url)
    if parts.scheme == "wss" or (parts.scheme == "ws" and parts.hostname in LOOPBACK):
        return url
    raise ValueError("The brain URL must be wss:// (ws:// only for 127.0.0.1).")


def is_loopback(url: str) -> bool:
    return urlsplit(url).hostname in LOOPBACK


class connect(_connect):
    """websockets' connect, following no redirects: on a cross-origin redirect it would send the
    Authorization header, and with it the install token, to the other origin."""

    def process_redirect(self, exc: Exception) -> Exception:
        return exc


class Node:
    def __init__(self, url: str, token: Callable[[], str], toolbox: ToolBox, surface: Surface,
                 name: str, time_zone: str, ssl_context: Any = None,
                 device_key: devicekey.DeviceKey | None = None, http: devicekey.Http = devicekey.brain_request):
        self.url = check_brain_url(url)
        self.token = token
        self.toolbox = toolbox
        self.surface = surface
        self.name = name
        self.time_zone = time_zone
        self.ssl_context = ssl_context
        self.device_key = device_key
        self.http = http
        self._proof_retried = False
        self._fingerprint = ""
        self.ws = None
        self.state = "connecting"
        self.calls: dict[str, tuple[Call, asyncio.Task]] = {}
        self.approvals: dict[str, asyncio.Future[bool]] = {}
        self.remote_runs: dict[str, str] = {}
        self._stopped_runs: set[str] = set()
        self._voice_runs: dict[str, asyncio.Event] = {}
        self._last_voice_goal: str | None = None
        self._revision: tuple[object, str, float] | None = None
        self._remote_idle: dict[str, asyncio.TimerHandle] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self._send_lock = asyncio.Lock()
        self._stopping = False
        self._wake: asyncio.Event | None = None
        self._connection: asyncio.Task | None = None
        self._replaced = 0
        self._reconnect_after = 0.0
        self.confirms: dict[str, tuple[Any, asyncio.TimerHandle | None]] = {}  # open relayed confirms: action, expiry
        self.can_link = False  # the brain lists devices.link in features (only on a keyed socket)
        self._link_request: tuple[str, asyncio.TimerHandle] | None = None
        self._link_block = ""
        self._link_retry_at = 0.0
        self._resume_link = False
        self._active_link: tuple[str, float] | None = None
        self._unverified_links: dict[str, float] = {}
        self.joins: dict[str, tuple[str, asyncio.TimerHandle]] = {}
        self._conflicted_joins: set[str] = set()
        self._sent = 0
        self.asking_calls: set[str] = set()
        self.on_brain: Callable[[dict[str, Any]], None] | None = None

    def hello(self) -> dict[str, Any]:
        # What a runner on this PC goes by too (runner/pc/setup.ps1), so Remy can show the two as one.
        computer = os.environ.get("COMPUTERNAME")
        return {"type": "hello", "device": {"kind": "windows", "name": self.name, "remote": True,
                                            **({"computer": computer} if computer else {})}, "tools": TOOLS,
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
                await asyncio.wait_for(self._wake.wait(), wait)
                delay = 1.0
            except asyncio.TimeoutError:
                pass

    def _retry(self, state: str, detail: str, delay: float, limit: float) -> tuple[float, float]:
        wait = delay * random.uniform(0.8, 1.2)
        next_try = datetime.fromtimestamp(time.time() + wait).strftime("%X")
        self._set_state(state, f"{detail} Remy will try again at {next_try}.")
        return wait, min(delay * 2, limit)

    async def _connect_once(self, delay: float) -> tuple[float | None, float]:
        """One connection; returns (seconds to wait before the next, or None to wait for reconnect_now,
        and the next backoff)."""
        url, key = self.url, self.device_key
        self._set_state("connecting")
        try:
            token = self.token()
        except (RegistrationError, OSError, json.JSONDecodeError) as error:
            log.warning("registration failed: %s", type(error).__name__)
            detail = "Remy can't use this PC until registration finishes."
            if str(error) == "Credential Manager didn't keep the token.":
                detail = "Windows didn't save this PC's sign-in. Remy can't use this PC until Windows can save it."
            return self._retry("error", detail, delay, 300)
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
                return self._retry("offline", "Remy couldn't check this PC's security key.", delay, 60)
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
                ready = False
                async with asyncio.timeout(READY_TIMEOUT_S) as handshake:
                    await self._send(self.hello())
                    async for raw in ws:
                        message = json.loads(raw)
                        if not isinstance(message, dict):
                            continue
                        if message.get("type") == "ready" and not ready:
                            ready = True
                            handshake.reschedule(None)
                            delay = 1.0
                            self._proof_retried = False
                            self._replaced = 0
                            self._reconnect_after = 0.0
                            self._set_state("connected")
                        blocked = self._link_block
                        self._handle(message)
                        if self._link_block != blocked and self._link_block:
                            key_required = self._link_block == "repair_sign_in"
                            self.ws = None
                            self._set_state(devicekey.RELINK if key_required else "connecting")
                            self._drop_all()
                            return (None if key_required else 0), delay
        except InvalidStatus as error:
            status = error.response.status_code
            body = error.response.body.decode("utf-8", "replace").strip() if error.response.body else ""
            if body.startswith("{"):
                try:
                    parsed = json.loads(body)
                    if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                        body = parsed["error"]
                except ValueError:
                    pass
            log.warning("brain refused the connection: %s", status)
            if status == 403 and body == "invite_required":
                self._set_state("invite_required")
                return 60, delay
            if status == 401 and body == "device_proof_invalid" and not self._proof_retried:
                self._proof_retried = True
                return 0, delay
            if status == 401 and body in ("device_proof_invalid", "device_proof_required", "device_key_required"):
                log.warning("brain refused the device key; sign in again")
                self._proof_retried = False
                self._set_state(devicekey.RELINK)
                return None, delay
            if status in (401, 403) and body in ("Unknown install", "Unknown node", "unknown_install"):
                self._set_state("revoked", "Remy doesn't recognize this PC's sign-in. It can't act until access is approved again.")
                return 600, delay
            if status == 429:
                retry_values = error.response.headers.get_all("Retry-After")
                retry_after = retry_values[0].strip() if len(retry_values) == 1 else ""
                if retry_after.isascii() and retry_after.isdigit() and len(retry_after) <= 9:
                    wait = max(1, int(retry_after))
                    self._reconnect_after = asyncio.get_running_loop().time() + wait
                    next_try = datetime.fromtimestamp(time.time() + wait).strftime("%x %X")
                    self._set_state("error", f"Remy is limiting connection attempts. The next attempt is at {next_try}.")
                    return wait, min(delay * 2, 60)
                detail = "Remy is limiting connection attempts."
            elif status >= 500:
                detail = "Remy's connection service isn't available right now."
            elif status in (404, 405, 426):
                detail = "This connection doesn't support Remy's device protocol."
            else:
                detail = "Remy's connection service didn't accept this connection."
            return self._retry("error", detail, delay, 60)
        except InvalidHandshake as error:
            log.info("connection handshake failed: %s", type(error).__name__)
            return self._retry("error", "This PC didn't receive a valid connection response from Remy.", delay, 60)
        except ConnectionClosed as error:
            code = error.rcvd.code if error.rcvd else None
            log.info("brain closed the connection: %s", code)
            if code == CLOSE_REVOKED:
                self._set_state("revoked")
                return 600, delay
            if code == CLOSE_WRONG_DEVICE:
                self._set_state("wrong_device")
                return None, delay
            if code == CLOSE_REPLACED:
                self._replaced += 1
                self._set_state("replaced")
                return (REPLACED_RETRY_S * random.uniform(0.8, 1.2) if self._replaced == 1 else None), delay
            return self._retry("offline", "This PC lost its connection to Remy.", delay, 30)
        except (OSError, asyncio.TimeoutError, json.JSONDecodeError) as error:
            log.info("connection failed: %s", type(error).__name__)
            if isinstance(error, ssl.SSLCertVerificationError):
                return self._retry("error", "Windows couldn't verify Remy's secure connection.", delay, 30)
            if isinstance(error, OSError) and (
                error.errno in (errno.ENETDOWN, errno.ENETUNREACH) or getattr(error, "winerror", None) in (10050, 10051)
            ):
                return self._retry("network_unavailable", "Windows reports that this PC's network isn't reachable.", delay, 30)
            return self._retry("offline", "This PC couldn't reach Remy.", delay, 30)
        finally:
            self.ws = None
            self._drop_all()
        return self._retry("offline", "This PC lost its connection to Remy.", delay, 30)

    def _send(self, message: dict[str, Any], guard: Callable[[], bool] | None = None) -> Awaitable[bool]:
        ws = self.ws

        async def send() -> bool:
            if ws is None:
                return False
            encoded = await asyncio.to_thread(json.dumps, message) if "image" in message else json.dumps(message)
            async with self._send_lock:
                if self.ws is not ws or (guard is not None and not guard()):
                    return False
                try:
                    await ws.send(encoded)
                    return True
                except ConnectionClosed:
                    return False

        return send()

    def _drop_all(self) -> None:
        had_remote = bool(self.remote_runs)
        for run in list(self.remote_runs):
            self._hide_remote(run)
        self._stopped_runs.clear()
        self._voice_runs.clear()
        self.forget_voice_context()
        for call_id in list(self.calls):
            self._cancel(call_id)
        for confirm_id in list(self.confirms):
            self._close_confirm(confirm_id)
        for join in list(self.joins):
            self._close_join(join)
        self._conflicted_joins.clear()
        self._set_can_link(False)
        if self._link_request:
            self._link_timed_out(self._link_request[0])
        self.surface.hide_all()
        if had_remote:
            self.surface.notice("This PC disconnected and stopped taking steps. Remy can't confirm the run's outcome here.")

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
            if call.id in self.calls:
                return
            if not isinstance(call.run_key, str) or call.run_key in self._stopped_runs:
                refusal = failed("This run was stopped on this PC.", "stopped", "not_applied")
                asyncio.ensure_future(self._send(refusal.message(call.id)))
                return
            if needs_live_view(message):
                asyncio.ensure_future(self._send(NO_LIVE_VIEW.message(call.id)))
                return
            if not call.origin:
                call.ready = self._voice_runs.get(call.run_key)
            if call.origin:
                if idle := self._remote_idle.pop(call.run_key, None):
                    idle.cancel()
                if call.run_key not in self.remote_runs:
                    self.remote_runs[call.run_key] = call.origin
                    self.surface.show_remote(call.run_key, call.origin)
                else:
                    self.surface.update_remote(call.run_key, "Working on a step on this PC.")
            task = asyncio.create_task(self._run_call(call))
            self.calls[call.id] = (call, task)
        elif kind == "approval":
            waiting = self.approvals.get(str(message.get("id")))
            if waiting is not None and not waiting.done():
                waiting.set_result(message.get("yes") is True)
        elif kind == "confirm" and message.get("remote") is True:
            self._confirm(message)
        elif kind == "confirm.cleared" and isinstance(message.get("id"), str):
            self._close_confirm(message["id"])
        elif kind == "cancel":
            self._cancel(str(message.get("id")))
        elif kind in ("ended", "run.stopped") and isinstance(message.get("id"), str):
            self._end_run(message["id"], stopped=kind == "run.stopped")
        elif kind == "reply" and isinstance(message.get("id"), str) and message["id"] in self._voice_runs:
            self._end_run(message["id"], stopped=False)
        elif kind == "status":
            self._remote_status(message)
        elif kind == "features":
            types = message.get("types")
            can = isinstance(types, list) and "devices.link" in types and self.state == "connected" and not self._link_block
            self._set_can_link(can)
            if not can and self._link_request:
                self._link_timed_out(self._link_request[0])
            if isinstance(types, list) and self.state == "connected" and self._resume_link:
                self._resume_link = False
                if can:
                    self._mint_link()
                else:
                    self.surface.link_failed("This connection didn't enable device linking.")
        elif kind in ("devices.link", "error"):
            self._link_minted(message)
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
        if self.loop is not None:
            self.loop.call_soon_threadsafe(self._mint_link)

    def _set_can_link(self, can: bool) -> None:
        if can != self.can_link:
            self.can_link = can
            self.surface.set_can_link(can)

    def _mint_link(self) -> None:
        if not self.can_link or self.ws is None or self.state != "connected" or self._link_request:
            return
        loop = asyncio.get_running_loop()
        if (left := self._link_retry_at - loop.time()) > 0:
            self.surface.link_failed(LINK_ERRORS["rate_limited"], action="rate_limited", retry_after=left)
            return
        request = self._next_id("link")
        pending = self._link_request = (request, loop.call_later(LINK_RESPONSE_S, self._link_timed_out, request))
        asyncio.ensure_future(self._send({"type": "devices.link", "id": request},
                                         guard=lambda: self._link_request is pending and self.can_link))

    def _finish_link_request(self, request: Any) -> bool:
        if self._link_request is None or request != self._link_request[0]:
            return False
        self._link_request[1].cancel()
        self._link_request = None
        return True

    def _link_timed_out(self, request: str) -> None:
        if self._finish_link_request(request):
            self.surface.link_failed(LINK_FAILED, action="uncertain")

    def _link_minted(self, message: dict[str, Any]) -> None:
        if not self._finish_link_request(message.get("id")):
            return
        error = message.get("error")
        if error in ("no_account", "device_key_required"):
            self._link_block = "finish_sign_in" if error == "no_account" else "repair_sign_in"
            self._set_can_link(False)
            self.surface.link_failed(LINK_ERRORS[error], action=self._link_block)
            return
        if error == "rate_limited":
            self._link_retry_at = asyncio.get_running_loop().time() + LINK_LIMIT_WINDOW_S
            self.surface.link_failed(LINK_ERRORS[error], action="rate_limited", retry_after=LINK_LIMIT_WINDOW_S)
            return
        if error == "Too many requests at once. Try again in a moment.":
            self.surface.link_failed(LINK_NOT_MADE, action="retry")
            return
        code = message.get("code")
        left = confirm_seconds_left(message.get("expires_at"), time.time(), devicelink.LINK_MAX_S)
        if (message.get("type") != "devices.link" or "error" in message or not isinstance(code, str)
                or not devicelink.LINK_CODE.fullmatch(code) or left is None):
            self.surface.link_failed(LINK_FAILED, action="uncertain")
            return
        self._active_link = (sha256_hex(code), asyncio.get_running_loop().time() + left)
        self.surface.show_link_code(code, left)

    def _unverified_join(self, join: str) -> None:
        if self._active_link and join == self._active_link[0]:
            if self._active_link[1] > asyncio.get_running_loop().time():
                self._unverified_links[join] = self._active_link[1]
                self.surface.link_failed(JOIN_UNCHECKABLE, action="restart_verified")
            self._active_link = None

    def _join(self, message: dict[str, Any]) -> None:
        """devices.join {join, device: {id, kind?, name, fingerprint}, expires_at}: another install redeemed
        this PC's link code. Only the person's own tap on the Allow prompt answers it (the prompt takes
        hardware input only). The answer echoes the exact fingerprint shown on that prompt."""
        join, device = message.get("join"), message.get("device")
        if not isinstance(join, str) or not join or len(join) > 200 or join in self._conflicted_joins:
            return
        now = asyncio.get_running_loop().time()
        self._unverified_links = {key: until for key, until in self._unverified_links.items() if until > now}
        if join in self._unverified_links:
            return
        shown = device.get("fingerprint") if isinstance(device, dict) else None
        if offer := self.joins.get(join):
            if isinstance(device, dict) and "fingerprint" in device and shown != offer[0]:
                self._conflicted_joins.add(join)
                self._close_join(join)
                self._unverified_join(join)
            return
        left = confirm_seconds_left(message.get("expires_at"), time.time(), devicelink.LINK_MAX_S)
        if left is None:
            return
        if not isinstance(shown, str) or not devicelink.FINGERPRINT.fullmatch(shown):
            self._unverified_join(join)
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

    def _confirm(self, message: dict[str, Any]) -> None:
        confirm_id, action, prompt = message.get("id"), message.get("action"), message.get("prompt")
        if not isinstance(confirm_id, str) or not confirm_id or confirm_id in self.confirms:
            return
        device = plain_prompt(message["device"], DEVICE_NAME_MAX) if isinstance(message.get("device"), str) else ""
        left = confirm_seconds_left(message.get("expires_at"), time.time())
        shown = plain_prompt(prompt) if isinstance(prompt, str) else ""
        if message.get("tier") == "payment":
            self.surface.notice(HELLO_NEEDED)
            self._answer_confirm(confirm_id, False, action)
            log.info("declined a relayed payment confirm: it needs Windows Hello")
            return
        if (message.get("tier") != "ordinary" or not shown or left is None or not isinstance(action, str)
                or not SHA256_HEX.fullmatch(action) or not SHA256_HEX.fullmatch(str(message.get("target", "")))):
            self._answer_confirm(confirm_id, False, action)
            log.info("declined a relayed confirm the PC couldn't read whole")
            return
        loop = asyncio.get_running_loop()
        expiry = loop.call_later(left, self._close_confirm, confirm_id)
        self.confirms[confirm_id] = (action, expiry)

        def answered(yes: bool) -> None:
            loop.call_soon_threadsafe(self._confirm_answered, confirm_id, yes is True)

        self.surface.ask_confirm(f"confirm:{confirm_id}", shown, device or "another device", answered)

    def _confirm_answered(self, confirm_id: str, yes: bool) -> None:
        entry = self.confirms.pop(confirm_id, None)
        if entry is None:
            return
        action, expiry = entry
        if expiry is not None:
            expiry.cancel()
        self._answer_confirm(confirm_id, yes, action, tapped=True)

    def _close_confirm(self, confirm_id: str) -> None:
        entry = self.confirms.pop(confirm_id, None)
        if entry is None:
            return
        if entry[1] is not None:
            entry[1].cancel()
        self.surface.close_prompt(f"confirm:{confirm_id}")

    def _cancel(self, call_id: str) -> None:
        entry = self.calls.pop(call_id, None)
        if entry:
            log.info("call %s cancelled", entry[0].tool)
            entry[0].stopped = True
            entry[1].cancel()
            self._settled(entry[0])
        self.surface.close_prompt(call_id)

    def _end_run(self, run: str, *, stopped: bool) -> None:
        self._stopped_runs.add(run)
        local = self._voice_runs.pop(run, None)
        self._hide_remote(run)
        for call_id, (call, _) in list(self.calls.items()):
            if call.run_key == run:
                self._cancel(call_id)
        self.surface.hide_cursor(run)
        if stopped and local and self.on_brain:
            self.on_brain({"type": "run.stopped", "id": run})

    def _hide_remote(self, run: str) -> None:
        if idle := self._remote_idle.pop(run, None):
            idle.cancel()
        if self.remote_runs.pop(run, None) is not None:
            self.surface.hide_remote(run)

    def _settled(self, call: Call) -> None:
        """A remote run's call is done: its indicator stays while the run keeps calling."""
        run = call.run_key
        if call.origin and run in self.remote_runs and not any(c.run_key == run for c, _ in self.calls.values()):
            self.surface.update_remote(run, REMOTE_WAITING)
            self._schedule_remote_idle(run)

    def _schedule_remote_idle(self, run: str) -> None:
        if idle := self._remote_idle.pop(run, None):
            idle.cancel()
        self._remote_idle[run] = asyncio.get_running_loop().call_later(REMOTE_IDLE_S, self._show_remote_idle, run)

    def _show_remote_idle(self, run: str) -> None:
        self._remote_idle.pop(run, None)
        if run in self.remote_runs:
            self.surface.update_remote(run, REMOTE_IDLE)

    def _remote_status(self, message: dict[str, Any]) -> None:
        run = message.get("id")
        if not isinstance(run, str) or run not in self.remote_runs:
            return
        active = [call for call, _ in self.calls.values() if call.run_key == run]
        if any(call.id in self.approvals for call in active):
            return
        state = message.get("state")
        if state not in ("acting", "thinking"):
            return
        stuck, step = message.get("stuck"), message.get("step")
        if isinstance(stuck, str) and (detail := plain_prompt(stuck)):
            detail += ". Waiting for an update; you can stop this run."
            if idle := self._remote_idle.pop(run, None):
                idle.cancel()
            self.surface.update_remote(run, detail)
            return
        elif state == "thinking":
            detail = "Remy is planning the next step."
        elif state == "acting" and isinstance(step, str) and (step := plain_prompt(step)):
            detail = step
        else:
            return
        self.surface.update_remote(run, detail)
        if not active:
            self._schedule_remote_idle(run)

    async def _run_call(self, call: Call) -> None:
        started = time.monotonic()
        try:
            result = await self.toolbox.run(call, lambda question: self._ask(call, question))
        except asyncio.CancelledError:
            return
        except Exception as error:
            log.warning("tool dispatcher failed (%s)", type(error).__name__)
            result = failed("Windows couldn't verify the action. Inspect the target before trying again.",
                            "desktop_action_failed", "unknown")
        if call.stopped:
            return
        try:
            def current() -> bool:
                return not call.stopped and (result.image is None or self.toolbox.frame_current(call))

            sent = await self._send(result.message(call.id), guard=current)
            if not sent and not call.stopped and result.image is not None and not self.toolbox.frame_current(call):
                result = STALE_FRAME
                await self._send(result.message(call.id), guard=current)
            outcome = "ok" if result.ok else ("declined" if result.error == "declined" else "refused/failed")
            log.info("call %s %s in %d ms", call.tool, outcome, (time.monotonic() - started) * 1000)
        finally:
            if not call.stopped and self.calls.pop(call.id, None) is not None:
                self._settled(call)

    async def _ask(self, call: Call, question: str) -> bool | None:
        loop = asyncio.get_running_loop()
        answered: asyncio.Future[bool] = loop.create_future()
        if call.origin:
            self.approvals[call.id] = answered
            self.surface.update_remote(call.run_key, "Waiting for approval on the requesting device.")
            try:
                await self._send({"type": "asking", "id": call.id, "prompt": str(question), **asking_fields(question)})
                log.info("call %s asking the requesting device", call.tool)
                yes = await asyncio.wait_for(answered, PROMPT_TIMEOUT_S)
                if yes and not call.stopped:
                    self.surface.update_remote(call.run_key, "Working on the approved step on this PC.")
                return yes
            except asyncio.TimeoutError:
                return None
            finally:
                self.approvals.pop(call.id, None)

        def answer(yes: bool) -> None:
            loop.call_soon_threadsafe(lambda: answered.done() or answered.set_result(yes))

        await self._send({"type": "asking", "id": call.id, **asking_fields(question)})
        log.info("call %s asking", call.tool)
        self.asking_calls.add(call.id)
        self.surface.ask(call.id, question, call.label or "Remy", call.slot or 0, answer)
        if self.on_brain:
            self.on_brain({"type": "asking", "id": call.id, "run": call.run})
        try:
            return await asyncio.wait_for(answered, PROMPT_TIMEOUT_S)
        except asyncio.TimeoutError:
            return None
        finally:
            self.asking_calls.discard(call.id)
            self.surface.close_prompt(call.id)

    def forget_voice_context(self) -> None:
        self._revision = None
        self._last_voice_goal = None

    def hold_voice(self, request_id: str, held: bool) -> None:
        if ready := self._voice_runs.get(request_id):
            if held:
                ready.clear()
            else:
                ready.set()

    def request(self, request_id: str, text: str, *, revision: bool = False) -> bool:
        """A request the person spoke on this PC (asyncio thread). Its words
        never relax consent. False when there's no brain to send it to."""
        if self.ws is None or self.state != "connected":
            return False
        if request_id in self._stopped_runs or request_id in self._voice_runs:
            return False
        message = {"type": "request", "id": request_id, "text": text, "via": "voice"}
        if self._revision:
            connection, previous, at = self._revision
            if self.ws is connection and time.monotonic() - at < REVISION_S and (revision or is_correction(text)):
                message["revises"] = previous
        self.forget_voice_context()
        ws = self.ws
        sole = not self._voice_runs
        ready = self._voice_runs[request_id] = asyncio.Event()
        ready.set()
        sending = self._send(message, guard=lambda: request_id in self._voice_runs)

        async def submit() -> None:
            if (await sending and self.ws is ws and sole and self._voice_runs.keys() == {request_id}
                    and re.fullmatch(r"(?!rr_)[a-zA-Z0-9_-]{1,128}", request_id)
                    and not is_stop(text) and not is_rejection(text)):
                self._last_voice_goal = request_id

        asyncio.create_task(submit())
        return True

    # ------------------------------------------------------------ from the tray (any thread)

    def stop_runs(self, run: str | None = None) -> None:
        """Stop a run, or every run on this PC: tell the brain and stop our calls."""
        if self.loop is None:
            return
        ws = self.ws

        def stop() -> None:
            if self.ws is not ws:
                return
            message: dict[str, Any] = {"type": "stop"}
            if run:
                message["run"] = run
                if self._last_voice_goal == run and self._voice_runs.keys() == {run}:
                    self._revision = (ws, run, time.monotonic())
                self._end_run(run, stopped=True)
            else:
                self.forget_voice_context()
                active = self._voice_runs.keys() | self.remote_runs.keys() | {call.run for call, _ in self.calls.values() if call.run}
                for active_run in active:
                    self._end_run(active_run, stopped=True)
                for call_id in list(self.calls):
                    self._cancel(call_id)
                self.surface.hide_all()
                if self.on_brain:
                    self.on_brain({"type": "local.stop"})
            asyncio.ensure_future(self._send(message))
            log.info("stop sent")

        try:
            current = asyncio.get_running_loop()
        except RuntimeError:
            current = None
        if current is self.loop:
            stop()
        else:
            self.loop.call_soon_threadsafe(stop)

    def reconnect_now(self) -> None:
        """Connect again at once (the tray's Reconnect, after another copy of this install took over)."""
        if self.loop is None:
            return

        def wake() -> None:
            if self.state not in ("replaced", "offline", "error", "network_unavailable"):
                return
            if asyncio.get_running_loop().time() < self._reconnect_after:
                return
            self._replaced = 0
            if self._wake is not None:
                self._wake.set()

        self.loop.call_soon_threadsafe(wake)

    def restart_connection(self, *, resume_link: bool = False) -> None:
        """On the brain loop: invalidate the current connection, including an unfinished handshake."""
        self.ws = None
        self._set_state("connecting")
        self._drop_all()
        self._link_block = ""
        self._link_retry_at = 0.0
        self._resume_link = resume_link
        self._active_link = None
        self._unverified_links.clear()
        self._proof_retried = False
        self._replaced = 0
        self._reconnect_after = 0.0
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
