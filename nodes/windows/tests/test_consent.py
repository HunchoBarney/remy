"""The fail-closed rules from JARA-170's re-review at bd41b27 (S-01 to S-07), the unlabelled-press rule for
remote calls (the Windows side of the Mac's gap 1) and the URL scheme gate everywhere a link can open.
CONSENT.md maps each rule to its tests."""

from __future__ import annotations

import time

import pytest
from conftest import FakeDesktop, make_toolbox, run
from test_protocol import session
from test_review import CHROME, HANDLERS, NOTEPAD, OMNIBOX, call_on, keys, opener

from remy_windows import policy
from remy_windows.policy import Allow, Ask, Deny, Element, Focus, WindowInfo
from remy_windows.tools import CHANGED, REMOTE_PROMPT_MAX, Call

EXPLORER = WindowInfo(pid=30, process="explorer.exe", class_name="CabinetWClass", title="Downloads", hwnd=30)
SAVE_AS = WindowInfo(pid=12, process="Notepad.exe", class_name="#32770", title="Save as", hwnd=32)
FILE_NAME = Focus("File name:", "Edit", "Edit", "1001")
CLICK = {"type": "click", "x": 5, "y": 5}


def asker(log):
    async def ask(question):
        log.append(question)
        return True
    return ask


def click(element, window=NOTEPAD, **kw):
    return policy.mouse_decision("click", element, "", window, None, **kw)


# ---- the unlabelled-press rule ----


@pytest.mark.parametrize("element,window", [
    (Element("", "Button"), NOTEPAD),
    (Element("Send", ""), NOTEPAD),
    (Element("", ""), NOTEPAD),
    (Element("\ue713", "Button"), NOTEPAD),
    (Element("   ", "Custom"), NOTEPAD),
    (Element("Pane", "Pane"), NOTEPAD),
    (Element("image", "Image"), NOTEPAD),
    (Element("Chrome Legacy Window", "Pane"), CHROME),
    (Element("New Tab", "Document"), CHROME),
    (Element("Untitled - Notepad", "Pane"), NOTEPAD),
    (Element("Remote Desktop", "Pane"), WindowInfo(5, "mstsc.exe", "TscShellContainerClass", "box - Remote Desktop")),
    (Element("Send", "Button"), WindowInfo(6, "vmconnect.exe", "", "VM on HOST")),
    (Element("Play", "Button"), WindowInfo(7, "game.exe", "UnityWndClass", "Game")),
])
def test_unlabelled_a_press_on_something_remy_cant_name_asks_as_unnamed(element, window):
    decision = click(element, window)
    assert isinstance(decision, Ask) and decision.runs == "unnamed"


@pytest.mark.parametrize("element,window", [
    (Element("Bold", "Button"), NOTEPAD), (Element("Text editor", "Document"), NOTEPAD),
    (Element("Compose", "Button"), CHROME), (Element("Search results", "Hyperlink"), CHROME),
    (Element("Inbox (3)", "TreeItem"), WindowInfo(8, "olk.exe", "", "Mail")),
])
def test_unlabelled_a_named_control_still_goes_ahead(element, window):
    assert click(element, window) == Allow()


def test_unlabelled_a_named_consequential_press_on_a_remote_screen_keeps_its_question_but_only_here():
    decision = click(Element("Send", "Button"), WindowInfo(6, "mstsc.exe", "TscShellContainerClass", "x"))
    assert isinstance(decision, Ask) and decision.runs == "unnamed" and "sends this" in decision.question
    assert isinstance(click(Element("Empty Recycle Bin", ""), NOTEPAD), Deny)


@pytest.mark.parametrize("names,focus", [
    (["enter"], Focus()), (["enter"], Focus("", "Edit")), (["space"], Focus("", "Button")),
    (["enter"], Focus("", "Custom")), (["space"], Focus("Group", "Group")), (["enter"], Focus("Inbox", "Document")),
])
def test_unlabelled_enter_or_space_on_an_unnamed_control_asks_as_unnamed(names, focus):
    window = CHROME if focus.control_type == "Document" else NOTEPAD
    decision = keys(*names, window=window, focus=focus)
    assert isinstance(decision, Ask) and decision.runs == "unnamed"


def test_unlabelled_space_in_a_text_box_types_and_a_named_field_takes_enter():
    assert keys("space", focus=Focus("", "Edit")) == Allow()
    assert keys("space", window=CHROME, focus=Focus("Inbox", "Document")) == Allow()
    assert keys("enter", focus=Focus("Search", "Edit")) == Allow()
    assert keys("tab", focus=Focus()) == Allow()


