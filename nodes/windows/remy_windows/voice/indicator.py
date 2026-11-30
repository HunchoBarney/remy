"""What voice shows on this PC: a small pill above the taskbar while a Live
session is open, with a red dot whenever the microphone is streaming into
Live, and the voice state in the tray. Click-through, never focused, and in
the node's own process, so the node's guard refuses any agent input to it
like every other Remy window. It holds no text field and no button: consent
stays on the node's prompt, answered by the person's own hands.
"""

from __future__ import annotations

import logging
from threading import Event
from typing import Callable

from PySide6.QtCore import QObject, QRectF, QSignalBlocker, Qt, QTimer, QUrl, Signal, Slot
from PySide6.QtGui import QAction, QColor, QDesktopServices, QFont, QFontMetrics, QPainter
from PySide6.QtWidgets import QApplication, QWidget

from .. import theme
from ..config import MICROPHONE_SETTINGS
from ..ui import LISTEN_LABEL
from .recovery import SAVE_OFF, SAVE_ON
from .voice import View

log = logging.getLogger("remy.voice")

TEXT = {"listening": "Listening for you", "thinking": "Working on it", "speaking": "Speaking", "idle": "Standby",
        "error": "Voice problem", "unavailable": "Voice unavailable"}
TRAY = {"listening": "listening", "thinking": "working", "speaking": "speaking", "idle": "say \u201cHey Remy\u201d",
        "error": "voice problem", "off": "Not listening", "unavailable": "voice unavailable",
        "starting": "Starting voice…", "stopping": "Stopping voice…", "stop_failed": "Couldn't stop voice"}


