from dataclasses import replace
from types import SimpleNamespace

import pytest
from conftest import FakeDesktop, make_toolbox, run

from remy_windows.policy import Element, Focus, WindowInfo
from remy_windows.tools import Call


async def unexpected_ask(question):
    pytest.fail(f"Unexpected consent prompt: {question}")


def invoke(box, tool, args=None, ask=unexpected_ask, origin=None):
    return run(box.run(Call(id="recovery", tool=tool, args=args or {}, origin=origin), ask))


def computer(box, action, **kwargs):
    return invoke(box, "computer", {"action": action}, **kwargs)


@pytest.mark.parametrize(("tool", "args"), [
    ("unsupported", {}),
    ("computer", {"action": {"type": "click", "x": -5, "y": 1}}),
    ("computer", {"action": {"type": "click", "x": 1, "y": 1, "button": "typo"}}),
    ("computer", {"action": {"type": "scroll", "x": 1, "y": 1, "scroll_y": "inf"}}),
    ("computer", {"action": {"type": "drag", "path": "invalid"}}),
    ("computer", {"action": {"type": "drag", "path": [[5, 5], "invalid", [10, 10]]}}),
    ("computer", {"action": {"type": "keypress", "keys": ["not-a-key"]}}),
    ("media", {"key": "invalid"}),
    ("open_url", {}),
    ("focus_window", {"id": "²"}),
])
def test_invalid_calls_are_repairable_and_never_act(tool, args):
    desktop = FakeDesktop()
    result = invoke(make_toolbox(desktop=desktop), tool, args)
    assert not result.ok and result.code == "invalid_arguments" and result.completion == "not_applied"
    assert not desktop.actions


def test_start_menu_refreshes_a_cached_miss(monkeypatch):
    desktop = FakeDesktop()
    original = desktop.start_apps
    scans = []

    def scan():
        scans.append(True)
        return original()

    monkeypatch.setattr(desktop, "start_apps", scan)
    box = make_toolbox(desktop=desktop)
    assert invoke(box, "open_app", {"name": "Editor"}).code == "app_not_found"
    desktop.apps.append(("Editor", "notepad-id"))
    assert invoke(box, "open_app", {"name": "Editor"}).ok
    assert len(scans) == 2 and desktop.actions == [("launch", "notepad-id")]


def test_app_miss_focuses_the_exact_existing_app_and_file_paths_go_to_explorer():
    desktop = FakeDesktop()
    desktop.apps.clear()
    box = make_toolbox(desktop=desktop)
    result = invoke(box, "open_app", {"name": r"C:\example\note.txt"})
    assert result.code == "use_explorer" and "computer tool in Explorer" in result.error
    assert not desktop.actions
    assert invoke(box, "open_app", {"name": "Notepad"}).ok
    assert desktop.actions == [("focus", 1)]


def test_an_unrelated_new_window_cannot_verify_an_app_launch(monkeypatch):
    desktop = FakeDesktop()
    box = make_toolbox(desktop=desktop)
    box.LAUNCH_WAIT_S = 0
    original_launch = desktop.launch

    def launch_unrelated(path):
        original_launch(path)
        hwnd, info = desktop.windows[0]
        desktop.windows = [(hwnd, replace(info, process="unrelated.exe", title="Google Chrome"))]

    monkeypatch.setattr(desktop, "launch", launch_unrelated)
    result = invoke(box, "open_app", {"name": "Chrome"})
    assert not result.ok and result.code == "launch_unverified" and result.completion == "unknown"
    assert "before attempting another launch" in result.error and desktop.actions == [("launch", "chrome-id")]


def test_windows_app_identity_never_uses_the_title_or_a_matching_basename(monkeypatch):
    from win32com.propsys import propsys

    from remy_windows import desktop

    monkeypatch.setattr(desktop, "_window_app_pid", lambda hwnd: 7)
    monkeypatch.setattr(desktop, "_app_id", lambda pid: "AppFamily!Main")
    monkeypatch.setattr(desktop, "_process_image", lambda pid: r"D:\Trusted\viewer.exe")
    store = SimpleNamespace(GetValue=lambda key: SimpleNamespace(GetValue=lambda: "Generated.Window.ID"))
    monkeypatch.setattr(propsys, "SHGetPropertyStoreForWindow", lambda hwnd, iid: store)
    assert desktop.app_window_matches(1, "appfamily!main")
    assert desktop.app_window_matches(1, "generated.window.id")
    assert desktop.app_window_matches(1, "d:/trusted/viewer.exe")
    assert not desktop.app_window_matches(1, "Fake App Window Title")
    assert not desktop.app_window_matches(1, r"C:\unrelated\viewer.exe")


def test_focus_recovery_distinguishes_stale_id_and_windows_foreground_restriction(monkeypatch):
    desktop = FakeDesktop()
    box = make_toolbox(desktop=desktop)
    assert invoke(box, "focus_window", {"id": 999}).code == "window_not_found"
    assert not desktop.actions
    original = desktop.window_info
    monkeypatch.setattr(desktop, "window_info", lambda hwnd: replace(original(hwnd), pid=99))
    result = invoke(box, "focus_window", {"id": 1})
    assert result.code == "target_changed" and not desktop.actions
    monkeypatch.setattr(desktop, "window_info", original)
    monkeypatch.setattr(desktop, "focus", lambda hwnd: False)
    result = invoke(box, "focus_window", {"id": 1})
    assert result.code == "foreground_required" and result.completion == "unknown"


