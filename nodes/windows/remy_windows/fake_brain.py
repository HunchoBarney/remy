"""A local fake of the brain's node endpoint, speaking the JARA-165 contract:
auth by install token (403 invite_required when unknown), hello, ready and
the pushes to ignore, call/result, asking, cancel, ended, close 4000 when the
same install reconnects and 4003 on revoke. Tests drive it directly; the
demo (python -m remy_windows fake-demo) runs a short, harmless scripted session.

It listens on 127.0.0.1 only and exists for development and tests: the node
itself never listens on anything."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import itertools
import json
from typing import Any, Callable

from websockets.asyncio.server import ServerConnection, serve
from websockets.http11 import Request, Response
from websockets.datastructures import Headers

PUSHES = [
    {"type": "features", "features": {}},
    {"type": "quick", "items": []},
    {"type": "place", "place": {"city": "Test", "country": "US", "lat": 0, "lon": 0, "source": "ip"}},
    {"type": "weather", "place": {"city": "Test", "source": "ip"}},
]


def hello_problems(hello: dict[str, Any]) -> list[str]:
    """What's wrong with a hello, by the contract's limits."""
    problems = []
    if hello.get("type") != "hello":
        problems.append("type is not hello")
    device = hello.get("device") or {}
    if device.get("kind") != "windows":
        problems.append("device.kind is not windows")
    if not isinstance(device.get("name"), str) or not 0 < len(device["name"]) <= 40:
        problems.append("device.name must be 1-40 characters")
    tools = hello.get("tools")
    if not isinstance(tools, list) or not 0 < len(tools) <= 16:
        problems.append("tools must be 1-16 entries")
        tools = []
    for tool in tools:
        if not isinstance(tool.get("name"), str) or not tool["name"]:
            problems.append("a tool has no name")
        if not isinstance(tool.get("description"), str) or len(tool["description"]) > 200:
            problems.append(f"{tool.get('name')}: description over 200 characters")
        schema = tool.get("input_schema")
        if not isinstance(schema, dict) or schema.get("type") != "object":
            problems.append(f"{tool.get('name')}: input_schema is not an object schema")
        elif len(json.dumps(schema)) > 2000:
            problems.append(f"{tool.get('name')}: input_schema is too big")
    if not isinstance(hello.get("time_zone"), str) or "/" not in hello["time_zone"] and hello["time_zone"] != "UTC":
        problems.append("time_zone is not an IANA name")
    if hello.get("runs") is not True:
        problems.append("runs is not true")
    return problems


class FakeBrain:
    def __init__(self, tokens: set[str] | None = None):
        self.tokens = set(tokens or ())
        self.hellos: list[dict[str, Any]] = []
        self.received: list[dict[str, Any]] = []
        self.sockets: dict[str, ServerConnection] = {}
        self.connects = 0
        self.refused = 0
        self.send_ready = True  # False: hello is recorded but never answered with ready
        self._changed = asyncio.Condition()
        self._ids = itertools.count(1)
        self._server = None
        self.url = ""

    async def start(self) -> str:
        self._server = await serve(self._handler, "127.0.0.1", 0, process_request=self._admit)
        port = self._server.sockets[0].getsockname()[1]
        self.url = f"ws://127.0.0.1:{port}/v1/node"
        return self.url

    async def stop(self) -> None:
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    @staticmethod
    def _key(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    def _token(self, request: Request) -> str:
        auth = request.headers.get("Authorization", "")
        return auth[7:] if auth.startswith("Bearer ") else ""

    async def _admit(self, connection: ServerConnection, request: Request) -> Response | None:
        if request.path != "/v1/node":
            return connection.respond(404, "not found\n")
        if self._token(request) not in self.tokens:
            self.refused += 1
            await self._notify()
            return Response(403, "Forbidden", Headers({"Content-Type": "application/json"}),
                            json.dumps({"error": "invite_required"}).encode())
        return None

    async def _handler(self, ws: ServerConnection) -> None:
        key = self._key(self._token(ws.request))
        if old := self.sockets.get(key):
            await old.close(4000, "replaced")
        self.sockets[key] = ws
        self.connects += 1
        try:
            hello = json.loads(await ws.recv())
            self.hellos.append(hello)
            if self.send_ready:
                await ws.send(json.dumps({"type": "ready"}))
            for push in PUSHES:
                await ws.send(json.dumps(push))
            await self._notify()
            async for raw in ws:
                self.received.append(json.loads(raw))
                await self._notify()
        except Exception:
            pass
        finally:
            if self.sockets.get(key) is ws:
                del self.sockets[key]
            await self._notify()

    async def _notify(self) -> None:
        async with self._changed:
            self._changed.notify_all()

    async def until(self, check: Callable[[], Any], timeout: float = 10) -> Any:
        """Wait until check() is truthy: woken by each message, and polled for state outside the brain."""
        async def wait() -> Any:
            async with self._changed:
                while not (value := check()):
                    with contextlib.suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(self._changed.wait(), 0.05)
                return value
        return await asyncio.wait_for(wait(), timeout)

    @property
    def ws(self) -> ServerConnection | None:
        return next(iter(self.sockets.values()), None)

    async def wait_connected(self, connects: int = 1, timeout: float = 10) -> None:
        """Until that many connections have said hello (recorded before ready is sent) and one is open."""
        await self.until(lambda: len(self.hellos) >= connects and self.ws is not None, timeout)

    async def send(self, message: dict[str, Any]) -> None:
        await self.ws.send(json.dumps(message))

    async def call(self, tool: str, args: dict[str, Any] | None = None, run: str | None = None,
                   label: str | None = None, slot: int | None = None, origin: str | None = None) -> str:
        """origin is the call's `from`: the device whose request this is."""
        call_id = f"c{next(self._ids)}"
        message: dict[str, Any] = {"type": "call", "id": call_id, "tool": tool, "args": args or {}}
        for key, value in (("run", run), ("label", label), ("slot", slot), ("from", origin)):
            if value is not None:
                message[key] = value
        await self.send(message)
        return call_id

    def messages(self, kind: str, call_id: str | None = None) -> list[dict[str, Any]]:
        return [m for m in self.received if m.get("type") == kind and (call_id is None or m.get("id") == call_id)]

    async def result(self, call_id: str, timeout: float = 30) -> dict[str, Any]:
        return (await self.until(lambda: self.messages("result", call_id), timeout))[0]

    async def asking(self, call_id: str, timeout: float = 10) -> dict[str, Any]:
        return (await self.until(lambda: self.messages("asking", call_id), timeout))[0]

    async def run_call(self, tool: str, args: dict[str, Any] | None = None, **meta) -> dict[str, Any]:
        return await self.result(await self.call(tool, args, **meta))

    async def close(self, code: int, reason: str = "") -> None:
        await self.ws.close(code, reason)


