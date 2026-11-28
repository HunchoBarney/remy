"""The Qt side of the node, all on the Qt thread: one click-through agent
cursor per run, the consent prompt and the tray icon. Calls arrive from the
asyncio thread as queued signals; nothing here opens a port or a pipe."""

from __future__ import annotations

import ctypes
import threading
from ctypes import wintypes
from typing import Callable

from PySide6.QtCore import (QEasingCurve, QObject, QPoint, QPointF, QRectF, Qt, QTimer, QVariantAnimation,
                            Signal, Slot)
from PySide6.QtGui import QAction, QColor, QFont, QFontMetrics, QIcon, QPainter, QPainterPath, QPen, QPixmap
from PySide6.QtWidgets import (QApplication, QHBoxLayout, QLabel, QMenu, QPushButton, QSystemTrayIcon,
                               QVBoxLayout, QWidget)

from . import cursor as look
from .surface import Rect, Surface

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]


def _cursor_path(scale: float, tip: QPointF) -> QPainterPath:
    def at(x: float, y: float) -> QPointF:
        return QPointF((x - look.TIP[0]) * scale + tip.x(), (y - look.TIP[1]) * scale + tip.y())

    path = QPainterPath()
    for command, v in look.path_segments():
        if command == "M":
            path.moveTo(at(v[0], v[1]))
        elif command == "C":
            path.cubicTo(at(v[0], v[1]), at(v[2], v[3]), at(v[4], v[5]))
        else:
            path.closeSubpath()
    return path


class CursorWindow(QWidget):
    """One run's cursor: cua-driver's arrow in the run's colour with its label,
    gliding to each target and pulsing on a click. Click-through and never
    focused, so it can't take input meant for the window under it."""

    SCALE = 0.62
    TIP = QPointF(44, 44)
    IDLE_MS = 8000

    def __init__(self, slot: int, label: str):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool | Qt.WindowType.WindowTransparentForInput
                         | Qt.WindowType.WindowDoesNotAcceptFocus | Qt.WindowType.NoDropShadowWindowHint)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.color = QColor(*look.slot_color(slot))
        self.label = look.short_label(label)
        self.font_ = QFont("Segoe UI Semibold", 12)
        width = QFontMetrics(self.font_).horizontalAdvance(self.label)
        self.resize(int(self.TIP.x() + 60 + width + 40), 130)
        self.path = _cursor_path(self.SCALE, self.TIP)
        self.ripple = 0.0
        self.glide = QVariantAnimation(self, duration=320, easingCurve=QEasingCurve.Type.OutCubic)
        self.glide.valueChanged.connect(lambda p: self.move((p - self.TIP).toPoint()))
        self.pulse_anim = QVariantAnimation(self, startValue=0.0, endValue=1.0, duration=450)
        self.pulse_anim.valueChanged.connect(self._set_ripple)
        self.fade = QVariantAnimation(self, startValue=1.0, endValue=0.0, duration=600)
        self.fade.valueChanged.connect(self.setWindowOpacity)
        self.fade.finished.connect(self.hide)
        self.idle = QTimer(self, singleShot=True, interval=self.IDLE_MS)
        self.idle.timeout.connect(self.fade.start)

    def _set_ripple(self, value: float) -> None:
        self.ripple = value
        self.update()

    def point_to(self, x: float, y: float, action: str) -> None:
        self.fade.stop()
        self.setWindowOpacity(1.0)
        target = QPointF(x, y)
        if not self.isVisible():
            self.move((target - self.TIP).toPoint())
            self.show()
        else:
            self.glide.stop()
            self.glide.setStartValue(QPointF(self.pos()) + self.TIP)
            self.glide.setEndValue(target)
            self.glide.start()
        self.raise_()
        if action in ("click", "double_click", "drag"):
            QTimer.singleShot(self.glide.duration(), self.pulse_anim.start)
        self.idle.start()

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        if 0 < self.ripple < 1:
            ring = QColor(self.color)
            ring.setAlphaF(0.85 * (1 - self.ripple))
            painter.setPen(QPen(ring, 4))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            radius = 8 + 30 * self.ripple
            painter.drawEllipse(self.TIP, radius, radius)
        for width, opacity in look.GLOW:
            glow = QColor(self.color)
            glow.setAlphaF(opacity * 2.5)
            painter.setPen(QPen(glow, width * self.SCALE, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap,
                                Qt.PenJoinStyle.RoundJoin))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawPath(self.path)
        painter.setPen(QPen(QColor("white"), 5 * self.SCALE, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap,
                            Qt.PenJoinStyle.RoundJoin))
        painter.setBrush(self.color)
        painter.drawPath(self.path)
        painter.setFont(self.font_)
        metrics = QFontMetrics(self.font_)
        pill = QRectF(self.TIP.x() + 46, self.TIP.y() + 34, metrics.horizontalAdvance(self.label) + 24,
                      metrics.height() + 10)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor(0, 0, 0, 70))
        painter.drawRoundedRect(pill.translated(0, 2), pill.height() / 2, pill.height() / 2)
        painter.setBrush(self.color)
        painter.setPen(QPen(QColor("white"), 2))
        painter.drawRoundedRect(pill, pill.height() / 2, pill.height() / 2)
        light = self.color.redF() * 0.299 + self.color.greenF() * 0.587 + self.color.blueF() * 0.114 > 0.62
        painter.setPen(QColor("#111111") if light else QColor("white"))
        painter.drawText(pill, Qt.AlignmentFlag.AlignCenter, self.label)