def test_unlabelled_a_remote_press_is_refused_and_a_local_one_asks():
    desktop = FakeDesktop()
    desktop.label, desktop.kind = "", "Button"
    asked = []
    result = call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac", ask=asker(asked))
    assert not result.ok and "can't name" in result.error and asked == [] and desktop.actions == []
    result = call_on(make_toolbox(desktop=desktop), CLICK, ask=asker(asked))
    assert result.ok and "can't name for sure" in asked[0] and desktop.actions == [("click", 5.0, 5.0, "left", 1)]
    desktop.actions.clear()
    result = call_on(make_toolbox(desktop=desktop), {"type": "drag", "path": [[5, 5], [50, 50]]}, origin="Mac")
    assert not result.ok and desktop.actions == []
    desktop.focused = Focus()
    result = call_on(make_toolbox(desktop=desktop), {"type": "keypress", "keys": ["enter"]}, origin="Mac")
    assert not result.ok and "can't name" in result.error and desktop.actions == []


def test_unlabelled_a_remote_press_on_a_named_control_goes_ahead():
    desktop = FakeDesktop()
    desktop.label, desktop.kind = "Bold", "Button"
    assert call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac").ok and len(desktop.actions) == 1


def test_unlabelled_the_yes_is_for_the_element_it_named():
    desktop = FakeDesktop()

    async def yes_then_change(question):
        desktop.kind = "Pane"
        return True

    result = call_on(make_toolbox(desktop=desktop), CLICK, ask=yes_then_change)
    assert result.error == CHANGED and desktop.actions == []


# ---- S-01: a file opens quietly only in a known viewer ----


@pytest.mark.parametrize("path", ["C:\\x\\run.py", "C:\\x\\run.pyw", "C:\\x\\a.msc", "C:\\x\\a.chm", "C:\\x\\a.xll",
                                  "C:\\x\\a.inf", "C:\\x\\a.bat", "C:\\x\\a.exe", "C:\\x\\a.unknown", "C:\\x\\noext",
                                  "C:\\x\\a.png|C:\\x\\a.pyw"])
def test_s01_a_file_whose_opener_isnt_a_viewer_asks_as_a_program(path):
    decision = policy.mouse_decision("double_click", Element("run", "ListItem"), "", EXPLORER, path, opener)
    assert isinstance(decision, Ask) and decision.runs == "program"


@pytest.mark.parametrize("path", ["C:\\x\\a.png", "C:\\x\\notes.txt", "C:\\x\\a.pdf", "C:\\x\\sub\\",
                                  "C:\\x\\a.png|C:\\x\\sub\\"])
def test_s01_a_viewer_or_a_folder_opens(path):
    assert policy.mouse_decision("double_click", Element("a", "ListItem"), "", EXPLORER, path, opener) == Allow()


@pytest.mark.parametrize("who", ["wscript.exe", "cscript.exe", "mshta.exe", "powershell.exe", "cmd.exe",
                                 "rundll32.exe", "msiexec.exe", "mmc.exe", "hh.exe", "py.exe", "pyw.exe", "%1", ""])
def test_s01_an_interpreter_never_counts_as_a_viewer(who):
    assert policy.opens_a_program("C:\\x\\notes.txt", lambda extension: who)


def test_s01_a_viewer_counts_only_for_the_types_it_shows():
    assert policy.opens_a_program("C:\\x\\a.inf", lambda extension: "notepad.exe")
    for extension in (".html", ".htm", ".svg", ".xml", ".mht", ".url"):
        assert policy.opens_a_program("C:\\x\\a" + extension, lambda _: "chrome|chrome.exe"), extension
    assert not policy.opens_a_program("C:\\x\\a.pdf", lambda extension: "chrome.exe")
    assert policy.opens_a_program("C:\\x\\a.txt")


def test_s01_enter_on_a_selected_pyw_asks_and_a_remote_one_is_refused():
    item = Focus("run", "ListItem", "UIItem", shell_item=True, item_path="C:\\x\\run.pyw")
    decision = keys("enter", window=EXPLORER, focus=item, handler=opener)
    assert isinstance(decision, Ask) and decision.runs == "program"
    desktop = FakeDesktop()
    desktop.at, desktop.label, desktop.kind, desktop.item = EXPLORER, "run", "ListItem", "C:\\x\\run.pyw"
    desktop.handlers = dict(HANDLERS)
    result = call_on(make_toolbox(desktop=desktop), {"type": "double_click", "x": 5, "y": 5}, origin="Mac")
    assert not result.ok and "program" in result.error and desktop.actions == []
    desktop.item = "C:\\x\\photo.png"
    assert call_on(make_toolbox(desktop=desktop), {"type": "double_click", "x": 5, "y": 5}, origin="Mac").ok


@pytest.mark.parametrize("name", ["run.pyw", "run.py", "a.msc", "a.chm", "a.inf", "a.xll", "a.html"])
def test_s01_saving_as_a_type_no_viewer_opens_asks(name):
    decision = policy.type_decision(name, FILE_NAME, SAVE_AS, handler=opener)
    assert isinstance(decision, Ask) and decision.runs == "program"


# ---- S-02 and S-03: menus ----

FILE_DIALOG_MENU = WindowInfo(12, "notepad.exe", "#32768", hwnd=40)


