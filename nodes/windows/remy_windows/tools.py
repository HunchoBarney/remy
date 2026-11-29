"""The six tools this node offers the brain, and how each call runs.

Every input action passes, in order: the guarded-window check (any of Remy's
own windows, UAC, SmartScreen, credential dialogs, assistive input, password
managers), then the policy (never list, consequential press, typed payloads,
Enter where it runs something, paste, URLs), then the person's yes on this PC
when the policy asks. The last desktop job, right before the input is sent,
holds the step while any question is open, runs the guards again, and checks
the target is still the one decided on (the window, and the control under the
point or in focus), so a yes only ever presses what it was asked about.

The reserved keys (from, approved, approval, agent, private) are stripped from a
call's arguments at every depth before anything reads them, and no other
undefined argument is read: nothing in a call can carry a yes. A call from
another device's request (it carries `from`) is refused when only a yes on this
PC may approve the step (policy.ONLY_HERE: running a program or code, Enter on
a command line, a press on something it can't name) or when the question is
too long to relay whole; any other question is asked through the brain, on the
device that asked, and the node waits for the brain's `approval`.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import hashlib
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from . import policy
from .policy import Ask, Deny
from .surface import Surface

REMOTE_PROMPT_MAX = 300  # the brain relays a question to the asking device up to this long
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
    origin: str | None = None  # the call's "from": the device whose request this is; None for this PC's own
    stopped: bool = False  # set by a Stop, cancel or ended: input still queued for it is never sent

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
RESERVED_ARGS = {"from", "approved", "approval", "agent", "private"}


def strip_reserved(value: Any) -> Any:
    """The call's arguments without the reserved keys, at every nesting level."""
    if isinstance(value, dict):
        return {k: strip_reserved(v) for k, v in value.items() if not (isinstance(k, str) and k.lower() in RESERVED_ARGS)}
    if isinstance(value, list):
        return [strip_reserved(v) for v in value]
    return value


HELD = "Remy is waiting for your answer to a question on this PC, so it held this step. Try again after it's answered."
CHANGED = "The screen changed before Remy acted, so it didn't. Take a new screenshot."
STOPPED = "Stopped."
class Question(str):
    """A question's text, carrying the kind the brain is told the step is (policy.Ask.kind)."""

    kind: str
    app: str
    host: str | None
    explicit_payment: bool

    def __new__(cls, text: str, kind: str, app: str = "", host: str | None = None,
                explicit_payment: bool = False) -> "Question":
        question = super().__new__(cls, text)
        question.kind, question.app, question.host = kind, app, host
        question.explicit_payment = explicit_payment
        return question


Asker = Callable[[str], Awaitable[bool]]


