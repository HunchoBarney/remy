"""GPT-Live through jarvis-keys, the Mac's way (nodes/mac LiveSession*.swift,
LiveEvents.swift): the broker's POST /v1/live/sessions turns a WebRTC offer
into a session and its SDP answer, server events arrive on the "oai-events"
data channel, and Remy adds text with session.commentary/thinking.append.
Live never acts: the only way to an action is a client delegation, which
Voice turns into a request to the brain with the person's own words.
"""

from __future__ import annotations

import asyncio
import json
import logging
import ssl
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Protocol

log = logging.getLogger("remy.voice.live")

# ---- server events ----


@dataclass(frozen=True)
class Started:
    session_id: str


@dataclass(frozen=True)
class InputTranscript:
    """What the person said: a fragment, not a whole turn."""
    text: str


@dataclass(frozen=True)
class OutputTranscript:
    """What Live said."""
    text: str


@dataclass(frozen=True)
class Delegation:
    """session.delegation.created for the client. It carries no task text."""
    id: str


@dataclass(frozen=True)
class Paused:
    pass


@dataclass(frozen=True)
class Resumed:
    pass


@dataclass(frozen=True)
class Usage:
    seconds: float
    active_seconds: int | None = None
    paused_seconds: int | None = None


@dataclass(frozen=True)
class LiveError:
    type: str
    code: str | None
    client_event_id: str | None


@dataclass(frozen=True)
class Closed:
    reason: str
    usage: Usage | None


LiveEvent = Started | InputTranscript | OutputTranscript | Delegation | Paused | Resumed | Usage | LiveError | Closed


def _usage(value: Any) -> Usage:
    return Usage(float(value["seconds"]), value.get("active_seconds"), value.get("paused_seconds"))


def decode(raw: str | bytes) -> LiveEvent | None:
    """One server event; events Remy doesn't use, and delegations for any target but the client, are None."""
    wire = json.loads(raw)
    kind = wire.get("type")
    if kind == "session.started":
        return Started(str(wire["session"]["id"]))
    if kind == "session.resumed":
        return Resumed()
    if kind == "session.paused":
        return Paused()
    if kind == "session.usage.updated":
        return _usage(wire["usage"])
    if kind == "session.input_transcript.delta":
        return InputTranscript(str(wire["delta"]))
    if kind == "session.output_transcript.delta":
        return OutputTranscript(str(wire["delta"]))
    if kind == "session.delegation.created":
        delegation = wire["delegation"]
        return Delegation(str(delegation["id"])) if delegation.get("target", "client") == "client" else None
    if kind == "error":
        error = wire.get("error") or {}
        return LiveError(str(error.get("type", "error")), error.get("code"), error.get("client_event_id"))
    if kind == "session.closed":
        return Closed(str(wire.get("reason", "")), _usage(wire["usage"]) if wire.get("usage") else None)
    return None


# ---- client events ----

THINKING = "session.thinking.append"
COMMENTARY = "session.commentary.append"


def append(kind: str, content: str, delegation_id: str | None, *, event_id: str | None = None) -> str:
    """delegation_id is present even when null, as the API requires."""
    return json.dumps({"type": kind, "event_id": event_id or ("remy_" + uuid.uuid4().hex), "content": content,
                       "delegation_id": delegation_id}, sort_keys=True)


def close_event() -> str:
    return json.dumps({"type": "session.close", "event_id": "remy_close_" + uuid.uuid4().hex})


@dataclass
class LiveConfig:
    """What the broker accepts. It fixes the model, client delegation, no
    tools and no storage, and refuses any other field."""

    instructions: str
    voice: str = "marin"
    idle_timeout_s: int = 8

    def broker_body(self, sdp: str) -> dict[str, Any]:
        return {"sdp": sdp, "instructions": self.instructions, "voice": self.voice,
                "idle_timeout_s": self.idle_timeout_s}


# ---- the broker ----


class LiveBrokerError(Exception):
    def __init__(self, status: int, code: str | None, message: str):
        super().__init__(message)
        self.status, self.code = status, code