@pytest.mark.parametrize("verb", ["Open", "Run", "Open with", "Run as administrator"])
def test_s02_open_in_any_menu_asks_as_a_program_by_click_and_by_enter(verb):
    item = Element(verb, "MenuItem", container="Menu")
    for window in [FILE_DIALOG_MENU, WindowInfo(30, "explorer.exe", "SomethingElse", hwnd=41)]:
        decision = click(item, window)
        assert isinstance(decision, Ask) and decision.runs == "program", window
    focused = Focus(verb, "MenuItem", container="Menu", menu_class="#32768")
    for chord in (["enter"], ["space"]):
        decision = keys(*chord, window=WindowInfo(12, "notepad.exe", "#32770", "Open", hwnd=12), focus=focused)
        assert isinstance(decision, Ask) and decision.runs == "program"


def test_s02_any_item_of_a_menu_remy_doesnt_know_asks_unless_only_folders_are_selected():
    decision = click(Element("Properties", "MenuItem", container="Menu"), WindowInfo(9, "app.exe", "Unknown_Popup"))
    assert isinstance(decision, Ask) and decision.runs == "program"
    assert keys("enter", focus=Focus("Properties", "MenuItem", container="Menu")).runs == "program"
    assert click(Element("Properties", "MenuItem", container="Menu"), FILE_DIALOG_MENU) == Allow()
    assert click(Element("Open", "MenuItem"), FILE_DIALOG_MENU, selection="C:\\x\\sub\\|C:\\y\\") == Allow()
    assert click(Element("Open", "MenuItem"), FILE_DIALOG_MENU, selection="C:\\x\\sub\\|C:\\y\\a.bat").runs == "program"
    assert click(Element("File", "MenuItem", container="MenuBar"), NOTEPAD) == Allow()


def test_s02_a_remote_enter_or_click_on_open_is_refused():
    desktop = FakeDesktop()
    desktop.focused = Focus("Open", "MenuItem", container="Menu", menu_class="#32768")
    result = call_on(make_toolbox(desktop=desktop), {"type": "keypress", "keys": ["enter"]}, origin="Mac")
    assert not result.ok and "program" in result.error and desktop.actions == []
    desktop.at, desktop.label, desktop.kind = FILE_DIALOG_MENU, "Open", "MenuItem"
    result = call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac")
    assert not result.ok and desktop.actions == []
    desktop.selection = "C:\\x\\sub\\"
    assert call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac").ok


def test_s03_a_menu_accelerator_is_only_this_pcs_to_approve_and_names_the_item():
    decision = keys("o", window=EXPLORER, focus=Focus("Open", "MenuItem"))
    assert isinstance(decision, Ask) and decision.runs == "program" and "\u201cOpen\u201d" in decision.question
    desktop = FakeDesktop()
    desktop.front, desktop.focused = EXPLORER, Focus("Open", "MenuItem")
    result = call_on(make_toolbox(desktop=desktop), {"type": "keypress", "keys": ["o"]}, origin="Mac")
    assert not result.ok and desktop.actions == []


# ---- S-06: names Windows rewrites ----


@pytest.mark.parametrize("name", ["run.bat.", "run.bat::$DATA", "run.bat:x", "run.bat  ", "RUN.BAT. . ",
                                  "C:\\x\\run.bat.", "C:run.bat"])
def test_s06_a_name_windows_saves_as_runnable_asks(name):
    decision = policy.type_decision(name, FILE_NAME, SAVE_AS, handler=opener)
    assert isinstance(decision, Ask) and decision.runs == "program", name


def test_s06_an_unread_box_judges_the_typed_part_and_a_remote_save_is_refused():
    decision = policy.type_decision(".bat", FILE_NAME, SAVE_AS, handler=opener)
    assert isinstance(decision, Ask) and decision.runs == "program"
    assert policy.type_decision("notes", FILE_NAME, SAVE_AS, handler=opener) == Allow()
    desktop = FakeDesktop()
    desktop.front, desktop.focused = SAVE_AS, FILE_NAME
    result = call_on(make_toolbox(desktop=desktop), {"type": "type", "text": "run.bat."}, origin="Mac")
    assert not result.ok and "program" in result.error and desktop.actions == []


# ---- S-04: a question too long to relay ----


def test_s04_a_remote_question_longer_than_the_brain_relays_is_refused():
    asked = []
    toolbox = make_toolbox()
    remote, local = Call(id="c", tool="computer", origin="Mac"), Call(id="c", tool="computer")
    stop, _ = run(toolbox._decide(Ask("x" * (REMOTE_PROMPT_MAX + 1)), asker(asked), remote))
    assert stop is not None and not stop.ok and asked == []
    stop, _ = run(toolbox._decide(Ask("x" * REMOTE_PROMPT_MAX), asker(asked), remote))
    assert stop is None and len(asked) == 1
    stop, _ = run(toolbox._decide(Ask("x" * 1000), asker(asked), local))
    assert stop is None and len(asked) == 2


