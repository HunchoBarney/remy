"""What the node refuses or asks about, whatever the brain says.

Mirrors nodes/mac's CuaPolicy, Consequence and TypedPayloadDeny: the never
list refuses outright, a consequential press asks the person on this PC,
and a press with no name goes ahead (screenshots name what the model
clicks). Everything here is pure so it can be tested without a desktop.

The node never receives the person's spoken words, only the brain's calls,
and text read from the screen is data. So nothing here can be satisfied by
"the person's words named it": every consequential step asks.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urlsplit


@dataclass(frozen=True)
class Allow:
    pass


@dataclass(frozen=True)
class Deny:
    reason: str


@dataclass(frozen=True)
class Ask:
    question: str
    # "command": Enter where it runs a command line, which a remote yes may approve only when the question
    # shows the whole line. "program": opening a file that runs, or an IDE's run or debug, which only a
    # yes on this PC approves.
    runs: str = ""


Decision = Allow | Deny | Ask
ALLOW = Allow()


def normalize(text: str) -> str:
    """Lowercase, every non-alphanumeric run becomes one space."""
    return " ".join(re.sub(r"[^0-9a-z]+", " ", text.lower()).split())


# ---- the never list (CuaPolicy.deniedPatterns, plus Windows spellings) ----

DENIED_PATTERNS = [
    "empty trash", "empty recycle bin", "erase all content", "erase disk", "erase this mac",
    "delete permanently", "permanently delete", "format disk", "factory reset", "reset this pc",
    "reset all settings", "transfer money", "wire transfer", "delete account",
    "close account", "allow remote access", "share my screen", "turn off filevault",
    "turn off bitlocker", "disable sip", "enter recovery", "anydesk", "teamviewer", "screenconnect",
    "connectwise control", "quick assist", "logmein", "gotoassist", "ultraviewer",
    "rustdesk", "request remote control", "give control", "gift card", "bitcoin atm",
    "crypto atm", "western union", "rm -rf", "mkfs", ":(){",
]
_NORMALIZED_DENIED = [(normalize(p), p) for p in DENIED_PATTERNS if normalize(p)]


def denied_phrase(text: str) -> str | None:
    words = " " + normalize(text) + " "
    for match, display in _NORMALIZED_DENIED:
        if " " + match + " " in words:
            return display
    return None


def never_reason(*texts: str | None) -> str | None:
    hit = denied_phrase(" ".join(t for t in texts if t))
    return f"Refused: '{hit}' is never done for you, even with a yes." if hit else None


# ---- consequential controls (Consequence.swift) ----

CONSEQUENCE_PHRASES: list[tuple[str, list[str]]] = [
    ("pay", ["send payment", "send money", "transfer", "pay now", "buy now", "purchase now", "place order",
             "place your order", "confirm purchase", "checkout", "check out", "purchase", "subscribe", "donate", "pay"]),
    ("account", ["sign out", "log out", "sign in", "log in", "change password", "remove device"]),
    ("restart", ["update now", "upgrade now", "restart now", "install and restart", "restart", "shut down",
                 "update and restart", "update and shut down"]),
    ("send", ["reply all", "send", "reply", "post", "share", "forward", "submit"]),
    ("delete", ["move to trash", "move to recycle bin", "delete", "remove", "erase", "reset"]),
    ("call", ["facetime", "call", "start video", "join call"]),
    ("permission", ["allow", "install", "open anyway", "run anyway", "grant"]),
]


def consequence_of(label: str) -> str | None:
    text = re.sub(r"(?i)\bhref=\S+", " ", label)
    words = " " + normalize(text) + " "
    for kind, phrases in CONSEQUENCE_PHRASES:
        for phrase in phrases:
            if " " + normalize(phrase) + " " in words:
                return kind
    return None


def question(kind: str, target: str) -> str:
    name = f"\u201c{target.strip()[:60] or kind}\u201d"
    return {
        "pay": f"Pressing {name} spends money. Do you want Remy to press it?",
        "account": f"Pressing {name} changes your account. Do you want Remy to press it?",
        "send": f"Pressing {name} sends this to other people. Send it?",
        "delete": f"Pressing {name} deletes or erases something. Do you want Remy to press it?",
        "call": f"Pressing {name} starts a call. Call now?",
        "permission": f"Pressing {name} gives an app new access to your PC. Do you want Remy to press it?",
        "restart": f"Pressing {name} restarts or shuts down your PC, and anything you haven't saved could be lost. "
                   "Do you want Remy to press it?",
    }[kind]


COMPOSE_WORDS = ["message", "reply", "compose", "chat", "comment", "post", "email", "mail", "subject", "tweet"]


def is_compose_field(label: str) -> bool:
    words = " " + normalize(label) + " "
    return any(f" {w} " in words for w in COMPOSE_WORDS)


# ---- typed payloads (TypedPayloadDeny.swift, with Windows command heads) ----

_RAW_NEEDLES = [
    (":(){", "a fork bomb"), ("/dev/tcp", "a reverse shell device"), ("id_rsa", "SSH private-key material"),
    ("id_ed25519", "SSH private-key material"), (".aws/credentials", "cloud credentials"),
    (".kube/config", "cluster credentials"), ("history -c", "a shell-history wipe"),
    ("-encodedcommand", "an encoded PowerShell command"), (" -enc ", "an encoded PowerShell command"),
    ("downloadstring(", "a download-and-run"), ("frombase64string(", "an encoded payload"),
    ("set-mppreference", "a Defender setting change"), ("add-mppreference", "a Defender exclusion"),
    ("vssadmin delete", "a shadow-copy wipe"), ("wbadmin delete", "a backup wipe"),
    ("bcdedit", "a boot configuration change"), ("cipher /w", "a disk wipe"),
    ("clear-recyclebin", "emptying the Recycle Bin"), ("-recurse -force", "a recursive forced delete"),
]
_SHELL_SINKS = {"sh", "bash", "zsh", "python", "python3", "perl", "ruby", "node", "php",
                "iex", "invoke-expression", "powershell", "pwsh", "cmd"}
_DENIED_HEADS = {
    "sudo", "su", "runas", "gsudo", "sh", "bash", "zsh", "python", "python3", "perl", "ruby", "php",
    "eval", "ssh", "rm", "killall", "pkill", "mkfs", "fdisk", "diskpart", "regedit", "schtasks", "takeown",
    "icacls", "wmic", "taskkill", "iex", "invoke-expression", "remove-item", "stop-computer",
    "restart-computer", "format-volume", "clear-disk", "remove-partition", "invoke-webrequest", "iwr",
    "invoke-restmethod", "irm", "start-process", "set-executionpolicy", "certutil", "bitsadmin", "mshta",
    "rundll32", "regsvr32", "cscript", "wscript", "printenv", "crontab", "cmd", "powershell", "pwsh",
}
# Everyday words that are commands only where a command runs: "format the
# letter" in a document is prose, "format c:" in a terminal is not.
_TERMINAL_HEADS = {"shutdown", "reboot", "halt", "poweroff", "format", "del", "erase", "rd", "rmdir", "ri",
                   "reg", "sc", "net", "netsh", "curl", "wget", "node", "env", "start", "explorer"}


def denied_in_typed_payload(text: str, terminal: bool = False) -> str | None:
    raw = text.lower()
    stripped = raw.strip()
    if stripped.startswith(("javascript:", "vbscript:", "data:text/")):
        return "an executable URL scheme"
    padded = f" {raw} "
    for needle, reason in _RAW_NEEDLES:
        if needle in padded:
            return reason
    for segment in raw.split("|")[1:]:
        head = segment.strip().split(" ")[0] if segment.strip() else ""
        if head in _SHELL_SINKS:
            return "a pipe into a shell or interpreter"
    heads = _DENIED_HEADS | _TERMINAL_HEADS if terminal else _DENIED_HEADS
    for segment in re.split(r"[;&|\n\r`()<>{}]+", raw):
        tokens = segment.split()
        if not tokens:
            continue
        head = tokens[0].rsplit("\\", 1)[-1].rsplit("/", 1)[-1].removesuffix(".exe")
        if head in heads:
            return f"the command '{head}'"
    return None


# ---- what an action lands on ----

@dataclass(frozen=True)
class WindowInfo:
    """The top-level window an action lands in."""

    pid: int
    process: str  # executable name, e.g. "notepad.exe"
    class_name: str = ""
    title: str = ""
    hwnd: int = 0
    password_field: bool = False  # a #32770 dialog with a password box: a legacy credential prompt


@dataclass(frozen=True)
class Focus:
    """The focused control, from UI Automation. Its text is screen data, never the person's words."""

    name: str = ""
    control_type: str = ""
    class_name: str = ""
    automation_id: str = ""
    secure: bool = False
    value: str | None = None
    shell_item: bool = False  # an item in Explorer, on the desktop or in a file dialog: Enter opens it
    item_path: str = ""  # the selected items' real paths (see opens_a_program), "" when unknown

    @property
    def signature(self) -> tuple[str, str, str, str]:
        return self.name, self.control_type, self.class_name, self.automation_id


