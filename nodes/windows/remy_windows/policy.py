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
    "rundll32", "regsvr32", "cscript", "wscript", "printenv", "crontab",
}
# Everyday words that are commands only where a command runs: "format the
# letter" in a document is prose, "format c:" in a terminal is not.
_TERMINAL_HEADS = {"shutdown", "reboot", "halt", "poweroff", "format", "del", "erase", "rd", "rmdir", "ri",
                   "reg", "sc", "net", "netsh", "curl", "wget", "node", "env", "powershell", "pwsh", "cmd"}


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


# ---- windows the agent never acts on ----

GUARDED_PROCESSES = {
    "consent.exe": "a Windows administrator (UAC) prompt",
    "credentialuibroker.exe": "a Windows credential prompt",
    "smartscreen.exe": "a SmartScreen warning",
    "lockapp.exe": "the lock screen",
    "logonui.exe": "the sign-in screen",
    "1password.exe": "a password manager", "bitwarden.exe": "a password manager",
    "keepass.exe": "a password manager", "keepassxc.exe": "a password manager",
    "lastpass.exe": "a password manager", "dashlane.exe": "a password manager",
    "keeper.exe": "a password manager", "keeperpasswordmanager.exe": "a password manager",
    "roboform.exe": "a password manager", "enpass.exe": "a password manager",
    "nordpass.exe": "a password manager", "proton pass.exe": "a password manager",
}
GUARDED_CLASSES = {"credential dialog xaml host": "a Windows credential prompt"}
GUARDED_TITLES = ["windows security", "user account control"]


@dataclass(frozen=True)
class WindowInfo:
    """The top-level window an action lands in."""

    pid: int
    process: str  # executable name, e.g. "notepad.exe"
    class_name: str = ""
    title: str = ""


def guarded_reason(window: WindowInfo | None, own_pid: int) -> str | None:
    if window is None:
        return None
    if window.pid == own_pid:
        return "Refused: that's Remy's own window. Only you can answer Remy's questions."
    process = window.process.lower()
    what = GUARDED_PROCESSES.get(process) or GUARDED_CLASSES.get(window.class_name.lower())
    if what is None and any(t in window.title.lower() for t in GUARDED_TITLES):
        what = "a Windows security prompt"
    return f"Refused: Remy never acts on {what}. Please handle it yourself." if what else None


TERMINAL_PROCESSES = {"powershell.exe", "pwsh.exe", "cmd.exe", "windowsterminal.exe", "wt.exe", "conhost.exe",
                      "openconsole.exe", "wsl.exe", "bash.exe", "mintty.exe", "alacritty.exe", "wezterm-gui.exe"}


def runs_commands(window: WindowInfo | None) -> bool:
    """A terminal, or the Run dialog: Enter there runs a command."""
    if window is None:
        return False
    if window.process.lower() in TERMINAL_PROCESSES:
        return True
    return window.process.lower() == "explorer.exe" and window.class_name == "#32770" and window.title == "Run"


TERMINAL_QUESTION = "Pressing Enter runs a command in {app}. Do you want Remy to run it?"

# ---- keys ----

KEY_ALIASES = {
    "return": "enter", "esc": "escape", "arrowup": "up", "arrowdown": "down", "arrowleft": "left",
    "arrowright": "right", "control": "ctrl", "option": "alt", "opt": "alt", "cmd": "win", "command": "win",
    "meta": "win", "super": "win", "windows": "win", "pgup": "pageup", "pgdn": "pagedown", "del": "delete",
    "ins": "insert", "spacebar": "space", "kp_enter": "enter",
}
MODIFIERS = {"ctrl", "shift", "alt", "win"}


def key_name(key: str) -> str:
    k = key.strip().lower()
    return KEY_ALIASES.get(k, k)


def keypress_decision(keys: list[str], focused_label: str, window: WindowInfo | None) -> Decision:
    names = [key_name(k) for k in keys]
    if "enter" not in names:
        return ALLOW
    modifiers = set(names) - {"enter"}
    if runs_commands(window) and not modifiers:
        return Ask(TERMINAL_QUESTION.format(app=_app_name(window)))
    if "ctrl" in modifiers or (not modifiers and is_compose_field(focused_label)):
        target = "Ctrl+Enter" if "ctrl" in modifiers else "Enter"
        return Ask(question("send", target))
    return ALLOW


def _app_name(window: WindowInfo | None) -> str:
    if window is None:
        return "this app"
    return {"windowsterminal.exe": "Windows Terminal", "powershell.exe": "PowerShell", "pwsh.exe": "PowerShell",
            "cmd.exe": "Command Prompt", "explorer.exe": "the Run box"}.get(window.process.lower(), window.process)


def press_decision(label: str) -> Decision:
    if reason := never_reason(label):
        return Deny(reason)
    kind = consequence_of(label)
    return Ask(question(kind, label)) if kind else ALLOW


def type_decision(text: str, focused_label: str, secure: bool, window: WindowInfo | None) -> Decision:
    if secure:
        return Deny("Refused: Remy never types passwords. Type it yourself.")
    if hit := denied_in_typed_payload(text, terminal=runs_commands(window)):
        return Deny(f"Refused: the text runs {hit}. Shell-shaped input is yours to type, not Remy's.")
    if "\n" in text or "\r" in text:
        return keypress_decision(["enter"], focused_label, window)
    return ALLOW


# ---- URLs ----

URL_ALLOWLIST = ("google.com", "youtube.com", "youtu.be")


def url_decision(url: str) -> Decision:
    parts = urlsplit(url.strip())
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return Deny("Refused: Remy opens only http and https links.")
    if reason := never_reason(url):
        return Deny(reason)
    if hit := denied_in_typed_payload(url):
        return Deny(f"Refused: that link carries {hit}.")
    host = parts.hostname.lower().rstrip(".")
    if any(host == h or host.endswith("." + h) for h in URL_ALLOWLIST):
        return ALLOW
    return Ask(f"Open {host} in your browser?")
