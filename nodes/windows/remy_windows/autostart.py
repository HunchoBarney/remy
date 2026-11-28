r"""Open Remy at sign-in: one value under HKCU\...\Run, written by the
installer (on by default) and switched from Remy's window. Per-user only."""

from __future__ import annotations

import sys
import winreg
from pathlib import Path

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
VALUE = "Remy"


def installed_exe() -> Path | None:
    """Remy.exe in an installed build (the embedded Python's pythonw.exe, renamed); None from source."""
    exe = Path(sys.executable)
    return exe if exe.name.lower() == "remy.exe" else None


def command(exe: Path) -> str:
    return f'"{exe}" -I -B -m remy_windows app --startup'


def enabled(key: str = RUN_KEY) -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
            winreg.QueryValueEx(handle, VALUE)
            return True
    except OSError:
        return False


def set_enabled(on: bool, exe: Path | None = None, key: str = RUN_KEY) -> None:
    exe = exe or installed_exe()
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_SET_VALUE) as handle:
        if on:
            if exe is None:
                raise RuntimeError("Only an installed Remy can open at sign-in.")
            winreg.SetValueEx(handle, VALUE, 0, winreg.REG_SZ, command(exe))
        else:
            try:
                winreg.DeleteValue(handle, VALUE)
            except FileNotFoundError:
                pass
