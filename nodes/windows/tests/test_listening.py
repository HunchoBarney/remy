"""Test the Windows listening preference without a microphone or a live service."""

from __future__ import annotations

import asyncio
import time
import winreg
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from conftest import run

from remy_windows import preferences


@pytest.fixture
def qt(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication, QSystemTrayIcon

    monkeypatch.setattr(QSystemTrayIcon, "show", lambda self: None)
    return QApplication.instance() or QApplication([])


@pytest.fixture
def user_key(monkeypatch):
    key = f"Software\\Remy Test {uuid4()}"
    monkeypatch.setattr(preferences, "KEY", key)
    try:
        yield key
    finally:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
        except FileNotFoundError:
            pass


def test_missing_preference_defaults_on_and_another_profile_is_unaffected(user_key, monkeypatch):
    assert preferences.listening()
    preferences.set_listening(False)
    assert not preferences.listening()
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, user_key) as handle:
        assert winreg.QueryValueEx(handle, preferences.LISTEN) == (0, winreg.REG_DWORD)
    with monkeypatch.context() as other:
        other.setattr(preferences, "KEY", user_key + " other profile")
        assert preferences.listening()
    assert not preferences.listening()
    preferences.set_listening(True)
    assert preferences.listening()


@pytest.mark.parametrize("startup", [False, True])
def test_installed_app_rereads_the_preference_after_relaunch(qt, user_key, monkeypatch, startup):
    from remy_windows import app, autostart, desktop, node, ui
    from remy_windows.voice import run as voice_run

    class Node:
        def __init__(self, *_args, **_kwargs):
            self.loop = None
            self.halt = asyncio.Event()

        async def run_forever(self):
            self.loop = asyncio.get_running_loop()
            await self.halt.wait()

        def link_device(self):
            raise AssertionError("the test doesn't link devices")

        def shutdown(self):
            if self.loop is not None:
                self.loop.call_soon_threadsafe(self.halt.set)
            else:
                self.halt.set()

    readings = []
    shown = []
    saves = []

    def start(_loop, _node, _surface, _token, *, enabled: bool, save_enabled):
        saves.append(save_enabled)
        readings.append(enabled)
        return SimpleNamespace(close=lambda: None)

    monkeypatch.setattr(node, "Node", Node)
    monkeypatch.setattr(autostart, "installed_exe", lambda: Path("Remy.exe"))
    monkeypatch.setattr(autostart, "enabled", lambda: True)
    monkeypatch.setattr(desktop, "is_elevated", lambda: False)
    monkeypatch.setattr(desktop, "make_dpi_aware", lambda: None)
    monkeypatch.setattr(type(qt), "exec", lambda self: 0)
    monkeypatch.setattr(ui.QtSurface, "show_home", lambda self: shown.append(True))
    monkeypatch.setattr(voice_run, "start", start)

    assert app.run_app(lambda: True, "UTC", startup) == 0
    assert saves[-1](False) is False
    assert app.run_app(lambda: True, "UTC", startup) == 0
    assert readings == [True, False]
    assert shown == ([] if startup else [True, True])


