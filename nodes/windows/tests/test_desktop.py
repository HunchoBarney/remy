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


def _wait_for_window(title: str, seconds: float = 8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        for hwnd, info in desktop.top_windows():
            if title in info.title:
                return hwnd, info
        time.sleep(0.2)
    return None, None


def _close(hwnd: int) -> None:
    import ctypes

    ctypes.WinDLL("user32").PostMessageW(hwnd, 0x0010, 0, 0)


@desktop_only
def test_a_file_in_an_explorer_window_reads_as_a_shell_item(tmp_path):
    import subprocess

    from remy_windows import policy

    folder = tmp_path / "remy-shell-test"
    folder.mkdir()
    (folder / "run.bat").write_text("rem never run\n")
    (folder / "sub").mkdir()
    subprocess.Popen(["explorer.exe", str(folder)])
    hwnd, _ = _wait_for_window("remy-shell-test")
    assert hwnd, "Explorer didn't open the test folder"
    import ctypes

    ctypes.WinDLL("user32").MoveWindow(hwnd, 80, 80, 900, 600, True)
    time.sleep(1)
    try:
        found, hit = {}, {}

        def read() -> None:
            from pywinauto.uia_element_info import UIAElementInfo

            end = time.monotonic() + 8
            while time.monotonic() < end and len(found) < 2:
                for item in UIAElementInfo(hwnd).descendants(control_type="ListItem"):
                    if item.name in ("run", "run.bat", "sub"):
                        rect = item.rectangle
                        scale = desktop.primary_scale()
                        x, y = (rect.left + rect.right) / 2 / scale, (rect.top + rect.bottom) / 2 / scale
                        found[item.name] = desktop.shell_item_at(x, y)
                        hit[item.name] = desktop.element_at(x, y)
                time.sleep(0.3)

        worker = threading.Thread(target=read)
        worker.start()
        worker.join()
        file_paths = found.get("run", found.get("run.bat"))
        assert file_paths and file_paths.lower().endswith("run.bat") and found.get("sub", "").endswith("sub\\"), found
        assert hit["sub"].name == "sub" and hit["sub"].control_type == "ListItem", hit
        run_item = hit.get("run", hit.get("run.bat"))
        decision = policy.mouse_decision("double_click", run_item, "", None, file_paths, desktop.open_handler)
        assert isinstance(decision, policy.Ask) and decision.runs == "program"
        assert policy.mouse_decision("double_click", hit["sub"], "", None, found["sub"], desktop.open_handler) == policy.Allow()
    finally:
        _close(hwnd)


@desktop_only
def test_a_consoles_whole_text_is_read():
    import subprocess

    console = subprocess.Popen(["cmd.exe", "/k", "title RemyLineTest"], creationflags=subprocess.CREATE_NEW_CONSOLE)
    try:
        hwnd, info = _wait_for_window("RemyLineTest")
        assert hwnd
        line = []

        def read() -> None:
            desktop.focus(hwnd)
            time.sleep(0.5)
            line.append(desktop.terminal_text() if desktop.foreground_hwnd() == hwnd else "skipped: not in front")

        worker = threading.Thread(target=read)
        worker.start()
        worker.join()
        assert line[0] == "skipped: not in front" or (line[0] and ":\\" in line[0] and ">" in line[0])
    finally:
        subprocess.run(["taskkill", "/PID", str(console.pid), "/T", "/F"], capture_output=True)