def test_focus_can_find_a_recreated_window_by_title_but_not_guess_between_matches():
    desktop = FakeDesktop()
    info = replace(desktop.front, hwnd=2)
    desktop.windows = [(2, info)]
    box = make_toolbox(desktop=desktop)
    args = {"id": 1, "title": info.title}
    assert invoke(box, "focus_window", args).ok and desktop.actions == [("focus", 2)]
    desktop.windows.append((3, replace(info, hwnd=3)))
    assert invoke(box, "focus_window", args).code == "window_ambiguous"
    assert desktop.actions == [("focus", 2)]


def test_focus_does_not_inject_alt_into_the_previous_foreground(monkeypatch):
    from remy_windows import desktop

    actions = []
    fake_user32 = SimpleNamespace(IsIconic=lambda hwnd: False, GetForegroundWindow=lambda: 42,
                                  SetForegroundWindow=lambda hwnd: actions.append(("foreground", hwnd)))
    monkeypatch.setattr(desktop, "user32", fake_user32)
    monkeypatch.setattr(desktop, "_send", lambda *events: pytest.fail("focus must not send input"))
    assert desktop.focus(42) and actions == [("foreground", 42)]


@pytest.mark.parametrize("after_input", [False, True])
def test_desktop_failures_redact_errors_and_report_if_input_might_have_landed(after_input, monkeypatch, caplog):
    desktop = FakeDesktop()
    private_detail = "private synthetic exception detail"

    def raise_error(*args):
        if after_input:
            desktop.actions.append(("partial_click",))
        raise OSError(private_detail)

    monkeypatch.setattr(desktop, "click" if after_input else "element_at", raise_error)
    result = computer(make_toolbox(desktop=desktop), {"type": "click", "x": 5, "y": 5})
    assert result.code == ("desktop_action_failed" if after_input else "desktop_observation_failed")
    assert result.completion == ("unknown" if after_input else "not_applied")
    assert len(desktop.actions) == int(after_input)
    assert private_detail not in caplog.text and private_detail not in str(result.message("failure"))


def test_consent_outcomes_never_press_on_expiry_refusal_or_truthy_non_boolean():
    desktop = FakeDesktop()
    desktop.label = "Send"
    box = make_toolbox(desktop=desktop)
    action = {"type": "click", "x": 5, "y": 5}
    for answer, code in [(None, "consent_expired"), (False, "consent_declined"), (1, "consent_declined")]:
        async def decide(question):
            return answer

        result = computer(box, action, ask=decide)
        assert result.code == code and result.completion == "not_applied" and not desktop.actions


def test_consent_is_invalidated_if_the_dialog_meaning_changes():
    desktop = FakeDesktop()
    desktop.label, desktop.dialog = "OK", "Send this draft?"

    async def consent(question):
        assert question.kind == "send"
        desktop.dialog = "Delete the draft?"
        return True

    result = computer(make_toolbox(desktop=desktop), {"type": "click", "x": 5, "y": 5}, ask=consent)
    assert result.code == "target_changed" and result.completion == "not_applied" and not desktop.actions


def test_a_drag_does_not_pass_through_a_protected_window(monkeypatch):
    desktop = FakeDesktop()
    protected = WindowInfo(42, "consent.exe", hwnd=42)
    monkeypatch.setattr(desktop, "window_at", lambda x, y: protected if x == 10 else desktop.at)
    desktop.elements = lambda x, y: Element("Volume", "Thumb" if x == 5 else "Slider")
    result = computer(make_toolbox(desktop=desktop), {"type": "drag", "path": [[5, 5], [10, 10], [15, 15]]})
    assert result.code == "protected_target" and not desktop.actions


def test_browser_results_request_refetch_without_reading_active_url(monkeypatch):
    desktop = FakeDesktop()
    browser = WindowInfo(12, "chrome.exe", title="https://private.example/path - Chrome", hwnd=12)
    desktop.windows = [(12, browser)]
    desktop.front = browser
    desktop.focused = Focus("Address bar", "Edit", "OmniboxViewViews", value="https://private.example/path")
    monkeypatch.setattr(desktop, "front_app", lambda *args: pytest.fail("source verification must not read the browser"))
    box = make_toolbox(desktop=desktop)
    screenshot = computer(box, {"type": "screenshot"})
    opened = invoke(box, "open_url", {"url": "https://www.youtube.com/"})
    listed = invoke(box, "list_windows")
    focused = invoke(box, "focus_window", {"id": 12})
    assert (screenshot.provenance, opened.provenance, listed.provenance, focused.provenance) == (
        "visual_only", "navigation_only", "window_metadata_only", "window_metadata_only")
    assert "source-bearing web tool" in screenshot.text and "source-bearing web tool" in opened.text
    assert all("private.example" not in str(result.message("browser")) for result in (screenshot, opened, listed, focused))
