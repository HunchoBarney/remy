"""What the node refuses or asks about, whatever the brain says. CONSENT.md lists every rule.

The principle is fail closed: a step the node can't positively recognise as
harmless counts as consequential. The never list refuses outright, and a
consequential step asks the person on this PC. For another device's request,
a step that could run a program or a command, or a press on something the
node can't name (ONLY_HERE), is refused; any other consequential step asks on
the requesting device through the brain. Mirrors nodes/mac's CuaPolicy,
Consequence and TypedPayloadDeny. Everything here is pure so it can be tested
without a desktop.

The node never receives the person's spoken words, only the brain's calls,
and text read from the screen is data. So nothing here can be satisfied by
"the person's words named it": every consequential step asks.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, replace
from typing import Callable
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
    # Why only a yes on this PC approves it (ONLY_HERE): "program" (opening or saving a file that may
    # run, a menu's Open or Run, a menu accelerator, an IDE's run or debug, an address bar it can't
    # read), "command" (Enter where a command line runs) or "unnamed" (a press on something it can't
    # name). "" is any other consequential step, which another device's request asks on that device.
    runs: str = ""
    # What the brain is told the step is (asking.kind): "send", "delete", "other" or "pay". A question that
    # doesn't say counts as "pay", which the brain keeps refused.
    kind: str = "pay"
    # The kind for another device's request, when it differs: account and permission presses are "pay"
    # there, so the brain keeps them refused until the requester's biometric yes exists.
    remote_kind: str = ""
    explicit_payment: bool = False


Decision = Allow | Deny | Ask
ALLOW = Allow()
ONLY_HERE = {"program", "command", "unnamed"}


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
    ("pay", ["send payment", "send money", "transfer", "pay now", "buy", "place order", "place your order",
             "checkout", "check out", "purchase", "payment", "subscribe", "subscription", "donate", "pay"]),
    ("account", ["sign out", "log out", "sign in", "log in", "change password", "remove device", "account settings"]),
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


def brain_kind(consequence: str) -> str:
    """The brain's kind for a consequence: sends and deletes as themselves, money as "pay", and the
    rest (account, restart, call, permission) as "other"."""
    return consequence if consequence in ("send", "delete", "pay") else "other"


def consequence_ask(kind: str, label: str) -> Ask:
    return Ask(question(kind, label), kind=brain_kind(kind),
               remote_kind="pay" if kind in ("account", "permission") else "", explicit_payment=kind == "pay")


def web_split(url: str):
    """urlsplit with WHATWG URL semantics for http and https, the parser the link gate (url_decision) and
    page_host share: leading and trailing C0 controls and spaces are dropped, tabs and newlines anywhere
    are removed, and a backslash counts as a slash, so "evil.com\\@mail.google.com" is evil.com's."""
    raw = "".join(c for c in url.strip("".join(map(chr, range(0x21)))) if c not in "\t\n\r")
    scheme = re.match(r"([a-zA-Z][a-zA-Z0-9+.-]*):", raw)
    if scheme and scheme.group(1).lower() in ("http", "https"):
        raw = raw.replace("\\", "/")
    return urlsplit(raw)


def page_host(text: str | None) -> str | None:
    """The host a browser's address bar shows, lowercase and in punycode; None when it can't be read."""
    raw = (text or "").strip()
    if not raw or any(c.isspace() for c in raw):
        return None
    scheme = re.match(r"([a-zA-Z][a-zA-Z0-9+.-]*):", raw)
    if scheme and scheme.group(1).lower() not in ("http", "https") and not re.match(r"[^:]+:\d+([/\\]|$)", raw):
        return None
    if not scheme or scheme.group(1).lower() not in ("http", "https"):
        raw = "https://" + raw
    try:
        host = web_split(raw).hostname
    except ValueError:
        return None
    if not host:
        return None
    try:
        return host.rstrip(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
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
    container: str = ""  # the parent's control type: MenuBar for a menu bar's own items
    container_name: str = ""  # the parent's name: "Open with" for the items of that submenu
    menu_class: str = ""  # a menu item's: the class of the top-level window its menu is in, "" when unknown

    @property
    def signature(self) -> tuple[str, str, str, str]:
        return self.name, self.control_type, self.class_name, self.automation_id


NO_FOCUS = Focus()


@dataclass(frozen=True)
class Element:
    """The control under a point, from UI Automation: what a click there presses. control_type is ""
    when it couldn't be read; container is its parent's control type."""

    name: str = ""
    control_type: str = ""
    class_name: str = ""
    container: str = ""
    container_name: str = ""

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


_SCHEME_OR_PATH = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)|\\\\|//")


