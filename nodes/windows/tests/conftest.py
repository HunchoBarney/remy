from __future__ import annotations

import asyncio
import os
from typing import Any

import pytest

from remy_windows.policy import Element, Focus, WindowInfo
from remy_windows.surface import Surface
from remy_windows.tools import ToolBox

OWN_PID = 4242
NOTEPAD = WindowInfo(pid=100, process="Notepad.exe", class_name="Notepad", title="Untitled - Notepad", hwnd=1)
EDITOR = Focus(name="Text editor", control_type="Document", class_name="RichEditD2DPT")


class FakeDesktop:
    """The desktop module's surface, recording input instead of sending it."""

    OWN_PID = OWN_PID

    def __init__(self):
        self.actions: list[tuple] = []
        self.at: WindowInfo | None = NOTEPAD
        self.front: WindowInfo | None = NOTEPAD
        self.label = "Test control"
        self.kind = "Button"  # element_at()'s control type
        self.handlers: dict[str, str] = {".txt": "notepad.exe", ".png": "photos.exe"}  # open_handler()
        self.selection = ""  # selected_paths()
        self.elements = None  # element_at() by point, when set
        self.items = None  # shell_item_at() by point, when set
        self.folder: str | None = None  # shell_folder_at()
        self.folders = None  # shell_folder_at() by point, when set
        self.host: str | None = None  # front_app()'s page host
        self.item: str | None = None  # shell_item_at(): an Explorer item's type, or None
        self.focused: Focus = EDITOR
        self.line: str | None = None  # what command_line() reads
        self.dialog = ""
        self.windows: list[tuple[int, WindowInfo]] = [(1, NOTEPAD)]
        self.shown: list[tuple[int, WindowInfo]] | None = None  # visible_windows(); defaults to windows
        self.redacted: list = []
        self.on_type = None
        self.apps = [("Notepad", "notepad-id"), ("Google Chrome", "chrome-id"), ("Uninstall Chrome", "x")]
        self.on_window_at = None

    def primary_logical(self):
        return 1920, 1080

    def capture_image(self, redact=()):
        from PIL import Image

        self.redacted = list(redact)
        return Image.new("RGB", (1920, 1080), "white")

    def window_at(self, x, y):
        if self.on_window_at:
            self.on_window_at()
        return self.at

    def foreground(self):
        return self.front

    def foreground_hwnd(self):
        return self.front.hwnd if self.front else 0

    def front_app(self, hwnd=None):
        known = [self.at, self.front, *(i for _, i in self.windows)]
        window = next((i for i in known if i is not None and i.hwnd == hwnd), None) if hwnd else self.front
        return (window.process if window else ""), self.host

    def visible_windows(self):
        return list(self.windows if self.shown is None else self.shown)

    def window_rect(self, hwnd):
        return (float(hwnd), 0.0, float(hwnd) + 100, 100.0)

    def dialog_text(self, hwnd):
        return self.dialog

    def terminal_text(self):
        return self.line

    def element_at(self, x, y):
        return Element(self.label, self.kind) if self.elements is None else self.elements(x, y)

    def shell_item_at(self, x, y):
        return self.item if self.items is None else self.items(x, y)

    def open_handler(self, extension):
        return self.handlers.get(extension, "")

    def selected_paths(self):
        return self.selection

    def shell_folder_at(self, x, y):
        return self.folder if self.folders is None else self.folders(x, y)

    def focused_element(self):
        return self.focused

    def vk_for(self, name):
        from remy_windows import desktop

        return desktop.vk_for(name)

    def move(self, x, y):
        self.actions.append(("move", x, y))

    def click(self, x, y, button="left", count=1, stopped=lambda: False):
        self.actions.append(("click", x, y, button, count))

    def scroll(self, x, y, dx, dy, stopped=lambda: False):
        self.actions.append(("scroll", x, y, dx, dy))

    def drag(self, points, stopped=lambda: False):
        self.actions.append(("drag", tuple(points)))

    def press(self, keys, stopped=lambda: False):
        self.actions.append(("press", tuple(keys)))

    def type_text(self, text, stopped=lambda: False):
        typed = ""
        for char in text:
            if stopped():
                break
            typed += char
            if self.on_type:
                self.on_type(typed)
        self.actions.append(("type", typed))

    def media(self, key):
        self.actions.append(("media", key))

    def top_windows(self):
        return list(self.windows)

    def is_window(self, hwnd):
        return any(h == hwnd for h, _ in self.windows)

    def window_info(self, hwnd):
        return next(i for h, i in self.windows if h == hwnd)

    def focus(self, hwnd):
        self.actions.append(("focus", hwnd))
        self.front = self.window_info(hwnd)
        return True

    def start_apps(self):
        return list(self.apps)

    def launch(self, path):
        self.actions.append(("launch", path))
        self.windows.insert(0, (99, WindowInfo(pid=7, process="notepad.exe", title="Untitled - Notepad", hwnd=99)))

    def app_window_matches(self, hwnd, path):
        return self.window_info(hwnd).process.lower() == "notepad.exe" and path == "notepad-id"

    def open_url(self, url):
        self.actions.append(("open_url", url))