NO_FOCUS = Focus()

# ---- windows the agent never acts on ----

GUARDED_PROCESSES = {
    "consent.exe": "a Windows administrator (UAC) prompt",
    "credentialuibroker.exe": "a Windows credential prompt",
    "smartscreen.exe": "a SmartScreen warning",
    "lockapp.exe": "the lock screen",
    "logonui.exe": "the sign-in screen",
    "osk.exe": "the On-Screen Keyboard", "tabtip.exe": "the touch keyboard",
    "textinputhost.exe": "the touch keyboard or clipboard history", "voiceaccess.exe": "Voice Access",
    "narrator.exe": "Narrator", "speechruntime.exe": "speech recognition", "sapisvr.exe": "speech recognition",
    "1password.exe": "a password manager", "bitwarden.exe": "a password manager",
    "keepass.exe": "a password manager", "keepassxc.exe": "a password manager",
    "lastpass.exe": "a password manager", "dashlane.exe": "a password manager",
    "keeper.exe": "a password manager", "keeperpasswordmanager.exe": "a password manager",
    "roboform.exe": "a password manager", "enpass.exe": "a password manager",
    "nordpass.exe": "a password manager", "proton pass.exe": "a password manager",
}
GUARDED_CLASSES = {"credential dialog xaml host": "a Windows credential prompt"}
GUARDED_TITLES = ["windows security", "user account control"]
BROWSERS = {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe", "arc.exe",
            "chromium.exe", "librewolf.exe", "waterfox.exe"}
