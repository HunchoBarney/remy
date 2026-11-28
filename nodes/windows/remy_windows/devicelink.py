"""Device links (#172, docs/node-protocol.md "Device links"): a signed-in device mints a code, a new install
redeems it (account.sign_in), and the minting device's person allows the join with a tap (node.py).

Both sides show the new install's device-key fingerprint so the person can compare them (devicekey.fingerprint,
the one place its length and grouping live)."""

from __future__ import annotations

import re

from .devicekey import FINGERPRINT, fingerprint  # noqa: F401
LINK_CODE = re.compile(r"[23456789ABCDEFGHJKMNPQRSTVWXYZ]{6}")
# A link code works for 10 minutes; nothing about one stays on screen longer.
LINK_MAX_S = 600
KINDS = {"mac": "Mac", "windows": "Windows PC", "ios": "iPhone", "tv": "TV"}

