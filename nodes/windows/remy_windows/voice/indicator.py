"""What voice shows on this PC: a small pill above the taskbar while a Live
session is open, with a red dot whenever the microphone is streaming into
Live, and the voice state in the tray. Click-through, never focused, and in
the node's own process, so the node's guard refuses any agent input to it
like every other Remy window. It holds no text field and no button: consent
stays on the node's prompt, answered by the person's own hands.
"""

from __future__ import annotations

from threading import Event
from typing import Callable

from PySide6.QtCore import QObject, QRectF, QSignalBlocker, Qt, QTimer, Signal, Slot
from PySide6.QtGui import QAction, QColor, QFont, QFontMetrics, QPainter
from PySide6.QtWidgets import QApplication, QWidget

from .. import theme
from ..ui import LISTEN_LABEL
from .voice import View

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
                 enabled: bool, save_enabled: Callable[[bool], bool]):
        super().__init__()
        self.surface = surface
        self.enabled = enabled
        self.on_toggle = on_toggle
        self.save_enabled = save_enabled
        self.pill = Pill()
        self._view.connect(self._on_view)
        menu = surface.menu
        first = menu.actions()[2] if len(menu.actions()) > 2 else None
        self.listen = QAction("Talk to Remy", menu, enabled=False)
        self.listen.triggered.connect(on_listen)
        self.toggle = QAction(LISTEN_LABEL, menu, checkable=True, checked=enabled)
        self.toggle.toggled.connect(self._set_enabled)
        menu.insertAction(first, self.listen)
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
        if not on:
            self.on_toggle(False)
        self.enabled = self.save_enabled(on)
        for control in (self.toggle, self.home_toggle):
            if control is not None:
                with QSignalBlocker(control):
                    control.setChecked(self.enabled)
        self._on_view(View("starting" if self.enabled else "stopping"), None)
        if on:
            self.on_toggle(self.enabled)

    def show(self, view: View, cancelled: Event) -> None:
        self._view.emit(view, cancelled)

    @Slot(object, object)
    def _on_view(self, view: View, cancelled: Event | None) -> None:
        if cancelled is not None and cancelled.is_set():
            return
        self.pill.show_view(view)
        self.listen.setEnabled(self.enabled and view.state in ("idle", "listening", "thinking", "speaking", "error"))
        self.surface.set_voice(TRAY.get(view.state, view.state) + (" (mic on)" if view.mic_live else ""),
                               "mic" if view.mic_live else "off" if view.state == "off" else "")
