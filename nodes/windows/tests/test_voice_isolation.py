import sys
from types import SimpleNamespace

import pytest


@pytest.mark.parametrize("mode", ["fixture", "installed", "unspecified"])
def test_manual_voice_harness_requires_an_explicit_model_choice(tmp_path, monkeypatch, mode):
    from PySide6 import QtCore, QtWidgets

    import e2e_voice

    argv = ["e2e_voice.py", "--brain", "wss://test.invalid/v1/node", "--input-wav", "input.wav"]
    isolated_logs = tmp_path / "logs"
    fixture_model = tmp_path / "model"
    calls = []
    if mode == "fixture":
        argv.extend(["--model-dir", str(fixture_model)])
    elif mode == "installed":
        argv.append("--use-installed-model-and-logs")
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setattr(e2e_voice, "tempfile", SimpleNamespace(mkdtemp=lambda **_: str(isolated_logs)))
    monkeypatch.setattr(e2e_voice.logs, "setup", lambda *, directory: calls.append(("logs", directory)))
    monkeypatch.setattr(QtWidgets, "QApplication", lambda _: SimpleNamespace(quit=lambda: None))
    monkeypatch.setattr(QtCore.QTimer, "singleShot", lambda *_: None)
    monkeypatch.setattr(e2e_voice, "Harness", lambda *_: object())

    def run(*_args, voice, voice_test, model_directory):
        assert voice and voice_test is not None
        calls.append(("model", model_directory))
        return 0

    monkeypatch.setattr(e2e_voice, "run_node", run)
    if mode == "unspecified":
        with pytest.raises(SystemExit) as error:
            e2e_voice.main()
        assert error.value.code == 2 and not calls
    else:
        assert e2e_voice.main() == 0
        assert calls == ([("logs", isolated_logs), ("model", fixture_model)] if mode == "fixture" else
                         [("logs", None), ("model", None)])


def test_voice_fetch_uses_the_selected_model_without_opening_the_app_log(tmp_path, monkeypatch):
    from remy_windows import __main__, logs
    from remy_windows.voice import model

    def fetch(directory):
        assert directory == tmp_path
        return directory

    file_logging = []
    monkeypatch.setenv("REMY_VOSK_MODEL", str(tmp_path))
    monkeypatch.setattr(model, "fetch", fetch)
    monkeypatch.setattr(logs, "setup", lambda *, to_file: file_logging.append(to_file))
    assert __main__.main(["voice-fetch"]) == 0
    assert file_logging == [False]