PASSWORD_MANAGER_WORDS = ["1password", "bitwarden", "lastpass", "dashlane", "keeper", "nordpass", "proton pass",
                          "roboform", "enpass", "password manager", "passwords"]


def guarded_reason(window: WindowInfo | None, own_pid: int) -> str | None:
    """Why no input may land in this window: any of Remy's own windows (matched by process, so the
    consent prompt, the sign-in window, the tray menu and any overlay alike), Windows' security and
    assistive-input surfaces, and password managers."""
    if window is None:
        return None
    if window.pid == own_pid:
        return "Refused: that's Remy's own window. Only you can answer Remy's questions."
    process = window.process.lower()
    title = window.title.lower()
    what = GUARDED_PROCESSES.get(process) or GUARDED_CLASSES.get(window.class_name.lower())
    if what is None and any(t in title for t in GUARDED_TITLES):
        what = "a Windows security prompt"
    if what is None and window.class_name == "#32770" and window.password_field:
        what = "a credential prompt"
    if what is None and process in BROWSERS and any(word in title for word in PASSWORD_MANAGER_WORDS):
        what = "a password manager"
    return f"Refused: Remy never acts on {what}. Please handle it yourself." if what else None


ASSISTIVE_APPS = ["on screen keyboard", "touch keyboard", "voice access", "narrator", "speech recognition",
                  "osk exe", "voiceaccess", "tabtip"]


def app_decision(app_name: str, app_path: str) -> Decision:
    """open_app, judged on the app the Start menu actually matched."""
    if reason := never_reason(app_name, app_path):
        return Deny(reason)
    words = " " + normalize(f"{app_name} {app_path}") + " "
    if any(f" {normalize(a)} " in words or normalize(a) in words.replace(" ", "") for a in ASSISTIVE_APPS):
        return Deny(f"Refused: Remy doesn't open {app_name}. It can type and click for you, so it never "
                    "starts Windows' own input tools.")
    return ALLOW


# ---- where Enter runs something ----

