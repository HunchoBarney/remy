import pytest

from devicefakes import FakeProvider
from remy_windows import account, config, devicekey, token


@pytest.fixture
def home(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication

    from remy_windows.ui import HomeWindow

    qt = QApplication.instance() or QApplication([])
    window = HomeWindow("0.1.3", True, None)
    window.show()
    yield window
    window.close()
    qt.processEvents()


@pytest.mark.parametrize("typed", ["remy-0a2b-9xyz", "REMY-OA2B-9XYZ", "23a-pqy", "0A2B9XYZ"])
def test_supported_codes_are_recognized_without_contacting_the_service(typed):
    assert account.valid_code_format(typed)


@pytest.mark.parametrize("typed", ["", "123456", "REMY-2", "REM-0A2B-9XYZ", "REMY-0A2B-9UXZ"])
def test_malformed_codes_do_not_start_sign_in(typed):
    assert not account.valid_code_format(typed)


def test_sign_in_automatically_recovers_a_failed_challenge_before_submitting():
    requests, backoff = [], []

    def http(_method, url, *_args):
        requests.append(url.rsplit("/", 1)[-1])
        if len(requests) < 3:
            return 503, {}
        if len(requests) == 3:
            return 200, {"nonce": "fresh"}
        return 200, {"account": {"name": "Test home"}}

    result = account.sign_in("https://test.invalid", token.dev_token(), "23APQY", devicekey.DeviceKey(FakeProvider()),
                             "Test PC", http=http, sleep=backoff.append)

    assert result.ok
    assert requests == ["challenge", "challenge", "challenge", "redeem"]
    assert backoff == [1, 2]


def test_a_lost_redeem_response_is_checked_not_replayed():
    requests = []

    def http(_method, url, *_args):
        requests.append(url.rsplit("/", 1)[-1])
        if len(requests) == 1:
            return 200, {"nonce": "fresh"}
        raise devicekey.Retryable

    result = account.sign_in("https://test.invalid", token.dev_token(), "23APQY", devicekey.DeviceKey(FakeProvider()),
                             "Test PC", http=http, sleep=lambda _delay: pytest.fail("replayed redeem"))

    assert not result.ok and result.action == "recheck"
    assert requests == ["challenge", "redeem"]


def test_a_proof_error_after_redeem_never_requests_another_challenge_or_replays():
    requests = []

    def http(_method, url, *_args):
        requests.append(url.rsplit("/", 1)[-1])
        if len(requests) == 1:
            return 200, {"nonce": "fresh"}
        if len(requests) == 2:
            return 401, {"error": "device_proof_invalid"}
        return 503, {}

    result = account.sign_in("https://test.invalid", token.dev_token(), "23APQY", devicekey.DeviceKey(FakeProvider()),
                             "Test PC", http=http, sleep=lambda _delay: pytest.fail("replayed redeem"))

    assert not result.ok and result.action == "recheck"
    assert "couldn't verify whether sign-in finished" in result.message
    assert requests == ["challenge", "redeem"]


def test_joining_home_has_cancel_and_repairs_inline(home):
    cancelled, repair = [], []
    home.redeem_cancelled.connect(lambda: cancelled.append(True))
    home.repair_requested.connect(lambda: repair.append(True))
    home.set_state("invite_required", "")
    home.code.setText("23APQY")
    home.signin_button.click()
    home.set_waiting("3456-789A-BCDE-2FGH", 30)
    assert home.signin_action.text() == "Cancel"
    home.signin_action.click()
    assert cancelled == [True]
    home.set_redeem_result(False, "This PC is signed in to another home.", "switch")
    assert home.signin_action.text() == "Switch home"
    home.signin_action.click()
    assert repair == [True]


def test_home_displays_unsaved_autostart_without_triggering_another_write(home):
    toggled = []
    home.autostart_toggled.connect(toggled.append)
    home.autostart.setChecked(False)
    home.set_autostart_result(True, "Windows didn't save the change.")
    assert home.autostart.isChecked() and home.autostart_message.isVisible()
    assert toggled == [False]


def test_sources_are_cleared_with_the_voice_answer(home, monkeypatch):
    from PySide6.QtCore import QDateTime
    from PySide6.QtGui import QDesktopServices
    from remy_windows.voice.recovery import VoiceAnswer, VoiceSource

    opened = []
    monkeypatch.setattr(QDesktopServices, "openUrl", lambda url: opened.append(url.toString()))
    answer = VoiceAnswer("According to example.org, the update is available.",
                         (VoiceSource("example.org", "https://example.org/read",
                                      QDateTime.currentMSecsSinceEpoch()),))
    home.set_voice_answer(answer)
    source = home.answer_sources.itemAt(0).widget()
    assert source.text() == "example.org  ↗"
    assert home.answer_checked.isVisible() and home.answer_checked.text().startswith("Checked ")
    source.click()
    home.set_voice_answer(None)
    assert not home.voice_answer.isVisible() and home.answer_sources.count() == 0
    assert opened == ["https://example.org/read"]


def test_ready_update_has_one_action_even_after_recovery(home, monkeypatch):
    from PySide6.QtGui import QDesktopServices
    from PySide6.QtWidgets import QPushButton
    from remy_windows import ui

    actions = []
    monkeypatch.setattr(QDesktopServices, "openUrl", lambda url: actions.append(url.toString()))
    monkeypatch.setattr(ui, "input_is_from_person", lambda: True)

    def visible_actions():
        return [b for b in home.update_banner.findChildren(QPushButton) if b.isVisible()]

    home.set_update("0.2.0", "A note.")
    assert [b.text() for b in visible_actions()] == ["Download"]
    visible_actions()[0].click()
    home.set_update("0.2.0", "A note.", detail="The update didn't finish.", retry=lambda: None)
    assert [b.text() for b in visible_actions()] == ["Try again", "Download from heyremy.net"]
    home.set_update("0.2.0", "A note.", restart=lambda: actions.append("restart"))
    assert [b.text() for b in visible_actions()] == ["Restart to update"]
    visible_actions()[0].click()
    assert actions == [config.UPDATE_PAGE, "restart"]


def test_unset_pc_id_is_hidden_and_failed_updates_offer_exactly_two_actions(home, monkeypatch):
    from PySide6.QtGui import QDesktopServices
    from PySide6.QtWidgets import QPushButton

    assert not home.identity.isVisible()
    home.set_fingerprint("a0b1c2d3e4f5")
    assert home.identity.isVisible() and home.fingerprint.text() == "A0B1-C2D3-E4F5"
    actions = []
    monkeypatch.setattr(QDesktopServices, "openUrl", lambda url: actions.append(url.toString()))
    home.set_update("0.2.0", "A note.", detail="The update didn't finish.", retry=lambda: actions.append("retry"))
    assert [b.text() for b in home.update_banner.findChildren(QPushButton) if b.isVisible()] == [
        "Try again", "Download from heyremy.net",
    ]
    home.update_action.click()
    home.update_fallback.click()
    assert actions == ["retry", config.UPDATE_PAGE]


def test_link_copy_opts_out_of_history_and_never_clears_replacement_text(home, monkeypatch):
    import win32clipboard
    import win32con
    from remy_windows import ui

    events = []
    sequence = [30]
    monkeypatch.setattr(ui, "input_is_from_person", lambda: True)
    monkeypatch.setattr(ui.user32, "GetClipboardSequenceNumber", lambda: sequence[0])
    monkeypatch.setattr(win32clipboard, "OpenClipboard", lambda _hwnd: None)
    monkeypatch.setattr(win32clipboard, "CloseClipboard", lambda: None)
    monkeypatch.setattr(win32clipboard, "RegisterClipboardFormat", lambda name: name)
    monkeypatch.setattr(win32clipboard, "EmptyClipboard", lambda: events.append("empty"))
    monkeypatch.setattr(win32clipboard, "SetClipboardData", lambda name, value: events.append((name, value)))
    monkeypatch.setattr(win32clipboard, "SetClipboardText", lambda text, kind: events.append((text, kind)))

    home.set_can_link(True)
    home.show_link_code("23APQY", 30)
    home.copy_link.click()
    assert events == ["empty", ("CanIncludeInClipboardHistory", bytes(4)), ("CanUploadToCloudClipboard", bytes(4)),
                      ("23APQY", win32con.CF_UNICODETEXT)]
    sequence[0] += 1
    home.set_can_link(False)
    assert events.count("empty") == 1
