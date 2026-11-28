"""The beta app's own pieces: the signed update notice, per-brain tokens and keys, and Sign out / start over."""

from __future__ import annotations

import asyncio
import threading

import pytest
from conftest import ScriptedSurface, make_toolbox, run
from devicefakes import FakeProvider

from remy_windows import account, config, devicekey, token, updates
from remy_windows.devicekey import DeviceKey
from remy_windows.fake_brain import FakeBrain
from remy_windows.node import Node

# Signed with the Ed25519 key whose seed is 32 bytes of 0x07, by Node.js's crypto.sign, over exactly what
# publish-windows.sh signs.
PUBLIC_KEY = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw="
MANIFEST = {
    "version": "0.2.0",
    "url": "https://updates.heyremy.net/RemySetup-0.2.0.exe",
    "sha256": "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38",
    "size": 48213504,
    "notes": "Faster sign-in.",
    "manifest_signature": "I5VEZQu+BFqZ4oWhOptV6fZu40m9RXVeAUtFqPtNWBQ11Ves0TywzDGP7A5aXvziI+9I27FSItfAX2O2KrttCw==",
}


def test_the_signed_message_is_publish_windows_shs():
    assert updates.signed_message("0.2.0", MANIFEST["url"], MANIFEST["sha256"], 48213504) == (
        b"remy-windows-update\n0.2.0\nhttps://updates.heyremy.net/RemySetup-0.2.0.exe\n"
        b"9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38\n48213504")


def test_a_signed_newer_manifest_is_offered():
    update = updates.newer(MANIFEST, "0.1.0", PUBLIC_KEY)
    assert update == updates.Update("0.2.0", "Faster sign-in.")


