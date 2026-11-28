"""What the installer runs before an upgrade and the uninstaller runs before
removing files: stop this install's running Remy, and on uninstall forget
the install token and the sign-in entry. The device id stays in Credential
Manager (a random id, not a secret), so a reinstall isn't counted as a new
PC by jarvis-keys' registration limits, as on the Mac."""

from __future__ import annotations

import ctypes
import os
from ctypes import wintypes
from pathlib import Path

from . import autostart, config, token

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)


class _Entry(ctypes.Structure):
    _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_wchar * 260)]


kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel32.OpenProcess.restype = wintypes.HANDLE


def _image(pid: int) -> str:
    handle = kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(1024)
        buffer = ctypes.create_unicode_buffer(1024)
        ok = kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size))
        return buffer.value if ok else ""
    finally:
        kernel32.CloseHandle(handle)


REMY_PROCESSES = {"remy.exe", "python.exe", "pythonw.exe"}


def stop_running(app_dir: Path) -> int:
    """Ends Remy's processes started from app_dir, never the uninstaller or this one. Returns how many."""
    root = str(app_dir.resolve()).lower().rstrip("\\") + "\\"
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    entry = _Entry(dwSize=ctypes.sizeof(_Entry))
    stopped = 0
    try:
        more = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            pid = entry.th32ProcessID
            image = _image(pid).lower()
            if pid != os.getpid() and image.startswith(root) and Path(image).name in REMY_PROCESSES:
                handle = kernel32.OpenProcess(0x0001 | 0x00100000, False, pid)
                if handle:
                    if kernel32.TerminateProcess(handle, 0):
                        kernel32.WaitForSingleObject(handle, 5000)
                        stopped += 1
                    kernel32.CloseHandle(handle)
            more = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return stopped


def uninstall_cleanup(app_dir: Path) -> None:
    """Stop Remy, then forget every install token an installed Remy keeps (one per brain), its TPM keys and the
    sign-in entry."""
    from . import devicekey

    stop_running(app_dir)
    store = token.CredentialStore()
    for (token_target, _), url in zip(config.installed_targets(), (config.PRODUCTION_BRAIN, config.STAGING_BRAIN)):
        store.delete(token_target)
        try:
            devicekey.DeviceKey(name=config.key_name(url)).forget()
        except devicekey.DeviceKeyError:
            pass
    autostart.set_enabled(False)
