"""This PC's jarvis-keys install token: registered once, the way the Mac does
(POST /v1/installs on jarvis-keys), and kept only in Windows Credential
Manager for the signed-in user. The token is never printed or logged;
"python -m remy_windows token-hash" shows its SHA-256, which is what the owner binds."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import ssl
import urllib.request

from . import build_info

KEYS_URL = "https://jarvis-keys.gokayakusa.workers.dev"
# A source checkout's install (the one bound on staging); an installed Remy keeps one per brain, see
# config.credential_targets.
TOKEN_TARGET = "Remy/install-token"
DEVICE_TARGET = "Remy/device-id"
TOKEN_PATTERN = re.compile(r"^jv1_[A-Za-z0-9_-]{43}$")
# Cloudflare turns away Python's default User-Agent (error 1010), so the node names itself.
USER_AGENT = f"Remy-Windows/{build_info.VERSION}"


class RegistrationError(Exception):
    pass


def sha256_hex(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def tls_context() -> ssl.SSLContext:
    """Windows' own certificate validation (CryptoAPI through truststore), hostname checks on."""
    import truststore

    return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)


class CredentialStore:
    """Generic credentials in Credential Manager, persisted for this user on this PC only."""

    def read(self, target: str) -> str | None:
        import pywintypes
        import win32cred

        try:
            credential = win32cred.CredRead(target, win32cred.CRED_TYPE_GENERIC)
        except pywintypes.error:
            return None
        blob = credential["CredentialBlob"]
        value = blob.decode("utf-16-le") if isinstance(blob, bytes) else str(blob)
        return value or None

    def write(self, target: str, value: str) -> None:
        import win32cred

        win32cred.CredWrite({
            "Type": win32cred.CRED_TYPE_GENERIC, "TargetName": target, "UserName": "Remy",
            "CredentialBlob": value, "Persist": win32cred.CRED_PERSIST_LOCAL_MACHINE,
            "Comment": "Remy for Windows",
        }, 0)

    def delete(self, target: str) -> None:
        import pywintypes
        import win32cred

        try:
            win32cred.CredDelete(target, win32cred.CRED_TYPE_GENERIC, 0)
        except pywintypes.error:
            pass


def _post_install(device: str, context: ssl.SSLContext, keys_url: str) -> str:
    request = urllib.request.Request(f"{keys_url}/v1/installs", data=json.dumps({"device": device}).encode(),
                                     headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
                                     method="POST")
    try:
        with urllib.request.urlopen(request, context=context, timeout=20) as response:
            status, body = response.status, response.read()
    except urllib.error.HTTPError as error:
        try:
            code = json.loads(error.read())["error"]["code"]
        except Exception:
            code = "unknown"
        raise RegistrationError(f"jarvis-keys refused the registration ({error.code} {code}).") from None
    except OSError as error:
        raise RegistrationError(f"jarvis-keys couldn't be reached ({type(error).__name__}).") from None
    token = json.loads(body).get("token", "") if status == 201 else ""
    if not TOKEN_PATTERN.match(token):
        raise RegistrationError(f"jarvis-keys answered {status} without a token.")
    return token


def install_token(store: CredentialStore | None = None, register: bool = True,
                  keys_url: str = KEYS_URL, post=_post_install,
                  targets: tuple[str, str] = (TOKEN_TARGET, DEVICE_TARGET)) -> str:
    """The stored token, registering one first when there is none. targets: the Credential Manager
    names for the token and the device id."""
    store = store or CredentialStore()
    token_target, device_target = targets
    token = store.read(token_target)
    if token and TOKEN_PATTERN.match(token):
        return token
    if not register:
        raise RegistrationError("This PC has no install token yet. Run: python -m remy_windows register")
    device = store.read(device_target)
    if not device or not re.fullmatch(r"[0-9a-f]{32}", device):
        device = secrets.token_hex(16)
        store.write(device_target, device)
    token = post(device, tls_context(), keys_url)
    store.write(token_target, token)
    if store.read(token_target) != token:
        raise RegistrationError("Credential Manager didn't keep the token.")
    return token


def dev_token() -> str:
    """A throwaway token for the fake brain, so the real one never goes to a local test server."""
    return "jv1_" + secrets.token_urlsafe(32)[:43]