_INPUT_MESSAGES = [(0x00A0, 0x00AD), (0x0100, 0x0109), (0x0200, 0x020E), (0x0240, 0x0251)]


class _InputSource(ctypes.Structure):
    _fields_ = [("deviceType", ctypes.c_int), ("originId", ctypes.c_int)]


def input_is_from_person() -> bool:
    """True when the input message being handled came from hardware or the
    system (the on-screen keyboard), not SendInput or a posted message. The
    node's own clicks and keys are SendInput, so they can never answer."""
    source = _InputSource()
    if not user32.GetCurrentInputMessageSource(ctypes.byref(source)):
        return False
    return source.originId in (1, 4)


class PromptWindow(QWidget):
    """The consent question, on this PC only. It takes the person's own click,
    tap or Y/N key; input the node (or any program) injects is dropped before
    Qt sees it, and the window is left out of screen captures so the
    question never reaches the brain in a screenshot."""

    def __init__(self, prompt: str, label: str, slot: int, answer: Callable[[bool], None]):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self._answer = answer
        self._answered = False
        color = QColor(*look.slot_color(slot))
        self.setStyleSheet(
            "#card { background: #1c1c1f; border: 2px solid %s; border-radius: 16px; }"
            "QLabel { color: #f2f2f2; }"
            "QPushButton { font: 600 13pt 'Segoe UI'; padding: 10px 24px; border-radius: 10px; }"
            "#yes { background: %s; color: %s; border: none; }"
            "#no { background: #3a3a40; color: #f2f2f2; border: none; }" % (
                color.name(), color.name(),
                "#111" if color.lightnessF() > 0.62 else "white"))
        card = QWidget(self, objectName="card")
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.addWidget(card)
        layout = QVBoxLayout(card)
        layout.setContentsMargins(24, 20, 24, 20)
        layout.setSpacing(14)
        header = QLabel(f"Remy on this PC · {look.short_label(label)}")
        header.setFont(QFont("Segoe UI", 10))
        text = QLabel(prompt, wordWrap=True)
        text.setFont(QFont("Segoe UI Semibold", 15))
        text.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)
        hint = QLabel("Press Y for yes, N for no.")
        hint.setFont(QFont("Segoe UI", 9))
        row = QHBoxLayout()
        row.addStretch(1)
        no = QPushButton("Not now", objectName="no")
        yes = QPushButton("Yes", objectName="yes")
        for button in (no, yes):
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setAutoDefault(False)
            row.addWidget(button)
        no.clicked.connect(lambda: self.settle(False))
        yes.clicked.connect(lambda: self.settle(True))
        for widget in (header, text, hint):
            layout.addWidget(widget)
        layout.addLayout(row)
        self.setFixedWidth(520)
        self.adjustSize()

    def nativeEvent(self, event_type, message):
        msg = wintypes.MSG.from_address(int(message))
        if any(low <= msg.message <= high for low, high in _INPUT_MESSAGES) and not input_is_from_person():
            return True, 0
        return False, 0

    def keyPressEvent(self, event) -> None:
        if event.key() == Qt.Key.Key_Y:
            self.settle(True)
        elif event.key() in (Qt.Key.Key_N, Qt.Key.Key_Escape):
            self.settle(False)

    def show_centered(self) -> None:
        screen = QApplication.primaryScreen().availableGeometry()
        self.move(screen.center().x() - self.width() // 2, screen.top() + int(screen.height() * 0.62))
        self.show()
        user32.SetWindowDisplayAffinity(int(self.winId()), 0x11)
        self.raise_()
        self.activateWindow()

    def settle(self, yes: bool) -> None:
        if not self._answered:
            self._answered = True
            self._answer(yes)
        self.close()

    def closeEvent(self, event) -> None:
        if not self._answered:
            self._answered = True
            self._answer(False)
        super().closeEvent(event)


STATE_COLORS = {"connected": "#3ccf6e", "connecting": "#9a9aa2", "offline": "#9a9aa2",
                "invite_required": "#f4b242", "revoked": "#e85262", "error": "#e85262"}
STATE_TEXT = {"connected": "Connected to Remy", "connecting": "Connecting…", "offline": "Offline, retrying",
              "invite_required": "Waiting to be added to your home", "revoked": "This PC was removed from Remy",
              "error": "Can't reach Remy"}


def _tray_icon(color: str) -> QIcon:
    pixmap = QPixmap(64, 64)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    painter.setBrush(QColor(color))
    painter.setPen(Qt.PenStyle.NoPen)
    painter.drawEllipse(4, 4, 56, 56)
    painter.setPen(QColor("white"))
    painter.setFont(QFont("Segoe UI Black", 30))
    painter.drawText(QRectF(0, 0, 64, 64), Qt.AlignmentFlag.AlignCenter, "R")
    painter.end()
    return QIcon(pixmap)


class QtSurface(QObject, Surface):
    _cursor = Signal(str, int, str, float, float, str)
    _hide = Signal(str)
    _hide_all = Signal()
    _ask = Signal(str, str, str, int, object)
    _close = Signal(str)
    _state = Signal(str, str)

    def __init__(self, on_stop: Callable[[], None], on_quit: Callable[[], None]):
        super().__init__()
        self.cursors: dict[str, CursorWindow] = {}
        self.prompts: dict[str, PromptWindow] = {}
        self._rects: list[Rect] = []
        self._rects_lock = threading.Lock()
        self._cursor.connect(self._on_cursor)
        self._hide.connect(self._on_hide)
        self._hide_all.connect(self._on_hide_all)
        self._ask.connect(self._on_ask)
        self._close.connect(self._on_close)
        self._state.connect(self._on_state)
        self.tray = QSystemTrayIcon(_tray_icon(STATE_COLORS["connecting"]))
        menu = QMenu()
        self.status_action = QAction(STATE_TEXT["connecting"], menu, enabled=False)
        stop = QAction("Stop Remy on this PC", menu)
        stop.triggered.connect(on_stop)
        quit_ = QAction("Quit Remy", menu)
        quit_.triggered.connect(on_quit)
        menu.addAction(self.status_action)
        menu.addSeparator()
        menu.addAction(stop)
        menu.addAction(quit_)
        self.menu = menu
        self.tray.setContextMenu(menu)
        self.tray.setToolTip("Remy: " + STATE_TEXT["connecting"])
        self.tray.show()

    # Called from the asyncio thread.
    def show_cursor(self, run, slot, label, x, y, action):
        self._cursor.emit(run, slot, label, x, y, action)

    def hide_cursor(self, run):
        self._hide.emit(run)

    def hide_all(self):
        self._hide_all.emit()

    def ask(self, call_id, prompt, label, slot, answer):
        self._ask.emit(call_id, prompt, label, slot, answer)

    def close_prompt(self, call_id):
        self._close.emit(call_id)

    def prompt_rects(self):
        with self._rects_lock:
            return list(self._rects)

    def set_state(self, state, detail=""):
        self._state.emit(state, detail)

    # Qt thread.
    @Slot(str, int, str, float, float, str)
    def _on_cursor(self, run, slot, label, x, y, action):
        window = self.cursors.get(run)
        if window is None or window.label != look.short_label(label):
            if window is not None:
                window.close()
            window = self.cursors[run] = CursorWindow(slot, label)
        window.point_to(x, y, action)

    @Slot(str)
    def _on_hide(self, run):
        if window := self.cursors.get(run):
            window.fade.start()

    @Slot()
    def _on_hide_all(self):
        for window in self.cursors.values():
            window.fade.start()

    @Slot(str, str, str, int, object)
    def _on_ask(self, call_id, prompt, label, slot, answer):
        def settled(yes: bool) -> None:
            self.prompts.pop(call_id, None)
            self._publish_rects()
            answer(yes)

        window = PromptWindow(prompt, label, slot, settled)
        self.prompts[call_id] = window
        window.show_centered()
        self._publish_rects()

    @Slot(str)
    def _on_close(self, call_id):
        if window := self.prompts.pop(call_id, None):
            window._answered = True
            window.close()
        self._publish_rects()

    def _publish_rects(self):
        rects = [(float(w.x()), float(w.y()), float(w.width()), float(w.height())) for w in self.prompts.values()]
        with self._rects_lock:
            self._rects = rects

    @Slot(str, str)
    def _on_state(self, state, detail):
        text = STATE_TEXT.get(state, state) + (f" · {detail}" if detail else "")
        self.tray.setIcon(_tray_icon(STATE_COLORS.get(state, "#9a9aa2")))
        self.tray.setToolTip("Remy: " + text)
        self.status_action.setText(text)
