"""Fakes for device-key tests: a software provider in place of the TPM, and the brain's device-key routes as
#141 implements them (brain/src/device-keys.ts and the redeem in brain/src/api.ts), with DEVICE_KEYS unset."""

from __future__ import annotations

import base64
import secrets
from typing import Any

from p256 import SoftKey, verify

from remy_windows import devicekey
from remy_windows.devicekey import KeyLost, NoTpm
from remy_windows.token import sha256_hex


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class FakeProvider:
    def __init__(self, tpm: bool = True):
        self.tpm = tpm
        self.keys: dict[str, SoftKey] = {}
        self.dead: set[str] = set()
        self.created = 0

    def _check(self):
        if not self.tpm:
            raise NoTpm(devicekey.NO_TPM)

    def exists(self, name):
        self._check()
        return name in self.keys

    def create(self, name):
        self._check()
        self.keys[name] = SoftKey()
        self.created += 1

    def public_point(self, name):
        self._check()
        if name not in self.keys or name in self.dead:
            raise KeyLost(devicekey.LOST)
        return self.keys[name].point

    def sign_digest(self, name, digest):
        self._check()
        if name not in self.keys or name in self.dead:
            raise KeyLost(devicekey.LOST)
        return self.keys[name].sign_digest(digest)

    def delete(self, name):
        self._check()
        self.keys.pop(name, None)
        self.dead.discard(name)


class DeviceBrain:
    """POST /v1/device/challenge, POST /v1/account/redeem and the /v1/node proof check."""

    def __init__(self):
        self.keys: dict[str, str] = {}
        self.nonces: dict[str, str] = {}
        self.homes: set[str] = set()
        self.codes = {"GOOD-CODE"}
        self.challenges = 0
        self.redeems: list[dict[str, Any]] = []
        self.proofs: list[tuple[str, bool]] = []
        self.has_routes = True

    def check(self, install: str, purpose: str, headers: dict[str, str]) -> dict[str, Any]:
        stored = self.keys.get(install)
        proof = headers.get(devicekey.PROOF_HEADER)
        if not proof:
            return {"refused": "device_proof_required"} if stored else {}
        nonce, _, signature = proof.partition(".")
        live = self.nonces.pop(nonce, None) == install
        sent = headers.get(devicekey.KEY_HEADER)
        key = stored or sent
        ok = (live and "." not in signature and not (stored and sent and sent != stored) and bool(key)
              and verify(unb64(key), unb64(signature), devicekey.proof_message(purpose, nonce, install)))
        self.proofs.append((purpose, ok))
        if not ok:
            return {"refused": "device_proof_invalid"}
        return {} if stored else {"unregistered": key}

    def http(self, method, url, token, body, headers):
        install = sha256_hex(token)
        if not self.has_routes:
            return 404, {}
        if url.endswith("/v1/device/challenge"):
            self.challenges += 1
            nonce = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
            self.nonces[nonce] = install
            return 200, {"nonce": nonce, "expires": 0}
        if url.endswith("/v1/account/redeem"):
            self.redeems.append({"body": body, "headers": dict(headers)})
            checked = self.check(install, "redeem", headers)
            if "refused" in checked:
                return 401, {"error": checked["refused"]}
            fresh = install not in self.homes
            if body.get("code") not in self.codes:
                return 400, {"error": "invalid_code"}
            self.homes.add(install)
            if "unregistered" in checked and fresh:
                self.keys[install] = checked["unregistered"]
            answer: dict[str, Any] = {"account": {"id": "acct_test"}}
            if "unregistered" in checked:
                answer["device_key"] = "registered" if fresh else "relink_required"
            return 200, answer
        return 404, {}

    def node_refusal(self, token: str, headers) -> str | None:
        checked = self.check(sha256_hex(token), "node", {name: headers.get(name) for name in
                                                          (devicekey.KEY_HEADER, devicekey.PROOF_HEADER) if headers.get(name)})
        return checked.get("refused")
