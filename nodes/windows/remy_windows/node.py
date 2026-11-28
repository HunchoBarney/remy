"""The brain link: one outbound WebSocket to the brain's GET /v1/node, the
hello, each call run as its own task, asking/cancel for consent, and
reconnects with backoff. Calls are never replayed, so a dropped socket
ends every call in flight."""

from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from typing import Any, Callable
from urllib.parse import urlsplit

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from .surface import Surface
from .token import USER_AGENT
from .tools import TOOLS, Call, Result, ToolBox, failed

log = logging.getLogger("remy.node")

PROMPT_TIMEOUT_S = 290
CLOSE_REPLACED, CLOSE_REVOKED = 4000, 4003
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


def check_brain_url(url: str) -> str:
    """wss:// for the brain; plain ws:// only to this PC's loopback (the fake brain)."""
    parts = urlsplit(url)
    if parts.scheme == "wss" or (parts.scheme == "ws" and parts.hostname in LOOPBACK):
        return url
    raise ValueError("The brain URL must be wss:// (ws:// only for 127.0.0.1).")


def is_loopback(url: str) -> bool:
    return urlsplit(url).hostname in LOOPBACK


class Node:
    def __init__(self, url: str, token: Callable[[], str], toolbox: ToolBox, surface: Surface,
                 name: str, time_zone: str, ssl_context: Any = None):
        self.url = check_brain_url(url)
        self.token = token
        self.toolbox = toolbox
        self.surface = surface
        self.name = name
        self.time_zone = time_zone
        self.ssl_context = ssl_context
        self.ws = None
        self.state = "connecting"
        self.calls: dict[str, tuple[Call, asyncio.Task]] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self._send_lock = asyncio.Lock()
        self._stopping = False

    def hello(self) -> dict[str, Any]:
        return {"type": "hello", "device": {"kind": "windows", "name": self.name}, "tools": TOOLS,
                "time_zone": self.time_zone, "runs": True}

    def _set_state(self, state: str, detail: str = "") -> None:
        if state != self.state:
            log.info("state %s", state)
        self.state = state
        self.surface.set_state(state, detail)

    # ------------------------------------------------------------ connection

    async def run_forever(self) -> None:
        self.loop = asyncio.get_running_loop()
        delay = 1.0
        while not self._stopping:
            wait, delay = await self._connect_once(delay)
            if self._stopping:
                break
            await asyncio.sleep(wait * random.uniform(0.8, 1.2))

    async def _connect_once(self, delay: float) -> tuple[float, float]:
        """One connection; returns (seconds to wait before the next, the next backoff)."""
        self._set_state("connecting")
        kwargs: dict[str, Any] = {"additional_headers": {"Authorization": f"Bearer {self.token()}"},
                                  "open_timeout": 15, "ping_interval": 20, "max_size": 8 * 2**20,
                                  "user_agent_header": USER_AGENT}
        if urlsplit(self.url).scheme == "wss":
            kwargs["ssl"] = self.ssl_context
        try:
            async with connect(self.url, **kwargs) as ws:
                self.ws = ws
                await self._send(self.hello())
                ready = False
                async for raw in ws:
                    message = json.loads(raw)
                    if message.get("type") == "ready" and not ready:
                        ready = True
                        delay = 1.0
                        self._set_state("connected")
                    self._handle(message)
        except InvalidStatus as error:
            status = error.response.status_code
            body = error.response.body.decode("utf-8", "replace") if error.response.body else ""
            log.warning("brain refused the connection: %s", status)
            if status == 403 and "invite_required" in body:
                self._set_state("invite_required")
                return 60, delay
            self._set_state("error", f"HTTP {status}")
            return delay, min(delay * 2, 60)
        except ConnectionClosed as error:
            code = error.rcvd.code if error.rcvd else None
            log.info("brain closed the connection: %s", code)
            if code == CLOSE_REVOKED:
                self._set_state("revoked")
                return 600, delay
            self._set_state("offline")
            return (max(delay, 2.0) if code == CLOSE_REPLACED else delay), min(delay * 2, 30)
        except (OSError, asyncio.TimeoutError, json.JSONDecodeError) as error:
            log.info("connection failed: %s", type(error).__name__)
            self._set_state("offline")
            return delay, min(delay * 2, 30)
        finally:
            self.ws = None
            self._drop_all()
        self._set_state("offline")
        return delay, min(delay * 2, 30)

    async def _send(self, message: dict[str, Any]) -> None:
        ws = self.ws
        if ws is None:
            return
        async with self._send_lock:
            try:
                await ws.send(json.dumps(message))
            except ConnectionClosed:
                pass

    def _drop_all(self) -> None:
        for call_id in list(self.calls):
            self._cancel(call_id)
        self.surface.hide_all()

    # ------------------------------------------------------------ messages

    def _handle(self, message: dict[str, Any]) -> None:
        kind = message.get("type")
        if kind == "call":
            call = Call(id=str(message.get("id")), tool=str(message.get("tool")), args=message.get("args") or {},
                        run=message.get("run"), label=message.get("label"), slot=message.get("slot"))
            if not isinstance(call.args, dict):
                call.args = {}
            task = asyncio.create_task(self._run_call(call))
            self.calls[call.id] = (call, task)
        elif kind == "cancel":
            self._cancel(str(message.get("id")))
        elif kind == "ended":
            self._end_run(str(message.get("id")))
        # ready, status, activity, features, quick, place, weather and anything newer need nothing here.

    def _cancel(self, call_id: str) -> None:
        entry = self.calls.pop(call_id, None)
        self.surface.close_prompt(call_id)
        if entry:
            log.info("call %s cancelled", entry[0].tool)
            entry[1].cancel()

    def _end_run(self, run: str) -> None:
        for call_id, (call, _) in list(self.calls.items()):
            if call.run == run:
                self._cancel(call_id)
        self.surface.hide_cursor(run)

    async def _run_call(self, call: Call) -> None:
        started = time.monotonic()
        try:
            result = await self.toolbox.run(call, lambda prompt: self._ask(call, prompt))
        except asyncio.CancelledError:
            return
        except Exception as error:
            log.exception("call %s failed", call.tool)
            result = failed(f"The PC couldn't do that: {type(error).__name__}.")
        if self.calls.pop(call.id, None) is None:
            return
        outcome = "ok" if result.ok else ("declined" if result.error == "declined" else "refused/failed")
        log.info("call %s %s in %d ms", call.tool, outcome, (time.monotonic() - started) * 1000)
        await self._send(result.message(call.id))

    async def _ask(self, call: Call, prompt: str) -> bool:
        loop = asyncio.get_running_loop()
        answered: asyncio.Future[bool] = loop.create_future()

        def answer(yes: bool) -> None:
            loop.call_soon_threadsafe(lambda: answered.done() or answered.set_result(yes))

        await self._send({"type": "asking", "id": call.id, "prompt": prompt})
        log.info("call %s asking", call.tool)
        self.surface.ask(call.id, prompt, call.label or "Remy", call.slot or 0, answer)
        try:
            return await asyncio.wait_for(answered, PROMPT_TIMEOUT_S)
        except asyncio.TimeoutError:
            return False
        finally:
            self.surface.close_prompt(call.id)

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
            for call_id, (call, _) in list(self.calls.items()):
                if run is None or call.run == run:
                    self._cancel(call_id)
            self.surface.hide_all() if run is None else self.surface.hide_cursor(run)
            log.info("stop sent")

        self.loop.call_soon_threadsafe(stop)

    def shutdown(self) -> None:
        self._stopping = True
        if self.loop is None:
            return

        def close() -> None:
            self._drop_all()
            if self.ws is not None:
                asyncio.ensure_future(self.ws.close())

        self.loop.call_soon_threadsafe(close)


__all__ = ["Node", "Result", "check_brain_url", "is_loopback"]
