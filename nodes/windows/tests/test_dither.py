from __future__ import annotations

import winreg
from uuid import uuid4

import pytest

from remy_windows import preferences


@pytest.fixture
def qt(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication, QSystemTrayIcon

    monkeypatch.setattr(QSystemTrayIcon, "show", lambda self: None)
    return QApplication.instance() or QApplication([])


@pytest.fixture
def registry(monkeypatch):
    key = f"Software\\Remy Test {uuid4()}"
    monkeypatch.setattr(preferences, "KEY", key)
    try:
        yield key
    finally:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
        except FileNotFoundError:
            pass


def test_dither_persists_in_home_and_is_independent_of_listening(qt, registry):
    from remy_windows.ui import HomeWindow

    def home():
        return HomeWindow("test", None, None, dither=preferences.dither_background(),
                          save_dither=preferences.set_dither_background)

    preferences.set_listening(False)
    first = home()
    assert first.dither_toggle.isChecked()
    first.dither_toggle.setChecked(False)
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registry) as key:
        assert winreg.QueryValueEx(key, preferences.DITHER) == (0, winreg.REG_DWORD)
    first.close()
    second = home()
    assert not second.dither_toggle.isChecked() and not second.appearance.dither
    second.dither_toggle.setChecked(True)
    assert preferences.dither_background() and not preferences.listening()
    second.close()
    qt.processEvents()


def test_a_failed_write_does_not_desync_the_switch_and_windows(qt):
    from remy_windows.ui import HomeWindow

    def blocked(_on):
        raise PermissionError

    home = HomeWindow("test", None, None, save_dither=blocked)
    home.dither_toggle.setChecked(False)
    assert home.dither_toggle.isChecked() and home.appearance.dither
    assert not home.dither_message.isHidden()
    home.close()


def test_home_and_its_detached_cards_share_one_toggle(qt, monkeypatch):
    from remy_windows import theme
    from remy_windows.ui import HomeWindow, QtSurface

    calls = []
    monkeypatch.setattr(theme, "paint_dither", lambda *args, band="header": calls.append(band))
    home = HomeWindow("test", None, None)
    surface = QtSurface(on_stop=lambda *_: None, on_quit=lambda: None, home=home)
    home.show()
    home.set_update("2.0.0", "Synthetic release")
    surface._on_ask("test", "Apply this change?", "Remy", 0, lambda _yes: None)
    surface._on_remote("run", "Test Mac")
    qt.processEvents()
    assert {"header", "card", "dialog"} <= set(calls)
    assert surface.prompts["test"].card.appearance is home.appearance
    assert surface.badges["run"].pill.appearance is home.appearance
    calls.clear()
    home.dither_toggle.setChecked(False)
    qt.processEvents()
    assert not calls
    surface._on_close("test")
    surface._on_remote_hide("run")
    home.close()
    qt.processEvents()


def test_visible_idle_and_hidden_home_schedule_no_dither_work(qt, monkeypatch):
    from PySide6.QtCore import QTimer
    from PySide6.QtTest import QTest

    from remy_windows import theme
    from remy_windows.ui import HomeWindow

    calls = []
    monkeypatch.setattr(theme, "paint_dither", lambda *args, **kwargs: calls.append(1))
    home = HomeWindow("test", None, None)
    home.show()
    qt.processEvents()
    assert calls
    calls.clear()
    QTest.qWait(75)
    assert not calls
    assert not any(timer.isActive() for timer in home.findChildren(QTimer))
    home.hide()
    home.set_state("invite_required", "")
    home.dither_toggle.setChecked(False)
    home.dither_toggle.setChecked(True)
    QTest.qWait(75)
    assert not calls
    home.close()


@pytest.mark.parametrize("palette_name", ["LIGHT", "DARK"])
def test_same_background_pixels_survive_navigation_and_match_the_theme(qt, monkeypatch, palette_name):
    from PySide6.QtGui import QColor

    from remy_windows import theme
    from remy_windows.ui import HomeWindow

    palette = getattr(theme, palette_name)
    monkeypatch.setattr(theme, "current", lambda: palette)
    home = HomeWindow("test", None, None)
    home.show()
    qt.processEvents()

    def strip():
        return home.grab().toImage().copy(1, 8, 24, 150)

    first = strip()
    base = QColor(palette.bg)
    assert any(first.pixelColor(x, y) != base for x in range(first.width()) for y in range(first.height()))
    home.set_state("invite_required", "")
    home.set_waiting("2345-672A-BCDE-2FGH", 140)
    qt.processEvents()
    assert first == strip()
    home.dither_toggle.setChecked(False)
    qt.processEvents()
    plain = strip()
    assert all(plain.pixelColor(x, y) == base for x in range(plain.width()) for y in range(plain.height()))
    home.close()


@pytest.mark.parametrize("dark", [False, True])
def test_fade_leaves_the_pc_id_and_approval_copy_on_plain_surfaces(qt, monkeypatch, dark):
    from PySide6.QtCore import QPoint
    from PySide6.QtWidgets import QLabel

    from remy_windows import theme
    from remy_windows.ui import HomeWindow, PromptWindow

    monkeypatch.setattr(theme, "dark", lambda: dark)
    monkeypatch.setattr(theme, "current", lambda: theme.DARK if dark else theme.LIGHT)
    home = HomeWindow("test", True, None)
    home.set_state("connected", "")
    home.set_fingerprint("a0b1c2d3e4f5")
    question = "Allow Test Laptop to join your home?"
    dialog = PromptWindow(question, "new Windows PC", 0, lambda _yes: None, fingerprint="2345-672A-BCDE-2FGH",
                          tap_only=True, appearance=home.appearance)
    home.show()
    dialog.show()
    qt.processEvents()
    home.adjustSize()
    qt.processEvents()
    id_y = home.identity.mapTo(home, QPoint()).y()
    question_y = next(label for label in dialog.findChildren(QLabel) if label.text() == question).mapTo(
        dialog, QPoint()).y()

    def strips():
        home_image = home.grab().toImage()
        dialog_image = dialog.grab().toImage()
        return (home_image.copy(0, id_y, home_image.width(), home.identity.height()),
                dialog_image.copy(0, question_y, dialog_image.width(), dialog_image.height() - question_y))

    on = strips()
    home.appearance.set_dither(False)
    qt.processEvents()
    assert on == strips()
    dialog.hide()
    home.close()
