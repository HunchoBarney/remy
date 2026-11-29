"""Where Remy connects, where it keeps its token and where it checks for updates. Fixed in code: no
file, environment variable or registry value changes them, and a beta build talks to the production
brain only."""

from __future__ import annotations

import ctypes
import os
import re
from urllib.parse import urlsplit

from . import approvalkey, build_info, devicekey, token

PRODUCTION_BRAIN = "wss://remy-brain.gokayakusa.workers.dev/v1/node"
STAGING_BRAIN = "wss://remy-brain-staging.gokayakusa.workers.dev/v1/node"

UPDATE_MANIFEST = "https://remy-updates.pages.dev/windows/latest.json"
UPDATE_PAGE = "https://updates.heyremy.net/"
UPDATE_HOSTS = {"updates.heyremy.net"}
# JARA-102's Windows update key: raw Ed25519, base64. It signs latest.json's manifest_signature.
UPDATE_PUBLIC_KEY = "Q4nVcnwbWovw9SzDaHpy9WaQV2U1AdzIT0YMdStcayc="

MINIMUM_WINDOWS = "Windows 10 version 2004 (build 19041), 64-bit"
MICROPHONE_SETTINGS = "ms-settings:privacy-microphone"


def installed() -> bool:
    return build_info.CHANNEL != "source"


def developer_build() -> bool:
    """Dev and source builds may pick the staging brain; beta builds can't."""
    return build_info.CHANNEL in ("dev", "source")


def brain_choices() -> dict[str, str]:
    choices = {"Production": PRODUCTION_BRAIN}
    if developer_build():
        choices["Staging (developer build)"] = STAGING_BRAIN
    return choices


def credential_targets(brain_url: str) -> tuple[str, str]:
    """Credential Manager names for the install token and device id, one pair per brain, so a
    production install and the staging one never overwrite each other. A source checkout on staging
    keeps the original names, which hold the install bound there."""
    host = urlsplit(brain_url).hostname or ""
    if not installed() and brain_url == STAGING_BRAIN:
        return token.TOKEN_TARGET, token.DEVICE_TARGET
    return f"Remy/{host}/install-token", f"Remy/{host}/device-id"


def key_name(brain_url: str, name: str = devicekey.KEY_NAME) -> str:
    """The TPM key's name for a brain, one per brain like the token, so signing in on staging never
    replaces the production key. A source checkout on staging keeps the original name."""
    if not installed() and brain_url == STAGING_BRAIN:
        return name
    return f"{name} {urlsplit(brain_url).hostname or ''}".strip()


def approval_key_name(brain_url: str) -> str:
    return key_name(brain_url, approvalkey.KEY_NAME)


def device_name() -> str:
    """This PC's name in the home: "<first name>'s PC", from the Windows account's display name, else its
    user name. The brain cleans it again (letters, digits, spaces and ' . _ ( ) -, at most 40)."""
    name = ""
    try:
        size = ctypes.c_ulong(256)
        buffer = ctypes.create_unicode_buffer(size.value)
        if ctypes.windll.secur32.GetUserNameExW(3, buffer, ctypes.byref(size)):
            name = buffer.value
    except (AttributeError, OSError):
        pass
    first = re.sub(r"[^\w' .()-]", "", (name or os.environ.get("USERNAME", "")).split(",")[-1].strip()).split()
    return f"{first[0][:1].upper()}{first[0][1:30]}'s PC" if first else "Windows PC"


def installed_targets() -> list[tuple[str, str]]:
    """Every pair an installed Remy may have written: what uninstalling removes."""
    return [credential_targets(url) for url in (PRODUCTION_BRAIN, STAGING_BRAIN)]
