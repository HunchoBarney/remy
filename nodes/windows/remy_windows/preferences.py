"""Remy's local Windows user preferences."""

from __future__ import annotations

import winreg

KEY = r"Software\Remy"
LISTEN = "ListenForHeyRemy"


def listening() -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY) as handle:
            value, kind = winreg.QueryValueEx(handle, LISTEN)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return kind == winreg.REG_DWORD and value == 1


def set_listening(on: bool) -> None:
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, KEY, 0, winreg.KEY_SET_VALUE) as handle:
        winreg.SetValueEx(handle, LISTEN, 0, winreg.REG_DWORD, int(on))