# ---- S-07: from ----


@pytest.mark.parametrize("origin", [True, {}, 0, ["Mac"]])
def test_s07_a_from_that_isnt_a_string_counts_as_remote(origin):
    async def body():
        async with session() as (brain, node, surface, desktop):
            desktop.label = ""
            await brain.send({"type": "call", "id": "x1", "tool": "computer", "run": "r1", "from": origin,
                              "args": {"action": CLICK}})
            result = await brain.result("x1")
            assert not result["ok"] and "can't name" in result["error"] and desktop.actions == []
            assert ("show", "r1", "other device") in surface.remote
    run(body())


# ---- URLs: only http and https, from any tool and in the address bar ----

REFUSED_LINKS = ["search-ms:query=x&crumb=location:\\\\evil\\share", "ms-msdt:/id PCWDiagnostic", "ms-msdt:x",
                 "file:///C:/Windows/System32/calc.exe", "file://host/share/x", "ms-settings:privacy", "mailto:a@b.c",
                 "shell:startup", "vscode://file/c:/x", "ms-word:ofe|u|https://x/y.docx", "steam://run/1",
                 "\\\\host\\share\\x.exe", "//host/share", "C:\\Windows\\System32", "C:/Windows", "Windows\\System32",
                 "relative/path.html", "javascript:alert(1)", "data:text/html,x", "about:blank", "res://x.dll/1"]


@pytest.mark.parametrize("url", REFUSED_LINKS)
def test_url_only_http_and_https_open(url):
    assert isinstance(policy.url_decision(url), Deny)
    desktop = FakeDesktop()
    result = run(make_toolbox(desktop=desktop).run(Call(id="c", tool="open_url", args={"url": url}), None))
    assert not result.ok and desktop.actions == []


@pytest.mark.parametrize("text", [link for link in REFUSED_LINKS if link != "relative/path.html"] + ["file:///C:/Program Files/x.exe", "search-ms:query=a b",
                                                  "ms-msdt:/id PCWDiagnostic /skip force"])
def test_url_the_address_bar_applies_the_same_rule_typed_or_entered(text):
    assert isinstance(policy.type_decision(text, OMNIBOX, CHROME), Deny), text
    entered = Focus(OMNIBOX.name, OMNIBOX.control_type, OMNIBOX.class_name, value=text)
    assert isinstance(keys("enter", window=CHROME, focus=entered), Deny), text


def test_url_an_address_bar_remy_cant_read_is_only_this_pcs_to_approve():
    unread = Focus(OMNIBOX.name, OMNIBOX.control_type, OMNIBOX.class_name, value=None)
    decision = keys("enter", window=CHROME, focus=unread)
    assert isinstance(decision, Ask) and decision.runs == "program"
    searched = Focus(OMNIBOX.name, OMNIBOX.control_type, OMNIBOX.class_name, value="weather in sf")
    assert keys("enter", window=CHROME, focus=searched) == Allow()
    assert policy.type_decision("https://www.google.com/search?q=x", OMNIBOX, CHROME) == Allow()


# ---- X-01: drags ----


def drag_on(desktop, origin=None, ask=None):
    kwargs = {"origin": origin} if ask is None else {"origin": origin, "ask": ask}
    return call_on(make_toolbox(desktop=desktop), {"type": "drag", "path": [[5, 5], [500, 500]]}, **kwargs)


def two_points(desktop, start, end, start_item=None, end_item=None):
    desktop.elements = lambda x, y: start if x < 100 else end
    desktop.items = lambda x, y: start_item if x < 100 else end_item


@pytest.mark.parametrize("end_item,target", [("C:\\Windows\\py.exe", "py.exe"), ("C:\\x\\run.bat", "run.bat"),
                                             ("C:\\x\\notes.txt", "notes"), ("C:\\x\\sub\\", "sub"), (None, "Startup"),
                                             (None, "Inbox")])
def test_x01_dragging_a_file_asks_names_the_target_and_is_refused_remotely(end_item, target):
    desktop = FakeDesktop()
    desktop.at = EXPLORER
    two_points(desktop, Element("notes.txt", "ListItem"), Element(target, "ListItem"), "C:\\x\\notes.txt", end_item)
    asked = []
    result = drag_on(desktop, origin="Mac")
    assert not result.ok and "program" in result.error and desktop.actions == []
    assert drag_on(desktop, ask=asker(asked)).ok and f"\u201c{target}\u201d" in asked[0]


