"""Checks on the real desktop. They move the mouse only onto Remy's own
prompt and read the screen, so they're opt-in: REMY_DESKTOP_TESTS=1."""

from __future__ import annotations

import os
import threading
import time

from conftest import desktop_only

from remy_windows import desktop


def _qt():
    from PySide6.QtWidgets import QApplication

    desktop.make_dpi_aware()
    return QApplication.instance() or QApplication([])


def _pump(app, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        app.processEvents()
        time.sleep(0.01)


@desktop_only
def test_screenshot_is_the_primary_display_at_logical_size():
    from PIL import Image
    import io

    image = Image.open(io.BytesIO(desktop.screenshot_png()))
    assert image.size == desktop.primary_logical()


@desktop_only
def test_start_menu_lists_notepad():
    assert any(name == "Notepad" for name, _ in desktop.start_apps())


@desktop_only
def test_the_agent_cursor_is_click_through():
    from remy_windows.ui import CursorWindow

    app = _qt()
    cursor = CursorWindow(0, "Search")
    cursor.point_to(400, 400, "move")
    _pump(app, 0.5)
    window = desktop.window_at(400, 400)
    cursor.close()
    assert window is None or window.pid != os.getpid()


@desktop_only
def test_the_consent_prompt_ignores_injected_clicks_and_keys():
    from PySide6.QtCore import QPoint

    from remy_windows.ui import PromptWindow

    app = _qt()
    answers = []
    prompt = PromptWindow("Pressing “Send” sends this to other people. Send it?", "Test", 0, answers.append)
    prompt.show_centered()
    _pump(app, PromptWindow.ARM_S + 0.3)
    yes = prompt.yes
    center = yes.mapToGlobal(QPoint(yes.width() // 2, yes.height() // 2))
    scale = desktop.primary_scale()
    desktop.click(center.x(), center.y())
    _pump(app, 0.6)
    assert answers == []
    front = desktop.foreground()
    if front and front.pid == os.getpid():
        desktop.press(["y"])
        _pump(app, 0.6)
        assert answers == []
    prompt._answered = True
    prompt.close()
    _pump(app, 0.2)
    assert scale > 0


@desktop_only
def test_no_program_can_invoke_the_prompts_answers_through_ui_automation():
    from remy_windows.ui import PromptWindow

    app = _qt()
    answers = []
    prompt = PromptWindow("Send it?", "Test", 0, answers.append)
    prompt.show_centered()
    _pump(app, PromptWindow.ARM_S + 0.3)
    hwnd = int(prompt.winId())
    named: list[str] = []

    def automate() -> None:
        from pywinauto.uia_defines import get_elem_interface
        from pywinauto.uia_element_info import UIAElementInfo

        for element in UIAElementInfo(hwnd).descendants():
            if (element.name or "") not in ("Yes", "Not now"):
                continue
            named.append(element.name)
            try:
                get_elem_interface(element.element, "Invoke").Invoke()
            except Exception:
                pass

    worker = threading.Thread(target=automate)
    worker.start()
    while worker.is_alive():
        _pump(app, 0.05)
    _pump(app, 0.3)
    assert sorted(named) == ["Not now", "Yes"] and answers == []
    prompt._answered = True
    prompt.close()
    _pump(app, 0.2)
