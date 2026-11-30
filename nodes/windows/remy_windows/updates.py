"""Check the signed feed and prepare a verified installer only for signed Remy builds."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import subprocess
import tempfile
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit
from uuid import uuid4

from . import authenticode, build_info, config
from .token import USER_AGENT, tls_context

log = logging.getLogger("remy.updates")
MAX_INSTALLER_BYTES = 512 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024
DOWNLOAD_LIMIT_S = 600


@dataclass(frozen=True)
class Prepared:
    path: Path
    manifest: dict


@dataclass(frozen=True)
class Update:
    version: str
    notes: str
    prepared: Prepared | None = None


class _Rejected(Exception):
    pass


def version_key(version: str) -> tuple[int, int, int] | None:
    match = re.fullmatch(r"(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})", version)
    return (int(match[1]), int(match[2]), int(match[3])) if match else None


def signed_message(version: str, url: str, sha256: str, size: int) -> bytes:
    """Exactly what publish-windows.sh signs: ["remy-windows-update", version, url, sha256, size] joined by
    newlines, lowercase hex, decimal size, no trailing newline."""
    return "\n".join(["remy-windows-update", version, url, sha256, str(size)]).encode("utf-8")


def verified(manifest: dict, public_key: str = config.UPDATE_PUBLIC_KEY) -> bool:
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

        version, url, sha256, size = manifest["version"], manifest["url"], manifest["sha256"], manifest["size"]
        if not (isinstance(version, str) and isinstance(url, str) and isinstance(sha256, str)
                and re.fullmatch(r"[0-9a-f]{64}", sha256) and type(size) is int and size > 0):
            return False
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(public_key, validate=True))
        key.verify(base64.b64decode(manifest["manifest_signature"], validate=True),
                   signed_message(version, url, sha256, size))
        return True
    except Exception:
        return False


def newer(manifest: object, current: str = build_info.VERSION, public_key: str = config.UPDATE_PUBLIC_KEY
          ) -> Update | None:
    """The update to offer, or None: not signed by the key, not newer, or not an https link on the update host."""
    if not isinstance(manifest, dict) or not verified(manifest, public_key):
        log.info("update manifest signature did not verify")
        return None
    offered, mine = version_key(manifest["version"]), version_key(current)
    if offered is None or mine is None or offered <= mine:
        return None
    raw = manifest["url"]
    if "\\" in raw or any(ord(c) < 0x21 or ord(c) == 0x7F for c in raw):
        return None
    try:
        url = urlsplit(raw)
        port = url.port
    except ValueError:
        return None
    if (url.scheme != "https" or url.hostname not in config.UPDATE_HOSTS or url.username is not None
            or port not in (None, 443)):
        return None
    notes = manifest.get("notes")
    return Update(version=manifest["version"], notes=notes[:200] if isinstance(notes, str) else "")


class _HttpsRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or target.username is not None or target.port not in (None, 443):
            raise _Rejected("unsafe download redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url: str, path: Path, size: int) -> None:
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls_context()), _HttpsRedirect())
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
    deadline = time.monotonic() + DOWNLOAD_LIMIT_S
    with opener.open(request, timeout=20) as response, path.open("wb") as output:
        remaining = size
        while block := response.read1(min(CHUNK_BYTES, remaining + 1)):
            remaining -= len(block)
            if remaining < 0:
                raise _Rejected("installer size mismatch")
            if time.monotonic() > deadline:
                raise _Rejected("installer download timed out")
            output.write(block)
        if remaining:
            raise _Rejected("installer size mismatch")


def _installer_version(path: Path) -> str:
    import win32api

    info = win32api.GetFileVersionInfo(str(path), "\\")
    major, minor = divmod(info["FileVersionMS"], 65536)
    patch, revision = divmod(info["FileVersionLS"], 65536)
    return f"{major}.{minor}.{patch}" if revision == 0 else ""


def _verify_installer(path: Path, manifest: dict, publisher) -> None:
    with path.open("rb") as installer:
        if os.fstat(installer.fileno()).st_size != manifest["size"]:
            raise _Rejected("installer size mismatch")
        if hashlib.file_digest(installer, "sha256").hexdigest() != manifest["sha256"]:
            raise _Rejected("installer SHA-256 mismatch")
    signer = authenticode.publisher(path)
    if signer is None:
        raise _Rejected("installer signature is not trusted")
    if signer != publisher:
        raise _Rejected("installer publisher mismatch")
    if _installer_version(path) != manifest["version"]:
        raise _Rejected("installer version mismatch")


def _cache_dir() -> Path:
    return Path(os.environ["LOCALAPPDATA"]) / "Remy" / "updates"


def offer(manifest: object, exe: Path | None, current: str = build_info.VERSION,
          public_key: str = config.UPDATE_PUBLIC_KEY) -> Update | None:
    notice = newer(manifest, current, public_key)
    if notice is None or exe is None:
        return notice
    try:
        publisher = authenticode.publisher(exe)
        if publisher is None:
            log.info("update installer unavailable: running Remy signature is not trusted")
            return notice
        if manifest["size"] > MAX_INSTALLER_BYTES:
            raise _Rejected("installer exceeds download limit")
        cache = _cache_dir()
        cache.mkdir(parents=True, exist_ok=True)
        path = cache / "RemySetup.exe"
        try:
            _verify_installer(path, manifest, publisher)
        except (FileNotFoundError, _Rejected):
            with tempfile.TemporaryDirectory(dir=cache) as staging:
                download = Path(staging) / path.name
                _download(manifest["url"], download, manifest["size"])
                _verify_installer(download, manifest, publisher)
                download.replace(path)
        return Update(notice.version, notice.notes, Prepared(path, dict(manifest)))
    except Exception as error:
        log.info("update installer unavailable: %s", str(error) if isinstance(error, _Rejected) else type(error).__name__)
        return notice


def _launch(path: Path, exe: Path) -> None:
    import win32api
    import win32con
    import win32event

    from . import autostart

    tasks = "autostart" if autostart.enabled() else ""
    event_name = f"Local\\RemyUpdate-{uuid4()}"
    ready = win32event.CreateEvent(None, True, False, event_name)
    try:
        installer = subprocess.Popen([str(path), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/SP-", "/NORESTART",
                                      "/NOCLOSEAPPLICATIONS", f"/DIR={exe.parent}", f"/TASKS={tasks}",
                                      f"/REMYUPDATEPID={os.getpid()}", f"/REMYUPDATEEVENT={event_name}"],
                                     cwd=exe.parent, creationflags=subprocess.DETACHED_PROCESS)
        process = win32api.OpenProcess(win32con.SYNCHRONIZE, False, installer.pid)
        try:
            if win32event.WaitForMultipleObjects((process, ready), False, 60_000) != win32event.WAIT_OBJECT_0 + 1:
                raise _Rejected("installer did not accept the update handoff")
        finally:
            process.Close()
    finally:
        ready.Close()


def install(update: Prepared, exe: Path, current: str = build_info.VERSION,
            public_key: str = config.UPDATE_PUBLIC_KEY, on_failure: Callable[[str], None] = lambda _reason: None
            ) -> bool:
    import win32file
    from .desktop import is_elevated

    try:
        if is_elevated() or newer(update.manifest, current, public_key) is None:
            raise _Rejected("update no longer eligible")
        publisher = authenticode.publisher(exe)
        if publisher is None:
            raise _Rejected("running Remy signature is not trusted")
        lock = win32file.CreateFile(str(update.path), win32file.GENERIC_READ, win32file.FILE_SHARE_READ, None,
                                    win32file.OPEN_EXISTING, win32file.FILE_ATTRIBUTE_NORMAL, None)
        try:
            _verify_installer(update.path, update.manifest, publisher)
            _launch(update.path, exe)
        finally:
            lock.Close()
        return True
    except Exception as error:
        reason = str(error) if isinstance(error, _Rejected) else type(error).__name__
        log.info("update restart failed: %s", reason)
        on_failure("The update didn't finish." if reason == "installer did not accept the update handoff"
                   else "Remy couldn't verify the download.")
        return False


def check(url: str = config.UPDATE_MANIFEST, exe: Path | None = None) -> Update | None:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(request, context=tls_context(), timeout=20) as response:
            manifest = json.loads(response.read(65536))
    except Exception as error:
        log.info("update check failed: %s", type(error).__name__)
        return None
    update = offer(manifest, exe)
    log.info("update check: %s", update.version if update else "nothing newer")
    return update
