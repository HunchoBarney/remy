"""D-1 approval signing. The TPM possession key is never used here."""

from __future__ import annotations

import asyncio
import base64
import logging
from contextlib import contextmanager, nullcontext
from typing import Awaitable, Callable, ContextManager, Protocol

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

KEY_NAME = "Remy approval key"
ALG = "rs256"
log = logging.getLogger("remy.hello")


class Credential(Protocol):
    def public_key(self) -> bytes: ...

    async def sign(self, data: bytes) -> bytes | None: ...


class KeyManager(Protocol):
    async def open(self, name: str, create: bool) -> Credential | None: ...


class ConsentVerifier(Protocol):
    async def available(self) -> bool: ...


def b64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


class ApprovalKey:
    def __init__(self, name: str, manager: KeyManager, verifier: ConsentVerifier,
                 apartment: Callable[[], ContextManager] = nullcontext):
        self.name, self.manager, self.verifier, self.apartment = name, manager, verifier, apartment

    async def registration(self, nonce: str, install: str, stopped: Callable[[], bool]) -> dict[str, str] | None:
        result = await self._sign(lambda key: f"remy-approval-register-v1\n{nonce}\n{install}\n{ALG}\n{key}".encode(),
                                  create=True, stopped=stopped)
        return {"alg": ALG, "key": result[0], "signature": result[1]} if result else None

    async def sign(self, data: bytes) -> str | None:
        result = await self._sign(lambda _: data)
        return result[1] if result else None

    async def _sign(self, data: Callable[[str], bytes], create: bool = False,
                    stopped: Callable[[], bool] = lambda: False) -> tuple[str, str] | None:
        try:
            with self.apartment():
                if stopped() or not await self.verifier.available() or stopped():
                    return None
                credential = await self.manager.open(self.name, create)
                if credential is None or stopped():
                    return None
                key = credential.public_key()
                public = serialization.load_der_public_key(key)
                if not isinstance(public, rsa.RSAPublicKey) or public.key_size < 2048:
                    return None
                spki = b64url(public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo))
                message = data(spki)
                signature = await credential.sign(message)
                if signature is None or stopped():
                    return None
                public.verify(signature, message, padding.PKCS1v15(), hashes.SHA256())
                return spki, b64url(signature)
        except (ImportError, AttributeError, OSError, RuntimeError, TypeError, ValueError, UnsupportedAlgorithm,
                InvalidSignature) as error:
            log.info("Windows Hello did not sign: %s", type(error).__name__)
            return None


class WindowsHello:
    @staticmethod
    @contextmanager
    def apartment():
        from winrt.runtime import ApartmentType, init_apartment, uninit_apartment

        init_apartment(ApartmentType.MULTI_THREADED)
        try:
            yield
        finally:
            uninit_apartment()

    async def available(self) -> bool:
        from winrt.windows.security.credentials import KeyCredentialManager
        from winrt.windows.security.credentials.ui import UserConsentVerifier, UserConsentVerifierAvailability

        return (await UserConsentVerifier.check_availability_async() == UserConsentVerifierAvailability.AVAILABLE
                and await KeyCredentialManager.is_supported_async())

    async def open(self, name: str, create: bool) -> Credential | None:
        from winrt.windows.security.credentials import KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus
        opened = await KeyCredentialManager.open_async(name)
        if opened.status == KeyCredentialStatus.NOT_FOUND and create:
            opened = await KeyCredentialManager.request_create_async(name, KeyCredentialCreationOption.FAIL_IF_EXISTS)
        return WindowsCredential(opened.credential) if opened.status == KeyCredentialStatus.SUCCESS else None


class WindowsCredential:
    def __init__(self, credential):
        self.credential = credential

    def public_key(self) -> bytes:
        from winrt.windows.security.cryptography import CryptographicBuffer
        from winrt.windows.security.cryptography.core import CryptographicPublicKeyBlobType

        return bytes(CryptographicBuffer.copy_to_byte_array(
            self.credential.retrieve_public_key(CryptographicPublicKeyBlobType.X509_SUBJECT_PUBLIC_KEY_INFO)))

    async def sign(self, data: bytes) -> bytes | None:
        from winrt.windows.security.credentials import KeyCredentialStatus
        from winrt.windows.security.cryptography import CryptographicBuffer
        operation = self.credential.request_sign_async(CryptographicBuffer.create_from_byte_array(data))
        try:
            signed = await operation
        except asyncio.CancelledError:
            operation.cancel()
            raise
        return bytes(CryptographicBuffer.copy_to_byte_array(signed.result)) if signed.status == KeyCredentialStatus.SUCCESS else None
