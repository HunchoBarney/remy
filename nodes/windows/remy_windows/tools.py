"""The six tools this node offers the brain, and how each call runs.

Every input action passes, in order: the guarded-window check (Remy's own
consent prompt, UAC, SmartScreen, credential dialogs, password managers),
then the policy (never list, consequential press, typed payloads, terminal
Enter), then the person's yes on this PC when the policy asks. The
guarded-window check runs again on the desktop thread right before the
input is sent, so a prompt that opened in between still can't be clicked.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from . import policy
from .policy import Allow, Ask, Deny
from .surface import Surface

COMPUTER_ACTIONS = ["screenshot", "click", "double_click", "type", "keypress", "scroll", "move", "drag", "wait"]

TOOLS: list[dict[str, Any]] = [
    {
        "name": "computer",
        "description": "Use this Windows PC's screen: screenshot (the primary display), click, double_click, type, "
                       "keypress, scroll, move or drag at screenshot pixels. Take a screenshot first.",
        "input_schema": {
            "type": "object",
            "properties": {"action": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": COMPUTER_ACTIONS},
                    "x": {"type": "number"}, "y": {"type": "number"},
                    "button": {"type": "string", "enum": ["left", "right", "middle"]},
                    "text": {"type": "string"},
                    "keys": {"type": "array", "items": {"type": "string"}},
                    "scroll_x": {"type": "number"}, "scroll_y": {"type": "number"},
                    "path": {"type": "array", "items": {"type": "object", "properties": {
                        "x": {"type": "number"}, "y": {"type": "number"}}}},
                },
                "required": ["type"],
            }},
            "required": ["action"],
        },
    },
    {
        "name": "open_app",
        "description": "Open an app on this PC by its Start menu name, like Chrome, Notepad or Spotify.",
        "input_schema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]},
    },
    {
        "name": "open_url",
        "description": "Open a web page in this PC's default browser.",
        "input_schema": {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]},
    },
    {
        "name": "media",
        "description": "Press a media key on this PC: play_pause, next, previous, volume_up, volume_down or mute.",
        "input_schema": {"type": "object", "properties": {"key": {"type": "string", "enum": [
            "play_pause", "next", "previous", "volume_up", "volume_down", "mute"]}}, "required": ["key"]},
    },
    {
        "name": "list_windows",
        "description": "List this PC's open windows, front to back, as lines of id<TAB>app<TAB>title.",
        "input_schema": {"type": "object", "properties": {}},
    },
    {
        "name": "focus_window",
        "description": "Bring a window on this PC to the front, by its id from list_windows or by part of its title.",
        "input_schema": {"type": "object", "properties": {"id": {"type": "integer"}, "title": {"type": "string"}}},
    },
]


@dataclass
class Call:
    id: str
    tool: str
    args: dict[str, Any] = field(default_factory=dict)
    run: str | None = None
    label: str | None = None
    slot: int | None = None

    @property
    def run_key(self) -> str:
        return self.run or "remy"


@dataclass
class Result:
    ok: bool
    text: str | None = None
    image: str | None = None
    error: str | None = None

    def message(self, call_id: str) -> dict[str, Any]:
        out: dict[str, Any] = {"type": "result", "id": call_id, "ok": self.ok}
        for key in ("text", "image", "error"):
            if (value := getattr(self, key)) is not None:
                out[key] = value
        return out


def failed(error: str) -> Result:
    return Result(ok=False, error=error)


DECLINED = Result(ok=False, error="declined")
Asker = Callable[[str], Awaitable[bool]]


class Refused(Exception):
    pass


class DesktopThread:
    """One thread for every desktop call: UI Automation is COM, and input must stay in order."""

    def __init__(self):
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="desktop")

    async def __call__(self, fn: Callable, *args):
        return await asyncio.wrap_future(self._pool.submit(fn, *args))


class ToolBox:
    GLIDE_S = 0.35

    def __init__(self, surface: Surface, desktop: Any = None, own_pid: int | None = None,
                 run_on: Callable[..., Awaitable[Any]] | None = None):
        if desktop is None:
            from . import desktop as desktop_module
            desktop = desktop_module
        self.desktop = desktop
        self.surface = surface
        self.own_pid = own_pid if own_pid is not None else desktop.OWN_PID
        self.on_desktop = run_on or DesktopThread()
        self._apps: tuple[float, list[tuple[str, str]]] | None = None

    async def run(self, call: Call, ask: Asker) -> Result:
        handler = {
            "computer": self.computer, "open_app": self.open_app, "open_url": self.open_url, "media": self.media,
            "list_windows": self.list_windows, "focus_window": self.focus_window,
        }.get(call.tool)
        if handler is None:
            return failed(f"This PC has no tool named {call.tool}.")
        try:
            return await handler(call, ask)
        except Refused as refusal:
            return failed(str(refusal))

    # ------------------------------------------------------------ guards

    def _point_guard(self, x: float, y: float) -> None:
        """Mouse input at (x, y): never on Remy's own windows or a guarded one."""
        window = self.desktop.window_at(x, y)
        for left, top, width, height in self.surface.prompt_rects():
            if left <= x < left + width and top <= y < top + height:
                raise Refused("Refused: that's Remy's own question. Only you can answer it.")
        if reason := policy.guarded_reason(window, self.own_pid):
            raise Refused(reason)

    def _focus_guard(self) -> None:
        """Keys go to the foreground window: never Remy's own or a guarded one."""
        if reason := policy.guarded_reason(self.desktop.foreground(), self.own_pid):
            raise Refused(reason)

    def _guarded(self, points: list[tuple[float, float]], keys: bool, act: Callable[[], None]) -> Callable[[], None]:
        def run() -> None:
            for x, y in points:
                self._point_guard(x, y)
            if keys:
                self._focus_guard()
            act()
        return run

    async def _decide(self, decision: policy.Decision, ask: Asker) -> Result | None:
        if isinstance(decision, Deny):
            return failed(decision.reason)
        if isinstance(decision, Ask) and not await ask(decision.question):
            return DECLINED
        return None

    def _point(self, action: dict[str, Any], key_x: str = "x", key_y: str = "y") -> tuple[float, float]:
        try:
            x, y = float(action[key_x]), float(action[key_y])
        except (KeyError, TypeError, ValueError):
            raise Refused("This action needs x and y in screenshot pixels.")
        width, height = self.desktop.primary_logical()
        if not (0 <= x < width and 0 <= y < height):
            raise Refused(f"({x:.0f}, {y:.0f}) is off the screen, which is {width}x{height}.")
        return x, y

    def _cursor(self, call: Call, x: float, y: float, action: str) -> None:
        self.surface.show_cursor(call.run_key, call.slot or 0, call.label or "Remy", x, y, action)

    # ------------------------------------------------------------ computer

    async def computer(self, call: Call, ask: Asker) -> Result:
        action = call.args.get("action")
        if not isinstance(action, dict):
            return failed("computer needs an action object.")
        kind = action.get("type")
        d = self.desktop
        if kind == "screenshot":
            png = await self.on_desktop(d.screenshot_png)
            return Result(ok=True, image=base64.b64encode(png).decode("ascii"))
        if kind == "wait":
            await asyncio.sleep(1)
            return Result(ok=True, text="Waited a second.")
        if kind in ("click", "double_click", "move", "scroll"):
            x, y = self._point(action)
            await self.on_desktop(self._point_guard, x, y)
            if kind in ("click", "double_click"):
                label = await self.on_desktop(d.element_label_at, x, y)
                if stop := await self._decide(policy.press_decision(label), ask):
                    return stop
            self._cursor(call, x, y, kind)
            await asyncio.sleep(self.GLIDE_S)
            if kind == "move":
                await self.on_desktop(self._guarded([(x, y)], False, lambda: d.move(x, y)))
                return Result(ok=True, text=f"Moved to ({x:.0f}, {y:.0f}).")
            if kind == "scroll":
                dx, dy = float(action.get("scroll_x") or 0), float(action.get("scroll_y") or 0)
                await self.on_desktop(self._guarded([(x, y)], False, lambda: d.scroll(x, y, dx, dy)))
                return Result(ok=True, text=f"Scrolled at ({x:.0f}, {y:.0f}).")
            button = action.get("button") if action.get("button") in ("left", "right", "middle") else "left"
            count = 2 if kind == "double_click" else 1
            await self.on_desktop(self._guarded([(x, y)], False, lambda: d.click(x, y, button, count)))
            return Result(ok=True, text=f"{'Double-clicked' if count == 2 else 'Clicked'} at ({x:.0f}, {y:.0f}).")
        if kind == "drag":
            raw = action.get("path") or []
            points = []
            for point in raw:
                if isinstance(point, dict):
                    points.append(self._point(point))
                elif isinstance(point, (list, tuple)) and len(point) == 2:
                    points.append(self._point({"x": point[0], "y": point[1]}))
            if len(points) < 2:
                return failed("A drag needs at least two points.")
            for x, y in (points[0], points[-1]):
                await self.on_desktop(self._point_guard, x, y)
            label = await self.on_desktop(d.element_label_at, *points[0])
            if stop := await self._decide(policy.press_decision(label), ask):
                return stop
            self._cursor(call, *points[0], "move")
            await asyncio.sleep(self.GLIDE_S)
            self._cursor(call, *points[-1], "drag")
            await self.on_desktop(self._guarded([points[0], points[-1]], False, lambda: d.drag(points)))
            return Result(ok=True, text="Dragged.")
        if kind in ("type", "keypress"):
            await self.on_desktop(self._focus_guard)
            window = await self.on_desktop(d.foreground)
            label, secure = await self.on_desktop(d.focused_element)
            if kind == "type":
                text = action.get("text")
                if not isinstance(text, str) or not text:
                    return failed("type needs text.")
                if stop := await self._decide(policy.type_decision(text, label, secure, window), ask):
                    return stop
                await self.on_desktop(self._guarded([], True, lambda: d.type_text(text)))
                return Result(ok=True, text=f"Typed {len(text)} characters.")
            keys = action.get("keys")
            if isinstance(keys, str):
                keys = keys.replace("+", " ").split()
            if not isinstance(keys, list) or not keys or not all(isinstance(k, str) for k in keys):
                return failed("keypress needs keys, like [\"ctrl\", \"l\"].")
            names = [policy.key_name(k) for k in keys]
            try:
                for name in names:
                    d.vk_for(name)
            except ValueError as error:
                return failed(str(error))
            if stop := await self._decide(policy.keypress_decision(names, label, window), ask):
                return stop
            await self.on_desktop(self._guarded([], True, lambda: d.press(names)))
            return Result(ok=True, text=f"Pressed {'+'.join(names)}.")
        return failed(f"Unknown computer action {kind!r}.")

    # ------------------------------------------------------------ apps, links, media, windows

    async def _start_apps(self) -> list[tuple[str, str]]:
        if self._apps is None or time.monotonic() - self._apps[0] > 300:
            self._apps = (time.monotonic(), await self.on_desktop(self.desktop.start_apps))
        return self._apps[1]

    @staticmethod
    def match_app(name: str, apps: list[tuple[str, str]]) -> tuple[str, str] | None:
        want = policy.normalize(name)
        if not want:
            return None
        scored = []
        for app_name, path in apps:
            have = policy.normalize(app_name)
            if not have or (have.startswith("uninstall") and not want.startswith("uninstall")):
                continue
            if have == want:
                rank = 0
            elif have.startswith(want + " ") or have.endswith(" " + want):
                rank = 1
            elif f" {want} " in f" {have} ":
                rank = 2
            elif want in have:
                rank = 3
            else:
                continue
            scored.append((rank, len(have), app_name, path))
        return min(scored)[2:] if scored else None

    async def open_app(self, call: Call, ask: Asker) -> Result:
        name = call.args.get("name")
        if not isinstance(name, str) or not name.strip():
            return failed("open_app needs a name.")
        if reason := policy.never_reason(name):
            return failed(reason)
        found = self.match_app(name, await self._start_apps())
        if found is None:
            return failed(f"No app named {name} is in this PC's Start menu.")
        app_name, path = found
        d = self.desktop
        before = {hwnd for hwnd, _ in await self.on_desktop(d.top_windows)}
        await self.on_desktop(d.launch, path)
        words = [w for w in policy.normalize(app_name).split() if len(w) > 2]
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            await asyncio.sleep(0.25)
            front = await self.on_desktop(d.foreground)
            windows = await self.on_desktop(d.top_windows)
            fresh = [info for hwnd, info in windows if hwnd not in before]
            seen = fresh or [info for info in [front] if info and any(
                w in policy.normalize(info.title + " " + info.process) for w in words)]
            if seen:
                return Result(ok=True, text=f"Opened {app_name}.")
        return Result(ok=True, text=f"Launched {app_name}, window not seen yet.")

    async def open_url(self, call: Call, ask: Asker) -> Result:
        url = call.args.get("url")
        if not isinstance(url, str) or not url.strip():
            return failed("open_url needs a url.")
        if stop := await self._decide(policy.url_decision(url), ask):
            return stop
        await self.on_desktop(self.desktop.open_url, url.strip())
        return Result(ok=True, text="Opened the page in the default browser.")

    async def media(self, call: Call, ask: Asker) -> Result:
        key = call.args.get("key")
        if key not in ("play_pause", "next", "previous", "volume_up", "volume_down", "mute"):
            return failed("media key must be play_pause, next, previous, volume_up, volume_down or mute.")
        await self.on_desktop(self.desktop.media, key)
        return Result(ok=True, text=f"Pressed {key}.")

    async def list_windows(self, call: Call, ask: Asker) -> Result:
        windows = await self.on_desktop(self.desktop.top_windows)
        lines = [f"{hwnd}\t{info.process.removesuffix('.exe')}\t{info.title}" for hwnd, info in windows]
        return Result(ok=True, text="\n".join(lines) or "No windows are open.")

    async def focus_window(self, call: Call, ask: Asker) -> Result:
        wanted_id, title = call.args.get("id"), call.args.get("title")
        windows = await self.on_desktop(self.desktop.top_windows)
        target = None
        if isinstance(wanted_id, (int, str)) and str(wanted_id).isdigit():
            target = next(((h, i) for h, i in windows if h == int(wanted_id)), None)
            if target is None and await self.on_desktop(self.desktop.is_window, int(wanted_id)):
                info = await self.on_desktop(self.desktop.window_info, int(wanted_id))
                target = (int(wanted_id), info)
        elif isinstance(title, str) and title.strip():
            want = title.strip().lower()
            target = next(((h, i) for h, i in windows if want in i.title.lower()), None)
        else:
            return failed("focus_window needs an id or a title.")
        if target is None:
            return failed("No open window matches. Call list_windows for the ids.")
        hwnd, info = target
        if reason := policy.guarded_reason(info, self.own_pid):
            return failed(reason)
        if not await self.on_desktop(self.desktop.focus, hwnd):
            return failed("Windows didn't let that window come to the front.")
        return Result(ok=True, text=f"Focused {info.title or info.process}.")