def looks_like_url(text: str) -> bool:
    """Text a browser's address bar opens rather than searches for: anything that starts with a scheme
    (file:, search-ms:), a UNC path or a drive, spaces or not, and any one word with . : / \\ or @."""
    text = text.strip()
    return bool(text) and (bool(_SCHEME_OR_PATH.match(text))
                           or not any(c.isspace() for c in text) and any(c in text for c in ".:/\\@"))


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
MENU_KEY_QUESTION = ("A key pressed in an open menu (it's on \u201c{item}\u201d) runs whichever item it's the shortcut "
                     "for, which could open or run a file. Do you want Remy to press it?")
INPUT_TOOL_CHORDS = [({"win", "ctrl"}, "o"), ({"win", "ctrl"}, "s"), ({"win"}, "h"), ({"win", "ctrl"}, "enter"),
                     ({"win", "ctrl"}, "n"), ({"win"}, "u")]
RUN_KEYS = {"f5", "f8", "f9", "f10"}  # run, debug and step in script hosts and IDEs, with any modifiers
# open_app refuses a name ending in one of these: it opens Start menu apps by name, never a file.
EXECUTABLE_EXTENSIONS = {".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".exe",
                         ".com", ".msi", ".msp", ".scr", ".pif", ".lnk", ".url", ".appref-ms", ".reg", ".cpl",
                         ".psm1", ".jar", ".application"}
OPEN_VERBS = {"open", "run as administrator", "run as different user", "open with", "run", "install", "merge",
              "run with powershell", "open in new window", "open as portable"}
MENU_CLASSES = {"#32768", "Xaml_WindowedPopupClass", "Microsoft.UI.Content.PopupWindowSiteBridge", "PopupHost"}

# The programs that open a file without a question, each for the types it only shows: who opens a type
# is AssocQueryString's app id or program file name for its default verb (desktop.open_handler).
_IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".heic", ".tif", ".tiff"}
_MEDIA = {".mp3", ".mp4", ".mov", ".m4a", ".m4v", ".wav", ".wma", ".wmv", ".avi", ".mkv", ".flac", ".aac"}
VIEWERS = {
    "microsoft.windows.photos_8wekyb3d8bbwe!app": _IMAGES, "photos.exe": _IMAGES,
    "microsoft.zunemusic_8wekyb3d8bbwe!microsoft.zunemusic": _MEDIA,
    "microsoft.zunevideo_8wekyb3d8bbwe!microsoft.zunevideo": _MEDIA, "wmplayer.exe": _MEDIA, "vlc.exe": _MEDIA,
    "msedge.exe": {".pdf"}, "acrord32.exe": {".pdf"}, "acrobat.exe": {".pdf"}, "chrome.exe": {".pdf"},
    "microsoft.windowsnotepad_8wekyb3d8bbwe!app": {".txt"}, "notepad.exe": {".txt"},
}
Handler = Callable[[str], str]


def file_name(text: str) -> str:
    """The name Windows saves or opens: the last path part, lowercased, without a stream (x.bat::$DATA
    and x.bat:s are x.bat) or the trailing dots and spaces Win32 drops (x.bat. is x.bat)."""
    name = text.strip().strip('"').replace("/", "\\").rsplit("\\", 1)[-1].lower()
    if re.match(r"[a-z]:", name):
        name = name[2:]
    return name.split(":", 1)[0].rstrip(" .")