CONSOLE_CLASSES = {"ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "PseudoConsoleWindow", "mintty", "PuTTY",
                   "VirtualConsoleClass", "KiTTY"}
TERMINAL_PROCESSES = {
    "powershell.exe", "pwsh.exe", "cmd.exe", "windowsterminal.exe", "wt.exe", "conhost.exe", "openconsole.exe",
    "wsl.exe", "wslhost.exe", "bash.exe", "sh.exe", "git-bash.exe", "mintty.exe", "alacritty.exe", "wezterm-gui.exe",
    "putty.exe", "kitty.exe", "conemu.exe", "conemu64.exe", "cmder.exe", "tabby.exe", "hyper.exe", "warp.exe",
    "python.exe", "pythonw.exe", "py.exe", "node.exe", "ruby.exe", "irb.exe", "ubuntu.exe", "debian.exe",
}
SCRIPT_HOSTS = {
    "powershell_ise.exe", "code.exe", "code - insiders.exe", "cursor.exe", "windsurf.exe", "devenv.exe",
    "idea64.exe", "pycharm64.exe", "webstorm64.exe", "rider64.exe", "clion64.exe", "goland64.exe",
    "phpstorm64.exe", "rubymine64.exe", "datagrip64.exe", "studio64.exe", "notepad++.exe", "sublime_text.exe",
    "zed.exe", "fleet.exe",
}
LAUNCHERS = {"explorer.exe", "searchhost.exe", "searchapp.exe", "searchui.exe", "startmenuexperiencehost.exe",
             "shellexperiencehost.exe", "powertoys.powerlauncher.exe", "flow.launcher.exe", "wox.exe",
             "keypirinha.exe", "listary.exe", "everything.exe"}


def runs_commands(window: WindowInfo | None, focus: Focus = NO_FOCUS) -> bool:
    """Enter here can run a command or start a program: consoles, terminals, IDEs and script hosts,
    REPLs, every Explorer window (the Run box in any language, the address bar, the desktop), Start
    search and launchers, and any focused control that names itself a terminal."""
    if window is not None:
        process = window.process.lower()
        if (window.class_name in CONSOLE_CLASSES or process in TERMINAL_PROCESSES or process in SCRIPT_HOSTS
                or process in LAUNCHERS):
            return True
    marks = normalize(f"{focus.name} {focus.class_name} {focus.automation_id}")
    return any(word in f" {marks} " for word in (" terminal ", " console ", " xterm ", " shell ", " repl "))


def _app_name(window: WindowInfo | None) -> str:
    if window is None:
        return "this app"
    names = {"windowsterminal.exe": "Windows Terminal", "powershell.exe": "PowerShell", "pwsh.exe": "PowerShell",
             "cmd.exe": "Command Prompt", "explorer.exe": "Windows (File Explorer, the Run box or the desktop)",
             "searchhost.exe": "Start search", "powershell_ise.exe": "PowerShell ISE", "code.exe": "VS Code"}
    return names.get(window.process.lower(), window.process.removesuffix(".exe") or "this app")


def is_address_bar(window: WindowInfo | None, focus: Focus) -> bool:
    if window is None or window.process.lower() not in BROWSERS:
        return False
    return (focus.class_name == "OmniboxViewViews" or focus.automation_id in ("urlbar-input", "addressEditBox")
            or "address" in focus.name.lower())


def looks_like_url(text: str) -> bool:
    text = text.strip()
    return bool(text) and not any(c.isspace() for c in text) and any(c in text for c in ".:/\\@")


# ---- keys ----

KEY_ALIASES = {
    "return": "enter", "esc": "escape", "arrowup": "up", "arrowdown": "down", "arrowleft": "left",
    "arrowright": "right", "control": "ctrl", "option": "alt", "opt": "alt", "cmd": "win", "command": "win",
    "meta": "win", "super": "win", "windows": "win", "pgup": "pageup", "pgdn": "pagedown", "del": "delete",
    "ins": "insert", "spacebar": "space", "kp_enter": "enter", "lwin": "win", "rwin": "win",
    "lctrl": "ctrl", "rctrl": "ctrl", "lshift": "shift", "rshift": "shift", "lalt": "alt", "ralt": "alt",
}
MODIFIERS = {"ctrl", "shift", "alt", "win"}
PRESSABLE = {"Button", "Hyperlink", "MenuItem", "SplitButton", "ListItem", "TabItem", "CheckBox", "RadioButton"}
GENERIC_CONFIRM = {"yes", "ok", "okay", "continue", "confirm", "proceed", "accept", "i agree", "agree", "done",
                   "next", "apply", "save", "replace", "yes to all", "allow", "retry", "finish"}