def test_the_download_button_opens_the_page_not_the_signed_installer(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtGui import QDesktopServices
    from PySide6.QtWidgets import QApplication, QPushButton

    from remy_windows.ui import HomeWindow

    qt = QApplication.instance() or QApplication([])
    opened = []
    monkeypatch.setattr(QDesktopServices, "openUrl", lambda url: opened.append(url.toString()))
    update = updates.newer(MANIFEST, "0.1.0", PUBLIC_KEY)
    home = HomeWindow("0.1.0", None, None)
    home.set_update(update.version, update.notes)
    download = next(button for button in home.update_banner.findChildren(QPushButton) if button.text() == "Download")
    download.click()
    assert opened == ["https://updates.heyremy.net/"]
    assert opened[0] != MANIFEST["url"]
    home.close()
    qt.processEvents()


@pytest.mark.parametrize("change", [
    {"version": "0.2.1"}, {"url": "https://updates.heyremy.net/RemySetup-0.2.1.exe"}, {"sha256": "0" * 64},
    {"size": 48213505}, {"size": "48213504"}, {"manifest_signature": "AAAA"}, {"manifest_signature": None},
])
def test_anything_the_signature_doesnt_cover_exactly_shows_nothing(change):
    assert updates.newer({**MANIFEST, **change}, "0.1.0", PUBLIC_KEY) is None


def test_the_production_key_or_an_older_version_shows_nothing():
    assert updates.newer(MANIFEST, "0.1.0") is None
    assert updates.newer(MANIFEST, "0.2.0", PUBLIC_KEY) is None
    assert updates.newer(MANIFEST, "1.0.0", PUBLIC_KEY) is None
    assert updates.newer(MANIFEST, "not-a-version", PUBLIC_KEY) is None
    assert updates.newer([MANIFEST], "0.1.0", PUBLIC_KEY) is None


class Store:
    def __init__(self):
        self.values: dict[str, str] = {}

    def read(self, target):
        return self.values.get(target)

    def write(self, target, value):
        self.values[target] = value

    def delete(self, target):
        self.values.pop(target, None)


def test_each_brain_keeps_its_own_token_and_key(monkeypatch):
    monkeypatch.setattr(config.build_info, "CHANNEL", "beta")
    production = config.credential_targets(config.PRODUCTION_BRAIN)
    staging = config.credential_targets(config.STAGING_BRAIN)
    assert len({*production, *staging}) == 4 and token.TOKEN_TARGET not in production + staging
    assert config.key_name(config.PRODUCTION_BRAIN) != config.key_name(config.STAGING_BRAIN)
    store, minted = Store(), iter(["jv1_" + "P" * 43, "jv1_" + "S" * 43])
    post = lambda device, context, url: next(minted)  # noqa: E731
    first = token.install_token(store, post=post, targets=production)
    second = token.install_token(store, post=post, targets=staging)
    assert first != second and token.install_token(store, register=False, targets=production) == first


def test_a_source_checkout_on_staging_keeps_its_bound_install(monkeypatch):
    monkeypatch.setattr(config.build_info, "CHANNEL", "source")
    assert config.credential_targets(config.STAGING_BRAIN) == (token.TOKEN_TARGET, token.DEVICE_TARGET)
    assert config.key_name(config.STAGING_BRAIN) == devicekey.KEY_NAME


def test_sign_out_forgets_only_this_brains_token_and_key(monkeypatch):
    monkeypatch.setattr(config.build_info, "CHANNEL", "beta")
    store, provider = Store(), FakeProvider()
    production = config.credential_targets(config.PRODUCTION_BRAIN)
    staging = config.credential_targets(config.STAGING_BRAIN)
    for target in (*production, *staging):
        store.write(target, "x")
    here = DeviceKey(provider, name=config.key_name(config.STAGING_BRAIN))
    there = DeviceKey(provider, name=config.key_name(config.PRODUCTION_BRAIN))
    here.renew()
    there.renew()
    account.sign_out(store, staging, here)
    assert store.read(staging[0]) is None and store.read(staging[1]) == "x"
    assert store.read(production[0]) == "x" and there.present() and not here.present()
    account.sign_out(store, staging, DeviceKey(FakeProvider(tpm=False), name="t"))


def test_the_device_name_is_a_first_name_and_pc():
    name = config.device_name()
    assert name.endswith("'s PC") or name == "Windows PC"
    assert len(name) <= 40


def test_switching_brains_during_a_proof_never_sends_the_old_credentials(monkeypatch):
    started, release = threading.Event(), threading.Event()
    old_key, new_key = DeviceKey(FakeProvider()), DeviceKey(FakeProvider())
    old_token, new_token = token.dev_token(), token.dev_token()
    calls = []

    def proof(base, bearer, key, _http):
        calls.append((base, bearer, key))
        if key is old_key:
            started.set()
            assert release.wait(5)
        return {}

    async def body():
        old, new = FakeBrain({old_token}), FakeBrain({new_token})
        old_url, new_url = await old.start(), await new.start()
        surface = ScriptedSurface()
        node = Node(old_url, lambda: old_token if node.url == old_url else new_token, make_toolbox(surface),
                    surface, "Windows PC", "UTC", device_key=old_key)
        task = asyncio.create_task(node.run_forever())
        try:
            assert await asyncio.to_thread(started.wait, 5)
            node.url, node.device_key = new_url, new_key
            release.set()
            await new.wait_connected()
            assert old.connects == new.refused == 0
            assert calls[:2] == [(devicekey.http_base(old_url), old_token, old_key),
                                 (devicekey.http_base(new_url), new_token, new_key)]
        finally:
            release.set()
            node.shutdown()
            await task
            await old.stop()
            await new.stop()

    monkeypatch.setattr(devicekey, "node_headers", proof)
    run(body())


def test_sign_out_cancels_a_same_host_handshake_before_the_old_install_can_say_hello():
    async def body():
        started, release = asyncio.Event(), asyncio.Event()
        old_token, new_token = token.dev_token(), token.dev_token()

        class DelayedBrain(FakeBrain):
            async def _admit(self, connection, request):
                if self._token(request) == old_token:
                    started.set()
                    await release.wait()
                return await super()._admit(connection, request)

        brain = DelayedBrain({old_token, new_token})
        url = await brain.start()
        surface = ScriptedSurface()
        current = old_token
        node = Node(url, lambda: current, make_toolbox(surface), surface, "Windows PC", "UTC")
        task = asyncio.create_task(node.run_forever())
        try:
            await asyncio.wait_for(started.wait(), 5)
            assert node.ws is None
            old_connection = node._connection
            current = new_token
            node.restart_connection()
            await brain.wait_connected()
            assert old_connection.cancelled()
            assert set(brain.sockets) == {token.sha256_hex(new_token)}
            release.set()
            await brain.run_call("list_windows")
            assert len(brain.hellos) == 1 and surface.states.count("connected") == 1
        finally:
            release.set()
            node.shutdown()
            await task
            await brain.stop()

    run(body())