def file_extension(text: str) -> str:
    name = file_name(text)
    return "." + name.rsplit(".", 1)[1] if "." in name else ""


def opens_quietly(path: str, handler: Handler | None) -> bool:
    """A folder, or a file whose type a viewer in VIEWERS opens. Anything else may run something,
    and so does a file when it can't be told who opens it."""
    if path.endswith("\\"):
        return True
    extension = file_extension(path)
    if not extension or handler is None:
        return False
    return any(extension in VIEWERS.get(who, ()) for who in handler(extension).split("|") if who)


def opens_a_program(paths: str, handler: Handler | None = None) -> bool:
    """Opening these shell items may run something. paths is what the shell says the items are, by real
    path and never display name (Explorer hides known extensions, so "x.bat" shows as "x"): full paths
    separated by "|", a folder's ending in a backslash. "" means it couldn't be told: a program."""
    items = [path for path in paths.split("|") if path.strip()]
    return not items or not all(opens_quietly(path, handler) for path in items)


def all_folders(paths: str | None) -> bool:
    items = [path for path in (paths or "").split("|") if path.strip()]
    return bool(items) and all(path.endswith("\\") for path in items)


def open_question(name: str) -> str:
    return (f"Opening \u201c{name.strip()[:60] or 'this item'}\u201d may run a program or script. "
            "Do you want Remy to open it?")


def executable_name(text: str) -> str | None:
    """open_app's check: a name that ends in a runnable extension names a file, not an app."""
    name = file_name(text)
    for extension in EXECUTABLE_EXTENSIONS:
        if name.endswith(extension) and len(name) > len(extension):
            return text.strip().strip('"')
    return None


def saves_runnable(text: str, handler: Handler | None) -> str | None:
    """The file name typed into a save or rename box, unless it saves as a type a viewer opens (see
    opens_quietly) or has no extension at all."""
    if not file_extension(text) or opens_quietly(file_name(text), handler):
        return None
    return text.strip().strip('"')


def is_file_name_field(window: WindowInfo | None, focus: Focus) -> bool:
    """A save dialog's File name box, or Explorer's rename box."""
    if focus.automation_id == "1001" or normalize(focus.name).startswith("file name"):
        return True
    return (window is not None and window.process.lower() == "explorer.exe" and focus.control_type == "Edit"
            and focus.automation_id not in ("SearchEditBox", "41477") and "address" not in focus.name.lower())
TERMINAL_QUESTION = ("Press Enter in {app}? It runs a command or starts a program: whatever is on the command "
                     "line there, which Remy can't read whole. Do you want Remy to press it?")
RUN_CODE_QUESTION = "This runs or debugs code in {app}. Do you want Remy to do it?"
RUN_BUTTONS = ("run", "debug", "start debugging", "start without debugging", "run python file", "run code",
               "execute", "run cell", "run all", "run selection")
COMMAND_MAX = 200  # the Mac's K3b: a longer command is the person's to run


def run_question(window: WindowInfo | None, typed: str | None) -> str:
    """typed: what Remy typed into this window since its last Enter there, shown whole. A shell's input
    buffer can't be read (no API hands it out, and a prompt read off the screen can be faked), so the
    question says the rest of the line runs too."""
    if not typed:
        return TERMINAL_QUESTION.format(app=_app_name(window))
    shown = typed.replace("\r", "").rstrip("\n").replace("\n", " \u21b5 ")
    return (f"Press Enter in {_app_name(window)}? Remy typed \u201c{shown}\u201d there, and Enter runs whatever is "
            "on the command line. Do you want Remy to press it?")


def command_refusal(typed: str | None) -> Deny | None:
    if not typed:
        return None
    if hit := denied_in_typed_payload(typed, terminal=True):
        return Deny(f"Refused: the command line runs {hit}. Shell-shaped input is yours to run, not Remy's.")
    if len(typed) > COMMAND_MAX:
        return Deny(f"Refused: that command is longer than {COMMAND_MAX} characters, too long to show you whole. "
                    "Run it yourself.")
    return None