def test_x01_a_drag_that_ends_on_a_file_asks_and_one_between_named_controls_goes_ahead():
    decision = policy.drop_decision(None, "C:\\Windows\\py.exe", None, Element("py.exe", "ListItem"), EXPLORER)
    assert isinstance(decision, Ask) and decision.runs == "program"
    assert policy.drop_decision(None, None, None, Element("Volume", "Slider"), NOTEPAD) == Allow()
    assert policy.drop_decision(None, "C:\\x\\sub\\", None, Element("sub", "ListItem"), EXPLORER) == Allow()
    assert policy.drop_decision(None, None, None, Element("", "Pane"), NOTEPAD).runs == "unnamed"
    desktop = FakeDesktop()
    two_points(desktop, Element("Volume", "Thumb"), Element("Volume", "Slider"))
    assert drag_on(desktop, origin="Mac").ok and len(desktop.actions) == 1


# ---- X-02: every menu item while a file is selected ----

VBS = "C:\\x\\a.vbs"
EXPLORER_MENU = WindowInfo(30, "explorer.exe", "#32768", hwnd=42)


@pytest.mark.parametrize("label,container", [
    ("Open with Command Prompt", "Menu"), ("Test", "Menu"), ("Repair", "Menu"), ("Install", "Menu"), ("Edit", "Menu"),
    ("Run in Sandbox", "Menu"), ("Python", "Open with"), ("Notepad", "Open with"), ("Mail recipient", "Send to"),
    ("Nearby sharing", "Share"), ("Open in Terminal", "Menu"), ("Print", "Menu"),
])
def test_x02_while_a_file_is_selected_every_menu_item_but_a_few_asks_by_click_and_by_enter(label, container):
    item = Element(label, "MenuItem", container="Menu", container_name=container)
    for window in (FILE_DIALOG_MENU, EXPLORER_MENU):
        decision = click(item, window, selection=VBS)
        assert isinstance(decision, Ask) and decision.runs == "program", window
    focused = Focus(label, "MenuItem", container="Menu", container_name=container, menu_class="#32768")
    dialog = WindowInfo(12, "notepad.exe", "#32770", "Open", hwnd=12)
    for owner, selection in ((dialog, ""), (EXPLORER, VBS)):
        decision = keys("enter", window=owner, focus=focused, selection=selection)
        assert isinstance(decision, Ask) and decision.runs == "program", owner


@pytest.mark.parametrize("label", ["Copy", "Cut", "Rename", "Properties", "New folder", "View", "Sort by", "Refresh"])
def test_x02_the_harmless_few_go_ahead(label):
    item = Element(label, "MenuItem", container="Menu")
    assert click(item, EXPLORER_MENU, selection=VBS) == Allow()
    dialog = WindowInfo(12, "notepad.exe", "#32770", "Open", hwnd=12)
    assert keys("enter", window=dialog, focus=Focus(label, "MenuItem", container="Menu", menu_class="#32768"),
                selection="") == Allow()


def test_x02_open_with_send_to_and_share_ask_even_for_folders_and_paste_keeps_its_question():
    for label, container in (("Open with", "Menu"), ("Compressed (zipped) folder", "Send to"), ("Share", "Menu")):
        decision = click(Element(label, "MenuItem", container="Menu", container_name=container), EXPLORER_MENU,
                         selection="C:\\x\\sub\\")
        assert decision.runs == "program", label
    assert click(Element("Paste", "MenuItem", container="Menu"), EXPLORER_MENU, selection=VBS).question == (
        policy.PASTE_QUESTION)


def test_x02_explorers_command_bar_asks_while_a_file_is_selected():
    bar = lambda label: Element(label, "Button", container="ToolBar")
    assert click(bar("Share"), EXPLORER, selection=VBS).runs == "program"
    assert click(bar("Set as background"), EXPLORER, selection="C:\\x\\a.png").runs == "program"
    assert click(bar("Copy"), EXPLORER, selection=VBS) == Allow()
    assert click(bar("Set as background"), EXPLORER, selection="C:\\x\\sub\\") == Allow()
    desktop = FakeDesktop()
    desktop.at, desktop.front, desktop.label, desktop.kind, desktop.selection = EXPLORER, EXPLORER, "Rotate right", "Button", VBS
    result = call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac")
    assert not result.ok and desktop.actions == []


# ---- X-03: one click can open ----


def test_x03_a_single_left_click_on_a_file_counts_as_opening_it():
    item = Element("run", "ListItem")
    decision = policy.mouse_decision("click", item, "", EXPLORER, "C:\\x\\run.bat", opener)
    assert isinstance(decision, Ask) and decision.runs == "program"
    assert policy.mouse_decision("click", item, "", EXPLORER, "C:\\x\\run.bat", opener, button="right") == Allow()
    assert policy.mouse_decision("click", item, "", EXPLORER, "C:\\x\\a.png", opener) == Allow()
    desktop = FakeDesktop()
    desktop.at, desktop.label, desktop.kind, desktop.item = EXPLORER, "run", "ListItem", "C:\\x\\run.bat"
    result = call_on(make_toolbox(desktop=desktop), CLICK, origin="Mac")
    assert not result.ok and desktop.actions == []


# ---- Y-01: what Remy typed stays with its terminal until Enter ----

