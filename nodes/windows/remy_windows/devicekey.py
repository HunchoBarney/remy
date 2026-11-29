"""This PC's device possession key (KAR-286; docs/node-protocol.md, "Device keys"; brain #141).

A P-256 ECDSA key created in the TPM through the Microsoft Platform Crypto Provider (NCrypt), for the
signed-in Windows user, with no export policy and no UI. Its private half never leaves the TPM; Windows
keeps only a TPM-wrapped blob for it under the user's profile, which is useless on any other PC or after the
TPM is cleared. There is no software fallback: a PC without a TPM 2.0 can't hold a device key.

The node proves it holds the key on GET /v1/node and on POST /v1/account/redeem:
  1. POST /v1/device/challenge (Bearer install token) answers {nonce, expires}, single use, 60 s.
  2. It signs the UTF-8 bytes of "remy-device-v1\n<node|redeem>\n<nonce>\n<install sha256 hex>" with
     ECDSA P-256 over SHA-256, giving raw r||s.
  3. X-Remy-Device-Key carries the base64url 65-byte point 04||X||Y, and X-Remy-Device-Proof
     "<nonce>.<base64url r||s>".
The key registers only when a redeem binds a new install token. Nothing here logs or prints the key, a
proof or a signature, and nothing secret is written to disk."""

from __future__ import annotations

import base64
import ctypes
import hashlib
import http.client
import json
import logging
import os
import re
import struct
import urllib.error
import urllib.request
from ctypes import wintypes
from typing import Any, Callable, Protocol
from urllib.parse import urlsplit

from .token import TOKEN_TARGET, USER_AGENT, sha256_hex, tls_context

log = logging.getLogger("remy.devicekey")

KEY_NAME = "Remy device key"
PROVIDER = "Microsoft Platform Crypto Provider"
ALGORITHM = "ECDSA_P256"
KEY_HEADER = "X-Remy-Device-Key"
PROOF_HEADER = "X-Remy-Device-Proof"

NO_TPM = ("This PC has no TPM 2.0 that Windows can use, so Remy can't secure its sign-in here. "
          "Turn on the TPM (often called PTT or fTPM) in the PC's firmware settings, then sign in again.")
SIGNED_OUT = "This PC was signed out of Remy. Sign in again with a new code."
LOST = ("This PC's Remy security key is gone (the TPM was cleared, or this is a new PC or Windows user). "
        "Sign in to Remy again with a new code.")
RELINK = "relink_required"


class DeviceKeyError(Exception):
    """Something the person reads: why this PC can't prove it's itself."""


class Retryable(DeviceKeyError):
    pass


class RedeemCancelled(DeviceKeyError):
    pass


class NoTpm(DeviceKeyError):
    pass


class KeyLost(DeviceKeyError):
    pass


class SignedOut(DeviceKeyError):
    """The brain doesn't know this install token any more (revoked or unknown): the same as close 4003."""


class Provider(Protocol):
    """Where the key lives. Each call opens the key by name and frees it again."""

    def exists(self, name: str) -> bool: ...
    def create(self, name: str) -> None: ...
    def public_point(self, name: str) -> bytes: ...
    def sign_digest(self, name: str, digest: bytes) -> bytes: ...
    def delete(self, name: str) -> None: ...


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