# ---- what Remy can't name ----

GENERIC_NAMES = {"pane", "group", "custom", "window", "document", "image", "graphic", "icon", "button", "link",
                 "item", "element", "unnamed", "unlabeled", "unlabelled", "untitled", "chrome legacy window",
                 "intermediate d3d window", "d3d window", "opengl", "directx"}
CONTAINER_TYPES = {"Pane", "Custom", "Group", "Window", "Document"}
# Windows that are one picture of something else: remote desktops, virtual machines, game engines.
REMOTE_SCREENS = {"mstsc.exe", "msrdc.exe", "msrdcw.exe", "vmconnect.exe", "vmware.exe", "vmplayer.exe",
                  "virtualboxvm.exe", "parsecd.exe", "moonlight.exe", "vncviewer.exe", "tvnviewer.exe",
                  "remotedesktopmanager.exe", "windows365.exe"}
CANVAS_CLASSES = {"TscShellContainerClass", "IHWindowClass", "UnityWndClass", "UnrealWindow", "SDL_app", "GLFW30"}
UNNAMED_QUESTION = "Remy is about to press something on screen it can't name for sure{near}. Do you want Remy to press it?"


def unnamed(name: str, control_type: str, window: WindowInfo | None) -> bool:
    """A press on something UI Automation can't name: its type can't be read; its name is empty, only
    symbols, or a generic word; it's a container named like its own window; it's a browser's page or
    pane rather than an element in the page (the page's elements carry their accessible names); or
    the window is a remote desktop, a virtual machine or a game, whose names say nothing about what's
    drawn inside."""
    if window is not None and (window.process.lower() in REMOTE_SCREENS or window.class_name in CANVAS_CLASSES):
        return True
    words = normalize(name)
    if not control_type or not words or words in GENERIC_NAMES or words == normalize(control_type):
        return True
    if window is not None and control_type in ("Document", "Pane") and window.process.lower() in BROWSERS:
        return True
    return control_type in CONTAINER_TYPES and window is not None and words == normalize(window.title)


def unnamed_question(name: str) -> str:
    near = f", called \u201c{name.strip()[:60]}\u201d" if normalize(name) else ""
    return UNNAMED_QUESTION.format(near=near)


def or_unnamed(decision: Decision, name: str, control_type: str, window: WindowInfo | None) -> Decision:
    """A press that would go ahead, or ask, asks as "unnamed" (only this PC) when its target can't be named."""
    if isinstance(decision, Deny) or not unnamed(name, control_type, window):
        return decision
    if isinstance(decision, Ask):
        return replace(decision, runs="unnamed")
    return Ask(unnamed_question(name), runs="unnamed", kind="pay")


# While a file may be what a menu or Explorer's command bar acts on, only these go ahead.
HARMLESS_MENU_ITEMS = {"copy", "cut", "paste", "rename", "properties", "new folder", "view", "sort", "sort by",
                       "refresh"}
HARMLESS_RIBBON_ITEMS = HARMLESS_MENU_ITEMS | {"back", "forward", "up", "see more"}
ALWAYS_ASK_MENUS = ("open with", "send to", "share")  # and everything inside them


def has_file(selection: str | None) -> bool:
    return any(path.strip() and not path.endswith("\\") for path in (selection or "").split("|"))


def shell_context(selection: str | None, window: WindowInfo | None, owner: WindowInfo | None) -> bool:
    """A file may be what a menu item acts on: a selected item isn't a folder, or nothing selected could be
    read and the menu is Explorer's or a dialog's (a file dialog's shell view can't be read)."""
    if (selection or "").strip():
        return has_file(selection)
    return any(w is not None and (w.process.lower() == "explorer.exe" or w.class_name == "#32770")
               for w in (window, owner))


