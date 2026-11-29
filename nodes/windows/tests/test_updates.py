from __future__ import annotations

import base64
import hashlib
import io
from pathlib import Path
from types import SimpleNamespace

import pytest
import win32con
import win32event
from cryptography import x509
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from remy_windows import authenticode, autostart, desktop, updates

CURRENT = "0.1.2"
NEXT = "0.2.0"
PAYLOAD = b"installer"
PUBLISHER = x509.Name.from_rfc4514_string("CN=Remy,O=Remy")


@pytest.fixture
def update_case(tmp_path, monkeypatch):
    key = Ed25519PrivateKey.generate()
    public_key = base64.b64encode(key.public_key().public_bytes_raw()).decode()
    exe = tmp_path / "Remy.exe"
    exe.touch()
    cache = tmp_path / "updates"
    downloaded, trust_checks = [], []
    publishers = {exe.name: PUBLISHER, "RemySetup.exe": PUBLISHER}

    def manifest(version=NEXT):
        url = "https://updates.heyremy.net/windows/RemySetup-" + version + ".exe"
        digest, size = hashlib.sha256(PAYLOAD).hexdigest(), len(PAYLOAD)
        signature = key.sign(updates.signed_message(version, url, digest, size))
        return dict(version=version, url=url, sha256=digest, size=size, notes="New stuff",
                    manifest_signature=base64.b64encode(signature).decode())

    def download(url, path, size):
        downloaded.append((url, size))
        path.write_bytes(PAYLOAD)

    def publisher(path):
        trust_checks.append(path.name)
        return publishers[path.name]

    monkeypatch.setattr(updates, "_cache_dir", lambda: cache)
    monkeypatch.setattr(updates, "_download", download)
    monkeypatch.setattr(updates, "_installer_version", lambda path: NEXT)
    monkeypatch.setattr(authenticode, "publisher", publisher)
    monkeypatch.setattr(desktop, "is_elevated", lambda: False)
    return exe, cache, manifest, public_key, publishers, downloaded, trust_checks


def test_signed_update_only_launches_after_consent(update_case, monkeypatch):
    exe, cache, manifest, key, _, downloads, trust_checks = update_case
    launches = []
    monkeypatch.setattr(autostart, "enabled", lambda: False)

    def launch(command, **kwargs):
        launches.append((command, kwargs))
        with pytest.raises(PermissionError):
            Path(command[0]).write_bytes(b"replaced")
        event = win32event.OpenEvent(win32con.EVENT_MODIFY_STATE, False, command[-1].split("=", 1)[1])
        win32event.SetEvent(event)
        event.Close()
        return SimpleNamespace(pid=updates.os.getpid())

    monkeypatch.setattr(updates.subprocess, "Popen", launch)
    offer = updates.offer(manifest(), exe, CURRENT, key)
    assert offer.prepared.path == cache / "RemySetup.exe"
    assert offer.prepared.path.read_bytes() == PAYLOAD
    assert launches == []
    assert downloads == [(manifest()["url"], len(PAYLOAD))]
    assert trust_checks == ["Remy.exe", "RemySetup.exe"]
    assert updates.install(offer.prepared, exe, CURRENT, key)
    assert trust_checks == ["Remy.exe", "RemySetup.exe"] * 2
    (command, kwargs), = launches
    assert command[:6] == [str(offer.prepared.path), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/SP-", "/NORESTART",
                           "/NOCLOSEAPPLICATIONS"]
    assert command[6:8] == [f"/DIR={exe.parent}", "/TASKS="]
    assert command[8] == f"/REMYUPDATEPID={updates.os.getpid()}"
    assert command[9].startswith("/REMYUPDATEEVENT=Local\\RemyUpdate-")
    assert kwargs == {"cwd": exe.parent, "creationflags": updates.subprocess.DETACHED_PROCESS}


@pytest.mark.parametrize("field", ["manifest_signature", "downgrade", "same_version"])
def test_untrusted_or_not_newer_manifest_never_downloads(update_case, field):
    exe, _, manifest, key, _, downloads, trust_checks = update_case
    candidate = manifest("0.1.1" if field == "downgrade" else CURRENT if field == "same_version" else NEXT)
    if field == "manifest_signature":
        candidate[field] = base64.b64encode(bytes(64)).decode()
    assert updates.offer(candidate, exe, CURRENT, key) is None
    assert not downloads and not trust_checks


def test_unsigned_running_copy_stays_notify_only(update_case):
    exe, cache, manifest, key, publishers, downloads, trust_checks = update_case
    publishers[exe.name] = None
    assert updates.offer(manifest(), exe, CURRENT, key) == updates.Update(NEXT, "New stuff")
    assert not downloads and not cache.exists()
    assert trust_checks == [exe.name]


@pytest.mark.parametrize("failure", ["unsigned", "wrong publisher", "size", "tampered hash", "stale PE version"])
def test_bad_installer_stays_notify_only(update_case, monkeypatch, failure):
    exe, cache, manifest, key, publishers, _, _ = update_case
    if failure == "unsigned":
        publishers["RemySetup.exe"] = None
    elif failure == "wrong publisher":
        publishers["RemySetup.exe"] = x509.Name.from_rfc4514_string("CN=Remy,O=Different publisher")
    elif failure == "stale PE version":
        monkeypatch.setattr(updates, "_installer_version", lambda path: "0.1.1")
    else:
        content = b"x" * (len(PAYLOAD) - (failure == "size"))
        monkeypatch.setattr(updates, "_download", lambda url, path, size: path.write_bytes(content))
    assert updates.offer(manifest(), exe, CURRENT, key) == updates.Update(NEXT, "New stuff")
    assert not list(cache.iterdir())