TERMINAL_W = WindowInfo(10, "WindowsTerminal.exe", "CASCADIA_HOSTING_WINDOW_CLASS", "PowerShell", hwnd=10)


def terminal_desktop():
    desktop = FakeDesktop()
    desktop.front, desktop.focused = TERMINAL_W, Focus("PowerShell", "Text", "TermControl")
    desktop.windows.append((10, TERMINAL_W))
    return desktop


def test_y01_type_click_type_shows_everything_remy_typed():
    desktop, asked = terminal_desktop(), []
    toolbox = make_toolbox(desktop=desktop)
    assert call_on(toolbox, {"type": "type", "text": "git log "}, ask=asker(asked)).ok
    desktop.label = "PowerShell"
    assert call_on(toolbox, CLICK, ask=asker(asked)).ok
    assert call_on(toolbox, {"type": "keypress", "keys": ["home"]}, ask=asker(asked)).ok
    assert call_on(toolbox, {"type": "type", "text": "--oneline"}, ask=asker(asked)).ok
    desktop.focused = Focus("Ubuntu", "Text", "TermControl")
    assert call_on(toolbox, {"type": "keypress", "keys": ["enter"]}, ask=asker(asked)).ok
    assert "\u201cgit log --oneline\u201d" in asked[-1]
    assert call_on(toolbox, {"type": "type", "text": "ls"}, ask=asker(asked)).ok
    assert call_on(toolbox, {"type": "keypress", "keys": ["enter"]}, ask=asker(asked)).ok
    assert "\u201cls\u201d" in asked[-1]


def test_y01_the_200_character_cap_and_the_deny_check_hold_across_calls_and_clicks():
    desktop = terminal_desktop()
    toolbox = make_toolbox(desktop=desktop)
    desktop.label = "PowerShell"
    for _ in range(3):
        assert call_on(toolbox, {"type": "type", "text": "a" * 60}).ok
        assert call_on(toolbox, CLICK).ok
    result = call_on(toolbox, {"type": "type", "text": "b" * 30})
    assert not result.ok and "Run it yourself" in result.error
    result = call_on(toolbox, {"type": "keypress", "keys": ["enter"]})
    assert result.ok
    assert call_on(toolbox, {"type": "type", "text": "history "}).ok
    assert call_on(toolbox, CLICK).ok
    result = call_on(toolbox, {"type": "type", "text": "-c"})
    assert not result.ok and "Refused" in result.error


def test_y01_a_closed_terminal_forgets_what_was_typed_there():
    desktop = terminal_desktop()
    toolbox = make_toolbox(desktop=desktop)
    assert call_on(toolbox, {"type": "type", "text": "git push"}).ok
    other = WindowInfo(11, "cmd.exe", "ConsoleWindowClass", "cmd", hwnd=11)
    desktop.front = other
    desktop.windows = [(1, NOTEPAD), (11, other)]
    assert call_on(toolbox, {"type": "type", "text": "dir"}).ok
    assert 10 not in toolbox._typed and toolbox._typed[11] == "dir"


# ---- Y-02: drops into folders Windows runs things from ----


@pytest.mark.parametrize("folder", [
    "C:\\Users\\k\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup",
    "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\",
    "C:\\Users\\k\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu", "C:\\Windows\\System32\\Tasks",
    "C:\\Windows", "c:\\windows\\system32", "C:\\Program Files\\App", "C:\\Program Files (x86)", "",
])
def test_y02_a_drop_from_any_app_into_a_folder_windows_runs_from_asks(folder):
    end = Element("Items View", "List")
    decision = policy.drop_decision(None, None, folder, end, EXPLORER)
    assert isinstance(decision, Ask) and decision.runs == "program", folder
    item = policy.drop_decision(None, folder.rstrip("\\") + "\\" if folder else "", None, Element("x", "ListItem"),
                                EXPLORER)
    assert isinstance(item, Ask), folder
    desktop = FakeDesktop()
    two_points(desktop, Element("download.exe", "Button"), end)
    desktop.at, desktop.folder = EXPLORER, folder
    result = drag_on(desktop, origin="Mac")
    assert not result.ok and desktop.actions == []


def test_y02_a_drop_from_a_browser_into_an_ordinary_folder_stays_quiet():
    end = Element("Items View", "List")
    assert policy.drop_decision(None, None, "C:\\Users\\k\\Downloads", end, EXPLORER) == Allow()
    assert policy.drop_decision(None, "C:\\Users\\k\\Documents\\", None, Element("Documents", "ListItem"),
                                EXPLORER) == Allow()


# ---- every asking tells the brain its kind ----