def menu_decision(label: str, control_type: str, container: str, container_name: str, menu_class: str,
                  selection: str | None, window: WindowInfo | None, owner: WindowInfo | None) -> Decision | None:
    """A press on a menu item, or on Explorer's command bar while a file is selected. Open with, Send to,
    Share and everything inside them may open, run or send a file. While a file may be what it acts on
    (shell_context), every item but HARMLESS_MENU_ITEMS may run it. Otherwise Open, Run and the other
    OPEN_VERBS may, and so may any item of a menu whose window class isn't one of MENU_CLASSES, unless
    everything selected is a folder. window: where the menu is; owner: the foreground window;
    selection: its selected shell items (see opens_a_program)."""
    words = normalize(label)
    in_menu = control_type == "MenuItem" and container != "MenuBar" or menu_class in MENU_CLASSES
    ribbon = (not in_menu and window is not None and window.process.lower() == "explorer.exe"
              and window.class_name == "CabinetWClass" and control_type in ("Button", "SplitButton", "MenuItem")
              and has_file(selection))
    if not in_menu and not ribbon:
        return None
    runs = Ask(open_question(label or "this menu item"), runs="program", kind="other")
    if any(words.startswith(m) or normalize(container_name).startswith(m) for m in ALWAYS_ASK_MENUS):
        return runs
    if ribbon:
        return None if words in HARMLESS_RIBBON_ITEMS else runs
    if shell_context(selection, window, owner):
        return None if words in HARMLESS_MENU_ITEMS else runs
    if all_folders(selection):
        return None
    if words in {normalize(v) for v in OPEN_VERBS} or menu_class not in MENU_CLASSES:
        return runs
    return None


DROP_QUESTION = ("Dropping {what} onto \u201c{target}\u201d can open, run, move or send it. Do you want Remy to "
                 "drop it there?")


def _system_roots() -> tuple[str, ...]:
    roots = [os.environ.get("SystemRoot") or "C:\\Windows", os.environ.get("ProgramFiles") or "C:\\Program Files",
             os.environ.get("ProgramFiles(x86)") or "C:\\Program Files (x86)", os.environ.get("ProgramW6432") or ""]
    return tuple(root.rstrip("\\").lower() + "\\" for root in roots if root)


SYSTEM_ROOTS = _system_roots()
# Folders whose contents run on their own: the Start menu (Startup is in it), PowerShell's profile folders
# (a profile runs in every new PowerShell) and WindowsApps (app execution aliases).
RUNS_FROM_MARKS = ("\\microsoft\\windows\\start menu\\", "\\documents\\powershell\\",
                   "\\documents\\windowspowershell\\", "\\windowsapps\\")


def runs_from_here(path: str) -> bool:
    """A folder whose contents Windows runs or trusts: any Start menu folder (Startup is in it, for the
    user and for everyone), and Windows (Task Scheduler's tasks are in it) and Program Files."""
    path = path.strip().replace("/", "\\").lower().rstrip("\\") + "\\"
    return any(mark in path for mark in RUNS_FROM_MARKS) or path.startswith(SYSTEM_ROOTS)


def drop_decision(start_paths: str | None, end_paths: str | None, end_folder: str | None, end: Element,
                  window: WindowInfo | None) -> Decision:
    """Where a drag ends. Dragging a file, a shortcut or a folder from Explorer, the desktop or a file dialog
    always asks, naming where it lands: onto a program, a script or a shortcut it runs that with the file.
    Any drag that ends on a file asks too, and so does a drop, from any app, onto or into a folder Windows
    runs things from (runs_from_here) or a folder view whose folder can't be read. end_folder: the folder
    shown where the drag ends, "" when that's a folder view it can't read, None when it isn't one.
    Otherwise the drop point is judged like a press there."""
    target = (end.name or "").strip()[:60] or "that spot"
    if start_paths is not None:
        return Ask(DROP_QUESTION.format(what="files", target=target), runs="program", kind="other")
    if end_paths is not None and (not all_folders(end_paths) or any(
            runs_from_here(path) for path in end_paths.split("|") if path.strip())):
        return Ask(DROP_QUESTION.format(what="this", target=target), runs="program", kind="other")
    if end_paths is None and end_folder is not None and (not end_folder.strip() or runs_from_here(end_folder)):
        return Ask(DROP_QUESTION.format(what="this", target=target), runs="program", kind="other")
    if end.control_type == "TreeItem" and window is not None and (
            window.process.lower() == "explorer.exe" or window.class_name == "#32770"):
        return Ask(DROP_QUESTION.format(what="this", target=target), runs="program", kind="other")
    return or_unnamed(press_decision(end.name), end.name, end.control_type, window)