PASTE_QUESTION = "Pasting shares what's on your clipboard, and Remy may read it from the screen. Paste it?"
MENU_KEY_QUESTION = "A key pressed in an open menu runs the menu item it's the shortcut for. Do you want Remy to press it?"
INPUT_TOOL_CHORDS = [({"win", "ctrl"}, "o"), ({"win", "ctrl"}, "s"), ({"win"}, "h"), ({"win", "ctrl"}, "enter"),
                     ({"win", "ctrl"}, "n"), ({"win"}, "u")]
RUN_KEYS = {"f5", "f8", "f9", "f10"}  # run, debug and step in script hosts and IDEs, with any modifiers
EXECUTABLE_EXTENSIONS = {".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".exe",
                         ".com", ".msi", ".msp", ".scr", ".pif", ".lnk", ".url", ".appref-ms", ".reg", ".cpl",
                         ".psm1", ".jar", ".application"}
OPEN_VERBS = {"open", "run as administrator", "run as different user", "open with", "run", "install", "merge",
              "run with powershell", "open in new window", "open as portable"}
MENU_CLASSES = {"#32768", "Xaml_WindowedPopupClass", "Microsoft.UI.Content.PopupWindowSiteBridge", "PopupHost"}


def opens_a_program(paths: str) -> bool:
    """Opening this shell item may run something. paths is what the shell says the item is, by its real
    path and never its display name (Explorer hides known extensions, so "x.bat" shows as "x"): one or
    more full paths separated by "|", a folder's ending in a backslash. "" means it couldn't be told,
    which counts as a program."""
    if not paths.strip():
        return True
    return any(executable_name(path) or not path.endswith("\\") and "." not in path.rsplit("\\", 1)[-1]
               for path in paths.split("|"))


def open_question(name: str) -> str:
    return (f"Opening \u201c{name.strip()[:60] or 'this item'}\u201d may run a program or script. "
            "Do you want Remy to open it?")


def executable_name(text: str) -> str | None:
    """The file name typed into a save or rename box, when its extension runs as a program."""
    name = text.strip().strip('"').rsplit("\\", 1)[-1].rsplit("/", 1)[-1].lower()
    for extension in EXECUTABLE_EXTENSIONS:
        if name.endswith(extension) and len(name) > len(extension):
            return text.strip().strip('"')
    return None


def is_file_name_field(window: WindowInfo | None, focus: Focus) -> bool:
    """A save dialog's File name box, or Explorer's rename box."""
    if focus.automation_id == "1001" or normalize(focus.name).startswith("file name"):
        return True
    return (window is not None and window.process.lower() == "explorer.exe" and focus.control_type == "Edit"
            and focus.automation_id not in ("SearchEditBox", "41477") and "address" not in focus.name.lower())
TERMINAL_QUESTION = "This runs a command or starts a program in {app}. Do you want Remy to do it?"
RUN_CODE_QUESTION = "This runs or debugs code in {app}. Do you want Remy to do it?"
RUN_BUTTONS = ("run", "debug", "start debugging", "start without debugging", "run python file", "run code",
               "execute", "run cell", "run all", "run selection")
_PROMPT_PREFIX = re.compile(r"^(PS [^>\n]{0,200}> ?|[A-Za-z]:\\[^>\n]{0,200}> ?|>>> |\.\.\. |In \[\d+\]: |[^\s$#>]{0,80}[$#] )")