class LiveOfferError(ConnectionError):
    pass


def read_answer(status: int, body: bytes) -> tuple[str, str]:
    """(session id, SDP answer) from the 201, or the broker's or OpenAI's error."""
    try:
        data = json.loads(body or b"{}")
    except json.JSONDecodeError:
        data = {}
    if not 200 <= status < 300:
        error = data.get("error") if isinstance(data.get("error"), dict) else {}
        raise LiveBrokerError(status, error.get("code"), error.get("message") or f"The voice service answered {status}.")
    transport = data.get("transport") or {}
    if transport.get("type") != "webrtc" or not transport.get("sdp"):
        raise LiveBrokerError(status, None, "The voice service sent no WebRTC answer.")
    return str(data["session"]["id"]), str(transport["sdp"])


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """A 3xx is an error, so the token in Authorization never goes to another URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Broker:
    """POST /v1/live/sessions on jarvis-keys, authorised by this PC's install
    token, so the PC never holds an OpenAI key. The token goes in the header
    only, and only to keys_url: redirects aren't followed."""

    def __init__(self, keys_url: str, token: Callable[[], str], context: ssl.SSLContext | None = None):
        from ..token import USER_AGENT

        self.url = keys_url.rstrip("/")
        self.token = token
        self.user_agent = USER_AGENT
        self._opener = urllib.request.build_opener(_NoRedirects(), urllib.request.HTTPSHandler(context=context))

    def _post(self, body: bytes) -> tuple[int, bytes]:
        request = urllib.request.Request(f"{self.url}/v1/live/sessions", data=body, method="POST", headers={
            "Authorization": f"Bearer {self.token()}", "Content-Type": "application/json",
            "User-Agent": self.user_agent})
        try:
            with self._opener.open(request, timeout=15) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    async def create(self, offer: str, config: LiveConfig) -> tuple[str, str]:
        body = json.dumps(config.broker_body(offer), sort_keys=True).encode()
        status, data = await asyncio.to_thread(self._post, body)
        return read_answer(status, data)

    def _head(self) -> None:
        request = urllib.request.Request(self.url, method="HEAD", headers={"User-Agent": self.user_agent})
        try:
            self._opener.open(request, timeout=5).close()
        except Exception:
            pass

    async def warm(self) -> None:
        """Opens the TLS connection path ahead; creates nothing, so bills nothing."""
        await asyncio.to_thread(self._head)


# ---- the session ----


class Transport(Protocol):
    """The wire under a session: WebRTC in the app, a fake in tests."""

    async def offer(self) -> str: ...
    async def accept(self, answer: str) -> None: ...
    def send(self, message: str) -> None: ...
    async def incoming(self) -> str | None:
        """The next data-channel message, or None once the connection ended."""
    def close(self) -> asyncio.Task | None: ...


@dataclass
class Ending:
    reason: str
    usage: Usage | None