def stricter(first: Decision, second: Decision) -> Decision:
    """The decision that binds more: a refusal, then a question only this PC answers, then any question."""
    rank = lambda d: 3 if isinstance(d, Deny) else 2 if isinstance(d, Ask) and d.runs in ONLY_HERE else int(
        isinstance(d, Ask))
    return first if rank(first) >= rank(second) else second


def key_name(key: str) -> str:
    k = key.strip().lower()
    return KEY_ALIASES.get(k, k)


def keypress_decision(keys: list[str], focus: Focus, window: WindowInfo | None, context: str = "",
                      typed: str | None = None, handler: Handler | None = None,
                      selection: str | None = None) -> Decision:
    """context: the text of the dialog the focused control sits in, for generic buttons (Yes, OK).
    typed: what Remy typed into this window since its last Enter there. handler: who opens a file type
    (see opens_quietly). selection: the window's selected shell items, for a focused menu item."""
    names = [key_name(k) for k in keys]
    mods = {n for n in names if n in MODIFIERS}
    plain = [n for n in names if n not in MODIFIERS]
    enter_like = "enter" in plain or ("ctrl" in mods and any(k in ("m", "j") for k in plain))
    presses = enter_like or plain == ["space"]
    for chord_mods, key in INPUT_TOOL_CHORDS:
        if mods == chord_mods and plain == [key]:
            return Deny("Refused: that shortcut turns on Windows' own input or reading tools (Narrator, the "
                        "on-screen keyboard, voice typing), which Remy never uses.")
    if ("ctrl" in mods and "v" in plain) or ("shift" in mods and "insert" in plain) or ("win" in mods and "v" in plain):
        return Ask(PASTE_QUESTION, kind="other")
    if "shift" in mods and "delete" in plain:
        return Ask(question("delete", "Shift+Delete") + " Shift+Delete skips the Recycle Bin.", kind="delete")
    if "alt" in mods and "s" in plain:
        return Ask(question("send", "Alt+S"), kind="send")
    if focus.control_type == "MenuItem" and len(plain) == 1 and len(plain[0]) == 1 and plain[0].isalnum() and (
            not mods or mods <= {"shift", "alt"}):
        return Ask(MENU_KEY_QUESTION.format(item=focus.name.strip()[:60] or "an item"), runs="program", kind="other")
    if enter_like and focus.shell_item and opens_a_program(focus.item_path, handler):
        return Ask(open_question(focus.name), runs="program", kind="other")
    if presses and focus.control_type in ("MenuItem", "Button", "SplitButton") and (menu := menu_decision(
            focus.name, focus.control_type, focus.container, focus.container_name,
            focus.menu_class or (window.class_name if window else ""), selection, window, window)):
        return menu
    if any(k in RUN_KEYS for k in plain) and runs_commands(window, focus):
        return Ask(RUN_CODE_QUESTION.format(app=_app_name(window)), runs="program", kind="other")
    if enter_like and runs_commands(window, focus):
        return command_refusal(typed) or Ask(run_question(window, typed), runs="command", kind="other")
    if "ctrl" in mods and "enter" in plain and "win" not in mods:
        if focus.control_type in PRESSABLE:
            press = press_decision(focus.name, context)
            if isinstance(press, Deny) or (isinstance(press, Ask) and press.explicit_payment):
                return or_unnamed(press, focus.name, focus.control_type, window)
        return Ask(question("send", "Ctrl+Enter"), kind="send")
    if enter_like and is_address_bar(window, focus):
        if focus.value is None:
            return Ask("Open what's typed in the browser's address bar?", runs="program", kind="other")
        if looks_like_url(focus.value):
            return address_decision(focus.value)
        return ALLOW
    if presses and focus.control_type in PRESSABLE:
        return or_unnamed(press_decision(focus.name, context), focus.name, focus.control_type, window)
    if enter_like and is_compose_field(focus.name):
        return Ask(question("send", "Enter"), kind="send")
    if presses and not (plain == ["space"] and focus.control_type in ("Edit", "Document")):
        return or_unnamed(ALLOW, focus.name, focus.control_type, window)
    return ALLOW