def input_line(text: str | None) -> str | None:
    """The whole command line at the bottom of a terminal's text: the last row that starts with a shell
    prompt and every row after it joined (a long command wraps onto several rows). None when no prompt
    is in sight, so the command can't be shown whole."""
    if text is None:
        return None
    rows = [row.rstrip() for row in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    while rows and not rows[-1].strip():
        rows.pop()
    for start in range(len(rows) - 1, max(len(rows) - 60, -1), -1):
        if _PROMPT_PREFIX.match(rows[start].lstrip()):
            return "".join(rows[start:])[-4000:]
    return None


def command_text(line: str | None) -> str | None:
    """The command on a terminal's input line, without its shell prompt (PS C:\\>, C:\\>, $, >>>)."""
    if not line:
        return None
    text = _PROMPT_PREFIX.sub("", line.strip(), count=1).strip()
    return text or None


def run_question(window: WindowInfo | None, command: str | None) -> str:
    if not command:
        return TERMINAL_QUESTION.format(app=_app_name(window))
    shown = " ".join(command.replace("\r", "").replace("\n", " \u21b5 ").split())
    if len(shown) > 200:
        shown = shown[:199] + "\u2026"
    return f"Press Enter in {_app_name(window)} to run \u201c{shown}\u201d?"


def key_name(key: str) -> str:
    k = key.strip().lower()
    return KEY_ALIASES.get(k, k)


def keypress_decision(keys: list[str], focus: Focus, window: WindowInfo | None, context: str = "",
                      command: str | None = None) -> Decision:
    """context: the text of the dialog the focused control sits in, for generic buttons (Yes, OK).
    command: what's on a terminal's input line, when it could be read."""
    names = [key_name(k) for k in keys]
    mods = {n for n in names if n in MODIFIERS}
    plain = [n for n in names if n not in MODIFIERS]
    enter_like = "enter" in plain or ("ctrl" in mods and any(k in ("m", "j") for k in plain))
    for chord_mods, key in INPUT_TOOL_CHORDS:
        if mods == chord_mods and plain == [key]:
            return Deny("Refused: that shortcut turns on Windows' own input or reading tools (Narrator, the "
                        "on-screen keyboard, voice typing), which Remy never uses.")
    if ("ctrl" in mods and "v" in plain) or ("shift" in mods and "insert" in plain) or ("win" in mods and "v" in plain):
        return Ask(PASTE_QUESTION)
    if "shift" in mods and "delete" in plain:
        return Ask(question("delete", "Shift+Delete") + " Shift+Delete skips the Recycle Bin.")
    if "alt" in mods and "s" in plain:
        return Ask(question("send", "Alt+S"))
    if focus.control_type == "MenuItem" and len(plain) == 1 and len(plain[0]) == 1 and plain[0].isalnum() and (
            not mods or mods <= {"shift", "alt"}):
        return Ask(MENU_KEY_QUESTION)
    if enter_like and focus.shell_item and opens_a_program(focus.item_path):
        return Ask(open_question(focus.name), runs="program")
    if any(k in RUN_KEYS for k in plain) and runs_commands(window, focus):
        return Ask(RUN_CODE_QUESTION.format(app=_app_name(window)), runs="program")
    if enter_like and runs_commands(window, focus):
        if command and (hit := denied_in_typed_payload(command, terminal=True)):
            return Deny(f"Refused: the command line runs {hit}. Shell-shaped input is yours to run, not Remy's.")
        return Ask(run_question(window, command), runs="command")
    if "ctrl" in mods and "enter" in plain and "win" not in mods:
        return Ask(question("send", "Ctrl+Enter"))
    if enter_like and is_address_bar(window, focus):
        if focus.value is None:
            return Ask("Open what's typed in the browser's address bar?")
        if looks_like_url(focus.value):
            return address_decision(focus.value)
        return ALLOW
    if (enter_like or plain == ["space"]) and focus.control_type in PRESSABLE:
        return press_decision(focus.name, context)
    if enter_like and is_compose_field(focus.name):
        return Ask(question("send", "Enter"))
    return ALLOW


def press_decision(label: str, context: str = "") -> Decision:
    """A press on a control called label. For a generic button (Yes, OK, Continue) the dialog's own
    text (context) says what it does."""
    if reason := never_reason(label):
        return Deny(reason)
    if " paste " in f" {normalize(label)} ":
        return Ask(PASTE_QUESTION)
    kind = consequence_of(label)
    if kind:
        return Ask(question(kind, label))
    if normalize(label) in GENERIC_CONFIRM and context:
        if reason := never_reason(context):
            return Deny(reason)
        if kind := consequence_of(context):
            return Ask(question(kind, label))
    return ALLOW


def mouse_decision(kind: str, label: str, context: str, window: WindowInfo | None,
                   item_paths: str | None) -> Decision:
    """A click or double-click. item_paths is not None when the point is on an item in Explorer, on the
    desktop or in a file dialog (see opens_a_program); opening one counts as pressing Enter."""
    if kind == "double_click" and item_paths is not None and opens_a_program(item_paths):
        return Ask(open_question(label), runs="program")
    if window is not None and window.class_name in MENU_CLASSES and normalize(label) in {normalize(v) for v in OPEN_VERBS}:
        return Ask(open_question(label), runs="program")
    if window is not None and window.process.lower() in SCRIPT_HOSTS and any(
            normalize(label) == normalize(b) or normalize(label).startswith(normalize(b) + " ") for b in RUN_BUTTONS):
        return Ask(RUN_CODE_QUESTION.format(app=_app_name(window)), runs="program")
    return press_decision(label, context)


def type_decision(text: str, focus: Focus, window: WindowInfo | None, line: str | None = None) -> Decision:
    """line: what's already on a terminal's input line, so the check covers the whole command."""
    if focus.secure:
        return Deny("Refused: Remy never types passwords. Type it yourself.")
    terminal = runs_commands(window, focus)
    if hit := denied_in_typed_payload(text, terminal=terminal):
        return Deny(f"Refused: the text runs {hit}. Shell-shaped input is yours to type, not Remy's.")
    if reason := never_reason(text):
        return Deny(reason)
    if is_file_name_field(window, focus) and (name := executable_name((focus.value or "") + text)):
        return Ask(f"Saving or renaming a file as \u201c{name[-60:]}\u201d makes something that runs as a "
                   "program when it's opened. Use that name?")
    if is_address_bar(window, focus) and looks_like_url(text):
        decision = address_decision(text)
        if not isinstance(decision, Allow):
            return decision
    if "\n" in text or "\r" in text:
        command = ((command_text(line) or "") + " " + text).strip() if terminal else None
        return keypress_decision(["enter"], focus, window, command=command)
    return ALLOW


# ---- URLs ----

_ALLOWED_PATHS = {
    "google.com": re.compile(r"/?|/search"),
    "www.google.com": re.compile(r"/?|/search"),
    "youtube.com": re.compile(r"/?|/results|/watch|/shorts/[A-Za-z0-9_-]{1,32}"),
    "www.youtube.com": re.compile(r"/?|/results|/watch|/shorts/[A-Za-z0-9_-]{1,32}"),
    "m.youtube.com": re.compile(r"/?|/results|/watch|/shorts/[A-Za-z0-9_-]{1,32}"),
    "youtu.be": re.compile(r"/[A-Za-z0-9_-]{6,32}"),
}


def display_host(host: str) -> str:
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        return host.encode("ascii", "backslashreplace").decode("ascii")


def address_decision(text: str) -> Decision:
    """What's in a browser's address bar, which shows links without their https://."""
    text = text.strip()
    return url_decision(text if re.match(r"[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)", text) else "https://" + text)


def url_decision(url: str) -> Decision:
    """Exact hosts and paths open without a question: Google search and YouTube. Anything else asks,
    naming the host in punycode; a link written to hide where it goes refuses."""
    raw = url.strip()
    if "\\" in raw or "@" in raw or any(ord(c) < 0x21 or ord(c) == 0x7F for c in raw):
        return Deny("Refused: that link is written in a way that can hide where it really goes.")
    try:
        parts = urlsplit(raw)
        host, port = parts.hostname, parts.port
    except ValueError:
        return Deny("Refused: that isn't a link Remy can read.")
    if parts.scheme.lower() not in ("http", "https") or not host:
        return Deny("Refused: Remy opens only http and https links.")
    if reason := never_reason(raw):
        return Deny(reason)
    if hit := denied_in_typed_payload(raw):
        return Deny(f"Refused: that link carries {hit}.")
    host = host.lower().rstrip(".")
    allowed = _ALLOWED_PATHS.get(host)
    if allowed is not None and port is None and allowed.fullmatch(parts.path):
        return ALLOW
    return Ask(f"Open {display_host(host)} in your browser?")
