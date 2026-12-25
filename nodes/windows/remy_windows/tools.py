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
PC may approve the step (policy.ONLY_HERE: running a program or code, Enter on a command line)
or when the question is too long to relay whole. Otherwise it asks on the device that asked,
and the node waits for the brain's `approval`.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from . import cursor, frames, policy
from .policy import Ask, Deny
from .surface import Surface

REMOTE_PROMPT_MAX = 300  # the brain relays a question to the asking device up to this long
log = logging.getLogger(__name__)
COMPUTER_ACTIONS = ["screenshot", "click", "double_click", "type", "keypress", "scroll", "move", "drag", "wait"]

TOOLS: list[dict[str, Any]] = [
    {
        "name": "computer",
        "description": "Use this PC's screen. Take a screenshot before acting. Screenshots are visual evidence only; "
                       "for web claims, re-fetch with a source-bearing web tool.",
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
    ready: asyncio.Event | None = None
    _attempted: bool = field(default=False, init=False, repr=False)
    _interrupted: bool = field(default=False, init=False, repr=False)
    _capture_epoch: int | None = field(default=None, init=False, repr=False)

    @property
    def run_key(self) -> str:
        return self.run or "remy"

    def is_stopped(self) -> bool:
        if self.held:
            self._interrupted = True
        return self.stopped or self._interrupted

    @property
    def held(self) -> bool:
        return self.ready is not None and not self.ready.is_set()


@dataclass
class Result:
    ok: bool
    text: str | None = None
    image: str | None = None
    error: str | None = None
    code: str | None = None
    completion: str | None = None
    provenance: str | None = None

    def message(self, call_id: str) -> dict[str, Any]:
        out: dict[str, Any] = {"type": "result", "id": call_id, "ok": self.ok}
        for key in ("text", "image", "error", "code", "completion", "provenance"):
            if (value := getattr(self, key)) is not None:
                out[key] = value
        if self.completion == "unknown":
            out["unsure"] = True
        return out


def failed(error: str, code: str | None = None, completion: str | None = None) -> Result:
    return Result(ok=False, error=error, code=code, completion=completion)


def invalid(error: str) -> Result:
    return failed(error, "invalid_arguments", "not_applied")


def needs_live_view(fields: Any) -> bool:
    return isinstance(fields, dict) and (fields.get("live_desktop", False) is not False or "frame_ticket" in fields
                                         or "known_ticket" in fields or "wait_for_change" in fields)


def _window_title(info: policy.WindowInfo) -> str:
    if info.process.lower() in policy.BROWSERS and "://" in info.title:
        return "(browser title omitted)"
    return info.title.replace("\t", " ").replace("\r", " ").replace("\n", " ")


DECLINED = failed("declined", "consent_declined", "not_applied")
NO_LIVE_VIEW = failed("Live desktop frames aren't enabled on this PC.", "stale_view", "not_applied")
STALE_FRAME = failed("The PC changed during capture. Request a fresh screenshot.", "stale_view", "not_applied")
EXPIRED = failed("Consent expired before any input. Ask again only if the person chooses to review it.",
                 "consent_expired", "not_applied")
RESERVED_ARGS = {"from", "approved", "approval", "agent", "private"}


def strip_reserved(value: Any) -> Any:
    """The call's arguments without the reserved keys, at every nesting level."""
    if isinstance(value, dict):
        return {k: strip_reserved(v) for k, v in value.items() if not (isinstance(k, str) and k.lower() in RESERVED_ARGS)}
    if isinstance(value, list):
        return [strip_reserved(v) for v in value]
    return value


HELD = "Remy is waiting for your answer. Wait for the outcome before continuing the dependent step; do not ask again."
IN_PROGRESS = "An approved step is still in progress. Wait for its result before continuing the dependent step."
CHANGED = "The screen changed before Remy acted. Take a new screenshot and replan; do not reuse consent."
STOPPED = "Stopped."
BROWSER_SOURCE = "For web claims, re-fetch with a source-bearing web tool; this result is not a web source."


class Question(str):
    """A question's text, carrying the kind the brain is told the step is (policy.Ask.kind)."""

    kind: str
    app: str
    host: str | None

    def __new__(cls, text: str, kind: str, app: str = "", host: str | None = None) -> "Question":
        question = super().__new__(cls, text)
        question.kind, question.app, question.host = kind, app, host
        return question


Asker = Callable[[str], Awaitable[bool | None]]


class Refused(Exception):
    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code


class _PauseInput(Exception):
    pass


class DesktopThread:
    """One thread for every desktop call: UI Automation is COM, and input must stay in order."""

    def __init__(self):
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="desktop")

    async def __call__(self, fn: Callable, *args):
        return await asyncio.wrap_future(self._pool.submit(fn, *args))


class ToolBox:
    GLIDE_S = 0.35
    LAUNCH_WAIT_S = 10

    def __init__(self, surface: Surface, desktop: Any = None, own_pid: int | None = None,
                 run_on: Callable[..., Awaitable[Any]] | None = None):
        if desktop is None:
            from . import desktop as desktop_module
            desktop = desktop_module
        self.desktop = desktop
        self.surface = surface
        self.own_pid = own_pid if own_pid is not None else desktop.OWN_PID
        self.on_desktop = run_on or DesktopThread()
        self._capture = asyncio.Lock()
        self._input_epoch = 0
        self._apps: tuple[float, list[tuple[str, str]]] | None = None
        self._asking = 0
        self._holder: str | None = None  # the call whose approved step is still on its way (glide, press)
        # Per window where Enter runs a command: everything Remy typed there since its last Enter there. It's
        # cleared only by that Enter or when the window closes, so the question never shows less than Remy
        # put on the line (a terminal's tabs share one window, which only ever shows more).
        self._typed: dict[int, str] = {}

    async def run(self, call: Call, ask: Asker) -> Result:
        if call.stopped:
            return failed(STOPPED, "stopped", "not_applied")
        if needs_live_view(call.args) or needs_live_view(call.args.get("action")):
            return NO_LIVE_VIEW
        handler = {
            "computer": self.computer, "open_app": self.open_app, "open_url": self.open_url, "media": self.media,
            "list_windows": self.list_windows, "focus_window": self.focus_window,
        }.get(call.tool)
        if handler is None:
            return invalid("This PC has no tool by that name. Select one from the advertised tools.")

        async def counted(question: str) -> bool | None:
            self._asking += 1
            try:
                yes = await ask(question)
                if yes is True:
                    self._holder = call.id
                return yes
            finally:
                self._asking -= 1

        try:
            return await handler(call, counted)
        except Refused as refusal:
            return failed(str(refusal), refusal.code, "unknown" if call._attempted else "not_applied")
        except Exception as error:
            log.error("Windows tool %s failed (%s)", call.tool, type(error).__name__)
            if call._attempted:
                return failed("Windows couldn't confirm the action. Inspect its effect before trying anything again.",
                              "desktop_action_failed", "unknown")
            return failed("Windows couldn't inspect the target. No action was sent; refresh the screen or window list.",
                          "desktop_observation_failed", "not_applied")
        finally:
            if self._holder == call.id:
                self._holder = None

    # ------------------------------------------------------------ guards

    def _held(self, call_id: str | None = None) -> None:
        """Every input waits while a question is open, and while another call's approved step is on its
        way, from the yes to the end of its glide and press."""
        if self._asking or self.surface.prompt_rects():
            raise Refused(HELD, "consent_pending")
        if self._holder not in (None, call_id):
            raise Refused(IN_PROGRESS, "approved_step_in_progress")

    def _point_guard(self, x: float, y: float) -> policy.WindowInfo | None:
        """Mouse input at (x, y): never on Remy's own windows or a guarded one."""
        window = self.desktop.window_at(x, y)
        for left, top, width, height in self.surface.prompt_rects():
            if left <= x < left + width and top <= y < top + height:
                raise Refused("Refused: that's Remy's own question. Only you can answer it.", "protected_target")
        if reason := policy.guarded_reason(window, self.own_pid):
            raise Refused(reason, "protected_target")
        return window

    def _focus_guard(self) -> policy.WindowInfo | None:
        """Keys go to the foreground window: never Remy's own or a guarded one."""
        window = self.desktop.foreground()
        if reason := policy.guarded_reason(window, self.own_pid):
            raise Refused(reason, "protected_target")
        return window

    def _context(self, window: policy.WindowInfo | None, label: str) -> str:
        if window is None or policy.normalize(label) not in policy.GENERIC_CONFIRM:
            return ""
        return self.desktop.dialog_text(window.hwnd)

    def _mouse_target(self, x: float, y: float, read_label: bool, call_id: str | None = None
                      ) -> tuple[policy.WindowInfo | None, policy.Element, str, str | None, str | None]:
        """The window under the point and, for a press, the control there, a generic button's dialog
        text, the shell item's paths (None when it isn't an item in Explorer or a file dialog) and, on a
        menu, the selected shell items its Open would open."""
        self._held(call_id)
        window = self._point_guard(x, y)
        if not read_label:
            return window, policy.Element(), "", None, None
        element = self.desktop.element_at(x, y)
        menu = element.control_type in ("MenuItem", "Button", "SplitButton") or (
            window is not None and window.class_name in policy.MENU_CLASSES)
        return (window, element, self._context(window, element.name), self.desktop.shell_item_at(x, y),
                self.desktop.selected_paths() if menu else None)

    def _key_target(self, call_id: str | None = None
                    ) -> tuple[policy.WindowInfo | None, policy.Focus, str, str | None, str | None]:
        """The foreground window, its focused control, a generic button's dialog text, the terminal's
        text where Enter runs something (None when it can't be read) and, on a menu item, the selected
        shell items."""
        self._held(call_id)
        window = self._focus_guard()
        focus = self.desktop.focused_element()
        context = self._context(window, focus.name) if focus.control_type in policy.PRESSABLE else ""
        line = self.desktop.terminal_text() if policy.runs_commands(window, focus) else None
        selection = self.desktop.selected_paths() if focus.control_type in ("MenuItem", "Button", "SplitButton") else None
        return window, focus, context, line, selection

    def _guard_input(self, call: Call) -> None:
        self._held(call.id)
        if call.stopped:
            raise Refused(STOPPED, "stopped")
        if call.held:
            raise _PauseInput

    async def _final(self, call: Call, act: Callable[[], Any], verify: Callable[[], bool] | None = None) -> Any:
        """The input job: dropped once the call is stopped, held while a question is open, guarded
        again, and only on the same target (window, control, and the command line a yes named)."""
        def run() -> Any:
            self._guard_input(call)
            if verify is not None and not verify():
                raise Refused(CHANGED, "target_changed")
            self._guard_input(call)
            call._attempted = True
            self._input_epoch += 1
            result = act()
            if call.stopped or call._interrupted:
                raise Refused("Stopped while sending input. Inspect the target to see what took effect.", "stopped")
            return result

        while True:
            if call.ready is not None:
                await call.ready.wait()
            try:
                return await self.on_desktop(run)
            except _PauseInput:
                continue

    async def _decide(self, decision: policy.Decision, ask: Asker, call: Call,
                      window: policy.WindowInfo | None = None) -> tuple[Result | None, bool]:
        """(a result that ends the call, whether the person was asked). For another device's request, a
        step only a yes on this PC approves (policy.ONLY_HERE) is refused here, and so is a question
        longer than the brain relays whole (REMOTE_PROMPT_MAX)."""
        if isinstance(decision, Ask) and call.origin and (
                decision.runs in policy.ONLY_HERE or len(decision.question) > REMOTE_PROMPT_MAX):
            what = {"program": "open or run a program or code", "command": "press Enter on a command line"}.get(
                decision.runs, "ask a question that long")
            can_review = decision.runs in policy.ONLY_HERE and not decision.explicit_payment
            guidance = ("Keep the prepared state. Offer local review only if the person initiates a fresh request "
                        "on this PC." if can_review else "Do not shorten the question or bypass consent.")
            return failed(f"Remy can't {what} for a request from another device. {guidance}",
                          "local_review_required" if can_review else "remote_consent_unavailable", "not_applied"), False
        if isinstance(decision, Deny):
            return failed(decision.reason, decision.code, "not_applied"), False
        if isinstance(decision, Ask):
            if not call.origin and decision.explicit_payment:
                self.surface.notice("Needs Windows Hello: Payment approval isn't available in Remy on this PC. "
                                    "No payment was sent.")
                return failed("declined", "payment_approval_unavailable", "not_applied"), False
            kind = decision.remote_kind or decision.kind if call.origin else decision.kind
            app, host = await self.on_desktop(self.desktop.front_app, window.hwnd if window else None)
            answer = await ask(Question(decision.question, kind, app, host))
            return (None if answer is True else EXPIRED if answer is None else DECLINED), True
        return None, False

    def _point(self, action: dict[str, Any], key_x: str = "x", key_y: str = "y") -> tuple[float, float]:
        try:
            x, y = float(action[key_x]), float(action[key_y])
        except (KeyError, TypeError, ValueError, OverflowError):
            raise Refused("This action needs x and y in screenshot pixels.", "invalid_arguments")
        width, height = self.desktop.primary_logical()
        if not (0 <= x < width and 0 <= y < height):
            raise Refused(f"Coordinates are outside the {width}x{height} screen. Take a new screenshot.",
                          "invalid_arguments")
        return x, y

    def _cursor(self, call: Call, x: float, y: float, action: str, glide_ms: int = cursor.GLIDE_MS) -> None:
        self.surface.show_cursor(call.run_key, call.slot or 0, call.label or "Remy", x, y, action, glide_ms)

    def _screenshot(self, call: Call):
        """Guarded windows (password managers, credential prompts) are blacked out."""
        d = self.desktop
        redact = [d.window_rect(hwnd) for hwnd, info in d.visible_windows()
                  if info.pid != self.own_pid and policy.guarded_reason(info, self.own_pid)]
        if call.stopped:
            raise Refused(STOPPED, "stopped")
        call._capture_epoch = self._input_epoch
        return d.capture_image(redact)

    def frame_current(self, call: Call) -> bool:
        return call._capture_epoch == self._input_epoch

    # ------------------------------------------------------------ computer

    async def computer(self, call: Call, ask: Asker) -> Result:
        action = call.args.get("action")
        if not isinstance(action, dict):
            return invalid("computer needs an action object.")
        kind = action.get("type")
        d = self.desktop
        if kind == "screenshot":
            async with self._capture:
                image = await self.on_desktop(self._screenshot, call)
                encoded = await asyncio.to_thread(frames.base64_png, image)
                if call.stopped:
                    return failed(STOPPED, "stopped", "not_applied")
                if not self.frame_current(call):
                    return STALE_FRAME
                return Result(ok=True, text=BROWSER_SOURCE, image=encoded, provenance="visual_only")
        if kind == "wait":
            await asyncio.sleep(1)
            return Result(ok=True, text="Waited a second.")
        if kind in ("click", "double_click", "move", "scroll"):
            x, y = self._point(action)
            presses = kind in ("click", "double_click")
            button = action.get("button", "left")
            if presses and button not in ("left", "right", "middle"):
                return invalid("Click button must be left, right or middle.")
            if kind == "scroll":
                try:
                    dx, dy = (float(action.get(axis, 0)) for axis in ("scroll_x", "scroll_y"))
                    if not (math.isfinite(dx) and math.isfinite(dy)):
                        raise ValueError
                except (TypeError, ValueError, OverflowError):
                    return invalid("Scroll amounts must be finite numbers.")
            target = await self.on_desktop(self._mouse_target, x, y, presses)
            window, element, context, item, selection = target
            owner = await self.on_desktop(d.foreground) if selection is not None else None
            asked = False
            if presses:
                decision = policy.mouse_decision(kind, element, context, window, item, d.open_handler, selection,
                                                 owner, button)
                stop, asked = await self._decide(decision, ask, call, window)
                if stop:
                    return stop
            glide_ms = cursor.GLIDE_MS if call.origin or asked else cursor.DIRECT_GLIDE_MS
            self._cursor(call, x, y, kind, glide_ms)
            await asyncio.sleep(self.GLIDE_S if call.origin or asked else min(self.GLIDE_S, (glide_ms + 30) / 1000))

            def same_point() -> bool:
                return self._mouse_target(x, y, presses, call.id) == target and (
                    selection is None or d.foreground() == owner)

            if kind == "move":
                await self._final(call, lambda: d.move(x, y), same_point)
                return Result(ok=True, text=f"Moved to ({x:.0f}, {y:.0f}).")
            if kind == "scroll":
                await self._final(call, lambda: d.scroll(x, y, dx, dy, call.is_stopped), same_point)
                return Result(ok=True, text=f"Scrolled at ({x:.0f}, {y:.0f}).")
            count = 2 if kind == "double_click" else 1
            await self._final(call, lambda: d.click(x, y, button, count, call.is_stopped), same_point)
            return Result(ok=True, text=f"{'Double-clicked' if count == 2 else 'Clicked'} at ({x:.0f}, {y:.0f}).")
        if kind == "drag":
            points = []
            path = action.get("path")
            if not isinstance(path, list) or len(path) < 2:
                return invalid("A drag needs at least two points.")
            for point in path:
                if isinstance(point, dict):
                    points.append(self._point(point))
                elif isinstance(point, (list, tuple)) and len(point) == 2:
                    points.append(self._point({"x": point[0], "y": point[1]}))
                else:
                    return invalid("A drag needs x and y at each point.")
            start_target = await self.on_desktop(self._mouse_target, *points[0], True)
            window, element, context, start, selection = start_target
            end_target = await self.on_desktop(self._mouse_target, *points[-1], True)
            end_window, end, _, end_item, _ = end_target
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

            def same_drag() -> bool:
                for point in points[1:-1]:
                    self._point_guard(*point)
                return (self._mouse_target(*points[0], True, call.id) == start_target
                        and self._mouse_target(*points[-1], True, call.id) == end_target
                        and d.shell_folder_at(*points[-1]) == end_folder
                        and (selection is None or d.foreground() == owner))

            await self._final(call, lambda: d.drag(points, call.is_stopped), same_drag)
            return Result(ok=True, text="Dragged.")
        if kind in ("type", "keypress"):
            if kind == "type":
                text = action.get("text")
                if not isinstance(text, str) or not text:
                    return invalid("type needs text.")
                try:
                    text.encode("utf-16-le")
                except UnicodeError:
                    return invalid("type needs valid Unicode text.")
            else:
                keys = action.get("keys")
                if isinstance(keys, str):
                    keys = keys.replace("+", " ").split()
                if not isinstance(keys, list) or not keys or not all(isinstance(k, str) for k in keys):
                    return invalid("keypress needs keys, like [\"ctrl\", \"l\"].")
                names = [policy.key_name(k) for k in keys]
                try:
                    for name in names:
                        d.vk_for(name)
                except ValueError:
                    return invalid("Unknown key. Use a supported key name, like ctrl, enter or f5.")
            target = await self.on_desktop(self._key_target)
            window, focus, context, line, selection = target
            terminal = window is not None and policy.runs_commands(window, focus)
            if terminal:
                for hwnd in [h for h in self._typed if h != window.hwnd]:
                    if not await self.on_desktop(d.is_window, hwnd):
                        del self._typed[hwnd]
            typed = self._typed.get(window.hwnd) if terminal else None
            decision = (policy.type_decision(text, focus, window, typed, d.open_handler) if kind == "type"
                        else policy.keypress_decision(names, focus, window, context, typed, d.open_handler, selection))
            if isinstance(decision, Ask) and decision.runs == "command" and line is None:
                decision = policy.unresolved("Remy can't verify that the command line stayed the same.")
            stop, asked = await self._decide(decision, ask, call, window)
            if stop:
                return stop
            def same_focus() -> bool:
                if asked and window and d.foreground_hwnd() != window.hwnd:
                    current = d.window_info(window.hwnd)
                    if current != window or policy.guarded_reason(current, self.own_pid):
                        return False
                    self._guard_input(call)
                    self._input_epoch += 1
                    if not d.focus(window.hwnd):
                        return False
                current_window, current_focus, current_context, current_line, current_selection = self._key_target(call.id)
                return (current_window == window and current_focus == focus and current_context == context
                        and current_selection == selection and (not asked or current_line == line))

            def act() -> None:
                if kind == "type":
                    if terminal:
                        self._typed[window.hwnd] = (typed or "") + text
                    d.type_text(text, call.is_stopped)
                else:
                    d.press(names, call.is_stopped)

            await self._final(call, act, same_focus)
            if terminal:
                entered = "\n" in text or "\r" in text if kind == "type" else "enter" in names
                after = text.replace("\r", "\n").rsplit("\n", 1)[-1] if kind == "type" else ""
                self._typed[window.hwnd] = after if entered else (typed or "") + (text if kind == "type" else "")
            if kind == "type":
                return Result(ok=True, text=f"Typed {len(text)} characters.")
            return Result(ok=True, text=f"Pressed {'+'.join(names)}.")
        return invalid("Unknown computer action. Select an advertised action.")

    # ------------------------------------------------------------ apps, links, media, windows

    async def _start_apps(self, refresh: bool = False) -> list[tuple[str, str]]:
        if refresh or self._apps is None or time.monotonic() - self._apps[0] > 300:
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
            if app_name.strip().casefold() == name.strip().casefold():
                rank = 0
            elif have == want:
                rank = 1
            elif have.startswith(want + " ") or have.endswith(" " + want):
                rank = 2
            elif f" {want} " in f" {have} ":
                rank = 3
            elif want in have:
                rank = 4
            else:
                continue
            scored.append((rank, len(have), app_name, path))
        if not scored:
            return None
        scored.sort()
        best = scored[0]
        if any(entry[:2] == best[:2] and entry[3] != best[3] for entry in scored[1:]):
            return None
        return best[2:]

    async def open_app(self, call: Call, ask: Asker) -> Result:
        name = call.args.get("name")
        if not isinstance(name, str) or not name.strip():
            return invalid("open_app needs a name.")
        if reason := policy.never_reason(name):
            return failed(reason, "policy_denied", "not_applied")
        if any(c in name for c in "\\/:") or policy.executable_name(name):
            return failed("open_app opens a Start menu app, never a file or a path. For a file, use the computer "
                          "tool in Explorer and let its file policy apply.", "use_explorer", "not_applied")
        cached = self._apps is not None and time.monotonic() - self._apps[0] <= 300
        found = self.match_app(name, await self._start_apps())
        if found is None and cached:
            found = self.match_app(name, await self._start_apps(refresh=True))
        d = self.desktop
        if found is None:
            wanted = policy.normalize(name)
            existing = [(h, info) for h, info in await self.on_desktop(d.top_windows)
                        if wanted and policy.normalize(info.process.lower().removesuffix(".exe")) == wanted
                        and isinstance(policy.app_decision(info.process, info.process), policy.Allow)
                        and not policy.guarded_reason(info, self.own_pid)]
            if len(existing) == 1:
                return await self._focus_window(call, *existing[0])
            return failed("No unambiguous app matches in the refreshed Start menu or open windows. Use a known "
                          "web equivalent when appropriate, or clarify the app if needed. Don't install it "
                          "without approval.", "app_not_found" if not existing else "app_ambiguous", "not_applied")
        app_name, path = found
        stop, _ = await self._decide(policy.app_decision(app_name, path), ask, call)
        if stop:
            return stop
        before = {(h, info.pid) for h, info in await self.on_desktop(d.top_windows)}
        await self._final(call, lambda: d.launch(path))

        def verified_window() -> bool:
            front = d.foreground_hwnd()
            return any((h == front or (h, info.pid) not in before)
                       and not policy.guarded_reason(info, self.own_pid) and d.app_window_matches(h, path)
                       for h, info in d.top_windows())

        deadline = time.monotonic() + self.LAUNCH_WAIT_S
        while not call.stopped:
            if await self.on_desktop(verified_window):
                return Result(ok=True, text=f"Opened {app_name}.", completion="applied")
            left = deadline - time.monotonic()
            if left <= 0:
                break
            await asyncio.sleep(min(0.25, left))
        return failed("Windows accepted the launch request, but no matching window was verified. Refresh the window "
                      "list before attempting another launch; the app may still be starting or may run in the "
                      "background.", "launch_unverified", "unknown")

    async def open_url(self, call: Call, ask: Asker) -> Result:
        url = call.args.get("url")
        if not isinstance(url, str) or not url.strip():
            return invalid("open_url needs a URL.")
        stop, _ = await self._decide(policy.url_decision(url), ask, call)
        if stop:
            return stop
        await self._final(call, lambda: self.desktop.open_url(url.strip()))
        return Result(ok=True, text="Sent the open request to the default browser. " + BROWSER_SOURCE,
                      provenance="navigation_only")

    async def media(self, call: Call, ask: Asker) -> Result:
        key = call.args.get("key")
        if key not in ("play_pause", "next", "previous", "volume_up", "volume_down", "mute"):
            return invalid("media key must be play_pause, next, previous, volume_up, volume_down or mute.")
        await self._final(call, lambda: self.desktop.media(key))
        return Result(ok=True, text=f"Pressed {key}.")

    async def list_windows(self, call: Call, ask: Asker) -> Result:
        windows = await self.on_desktop(self.desktop.top_windows)
        lines = [f"{hwnd}\t{info.process.removesuffix('.exe')}\t{_window_title(info)}" for hwnd, info in windows
                 if not policy.guarded_reason(info, self.own_pid)]
        return Result(ok=True, text="\n".join(lines) or "No windows are open.", provenance="window_metadata_only")

    async def focus_window(self, call: Call, ask: Asker) -> Result:
        wanted_id, title = call.args.get("id"), call.args.get("title")
        if isinstance(wanted_id, str) and 0 < len(wanted_id) <= 20 and wanted_id.isascii() and wanted_id.isdecimal():
            wanted_id = int(wanted_id)
        if wanted_id is not None and (type(wanted_id) is not int or not 0 < wanted_id < 2**64):
            return invalid("focus_window needs a valid window ID from list_windows.")
        want = title.strip().casefold() if isinstance(title, str) else ""
        if wanted_id is None and not want:
            return invalid("focus_window needs an id or a title.")
        windows = await self.on_desktop(self.desktop.top_windows)
        candidates = [(h, i) for h, i in windows if not want or want in i.title.casefold()]
        targets = [(h, i) for h, i in candidates if h == wanted_id]
        if not targets and want:
            exact = [(h, i) for h, i in candidates if want == i.title.casefold()]
            targets = exact or candidates
        if len(targets) != 1:
            return failed("No unique open window matches. Refresh list_windows and focus the intended current "
                          "window; don't ask the person for window IDs.",
                          "window_ambiguous" if targets else "window_not_found", "not_applied")
        return await self._focus_window(call, *targets[0])

    async def _focus_window(self, call: Call, hwnd: int, info: policy.WindowInfo) -> Result:
        if reason := policy.guarded_reason(info, self.own_pid):
            return failed(reason, "protected_target", "not_applied")
        d = self.desktop

        def current_target() -> bool:
            current = d.window_info(hwnd) if d.is_window(hwnd) else None
            if reason := policy.guarded_reason(current, self.own_pid):
                raise Refused(reason, "protected_target")
            return current == info

        if not await self._final(call, lambda: d.focus(hwnd), current_target):
            if not await self.on_desktop(current_target):
                return failed("The window changed during the focus attempt. Refresh the window list.",
                              "target_changed", "unknown")
            return failed("Windows didn't bring the window to the front. Offer a switch to that window only if the "
                          "person's foreground gesture is needed.", "foreground_required", "unknown")
        return Result(ok=True, text=f"Focused {_window_title(info) or info.process}.", provenance="window_metadata_only")