@pytest.mark.parametrize("decision,kind", [
    (policy.press_decision("Send"), "send"), (policy.press_decision("Submit"), "send"),
    (policy.press_decision("Delete"), "delete"), (policy.press_decision("Move to Recycle Bin"), "delete"),
    (policy.press_decision("Buy now"), "pay"), (policy.press_decision("Subscribe"), "pay"),
    (policy.press_decision("Place order"), "pay"), (policy.press_decision("Sign out"), "other"),
    (policy.press_decision("Paste"), "other"), (policy.press_decision("OK", "Delete 3 items?"), "delete"),
    (keys("ctrl", "enter"), "send"), (keys("alt", "s"), "send"), (keys("shift", "delete"), "delete"),
    (keys("enter", focus=Focus("Message", "Edit")), "send"), (keys("ctrl", "v"), "other"),
    (keys("enter", window=TERMINAL_W, focus=Focus("PowerShell", "Text")), "other"),
    (keys("f5", window=WindowInfo(1, "code.exe")), "other"),
    (keys("o", focus=Focus("Open", "MenuItem")), "other"),
    (policy.mouse_decision("double_click", Element("run", "ListItem"), "", EXPLORER, "C:\\x\\run.bat"), "other"),
    (click(Element("Open", "MenuItem", container="Menu"), FILE_DIALOG_MENU), "other"),
    (policy.drop_decision("C:\\x\\a.txt", None, None, Element("py.exe", "ListItem"), EXPLORER), "other"),
    (policy.type_decision("run.bat", FILE_NAME, SAVE_AS), "other"), (policy.url_decision("https://example.com"), "other"),
    (click(Element("", "Button")), "pay"), (click(Element("Send", "Button"), WindowInfo(5, "mstsc.exe")), "send"),
])
def test_every_question_carries_the_kind_the_brain_is_told(decision, kind):
    assert isinstance(decision, Ask) and decision.kind == kind


