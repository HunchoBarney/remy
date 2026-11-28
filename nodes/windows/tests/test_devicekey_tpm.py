"""The device key in this PC's real TPM, opt in: set REMY_TPM_TESTS=1. It creates and deletes only its own key
(a random "Remy device key test ..." name) and never touches the node's own key or the install token."""

from __future__ import annotations

import base64
import os
import shutil
import subprocess
import uuid

import pytest
from devicefakes import DeviceBrain, unb64
from p256 import verify

from remy_windows import devicekey
from remy_windows.devicekey import DeviceKey, DeviceKeyError, KeyLost, PlatformCrypto

pytestmark = pytest.mark.skipif(os.environ.get("REMY_TPM_TESTS") != "1",
                                reason="creates and deletes a test key in this PC's TPM; set REMY_TPM_TESTS=1")

TOKEN = "jv1_" + "T" * 43
INSTALL = devicekey.sha256_hex(TOKEN)

WEBCRYPTO = """
const [key, signature, message] = process.argv.slice(1).map((text) => Uint8Array.from(Buffer.from(text, "base64url")));
const imported = await crypto.subtle.importKey("raw", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
console.log(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported, signature, message));
"""


@pytest.fixture
def tpm_key():
    provider = PlatformCrypto()
    own_before = DeviceKey(provider).present()
    key = DeviceKey(provider, name=f"Remy device key test {uuid.uuid4().hex[:12]}")
    try:
        yield key
    finally:
        key.forget()
        assert not key.present()
        assert DeviceKey(provider).present() == own_before


def test_a_tpm_key_signs_what_the_brain_verifies(tpm_key):
    assert not tpm_key.present()
    tpm_key.ensure()
    assert tpm_key.present()
    headers = tpm_key.headers("node", "tpm-nonce", INSTALL)
    point = unb64(headers["X-Remy-Device-Key"])
    nonce, signature = headers["X-Remy-Device-Proof"].split(".")
    message = devicekey.proof_message("node", nonce, INSTALL)
    assert verify(point, unb64(signature), message)
    node = shutil.which("node")
    if node:
        out = subprocess.run([node, "--input-type=module", "-e", WEBCRYPTO, headers["X-Remy-Device-Key"], signature,
                              base64.urlsafe_b64encode(message).rstrip(b"=").decode()],
                             capture_output=True, text=True, timeout=30)
        assert out.stdout.strip() == "true", out.stderr


def test_the_key_is_in_the_tpm_persisted_and_not_exportable(tpm_key):
    tpm_key.ensure()
    provider = PlatformCrypto()
    assert provider.export_policy(tpm_key.name) == 0
    for blob in ("ECCPRIVATEBLOB", "PKCS8_PRIVATEKEY"):
        with pytest.raises(DeviceKeyError):
            provider.export(tpm_key.name, blob)
    assert DeviceKey(provider, tpm_key.name).public_key() == tpm_key.public_key()
    tpm_key.ensure()
    assert DeviceKey(provider, tpm_key.name).public_key() == tpm_key.public_key()


def test_a_tpm_key_registers_at_redeem_and_proves_on_connect(tpm_key):
    brain = DeviceBrain()
    assert devicekey.redeem("https://brain", TOKEN, "GOOD-CODE", tpm_key, brain.http)["device_key"] == "registered"
    assert brain.keys[INSTALL] == tpm_key.public_key()
    headers = devicekey.node_headers("https://brain", TOKEN, tpm_key, brain.http)
    assert brain.check(INSTALL, "node", headers) == {}


def test_a_deleted_key_is_lost(tpm_key):
    tpm_key.ensure()
    tpm_key.forget()
    assert not tpm_key.present()
    with pytest.raises(KeyLost):
        tpm_key.proof("node", "n", INSTALL)
    assert devicekey.node_headers("https://brain", TOKEN, tpm_key, DeviceBrain().http) == {}