def _hash(line: str | None) -> str:
    """What a yes for Enter is bound to: the terminal's whole text, hashed."""
    return hashlib.sha256((line or "").encode("utf-8", "surrogatepass")).hexdigest()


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
        self._asking = 0
        self._holder: str | None = None  # the call whose approved step is still on its way (glide, press)
        # Per window where Enter runs a command: everything Remy typed there since its last Enter there. It's
        # cleared only by that Enter or when the window closes, so the question never shows less than Remy
        # put on the line (a terminal's tabs share one window, which only ever shows more).
        self._typed: dict[int, str] = {}

    async def run(self, call: Call, ask: Asker) -> Result:
        handler = {
            "computer": self.computer, "open_app": self.open_app, "open_url": self.open_url, "media": self.media,
            "list_windows": self.list_windows, "focus_window": self.focus_window,
        }.get(call.tool)
        if handler is None:
            return failed(f"This PC has no tool named {call.tool[:40]}.")

        async def counted(question: str) -> bool:
            self._asking += 1
            try:
                yes = await ask(question)
                if yes:
                    self._holder = call.id
                return yes
            finally:
                self._asking -= 1

        try:
            return await handler(call, counted)
        except Refused as refusal:
            return failed(str(refusal))
        finally:
            if self._holder == call.id:
                self._holder = None

    # ------------------------------------------------------------ guards

    @contextmanager
    def hold_input(self):
        self._asking += 1
        try:
            yield
        finally:
            self._asking -= 1

    def _held(self, call_id: str | None = None) -> None:
        """Every input waits while a question is open, and while another call's approved step is on its
        way, from the yes to the end of its glide and press."""
        if self._asking or self.surface.prompt_rects() or self._holder not in (None, call_id):
            raise Refused(HELD)

    def _point_guard(self, x: float, y: float) -> policy.WindowInfo | None:
        """Mouse input at (x, y): never on Remy's own windows or a guarded one."""
        window = self.desktop.window_at(x, y)
        for left, top, width, height in self.surface.prompt_rects():
            if left <= x < left + width and top <= y < top + height:
                raise Refused("Refused: that's Remy's own question. Only you can answer it.")
        if reason := policy.guarded_reason(window, self.own_pid):
            raise Refused(reason)
        return window

    def _focus_guard(self) -> policy.WindowInfo | None:
        """Keys go to the foreground window: never Remy's own or a guarded one."""
        window = self.desktop.foreground()
        if reason := policy.guarded_reason(window, self.own_pid):
            raise Refused(reason)
        return window

    def _context(self, window: policy.WindowInfo | None, label: str) -> str:
        if window is None or policy.normalize(label) not in policy.GENERIC_CONFIRM:
            return ""
        return self.desktop.dialog_text(window.hwnd)

    def _mouse_target(self, x: float, y: float, read_label: bool
                      ) -> tuple[policy.WindowInfo | None, policy.Element, str, str | None, str | None]:
        """The window under the point and, for a press, the control there, a generic button's dialog
        text, the shell item's paths (None when it isn't an item in Explorer or a file dialog) and, on a
        menu, the selected shell items its Open would open."""
        self._held()
        window = self._point_guard(x, y)
        if not read_label:
            return window, policy.Element(), "", None, None
        element = self.desktop.element_at(x, y)
        menu = element.control_type in ("MenuItem", "Button", "SplitButton") or (
            window is not None and window.class_name in policy.MENU_CLASSES)
        return (window, element, self._context(window, element.name), self.desktop.shell_item_at(x, y),
                self.desktop.selected_paths() if menu else None)

    def _key_target(self) -> tuple[policy.WindowInfo | None, policy.Focus, str, str | None, str | None]:
        """The foreground window, its focused control, a generic button's dialog text, the terminal's
        text where Enter runs something (None when it can't be read) and, on a menu item, the selected
        shell items."""
        self._held()
        window = self._focus_guard()
        focus = self.desktop.focused_element()
        context = self._context(window, focus.name) if focus.control_type in policy.PRESSABLE else ""
        line = self.desktop.terminal_text() if policy.runs_commands(window, focus) else None
        selection = self.desktop.selected_paths() if focus.control_type in ("MenuItem", "Button", "SplitButton") else None
        return window, focus, context, line, selection

    def _final(self, call: Call, act: Callable[[], None], points: list[tuple[float, float]] = (),
               window: policy.WindowInfo | None = None, element: policy.Element | None = None,
               focus: policy.Focus | None = None, refocus: bool = False,
               line_hash: str | None = None) -> Callable[[], None]:
        """The input job: dropped once the call is stopped, held while a question is open, guarded
        again, and only on the same target (window, control, and the command line a yes named)."""
        def run() -> None:
            if call.stopped:
                raise Refused(STOPPED)
            self._held(call.id)
            for x, y in points:
                self._point_guard(x, y)
            expected = window.hwnd if window else 0
            if points:
                now = self.desktop.window_at(*points[0])
                if (now.hwnd if now else 0) != expected:
                    raise Refused(CHANGED)
                if element is not None and self.desktop.element_at(*points[0]) != element:
                    raise Refused(CHANGED)
            if focus is not None:
                if self.desktop.foreground_hwnd() != expected and not (
                        refocus and expected and self.desktop.focus(expected)):
                    raise Refused(CHANGED)
                self._focus_guard()
                if self.desktop.focused_element().signature != focus.signature:
                    raise Refused(CHANGED)
                if line_hash is not None and _hash(self.desktop.terminal_text()) != line_hash:
                    raise Refused(CHANGED)
            act()
        return run

    async def _decide(self, decision: policy.Decision, ask: Asker, call: Call,
                      window: policy.WindowInfo | None = None) -> tuple[Result | None, bool]:
        """(a result that ends the call, whether the person was asked). For another device's request, a
        step only a yes on this PC approves (policy.ONLY_HERE) is refused here, and so is a question
        longer than the brain relays whole (REMOTE_PROMPT_MAX)."""
        if isinstance(decision, Ask) and call.origin and (
                decision.runs in policy.ONLY_HERE or len(decision.question) > REMOTE_PROMPT_MAX):
            what = {"program": "open or run a program or code", "command": "press Enter on a command line",
                    "unnamed": "press something it can't name"}.get(decision.runs, "ask a question that long")
            return failed(f"Remy won't {what} on this PC for your {call.origin[:30]}. Do this step on the PC "
                          "yourself."), False
        if isinstance(decision, Deny):
            return failed(decision.reason), False
        if isinstance(decision, Ask):
            kind = decision.remote_kind or decision.kind if call.origin else decision.kind
            app, host = await self.on_desktop(self.desktop.front_app, window.hwnd if window else None)
            question = Question(decision.question, kind, app, host, decision.explicit_payment)
            return (None if await ask(question) else DECLINED), True
        return None, False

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

    def _screenshot(self) -> bytes:
        """Guarded windows (password managers, credential prompts) are blacked out."""
        d = self.desktop
        redact = [d.window_rect(hwnd) for hwnd, info in d.visible_windows()
                  if info.pid != self.own_pid and policy.guarded_reason(info, self.own_pid)]
        return d.screenshot_png(redact)

    # ------------------------------------------------------------ computer

    async def computer(self, call: Call, ask: Asker) -> Result:
        action = call.args.get("action")
        if not isinstance(action, dict):
            return failed("computer needs an action object.")
        kind = action.get("type")
        d = self.desktop
        if kind == "screenshot":
            png = await self.on_desktop(self._screenshot)
            return Result(ok=True, image=base64.b64encode(png).decode("ascii"))
        if kind == "wait":
            await asyncio.sleep(1)
            return Result(ok=True, text="Waited a second.")
        if kind in ("click", "double_click", "move", "scroll"):
            x, y = self._point(action)
            presses = kind in ("click", "double_click")
            window, element, context, item, selection = await self.on_desktop(self._mouse_target, x, y, presses)
            button = action.get("button") if action.get("button") in ("left", "right", "middle") else "left"
            if presses:
                owner = await self.on_desktop(d.foreground) if selection is not None else None
                decision = policy.mouse_decision(kind, element, context, window, item, d.open_handler, selection,
                                                 owner, button)
                stop, _ = await self._decide(decision, ask, call, window)
                if stop:
                    return stop
            self._cursor(call, x, y, kind)
            await asyncio.sleep(self.GLIDE_S)
            check = {"points": [(x, y)], "window": window, "element": element if presses else None}
            if kind == "move":
                await self.on_desktop(self._final(call, lambda: d.move(x, y), **check))
                return Result(ok=True, text=f"Moved to ({x:.0f}, {y:.0f}).")
            if kind == "scroll":
                dx, dy = float(action.get("scroll_x") or 0), float(action.get("scroll_y") or 0)
                await self.on_desktop(self._final(call, lambda: d.scroll(x, y, dx, dy), **check))
                return Result(ok=True, text=f"Scrolled at ({x:.0f}, {y:.0f}).")
            count = 2 if kind == "double_click" else 1
            await self.on_desktop(self._final(call, lambda: d.click(x, y, button, count), **check))
            return Result(ok=True, text=f"{'Double-clicked' if count == 2 else 'Clicked'} at ({x:.0f}, {y:.0f}).")
        if kind == "drag":
            points = []
            for point in action.get("path") or []:
                if isinstance(point, dict):
                    points.append(self._point(point))
                elif isinstance(point, (list, tuple)) and len(point) == 2:
                    points.append(self._point({"x": point[0], "y": point[1]}))
            if len(points) < 2:
                return failed("A drag needs at least two points.")
            await self.on_desktop(self._point_guard, *points[-1])
            window, element, context, start, selection = await self.on_desktop(self._mouse_target, *points[0], True)
            end_window, end, _, end_item, _ = await self.on_desktop(self._mouse_target, *points[-1], True)
            end_folder = await self.on_desktop(d.shell_folder_at, *points[-1])
            owner = await self.on_desktop(d.foreground) if selection is not None else None
            drop = policy.drop_decision(start, end_item, end_folder, end, end_window)
            decision = policy.stricter(
                policy.mouse_decision("drag", element, context, window, None, d.open_handler, selection, owner), drop)
            stop, _ = await self._decide(decision, ask, call, end_window if decision is drop else window)
            if stop:
                return stop
            self._cursor(call, *points[0], "move")
            await asyncio.sleep(self.GLIDE_S)
            self._cursor(call, *points[-1], "drag")
            await self.on_desktop(self._final(call, lambda: d.drag(points), points=[points[0], points[-1]], window=window,
                                              element=element))
            return Result(ok=True, text="Dragged.")
        if kind in ("type", "keypress"):
            if kind == "type":
                text = action.get("text")
                if not isinstance(text, str) or not text:
                    return failed("type needs text.")
            else:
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
            window, focus, context, line, selection = await self.on_desktop(self._key_target)
            terminal = window is not None and policy.runs_commands(window, focus)
            if terminal:
                for hwnd in [h for h in self._typed if h != window.hwnd]:
                    if not await self.on_desktop(d.is_window, hwnd):
                        del self._typed[hwnd]
            typed = self._typed.get(window.hwnd) if terminal else None
            decision = (policy.type_decision(text, focus, window, typed, d.open_handler, context) if kind == "type"
                        else policy.keypress_decision(names, focus, window, context, typed, d.open_handler, selection))
            stop, asked = await self._decide(decision, ask, call, window)
            if stop:
                return stop
            act = (lambda: d.type_text(text, lambda: call.stopped)) if kind == "type" else (lambda: d.press(names))
            await self.on_desktop(self._final(call, act, window=window, focus=focus, refocus=asked,
                                              line_hash=_hash(line) if asked and line is not None else None))
            if terminal:
                entered = "\n" in text or "\r" in text if kind == "type" else "enter" in names
                after = text.replace("\r", "\n").rsplit("\n", 1)[-1] if kind == "type" else ""
                self._typed[window.hwnd] = after if entered else (typed or "") + (text if kind == "type" else "")
            if kind == "type":
                return Result(ok=True, text=f"Typed {len(text)} characters.")
            return Result(ok=True, text=f"Pressed {'+'.join(names)}.")
        return failed(f"Unknown computer action {str(kind)[:30]!r}.")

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
        if any(c in name for c in "\\/:") or policy.executable_name(name):
            return failed("open_app opens an app by its Start menu name, never a file or a path. To open a file, "
                          "open it in Explorer, which asks first.")
        found = self.match_app(name, await self._start_apps())
        if found is None:
            return failed(f"No app named {name[:40]} is in this PC's Start menu.")
        app_name, path = found
        stop, _ = await self._decide(policy.app_decision(app_name, path), ask, call)
        if stop:
            return stop
        d = self.desktop
        await self.on_desktop(self._held)
        before = {hwnd for hwnd, _ in await self.on_desktop(d.top_windows)}
        await self.on_desktop(self._final(call, lambda: d.launch(path)))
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
        stop, _ = await self._decide(policy.url_decision(url), ask, call)
        if stop:
            return stop
        await self.on_desktop(self._final(call, lambda: self.desktop.open_url(url.strip())))
        return Result(ok=True, text="Opened the page in the default browser.")

    async def media(self, call: Call, ask: Asker) -> Result:
        key = call.args.get("key")
        if key not in ("play_pause", "next", "previous", "volume_up", "volume_down", "mute"):
            return failed("media key must be play_pause, next, previous, volume_up, volume_down or mute.")
        await self.on_desktop(self._final(call, lambda: self.desktop.media(key)))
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
        focused = []
        await self.on_desktop(self._final(call, lambda: focused.append(self.desktop.focus(hwnd))))
        if not focused[0]:
            return failed("Windows didn't let that window come to the front.")
        return Result(ok=True, text=f"Focused {info.title or info.process}.")