class ScriptedSurface(Surface):
    """Answers consent prompts as told: "yes", "no" or "hold" (never answers)."""

    def __init__(self, answer: str = "yes"):
        self.answer = answer
        self.asked: list[tuple[str, str]] = []
        self.closed: list[str] = []
        self.cursors: list[tuple] = []
        self.hidden: list[str] = []
        self.rects: list = []
        self.states: list[str] = []
        self.state_details: list[tuple[str, str]] = []
        self.remote: list[tuple] = []
        self.remote_details: list[tuple[str, str]] = []
        self.notices: list[str] = []
        self.joins: list[tuple] = []
        self.can_link: list[bool] = []
        self.link_codes: list[tuple] = []
        self.link_errors: list[str] = []
        self.link_recoveries: list[tuple[str, float | None]] = []

    def show_cursor(self, run, slot, label, x, y, action, glide_ms=320):
        self.cursors.append((run, slot, label, x, y, action))

    def hide_cursor(self, run):
        self.hidden.append(run)

    def ask(self, call_id, prompt, label, slot, answer):
        self.asked.append((call_id, prompt))
        if self.answer != "hold":
            answer(self.answer == "yes")

    def ask_join(self, join_id, name, kind, fingerprint, answer):
        self.joins.append((join_id, name, kind, fingerprint))
        if self.answer != "hold":
            answer(self.answer == "yes")

    def set_can_link(self, can):
        self.can_link.append(can)

    def show_link_code(self, code, seconds):
        self.link_codes.append((code, seconds))

    def link_failed(self, text, *, action="", retry_after=None):
        self.link_errors.append(text)
        self.link_recoveries.append((action, retry_after))

    def close_prompt(self, call_id):
        self.closed.append(call_id)

    def prompt_rects(self):
        return list(self.rects)

    def set_state(self, state, detail=""):
        self.states.append(state)
        self.state_details.append((state, detail))

    def show_remote(self, run, device):
        self.remote.append(("show", run, device))

    def update_remote(self, run, detail):
        self.remote_details.append((run, detail))

    def notice(self, text):
        self.notices.append(text)

    def hide_remote(self, run):
        self.remote.append(("hide", run))


async def direct(fn, *args):
    return fn(*args)


def make_toolbox(surface=None, desktop=None) -> ToolBox:
    toolbox = ToolBox(surface or ScriptedSurface(), desktop=desktop or FakeDesktop(), own_pid=OWN_PID, run_on=direct)
    toolbox.GLIDE_S = 0
    return toolbox


def run(coro, timeout: float = 30) -> Any:
    return asyncio.run(asyncio.wait_for(coro, timeout))


desktop_only = pytest.mark.skipif(os.environ.get("REMY_DESKTOP_TESTS") != "1",
                                  reason="moves the real mouse; set REMY_DESKTOP_TESTS=1")
