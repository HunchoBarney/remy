"""The uninstaller's cleanup (python -m remy_windows uninstall-cleanup): which install tokens and TPM keys it
forgets, by brain host, and that it never touches a source checkout's names or the device id."""

from __future__ import annotations

from pathlib import Path
from urllib.parse import urlsplit

import pytest

from remy_windows import autostart, config, devicekey, maintenance, token

APP = Path(r"C:\Users\someone\AppData\Local\Programs\Remy")


@pytest.fixture
def cleanup(monkeypatch):
    calls: dict[str, list] = {"deleted": [], "forgotten": [], "autostart": [], "stopped": []}

    class Store:
        def delete(self, target):
            calls["deleted"].append(target)

    class Key:
        def __init__(self, name):
            self.name = name

        def forget(self):
            calls["forgotten"].append(self.name)

    monkeypatch.setattr(token, "CredentialStore", Store)
    monkeypatch.setattr(devicekey, "DeviceKey", Key)
    monkeypatch.setattr(autostart, "set_enabled", calls["autostart"].append)
    monkeypatch.setattr(maintenance, "stop_running", calls["stopped"].append)
    return calls


def host(url):
    return urlsplit(url).hostname


@pytest.mark.parametrize("channel", ["beta", "dev"])
def test_it_forgets_each_brains_install_token_and_key_by_host(monkeypatch, cleanup, channel):
    monkeypatch.setattr(config.build_info, "CHANNEL", channel)
    maintenance.uninstall_cleanup(APP)
    assert cleanup["stopped"] == [APP]
    assert cleanup["deleted"] == [f"Remy/{host(config.PRODUCTION_BRAIN)}/install-token",
                                  f"Remy/{host(config.STAGING_BRAIN)}/install-token"]
    assert cleanup["forgotten"] == [f"{devicekey.KEY_NAME} {host(config.PRODUCTION_BRAIN)}",
                                    f"{devicekey.KEY_NAME} {host(config.STAGING_BRAIN)}"]
    assert cleanup["autostart"] == [False]


def test_it_never_touches_a_source_checkouts_names_or_the_device_id(monkeypatch, cleanup):
    monkeypatch.setattr(config.build_info, "CHANNEL", "beta")
    maintenance.uninstall_cleanup(APP)
    assert token.TOKEN_TARGET not in cleanup["deleted"]
    assert token.DEVICE_TARGET not in cleanup["deleted"]
    assert not any(target.endswith("/device-id") for target in cleanup["deleted"])
    assert devicekey.KEY_NAME not in cleanup["forgotten"]


def test_a_key_it_cant_forget_doesnt_stop_the_rest(monkeypatch, cleanup):
    monkeypatch.setattr(config.build_info, "CHANNEL", "beta")
    forgotten = cleanup["forgotten"]

    class Stubborn:
        def __init__(self, name):
            self.name = name

        def forget(self):
            forgotten.append(self.name)
            raise devicekey.DeviceKeyError("This PC's TPM isn't answering.")

    monkeypatch.setattr(devicekey, "DeviceKey", Stubborn)
    maintenance.uninstall_cleanup(APP)
    assert len(cleanup["deleted"]) == 2
    assert len(forgotten) == 2
    assert cleanup["autostart"] == [False]