@pytest.mark.parametrize("origin", [None, "Mac"])
@pytest.mark.parametrize("label,kind", [("Send", "send"), ("Delete", "delete"), ("Buy now", "pay"), ("Paste", "other")])
def test_every_asking_sets_a_kind(origin, label, kind):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        async with session("yes", desktop) as (brain, _, surface, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1", origin=origin)
            if origin is None and kind == "pay":
                assert (await brain.result(call_id))["error"] == "declined"
                assert not surface.asked
                return
            asking = await brain.asking(call_id)
            assert asking["kind"] == kind and (("prompt" in asking) == bool(origin))
    run(body())


# ---- Z-02: account and permission presses are "pay" when another device asks ----

ACCOUNT_AND_PERMISSION = ["Install", "Open anyway", "Grant", "Change password", "Sign out", "Account settings"]


@pytest.mark.parametrize("label", ACCOUNT_AND_PERMISSION)
def test_z02_a_local_account_or_permission_press_is_other(label):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        async with session("yes", desktop) as (brain, _, surface, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1")
            asking = await brain.asking(call_id)
            assert asking["kind"] == "other" and surface.asked
    run(body())


@pytest.mark.parametrize("label", ACCOUNT_AND_PERMISSION)
def test_z02_a_remote_account_or_permission_press_is_pay(label):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        async with session("yes", desktop) as (brain, _, surface, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1", origin="Mac")
            asking = await brain.asking(call_id)
            assert asking["kind"] == "pay" and label in asking["prompt"] and surface.asked == []
    run(body())


def test_z02_other_remote_presses_keep_their_kind():
    assert policy.press_decision("Paste").remote_kind == "" and policy.press_decision("Send").remote_kind == ""
    assert policy.press_decision("Grant").remote_kind == "pay"


# ---- remy#173: app and host on every asking ----

@pytest.mark.parametrize("origin", [None, "Mac"])
def test_an_asking_names_the_front_app_and_leaves_out_host_outside_a_browser(origin):
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("yes", desktop) as (brain, _, _, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1", origin=origin)
            asking = await brain.asking(call_id)
            assert asking["app"] == "Notepad.exe" and "host" not in asking
    run(body())


@pytest.mark.parametrize("origin", [None, "Mac"])
def test_an_asking_in_a_browser_carries_the_page_host(origin):
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        desktop.front = desktop.at = WindowInfo(pid=9, process="chrome.exe", class_name="Chrome_WidgetWin_1",
                                                title="Shop", hwnd=1)
        desktop.host = "xn--bcher-kva.de"
        async with session("yes", desktop) as (brain, _, _, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1", origin=origin)
            asking = await brain.asking(call_id)
            assert asking["app"] == "chrome.exe" and asking["host"] == "xn--bcher-kva.de"
    run(body())


@pytest.mark.parametrize("label", ["Checkout", "Payment", "Purchase", "Subscription", "Send money"])
def test_local_payment_cannot_be_approved_by_a_tap(label):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        async with session("yes", desktop) as (brain, _, surface, _):
            result = await brain.run_call("computer", {"action": CLICK})
            assert result["ok"] is False and result["error"] == "declined"
            assert not surface.asked and not desktop.actions
            assert any("Windows Hello" in notice for notice in surface.notices)
    run(body())


def test_local_payment_context_is_not_downgraded_by_a_generic_button_or_keyboard_path():
    focus = Focus("Allow", "Button")
    context = "Start a paid subscription?"
    for decision in (policy.press_decision(focus.name, context),
                     policy.keypress_decision(["ctrl", "enter"], focus, NOTEPAD, context),
                     policy.type_decision("name\n", focus, NOTEPAD, context=context)):
        assert isinstance(decision, Ask) and decision.kind == "pay"


@pytest.mark.parametrize("text,host", [
    ("Example.COM/path", "example.com"), ("https://b\u00fccher.de/x", "xn--bcher-kva.de"),
    ("http://Shop.Example.com.:8443/a", "shop.example.com"), ("localhost:8080", "localhost"),
    ("about:blank", None), ("chrome://settings", None), ("file:///C:/x.txt", None), ("search words here", None),
    ("", None), (None, None),
    ("evil.com\\@mail.google.com", "evil.com"), ("https://evil.com\\@mail.google.com/", "evil.com"),
    ("https:\\\\evil.com\\x", "evil.com"), ("http://a.com\\.b.com@c.com", "a.com"),
])
def test_the_page_host_is_lowercase_punycode_or_left_out(text, host):
    assert policy.page_host(text) == host


def test_aa01_page_host_and_the_link_gate_split_urls_the_same_way():
    assert policy.web_split("https://evil.com\\@mail.google.com/").hostname == "evil.com"
    assert policy.web_split(" \thttps://Exa\nmple.com/a ").hostname == "example.com"
    assert policy.web_split("file:\\\\x").scheme == "file"
    assert isinstance(policy.url_decision("https://evil.com\\@mail.google.com"), Deny)


def test_aa02_an_asking_names_the_window_the_step_acts_on_not_the_foreground():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        target = desktop.at
        desktop.front = WindowInfo(pid=9, process="chrome.exe", class_name="Chrome_WidgetWin_1", title="x", hwnd=777)
        async with session("yes", desktop) as (brain, _, _, _):
            call_id = await brain.call("computer", {"action": CLICK}, run="r1")
            asking = await brain.asking(call_id)
            assert asking["app"] == target.process != "chrome.exe"
    run(body())


# ---- Z-01, Z-04: drops onto the nav pane, more folders Windows runs things from ----

@pytest.mark.parametrize("window", [EXPLORER, SAVE_AS])
def test_z01_a_drop_onto_a_nav_pane_folder_asks(window):
    decision = policy.drop_decision(None, None, None, Element("Startup", "TreeItem"), window)
    assert isinstance(decision, Ask) and decision.runs == "program" and "Startup" in decision.question


def test_z01_a_tree_item_outside_the_shell_is_judged_as_a_press():
    assert policy.drop_decision(None, None, None, Element("Chapter 1", "TreeItem"), NOTEPAD) == Allow()


@pytest.mark.parametrize("folder", [
    "C:\\Users\\k\\Documents\\PowerShell", "C:\\Users\\k\\Documents\\WindowsPowerShell\\Modules",
    "C:\\Users\\k\\AppData\\Local\\Microsoft\\WindowsApps",
])
def test_z04_powershell_profiles_and_windowsapps_run_things(folder):
    assert policy.runs_from_here(folder)
    assert isinstance(policy.drop_decision(None, None, folder, Element("Items View", "List"), EXPLORER), Ask)


def test_z04_an_ordinary_documents_folder_does_not():
    assert not policy.runs_from_here("C:\\Users\\k\\Documents\\Notes")


def test_a_question_without_a_kind_is_told_as_pay():
    from remy_windows.node import asking_kind
    from remy_windows.tools import Question

    assert asking_kind("Press it?") == "pay" and asking_kind(Question("x", "send")) == "send"
    assert asking_kind(Question("x", "transfer")) == "pay" and Ask("x").kind == "pay"


def test_z03_the_working_from_name_is_cleaned_like_the_prompt():
    async def body():
        desktop = FakeDesktop()
        async with session("yes", desktop) as (brain, _, surface, _):
            await brain.run_call("computer", {"action": {"type": "screenshot"}}, run="r1",
                                 origin="Mac\u202e\u200b\nlap" + "x" * 50)
            assert ("show", "r1", "Mac lap" + "x" * 23) in surface.remote
    run(body())


def test_y03_the_device_name_is_cleaned_like_the_prompt():
    async def body():
        async with session("hold") as (brain, _, surface, _):
            labels = []
            surface.ask = lambda call_id, prompt, label, slot, answer: labels.append(label)
            await brain.send({"type": "confirm", "id": "k1", "kind": "other", "remote": True, "prompt": "On your Mac: Send?",
                              "device": "Mac\u202e\u200b\nlap" + "x" * 50, "target": "a" * 64, "action": "b" * 64,
                              "tier": "ordinary", "expires_at": time.time() + 60})
            await brain.until(lambda: labels)
            assert labels == ["Mac lap" + "x" * 23]
    run(body())
