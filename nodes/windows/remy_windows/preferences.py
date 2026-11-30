"""Remy's local Windows user preferences."""

from __future__ import annotations

import winreg

KEY = r"Software\Remy"
LISTEN = "ListenForHeyRemy"
DITHER = "DitherBackground"


def _read_switch(name: str, unavailable: bool) -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY) as handle:
            value, kind = winreg.QueryValueEx(handle, name)
    except FileNotFoundError:
        return True
    except OSError:
        return unavailable
    return value == 1 if kind == winreg.REG_DWORD and value in (0, 1) else unavailable


def _write_switch(name: str, on: bool) -> None:
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, KEY, 0, winreg.KEY_SET_VALUE) as handle:
        winreg.SetValueEx(handle, name, 0, winreg.REG_DWORD, int(on))


def listening() -> bool:
    return _read_switch(LISTEN, unavailable=False)


def set_listening(on: bool) -> None:
    _write_switch(LISTEN, on)


def dither_background() -> bool:
    return _read_switch(DITHER, unavailable=True)


def set_dither_background(on: bool) -> None:
    _write_switch(DITHER, on)