class Pill(QWidget):
    MARGIN = 12

    def __init__(self):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool | Qt.WindowType.WindowTransparentForInput
                         | Qt.WindowType.WindowDoesNotAcceptFocus | Qt.WindowType.NoDropShadowWindowHint)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.font_ = theme.ui_font(10.5, QFont.Weight.DemiBold)
        self.view = View()
        self.pulse = 0
        self.timer = QTimer(self, interval=60)
        self.timer.timeout.connect(self._tick)

    def _tick(self) -> None:
        self.pulse = (self.pulse + 1) % 24
        self.update()

    def label(self) -> str:
        if self.view.detail:
            return self.view.detail.split(". ")[0][:70]
        text = TEXT.get(self.view.state, self.view.state)
        return f"{text} \u00b7 mic on" if self.view.mic_live else text

    def show_view(self, view: View) -> None:
        self.view = view
        if not (view.live_open or view.mic_live or view.detail):
            self.timer.stop()
            self.hide()
            return
        width = QFontMetrics(self.font_).horizontalAdvance(self.label()) + 2 * self.MARGIN + 62 + (24 if view.mic_live else 0)
        self.resize(width, 44 + 2 * self.MARGIN)
        screen = QApplication.primaryScreen().availableGeometry()
        self.move(screen.center().x() - width // 2, screen.bottom() - 44 - 2 * self.MARGIN - 8)
        if not self.timer.isActive():
            self.timer.start()
        self.show()
        self.raise_()
        self.update()

    def paintEvent(self, _event) -> None:
        palette = theme.current()
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = QRectF(self.MARGIN, self.MARGIN - 4, self.width() - 2 * self.MARGIN, 44)
        theme.paint_shadow(painter, rect, rect.height() / 2, palette, spread=8)
        painter.setPen(theme.qcolor(palette.line2))
        painter.setBrush(QColor(palette.raised))
        painter.drawRoundedRect(rect, rect.height() / 2, rect.height() / 2)
        painter.drawPixmap(QRectF(rect.left() + 12, rect.center().y() - 11, 22, 22), theme.mark_pixmap(22, palette.dark),
                           QRectF(0, 0, 44, 44))
        painter.setFont(self.font_)
        painter.setPen(QColor(palette.danger if self.view.state == "error" else palette.fg))
        text = QRectF(rect.left() + 42, rect.top(), rect.width() - 50, rect.height())
        painter.drawText(text, Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, self.label())
        if self.view.mic_live:
            dot = QColor(theme.MIC_LIVE)
            dot.setAlphaF(0.55 + 0.45 * abs(12 - self.pulse) / 12)
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(dot)
            painter.drawEllipse(QRectF(rect.right() - 24, rect.center().y() - 5, 10, 10))


class VoiceIndicator(QObject):
    """Lives on the Qt thread; `show` is safe from any thread."""

    _view = Signal(object, object)

    def __init__(self, surface, on_listen: Callable[[], None], on_toggle: Callable[[bool], None],
                 enabled: bool, save_enabled: Callable[[bool], bool | None], *,
                 on_recover: Callable[[str], None] = lambda _: None, on_stop: Callable[[], None] = lambda: None):
        super().__init__()
        self.surface = surface
        self.enabled = enabled
        self.on_toggle = on_toggle
        self.on_stop = on_stop
        self.on_recover = on_recover
        self.save_enabled = save_enabled
        self._save_generation = 0
        self._pending_save: bool | None = None
        self._last_view = View()
        self._recovery_action: Callable[[], None] | None = None
        self.pill = Pill()
        self._view.connect(self._on_view)
        menu = surface.menu
        first = menu.actions()[2] if len(menu.actions()) > 2 else None
        self.listen = QAction("Talk to Remy", menu, enabled=False)
        self.listen.triggered.connect(on_listen)
        self.stop = QAction("Stop voice turn", menu, visible=False)
        self.stop.triggered.connect(self.stop_turn)
        self.recover = QAction(menu, visible=False)
        self.recover.triggered.connect(lambda: self._recovery_action and self._recovery_action())
        self.toggle = QAction(LISTEN_LABEL, menu, checkable=True, checked=enabled)
        self.toggle.toggled.connect(self._set_enabled)
        menu.insertAction(first, self.listen)
        menu.insertAction(first, self.stop)
        menu.insertAction(first, self.recover)
        menu.insertAction(first, self.toggle)
        menu.insertSeparator(first)
        self.home_toggle = surface.home.listen_for_wake if surface.home is not None else None
        if self.home_toggle is not None:
            self.home_toggle.setChecked(enabled)
            self.home_toggle.setEnabled(True)
            self.home_toggle.toggled.connect(self._set_enabled)
        self._on_view(View("starting") if enabled else View(), None)

    @Slot(bool)
    def _set_enabled(self, on: bool) -> None:
        self._save_generation += 1
        generation = self._save_generation
        self._pending_save = on
        if not on:
            self.on_toggle(False)
        self._save(generation, retry=True)

    def _save(self, generation: int, *, retry: bool = False) -> None:
        on = self._pending_save
        if generation != self._save_generation or on is None:
            return
        try:
            saved = self.save_enabled(on) is on
        except OSError as error:
            saved = False
            log.warning("voice preference not saved: %s", type(error).__name__)
        if saved:
            self._pending_save = None
        self.enabled = bool(saved and on)
        for control in (self.toggle, self.home_toggle):
            if control is not None:
                with QSignalBlocker(control):
                    control.setChecked(self.enabled)
        if self._last_view.state != "stop_failed":
            if retry or self.enabled:
                self._last_view = View("starting" if self.enabled else "stopping" if not on else "off")
        self._on_view(self._last_view, None)
        if self.enabled:
            self.on_toggle(True)
        elif not saved and retry:
            QTimer.singleShot(200, self, lambda: self._save(generation))

    def talk(self) -> None:
        if self.listen.isEnabled():
            self.listen.trigger()

    def stop_turn(self) -> None:
        self.on_stop()

    def _act(self, action: str) -> None:
        if action in ("mic_privacy", "sound_settings"):
            QDesktopServices.openUrl(QUrl(MICROPHONE_SETTINGS if action == "mic_privacy" else "ms-settings:sound"))
        elif action == "quit":
            QApplication.quit()
        elif action == "talk":
            self.talk()
        elif action == "stop_turn":
            self.stop_turn()
        elif action == "save":
            self._save(self._save_generation)
        elif action == "repair":
            repair = getattr(self.surface, "repair_voice", None) or getattr(self.surface, "show_home", None)
            if repair:
                repair()
        elif action == "home":
            show_home = getattr(self.surface, "show_home", None)
            if show_home:
                show_home()
        else:
            self.on_recover(action)

    def show(self, view: View, cancelled: Event) -> None:
        self._view.emit(view, cancelled)

    @Slot(object, object)
    def _on_view(self, view: View, cancelled: Event | None) -> None:
        if cancelled is not None and cancelled.is_set():
            return
        self._last_view = view
        issue = view.issue
        if view.state != "stop_failed" and self._pending_save is not None:
            issue = SAVE_ON if self._pending_save else SAVE_OFF
        self._recovery_action = (lambda: self._act(issue.action)) if issue and issue.action else None
        self.pill.show_view(view)
        self.listen.setEnabled(self.enabled and view.state in ("idle", "listening", "thinking", "speaking", "error"))
        self.stop.setVisible(self.enabled and view.can_stop)
        self.recover.setVisible(self._recovery_action is not None)
        if self._recovery_action:
            self.recover.setText(issue.action_label)
        if set_recovery := getattr(self.surface, "set_voice_recovery", None):
            set_recovery(issue, self._recovery_action)
        if set_answer := getattr(self.surface, "set_voice_answer", None):
            set_answer(view.answer)
        if set_talk := getattr(self.surface, "set_voice_talk", None):
            set_talk(self.listen.isEnabled(), self.talk)
        self.surface.set_voice(TRAY.get(view.state, view.state) + (" (mic on)" if view.mic_live else ""),
                               "mic" if view.mic_live else "off" if view.state == "off" else "")