def test_both_controls_stop_live_and_prevent_wake_or_manual_talk(qt, monkeypatch):
    from remy_windows.ui import HomeWindow, QtSurface
    from remy_windows.voice import live, model, run as voice_run, voice, wake
    from remy_windows.voice.audio import AudioEngine

    calls, instances = [], []

    class Worker:
        failed = None
        listening = False

        def __init__(self, _load, _on_event):
            calls.append("worker")

        def listen(self, on):
            self.listening = on

        def stop(self):
            calls.append("worker_stopped")

    class Voice(voice.Voice):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs, make_transport=lambda *_: None, earcons=False)
            instances.append(self)

    class Session:
        steps = []

        def __init__(self, *_):
            calls.append("session")

        async def start(self):
            calls.append("live")

        async def close(self):
            calls.append("closed")

    monkeypatch.setattr(voice, "WakeWorker", Worker)
    monkeypatch.setattr(voice, "Voice", Voice)
    monkeypatch.setattr(voice_run, "EchoCanceller", lambda: calls.append("echo"))
    monkeypatch.setattr(model, "verify", lambda: calls.append("verify"))
    monkeypatch.setattr(live, "Broker", lambda *_: calls.append("broker"))
    monkeypatch.setattr(live, "LiveSession", Session)
    monkeypatch.setattr(AudioEngine, "start", lambda self: calls.append("mic"))
    monkeypatch.setattr(AudioEngine, "stop", lambda self: calls.append("mic_stopped"))

    async def drain():
        for _ in range(3):
            await asyncio.sleep(0)
            qt.processEvents()

    async def body():
        home = HomeWindow("0.1.2", True, None)
        surface = QtSurface(lambda: None, lambda: None, home=home)
        previous = lambda _message: None  # noqa: E731
        node = SimpleNamespace(on_brain=previous, request=lambda *_: True, asking_calls={})
        saved = []
        indicator = voice_run.start(asyncio.get_running_loop(), node, surface, lambda: None, enabled=False,
                                    save_enabled=lambda on: saved.append(on) or on)
        try:
            assert home.listen_for_wake.text() == indicator.toggle.text() == "Listen for Hey Remy"
            indicator.listen.trigger()
            await drain()
            assert not calls and not instances and node.on_brain is previous
            assert not home.listen_for_wake.isChecked() and not indicator.toggle.isChecked()
            assert not indicator.listen.isEnabled()
            assert surface.status_action.text().endswith("Not listening")
            assert surface.tray.toolTip().endswith("Not listening")

            home.listen_for_wake.click()
            assert indicator.toggle.isChecked()
            await drain()
            assert calls == ["verify", "broker", "echo", "worker", "mic"]
            assert indicator.listen.isEnabled()
            indicator.listen.trigger()
            await drain()
            active = instances[0]
            assert calls[-2:] == ["session", "live"] and active.relay.sending
            assert surface.status_action.text().endswith("listening (mic on)")

            indicator.toggle.trigger()
            assert not home.listen_for_wake.isChecked() and not indicator.listen.isEnabled()
            await drain()
            assert calls[-3:] == ["mic_stopped", "worker_stopped", "closed"]
            assert active.session is None and not active.relay.sending and not active.wake_worker.listening
            assert surface.tray.toolTip().endswith("Not listening")
            assert not indicator.pill.isVisible() and node.on_brain is previous
            indicator.listen.trigger()
            now = time.monotonic()
            active.listen_now()
            active.wake(now)
            active._wake(wake.Confirmed(0.2), now)
            await drain()
            assert calls.count("live") == 1 and calls.count("mic") == 1

            indicator.toggle.trigger()
            await drain()
            assert home.listen_for_wake.isChecked() and len(instances) == 2
            home.listen_for_wake.click()
            await drain()
            assert saved == [True, False, True, False]

            def missing_model():
                raise model.ModelError("missing")

            monkeypatch.setattr(model, "verify", missing_model)
            home.listen_for_wake.click()
            await drain()
            assert indicator.toggle.isChecked() and not indicator.listen.isEnabled()
            assert surface.status_action.text().endswith("voice unavailable")
            indicator.toggle.trigger()
            await drain()
            assert not home.listen_for_wake.isChecked()
            assert surface.status_action.text().endswith("Not listening")
            assert calls.count("mic") == 2
        finally:
            if indicator.toggle.isChecked():
                indicator.toggle.trigger()
                await drain()
            home.close()

    run(body())


def test_failed_speaker_start_closes_the_already_started_mic(monkeypatch):
    import sounddevice as sd

    from remy_windows.voice import audio

    events = []
    mic = SimpleNamespace(start=lambda: events.append("mic"), close=lambda: events.append("mic_closed"))

    def fail():
        raise OSError("speaker unavailable")

    speaker = SimpleNamespace(start=fail, close=lambda: events.append("speaker_closed"))
    monkeypatch.setattr(audio, "_wasapi", lambda: (None, None))
    monkeypatch.setattr(sd, "WasapiSettings", lambda **_: None)
    monkeypatch.setattr(sd, "InputStream", lambda **_: mic)
    monkeypatch.setattr(sd, "OutputStream", lambda **_: speaker)
    engine = audio.AudioEngine(lambda *_: None)
    with pytest.raises(OSError, match="speaker unavailable"):
        engine.start()
    assert events == ["mic", "speaker_closed", "mic_closed"]
    assert not engine.running