@pytest.mark.parametrize("failure", ["changed file", "wrong manifest signature", "now a downgrade", "elevated"])
def test_restart_rechecks_the_candidate_and_fails_closed(update_case, monkeypatch, failure):
    exe, _, manifest, key, _, _, _ = update_case
    candidate = updates.offer(manifest(), exe, CURRENT, key).prepared
    current = CURRENT
    if failure == "changed file":
        candidate.path.write_bytes(b"x" * len(PAYLOAD))
    elif failure == "wrong manifest signature":
        candidate = updates.Prepared(candidate.path, {**candidate.manifest, "manifest_signature": "AAA="})
    elif failure == "now a downgrade":
        current = "0.3.0"
    else:
        monkeypatch.setattr(desktop, "is_elevated", lambda: True)
    launches = []
    monkeypatch.setattr(updates, "_launch", lambda *args: launches.append(args))
    assert not updates.install(candidate, exe, current, key)
    assert not launches


def test_missing_installer_handoff_keeps_remy_running(update_case, monkeypatch, caplog):
    exe, _, manifest, key, _, _, _ = update_case
    candidate = updates.offer(manifest(), exe, CURRENT, key).prepared
    monkeypatch.setattr(autostart, "enabled", lambda: True)
    monkeypatch.setattr(updates.subprocess, "Popen", lambda *args, **kwargs: SimpleNamespace(pid=updates.os.getpid()))
    monkeypatch.setattr(win32event, "WaitForMultipleObjects", lambda *args: win32event.WAIT_TIMEOUT)
    with caplog.at_level("INFO", logger="remy.updates"):
        assert not updates.install(candidate, exe, CURRENT, key)
    assert "installer did not accept the update handoff" in caplog.text


@pytest.mark.parametrize("content", [PAYLOAD + b"x", PAYLOAD[:-1]])
def test_download_rejects_streams_that_dont_match_the_signed_size(tmp_path, monkeypatch, content):
    class Opener:
        def open(self, request, timeout):
            return io.BytesIO(content)

    monkeypatch.setattr(updates.urllib.request, "build_opener", lambda *handlers: Opener())
    with pytest.raises(updates._Rejected, match="size mismatch"):
        updates._download("https://updates.heyremy.net/windows/RemySetup.exe", tmp_path / "setup.exe", len(PAYLOAD))


def test_windows_rejects_a_local_unsigned_file(tmp_path):
    path = tmp_path / "unsigned.exe"
    path.write_bytes(PAYLOAD)
    assert authenticode.publisher(path) is None


def test_restart_button_requires_person_input_and_falls_back_to_download(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtGui import QDesktopServices
    from PySide6.QtWidgets import QApplication

    from remy_windows import ui

    qt = QApplication.instance() or QApplication([])
    home = ui.HomeWindow(CURRENT, None, None)
    restarts, opened = [], []
    monkeypatch.setattr(QDesktopServices, "openUrl", lambda url: opened.append(url.toString()))
    monkeypatch.setattr(ui, "input_is_from_person", lambda: False)
    home.set_update(NEXT, "New stuff", lambda: restarts.append(True))
    assert home.update_action.text() == "Restart to update"
    home.update_action.click()
    assert not restarts and not opened
    monkeypatch.setattr(ui, "input_is_from_person", lambda: True)
    home.update_action.click()
    assert restarts == [True] and not home.update_action.isEnabled()
    home.set_update(NEXT, "New stuff")
    home.update_action.click()
    assert opened == ["https://updates.heyremy.net/"]
    home.close()
    qt.processEvents()


def test_banner_uses_tray_theme_and_keeps_one_sentence(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication

    from remy_windows import theme, ui

    qt = QApplication.instance() or QApplication([])
    monkeypatch.setattr(theme, "taskbar_dark", lambda: False)
    home = ui.HomeWindow(CURRENT, None, None)
    home.show()
    home.set_update(NEXT, "Faster.\nA second sentence.", lambda: None)
    qt.processEvents()
    assert home.update_text.text() == "Remy 0.2.0 is ready. Faster."
    assert not home.update_mark.pixmap().isNull()
    assert "background: #1D1E22; color: #F5F5F7" in home.update_banner.styleSheet()

    monkeypatch.setattr(theme, "taskbar_dark", lambda: True)
    home._restyle_update()
    assert "background: #1D1E22; border:" in home.update_banner.styleSheet()
    assert "background: #F5F5F7; color: #1D1E22" in home.update_banner.styleSheet()
    long_note = " ".join(["A long release note"] * 20) + "."
    home.set_update(NEXT, long_note, lambda: None)
    qt.processEvents()
    assert home.update_text.accessibleName() == f"Remy 0.2.0 is ready. {long_note}"
    assert home.update_text.text().startswith("Remy 0.2.0 is ready. ")
    assert home.update_text.text().endswith("…")
    home.set_update(NEXT, "  ")
    assert home.update_text.text() == "Remy 0.2.0 is ready."
    home.close()
    qt.processEvents()