# The device-link fingerprint (#172 at f96a645): the first FINGERPRINT_BITS of the SHA-256 of the UTF-8
# X-Remy-Device-Key string, MSB first, as RFC 4648 base32 in groups of FINGERPRINT_GROUP characters.
FINGERPRINT_BITS = 80
FINGERPRINT_GROUP = 4
FINGERPRINT = re.compile("-".join([f"[A-Z2-7]{{{FINGERPRINT_GROUP}}}"] * (FINGERPRINT_BITS // 5 // FINGERPRINT_GROUP)))


def fingerprint(public_key: str) -> str:
    code = base64.b32encode(hashlib.sha256(public_key.encode("utf-8")).digest()[:FINGERPRINT_BITS // 8]).decode("ascii")
    return "-".join(code[i:i + FINGERPRINT_GROUP] for i in range(0, len(code), FINGERPRINT_GROUP))


def proof_message(purpose: str, nonce: str, install: str) -> bytes:
    if purpose not in ("node", "redeem"):
        raise ValueError("purpose must be node or redeem")
    return f"remy-device-v1\n{purpose}\n{nonce}\n{install}".encode("utf-8")


class DeviceKey:
    """The install's key, by name, in a provider (the TPM unless a test passes another)."""

    def __init__(self, provider: Provider | None = None, name: str = KEY_NAME):
        self.provider = provider if provider is not None else PlatformCrypto()
        self.name = name

    def present(self) -> bool:
        return self.provider.exists(self.name)

    def renew(self) -> None:
        """Before every redeem: delete any key by this name and create a new one, so the only key that can ever
        register is one this sign-in made, never one planted under the name earlier (JARA-170 D-01)."""
        self.provider.delete(self.name)
        if self.provider.exists(self.name):
            raise KeyLost(LOST)
        self.provider.create(self.name)
        log.info("device key created")

    def public_key(self) -> str:
        point = self.provider.public_point(self.name)
        if len(point) != 65 or point[0] != 4:
            raise KeyLost(LOST)
        return b64url(point)

    def fingerprint(self) -> str:
        """The key's short id every screen shows (#172): SHA-256 of the UTF-8 X-Remy-Device-Key string, its first
        80 bits as 16 RFC 4648 base32 characters, as XXXX-XXXX-XXXX-XXXX (see fingerprint). Not secret."""
        return fingerprint(self.public_key())

    def proof(self, purpose: str, nonce: str, install: str) -> str:
        signature = self.provider.sign_digest(self.name, hashlib.sha256(proof_message(purpose, nonce, install)).digest())
        if len(signature) != 64:
            raise KeyLost(LOST)
        return f"{nonce}.{b64url(signature)}"

    def headers(self, purpose: str, nonce: str, install: str) -> dict[str, str]:
        return {KEY_HEADER: self.public_key(), PROOF_HEADER: self.proof(purpose, nonce, install)}

    def forget(self) -> None:
        self.provider.delete(self.name)


# ---------------------------------------------------------------- the brain's HTTP routes

Http = Callable[[str, str, str, dict[str, Any] | None, dict[str, str]], tuple[int, dict[str, Any]]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the install token, and the proof, to wherever it points."""

    def redirect_request(self, *args, **kwargs):
        return None


def http_base(brain_url: str) -> str:
    """https://<host> for wss://<host>/v1/node; http:// only for ws:// (the loopback fake brain)."""
    parts = urlsplit(brain_url)
    scheme = {"wss": "https", "ws": "http", "https": "https", "http": "http"}.get(parts.scheme)
    if not scheme or not parts.netloc:
        raise ValueError("not a brain URL")
    return f"{scheme}://{parts.netloc}"


def brain_request(method: str, url: str, token: str, body: dict[str, Any] | None, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    handlers: list[Any] = [_NoRedirect()]
    if url.startswith("https://"):
        handlers.append(urllib.request.HTTPSHandler(context=tls_context()))
    opener = urllib.request.build_opener(*handlers)
    request = urllib.request.Request(url, method=method, data=json.dumps(body or {}).encode(), headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": USER_AGENT, **headers})
    try:
        try:
            with opener.open(request, timeout=20) as response:
                status, raw = response.status, response.read()
        except urllib.error.HTTPError as error:
            with error:
                status, raw = error.code, error.read()
    except (OSError, http.client.HTTPException) as error:
        raise Retryable(f"The brain couldn't be reached ({type(error).__name__}).") from None
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        parsed = {}
    return status, parsed if isinstance(parsed, dict) else {}


def challenge(base: str, token: str, http: Http = brain_request) -> str | None:
    """A fresh nonce, or None from a brain that doesn't do device keys yet (no route)."""
    status, body = http("POST", f"{base}/v1/device/challenge", token, None, {})
    if status == 404:
        return None
    if status == 401:
        raise SignedOut(SIGNED_OUT)
    if status == 429:
        raise DeviceKeyError("The brain is handing out too many challenges for this PC; trying again shortly.")
    if status in (500, 502, 503, 504):
        raise Retryable(f"The brain's challenge failed (HTTP {status}).")
    nonce = body.get("nonce") if status == 200 else None
    if not isinstance(nonce, str) or not nonce or "." in nonce:
        raise DeviceKeyError(f"The brain's challenge failed (HTTP {status}).")
    return nonce


def node_headers(base: str, token: str, key: DeviceKey, http: Http = brain_request) -> dict[str, str]:
    """The proof for a /v1/node connect. Empty when this PC has no key yet (it registers one at its next
    sign-in) or the brain has no challenge route; the brain decides whether that's enough."""
    try:
        if not key.present():
            log.info("no device key on this PC")
            return {}
    except NoTpm:
        log.warning("no TPM 2.0; connecting without a device key")
        return {}
    nonce = challenge(base, token, http)
    if nonce is None:
        return {}
    try:
        return key.headers("node", nonce, sha256_hex(token))
    except KeyLost:
        log.warning("device key unusable; connecting without it")
        return {}


def redeem(base: str, token: str, code: str, key: DeviceKey, http: Http = brain_request,
           device: dict[str, str] | None = None, renew: bool = True,
           stopped: Callable[[], bool] = lambda: False,
           approval: Callable[[str, str], dict[str, str] | None] | None = None) -> dict[str, Any]:
    """POST /v1/account/redeem with the proof of a key made fresh for this redeem. Answers the
    brain's {account, device_key}; device_key is "registered" for a new install token, or "relink_required"
    when the token already had a home or an account (sign in again with a new token). Raises DeviceKeyError
    with the brain's error, SignedOut, or NoTpm.
    device: {kind, name}, sent with the code (#172). A link code's join answers 202 {waiting: true, expires_at,
    fingerprint} until the device that made it allows it; the caller redeems again with renew=False, so the
    same key that claimed the code keeps proving itself."""
    if stopped():
        raise RedeemCancelled
    if renew:
        key.renew()
    install = sha256_hex(token)
    for attempt in range(2):
        if stopped():
            raise RedeemCancelled
        nonce = challenge(base, token, http)
        if stopped():
            raise RedeemCancelled
        if nonce is None:
            raise DeviceKeyError("This brain doesn't accept device keys yet.")
        payload: dict[str, Any] = {"code": code, **({"device": device} if device else {})}
        headers = key.headers("redeem", nonce, install)
        if approval is not None and not stopped():
            if proof := approval(nonce, install):
                payload["approval_key"] = proof
            else:
                approval = None
        if stopped():
            raise RedeemCancelled
        status, body = http("POST", f"{base}/v1/account/redeem", token, payload, headers)
        if stopped():
            raise RedeemCancelled
        if status == 202:
            return {**body, "waiting": True}
        if status == 200:
            log.info("redeemed; device key %s", body.get("device_key", "not registered"))
            return body
        error = str(body.get("error", f"HTTP {status}"))
        log.warning("redeem refused: %s %s", status, error)
        if error == "device_proof_invalid" and attempt == 0:
            continue
        if error in ("device_proof_invalid", "device_proof_required", "device_key_required"):
            raise KeyLost(LOST)
        if status in (500, 502, 503, 504):
            raise Retryable(error)
        raise DeviceKeyError(error)
    raise KeyLost(LOST)


def relink(key: DeviceKey, store) -> None:
    """The re-sign-in path after a lost key: forget this PC's install token and its key, so the next sign-in
    mints a new token and a new key and registers it with a new code. The old token stays in jarvis-keys
    until the account's next redeem signs it out (or the owner removes it on the dashboard)."""
    store.delete(TOKEN_TARGET)
    try:
        key.forget()
    except NoTpm:
        pass
    log.info("install token and device key forgotten for re-link")


# ---------------------------------------------------------------- the TPM, through NCrypt

NCRYPT_SILENT_FLAG = 0x40
NTE_BAD_KEYSET = 0x80090016
NTE_NOT_FOUND = 0x80090011
NCRYPT_ALLOW_SIGNING_FLAG = 0x2
BCRYPT_ECDSA_PUBLIC_P256_MAGIC = 0x31534345
_NOT_FOUND = {NTE_BAD_KEYSET, NTE_NOT_FOUND}


class PlatformCrypto:
    """The Microsoft Platform Crypto Provider: keys in this PC's TPM, for the current Windows user (no
    NCRYPT_MACHINE_KEY_FLAG), opened and used with NCRYPT_SILENT_FLAG so Windows never shows a prompt. The key
    has no UI policy, so deleting it (where the PCP refuses the silent flag) asks nothing either."""

    def __init__(self):
        self._ncrypt = None

    @property
    def ncrypt(self):
        if self._ncrypt is None:
            if os.name != "nt":
                raise NoTpm(NO_TPM)
            lib = ctypes.WinDLL("ncrypt")
            handle, p_handle, dword, p_dword = ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t), wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)
            for name, args in {
                "NCryptOpenStorageProvider": (p_handle, wintypes.LPCWSTR, dword),
                "NCryptOpenKey": (handle, p_handle, wintypes.LPCWSTR, dword, dword),
                "NCryptCreatePersistedKey": (handle, p_handle, wintypes.LPCWSTR, wintypes.LPCWSTR, dword, dword),
                "NCryptSetProperty": (handle, wintypes.LPCWSTR, ctypes.c_void_p, dword, dword),
                "NCryptGetProperty": (handle, wintypes.LPCWSTR, ctypes.c_void_p, dword, p_dword, dword),
                "NCryptFinalizeKey": (handle, dword),
                "NCryptExportKey": (handle, handle, wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, dword, p_dword, dword),
                "NCryptSignHash": (handle, ctypes.c_void_p, ctypes.c_char_p, dword, ctypes.c_void_p, dword, p_dword, dword),
                "NCryptDeleteKey": (handle, dword),
                "NCryptFreeObject": (handle,),
            }.items():
                function = getattr(lib, name)
                function.argtypes, function.restype = args, ctypes.c_long
            self._ncrypt = lib
        return self._ncrypt

    def _call(self, name: str, *args) -> int:
        return getattr(self.ncrypt, name)(*args) & 0xFFFFFFFF

    def _provider(self) -> int:
        provider = ctypes.c_size_t()
        if self._call("NCryptOpenStorageProvider", ctypes.byref(provider), PROVIDER, 0):
            raise NoTpm(NO_TPM)
        try:
            platform = self._string(provider.value, "PCP_PLATFORM_TYPE")
        except DeviceKeyError:
            platform = ""
        if "TPM-Version:2.0" not in platform:
            self._call("NCryptFreeObject", provider.value)
            raise NoTpm(NO_TPM)
        return provider.value

    def _string(self, handle: int, prop: str) -> str:
        size = wintypes.DWORD()
        if self._call("NCryptGetProperty", handle, prop, None, 0, ctypes.byref(size), NCRYPT_SILENT_FLAG):
            raise DeviceKeyError(prop)
        buffer = ctypes.create_string_buffer(size.value)
        if self._call("NCryptGetProperty", handle, prop, buffer, size, ctypes.byref(size), NCRYPT_SILENT_FLAG):
            raise DeviceKeyError(prop)
        return buffer.raw[:size.value].decode("utf-16-le").rstrip("\0")

    def _dword(self, handle: int, prop: str) -> int:
        value, size = wintypes.DWORD(), wintypes.DWORD()
        if self._call("NCryptGetProperty", handle, prop, ctypes.byref(value), 4, ctypes.byref(size), NCRYPT_SILENT_FLAG):
            raise DeviceKeyError(prop)
        return value.value

    def _open(self, name: str) -> tuple[int, int | None]:
        """(provider, key), key None when there's no key by that name. The caller frees both. The PCP names
        an ECDSA key's algorithm "ECDSA" whatever its curve; public_point checks the curve is P-256."""
        provider = self._provider()
        key = ctypes.c_size_t()
        status = self._call("NCryptOpenKey", provider, ctypes.byref(key), name, 0, NCRYPT_SILENT_FLAG)
        if status in _NOT_FOUND:
            return provider, None
        if status:
            self._call("NCryptFreeObject", provider)
            raise KeyLost(LOST)
        try:
            if self._string(key.value, "Algorithm Group") != "ECDSA":
                raise KeyLost(LOST)
        except DeviceKeyError:
            self._call("NCryptFreeObject", key.value)
            self._call("NCryptFreeObject", provider)
            raise KeyLost(LOST) from None
        return provider, key.value

    def _with_key(self, name: str, use: Callable[[int], Any]) -> Any:
        provider, key = self._open(name)
        try:
            if key is None:
                raise KeyLost(LOST)
            return use(key)
        finally:
            if key is not None:
                self._call("NCryptFreeObject", key)
            self._call("NCryptFreeObject", provider)

    def exists(self, name: str) -> bool:
        try:
            provider, key = self._open(name)
        except KeyLost:
            return True  # there's something by that name; using it says it's lost
        if key is not None:
            self._call("NCryptFreeObject", key)
        self._call("NCryptFreeObject", provider)
        return key is not None

    def create(self, name: str) -> None:
        provider = self._provider()
        key = ctypes.c_size_t()
        try:
            no_export, signing = wintypes.DWORD(0), wintypes.DWORD(NCRYPT_ALLOW_SIGNING_FLAG)
            status = (self._call("NCryptCreatePersistedKey", provider, ctypes.byref(key), ALGORITHM, name, 0, 0)
                      or self._call("NCryptSetProperty", key.value, "Export Policy", ctypes.byref(no_export), 4, NCRYPT_SILENT_FLAG)
                      or self._call("NCryptSetProperty", key.value, "Key Usage", ctypes.byref(signing), 4, NCRYPT_SILENT_FLAG)
                      or self._call("NCryptFinalizeKey", key.value, NCRYPT_SILENT_FLAG))
            if status:
                log.warning("TPM refused the device key: 0x%08x", status)
                raise NoTpm(NO_TPM)
        except DeviceKeyError:
            if key.value:
                self._call("NCryptFreeObject", key.value)
            self._call("NCryptFreeObject", provider)
            self._delete_quietly(name)
            raise
        self._call("NCryptFreeObject", key.value)
        self._call("NCryptFreeObject", provider)

    def export_policy(self, name: str) -> int:
        return self._with_key(name, lambda key: self._dword(key, "Export Policy"))

    def export(self, name: str, blob_type: str) -> bytes:
        def run(key: int) -> bytes:
            size = wintypes.DWORD()
            if self._call("NCryptExportKey", key, 0, blob_type, None, None, 0, ctypes.byref(size), NCRYPT_SILENT_FLAG):
                raise DeviceKeyError("export refused")
            buffer = ctypes.create_string_buffer(size.value)
            if self._call("NCryptExportKey", key, 0, blob_type, None, buffer, size, ctypes.byref(size), NCRYPT_SILENT_FLAG):
                raise DeviceKeyError("export refused")
            return buffer.raw[:size.value]
        return self._with_key(name, run)

    def public_point(self, name: str) -> bytes:
        try:
            blob = self.export(name, "ECCPUBLICBLOB")
        except DeviceKeyError:
            raise KeyLost(LOST) from None
        magic, length = struct.unpack_from("<II", blob)
        if magic != BCRYPT_ECDSA_PUBLIC_P256_MAGIC or length != 32 or len(blob) != 8 + 64:
            raise KeyLost(LOST)
        return b"\x04" + blob[8:]

    def sign_digest(self, name: str, digest: bytes) -> bytes:
        def run(key: int) -> bytes:
            signature, size = ctypes.create_string_buffer(64), wintypes.DWORD()
            if self._call("NCryptSignHash", key, None, digest, len(digest), signature, 64, ctypes.byref(size), NCRYPT_SILENT_FLAG):
                raise KeyLost(LOST)
            return signature.raw[:size.value]
        return self._with_key(name, run)

    def delete(self, name: str) -> None:
        self._delete_quietly(name)

    def _delete_quietly(self, name: str) -> None:
        provider = self._provider()
        key = ctypes.c_size_t()
        try:
            if not self._call("NCryptOpenKey", provider, ctypes.byref(key), name, 0, NCRYPT_SILENT_FLAG):
                if self._call("NCryptDeleteKey", key.value, 0):
                    self._call("NCryptFreeObject", key.value)
        finally:
            self._call("NCryptFreeObject", provider)