class LiveSession:
    """One session over a transport: create it through the broker, wait for
    session.started, follow Standby, close it gracefully so the final usage
    is confirmed. Events reach on_event in arrival order on the loop."""

    def __init__(self, transport: Transport, broker: Any, config: LiveConfig):
        self.transport = transport
        self.broker = broker
        self.config = config
        self.phase = "idle"
        self.session_id: str | None = None
        self.on_event: Callable[[LiveEvent], None] | None = None
        self.steps: list[tuple[str, float]] = []
        self._offering: asyncio.Task | None = None
        self._started: asyncio.Future | None = None
        self._ended: asyncio.Future | None = None
        self._pump: asyncio.Task | None = None
        self._transport_close: asyncio.Task | None = None
        self.ending: Ending | None = None

    def prepare(self) -> None:
        """The free half of a start: builds the connection and its offer."""
        if self.phase == "idle" and self._offering is None:
            self._offering = asyncio.ensure_future(self.transport.offer())

    async def start(self, timeout: float = 10) -> None:
        if self.phase != "idle":
            return
        self.phase = "connecting"
        loop = asyncio.get_running_loop()
        self._started, self._ended = loop.create_future(), loop.create_future()
        mark = time.monotonic()

        def step(name: str) -> None:
            nonlocal mark
            now = time.monotonic()
            self.steps.append((name, round(now - mark, 3)))
            mark = now

        try:
            offering, self._offering = self._offering or asyncio.ensure_future(self.transport.offer()), None
            try:
                offer = await asyncio.wait_for(offering, min(timeout, 2))
            except (TimeoutError, ConnectionError, OSError) as error:
                raise LiveOfferError("Could not prepare the local voice connection.") from error
            self._still_connecting()
            step("offer")
            self.session_id, answer = await self.broker.create(offer, self.config)
            self._still_connecting()
            step("create")
            await self.transport.accept(answer)
            self._still_connecting()
            step("answer")
        except BaseException:
            self._end(Ending("connection_lost", None))
            raise
        self._pump = asyncio.ensure_future(self._receive())
        try:
            await asyncio.wait_for(asyncio.shield(self._started), timeout)
        except asyncio.TimeoutError:
            self._end(Ending("connection_lost", None))
            raise TimeoutError("The voice session didn't start in time.") from None
        step("started")

    def _still_connecting(self) -> None:
        if self.phase != "connecting":
            raise ConnectionError("The voice session ended before it started.")

    def send(self, message: str) -> bool:
        """Dropped once the session isn't running."""
        if self.phase not in ("standby", "active"):
            return False
        try:
            self.transport.send(message)
        except Exception as error:
            log.info("live_append_failed %s", type(error).__name__)
            return False
        return True

    async def close(self, timeout: float = 1) -> Ending:
        if self.phase in ("standby", "active"):
            try:
                self.transport.send(close_event())
            except Exception:
                self._end(Ending("close_requested", None))
            else:
                self.phase = "closing"
        if self.phase == "closing":
            try:
                await asyncio.wait_for(asyncio.shield(self._ended), timeout)
            except TimeoutError:
                pass
            finally:
                self._end(Ending("close_requested", None))
        if not self.ending:
            if self._offering:
                self._offering.cancel()
            self._end(Ending("close_requested", None))
        if self._transport_close is not None:
            await asyncio.wait_for(asyncio.shield(self._transport_close), timeout)
        return self.ending

    async def _receive(self) -> None:
        while True:
            try:
                raw = await self.transport.incoming()
            except Exception as error:
                log.info("live_transport_failed %s", type(error).__name__)
                raw = None
            if raw is None:
                log.info("live_transport_closed")
                self._end(Ending("connection_lost", None))
                return
            try:
                event = decode(raw)
            except (ValueError, KeyError, TypeError):
                log.info("live_event_undecodable")
                continue
            if event is None or self.ending:
                continue
            if isinstance(event, Started):
                self.session_id = event.session_id
                if self.phase == "connecting":
                    self.phase = "standby"
                if not self._started.done():
                    self._started.set_result(None)
            elif isinstance(event, (Resumed, InputTranscript, OutputTranscript)):
                if self.phase == "standby":
                    self.phase = "active"
            elif isinstance(event, Paused):
                if self.phase == "active":
                    self.phase = "standby"
            elif isinstance(event, Closed):
                self._end(Ending(event.reason, event.usage))
                return
            if self.on_event:
                self.on_event(event)

    def _end(self, ending: Ending) -> None:
        if self.ending:
            return
        running = self.phase not in ("idle", "connecting")
        self.ending = ending
        self.phase = "ended"
        if self._started and not self._started.done():
            self._started.set_exception(ConnectionError("The voice session ended before it started."))
            self._started.exception()
        self._transport_close = self.transport.close()
        if self._pump and self._pump is not asyncio.current_task():
            self._pump.cancel()
        if self._ended and not self._ended.done():
            self._ended.set_result(ending)
        if running and self.on_event:
            self.on_event(Closed(ending.reason, ending.usage))