async def run_demo(brain: FakeBrain, wait_for_answer: bool = False) -> list[str]:
    """A short session on the real desktop: Notepad in a new tab, a typed line,
    a second run in parallel, and a consent question the brain then cancels
    (or that the person answers, with wait_for_answer). Returns a log."""
    from . import desktop

    out: list[str] = []
    await brain.wait_connected()
    note = {"run": "r1", "label": "Notepad", "slot": 0}
    other = {"run": "r2", "label": "Volume", "slot": 2}

    def outcome(name: str, result: dict[str, Any]) -> None:
        out.append(f"{name}: {'ok' if result['ok'] else result.get('error')} {result.get('text') or ''}".strip())

    outcome("open_app Notepad", await brain.run_call("open_app", {"name": "Notepad"}, **note))
    await asyncio.sleep(1.5)
    front = desktop.foreground()
    if not front or front.process.lower() != "notepad.exe":
        out.append("Notepad isn't in front; stopping before any input.")
        return out
    outcome("keypress ctrl+n", await brain.run_call("computer", {"action": {"type": "keypress", "keys": ["ctrl", "n"]}}, **note))
    await asyncio.sleep(0.8)
    front = desktop.foreground()
    if not front or not front.title.startswith("Untitled"):
        out.append(f"The new tab isn't in front ({front.title if front else None}); stopping.")
        return out
    outcome("keypress win+up", await brain.run_call("computer", {"action": {"type": "keypress", "keys": ["win", "up"]}}, **note))
    await asyncio.sleep(0.8)
    shot = await brain.run_call("computer", {"action": {"type": "screenshot"}}, **note)
    outcome("screenshot", {**shot, "text": f"{len(shot.get('image', '')) * 3 // 4 // 1024} KB PNG"})
    left, top, right, bottom = _rect_of_foreground()
    cx, cy = (left + right) / 2, (top + bottom) / 2
    width, height = desktop.primary_logical()
    corner = (width * 0.72, height * 0.3)
    volume = asyncio.create_task(_volume_run(brain, other, corner, outcome))
    outcome("click", await brain.run_call("computer", {"action": {"type": "click", "x": cx, "y": cy}}, **note))
    outcome("type", await brain.run_call("computer", {"action": {"type": "type", "text": "Hello from Remy on Windows."}}, **note))
    await volume
    outcome("move", await brain.run_call("computer", {"action": {"type": "move", "x": cx + 120, "y": cy + 40}}, **note))
    ask = await brain.call("computer", {"action": {"type": "keypress", "keys": ["ctrl", "enter"]}}, **note)
    question = await brain.asking(ask)
    out.append(f"asking: {question}")
    if wait_for_answer:
        outcome("ctrl+enter after the question", await brain.result(ask, timeout=300))
    else:
        await asyncio.sleep(5)
        await brain.send({"type": "cancel", "id": ask})
        out.append("cancel sent; the prompt should close")
        await asyncio.sleep(1)
    front = desktop.foreground()
    if front and front.process.lower() == "notepad.exe" and front.title.lstrip("*").startswith(("Untitled", "Hello from Remy")):
        for keys in (["ctrl", "a"], ["delete"], ["win", "down"], ["ctrl", "w"]):
            outcome("tidy " + "+".join(keys), await brain.run_call(
                "computer", {"action": {"type": "keypress", "keys": keys}}, **note))
            await asyncio.sleep(0.3)
    await brain.send({"type": "ended", "id": "r1"})
    await brain.send({"type": "ended", "id": "r2"})
    return out


async def _volume_run(brain: FakeBrain, meta: dict[str, Any], corner: tuple[float, float], outcome) -> None:
    x, y = corner
    for dx, dy in ((0, 0), (-60, 90), (40, 160)):
        outcome("run 2 move", await brain.run_call("computer", {"action": {"type": "move", "x": x + dx, "y": y + dy}}, **meta))
        await asyncio.sleep(0.4)
    outcome("run 2 volume_up", await brain.run_call("media", {"key": "volume_up"}, **meta))
    outcome("run 2 volume_down", await brain.run_call("media", {"key": "volume_down"}, **meta))


def _rect_of_foreground() -> tuple[float, float, float, float]:
    import ctypes
    from ctypes import wintypes

    from . import desktop

    rect = wintypes.RECT()
    ctypes.windll.user32.GetWindowRect(ctypes.windll.user32.GetForegroundWindow(), ctypes.byref(rect))
    scale = desktop.primary_scale()
    return rect.left / scale, rect.top / scale, rect.right / scale, rect.bottom / scale
