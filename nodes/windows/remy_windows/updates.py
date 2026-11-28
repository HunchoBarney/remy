"""The beta's update notice. It reads latest.json and, when the manifest's own signature checks out
against the key in config and its version is newer than this build, Remy's window says so and links
the signed download URL. It never downloads or runs anything, so it checks manifest_signature (over
the version, URL, SHA-256 and size), not the installer's bytes. Anything that doesn't check out shows
nothing."""

from __future__ import annotations

import base64
import json
import logging
import re
import urllib.request
from dataclasses import dataclass
from urllib.parse import urlsplit

from . import build_info, config
from .token import USER_AGENT, tls_context

log = logging.getLogger("remy.updates")


@dataclass(frozen=True)
class Update:
    version: str
    url: str
    notes: str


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
    return Update(version=manifest["version"], url=manifest["url"], notes=notes[:200] if isinstance(notes, str) else "")


def check(url: str = config.UPDATE_MANIFEST) -> Update | None:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(request, context=tls_context(), timeout=20) as response:
            manifest = json.loads(response.read(65536))
    except Exception as error:
        log.info("update check failed: %s", type(error).__name__)
        return None
    update = newer(manifest)
    log.info("update check: %s", update.version if update else "nothing newer")
    return update