def press_decision(label: str, context: str = "") -> Decision:
    """A press on a control called label. For a generic button (Yes, OK, Continue) the dialog's own
    text (context) says what it does."""
    if reason := never_reason(label):
        return Deny(reason)
    name = normalize(label)
    contextual = None
    if name in GENERIC_CONFIRM and context:
        if reason := never_reason(context):
            return Deny(reason)
        contextual = consequence_of(context)
        if contextual == "pay":
            return consequence_ask("pay", label)
    if " paste " in f" {name} ":
        return Ask(PASTE_QUESTION, kind="other")
    kind = consequence_of(label) or contextual
    if kind:
        return consequence_ask(kind, label)
    return ALLOW


def mouse_decision(kind: str, element: Element, context: str, window: WindowInfo | None,
                   item_paths: str | None, handler: Handler | None = None, selection: str | None = None,
                   owner: WindowInfo | None = None, button: str = "left") -> Decision:
    """A click, a double-click or a drag's start. item_paths is not None when the point is on an item in
    Explorer, on the desktop or in a file dialog (see opens_a_program); opening one counts as pressing
    Enter, and a single left click counts as opening it, since Explorer can be set to open on one click.
    selection: the foreground window's (owner's) selected shell items, for a menu item."""
    label = element.name
    opens = kind == "double_click" or kind == "click" and button == "left"
    if opens and item_paths is not None and opens_a_program(item_paths, handler):
        return Ask(open_question(label), runs="program", kind="other")
    if menu := menu_decision(label, element.control_type, element.container, element.container_name,
                             window.class_name if window else "", selection, window, owner):
        return menu
    if window is not None and window.process.lower() in SCRIPT_HOSTS and any(
            normalize(label) == normalize(b) or normalize(label).startswith(normalize(b) + " ") for b in RUN_BUTTONS):
        return Ask(RUN_CODE_QUESTION.format(app=_app_name(window)), runs="program", kind="other")
    return or_unnamed(press_decision(label, context), label, element.control_type, window)


def type_decision(text: str, focus: Focus, window: WindowInfo | None, typed: str | None = None,
                  handler: Handler | None = None, context: str = "") -> Decision:
    """typed: what Remy typed into this window since its last Enter there, for a terminal."""
    if focus.secure:
        return Deny("Refused: Remy never types passwords. Type it yourself.")
    terminal = runs_commands(window, focus)
    if hit := denied_in_typed_payload(text, terminal=terminal):
        return Deny(f"Refused: the text runs {hit}. Shell-shaped input is yours to type, not Remy's.")
    if reason := never_reason(text):
        return Deny(reason)
    if terminal and (refusal := command_refusal((typed or "") + text)):
        return refusal
    if is_file_name_field(window, focus) and (name := saves_runnable((focus.value or "") + text, handler)):
        return Ask(f"Saving or renaming a file as \u201c{name[-60:]}\u201d makes something that may run as a "
                   "program when it's opened. Use that name?", runs="program", kind="other")
    if is_address_bar(window, focus) and looks_like_url(text):
        decision = address_decision(text)
        if not isinstance(decision, Allow):
            return decision
    if "\n" in text or "\r" in text:
        return keypress_decision(["enter"], focus, window, context, typed=(typed or "") + text if terminal else None,
                                 handler=handler)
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
        parts = web_split(raw)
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
    return Ask(f"Open {display_host(host)} in your browser?", kind="other")
