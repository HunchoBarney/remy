"""The Qt side of the node, all on the Qt thread: one click-through agent
cursor per run, the consent prompt, the "working from" badge for a run another
device asked for, and the tray icon. Calls arrive from the
asyncio thread as queued signals; nothing here opens a port or a pipe."""

from __future__ import annotations

import ctypes
import threading
import time
from ctypes import wintypes
from typing import Callable

from PySide6.QtCore import (QEasingCurve, QObject, QPointF, QRectF, Qt, QTimer, QVariantAnimation,
                            Signal, Slot)
from PySide6.QtGui import QAction, QColor, QFont, QFontMetrics, QIcon, QPainter, QPainterPath, QPen, QPixmap
from PySide6.QtWidgets import QApplication, QHBoxLayout, QLabel, QMenu, QSystemTrayIcon, QVBoxLayout, QWidget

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


IMO_HARDWARE = 1


def input_is_from_person() -> bool:
    """True only when the input message being handled came from a hardware mouse, keyboard, pen or
    touch screen (IMO_HARDWARE). Input injected with SendInput (LLMHF_INJECTED, whatever its integrity
    level), posted messages, UIAccess tools that report as the system (the on-screen keyboard, Voice
    Access) and input whose source Windows can't report are all dropped. The node's own clicks and keys
    are SendInput, so they can never answer."""
    source = _InputSource()
    if not user32.GetCurrentInputMessageSource(ctypes.byref(source)):
        return False
    return source.originId == IMO_HARDWARE


class PersonOnly(QWidget):
    """A window that only the person's own input reaches: input the node (or any program) injects with
    SendInput or a posted message is dropped before Qt sees it."""

    def nativeEvent(self, event_type, message):
        msg = wintypes.MSG.from_address(int(message))
        if any(low <= msg.message <= high for low, high in _INPUT_MESSAGES) and not input_is_from_person():
            return True, 0
        return False, 0


class Choice(QLabel):
    """A button drawn as a label: it exposes no UI Automation Invoke, so no program can press it
    without real input, and it acts only on a release of a press that started on it."""

    def __init__(self, text: str, name: str, act: Callable[[], None]):
        super().__init__(text, objectName=name)
        self.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self._act = act
        self._pressed = False

    def mousePressEvent(self, event) -> None:
        self._pressed = event.button() == Qt.MouseButton.LeftButton

    def mouseReleaseEvent(self, event) -> None:
        if self._pressed and event.button() == Qt.MouseButton.LeftButton and self.rect().contains(event.position().toPoint()):
            self._act()
        self._pressed = False


class PromptWindow(PersonOnly):
    """The consent question, on this PC only. It takes the person's own click or tap, or Y/N once they
    have clicked into it: it never takes focus on its own, so keys meant for another window can't
    answer it. It ignores everything for ARM_S after it appears, so a click aimed at something that was
    there a moment ago can't answer it either. It is left out of screen captures so the question never
    reaches the brain in a screenshot."""

    ARM_S = 0.7

    def __init__(self, prompt: str, label: str, slot: int, answer: Callable[[bool], None]):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self._answer = answer
        self._answered = False
        self.shown_at: float | None = None
        color = QColor(*look.slot_color(slot))
        self.setStyleSheet(
            "#card { background: #1c1c1f; border: 2px solid %s; border-radius: 16px; }"
            "QLabel { color: #f2f2f2; }"
            "#yes, #no { font: 600 13pt 'Segoe UI'; padding: 10px 24px; border-radius: 10px; }"
            "#yes { background: %s; color: %s; }"
            "#no { background: #3a3a40; color: #f2f2f2; }" % (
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
        text.setTextFormat(Qt.TextFormat.PlainText)
        hint = QLabel("Click Yes or Not now.")
        hint.setFont(QFont("Segoe UI", 9))
        row = QHBoxLayout()
        row.addStretch(1)
        self.no = Choice("Not now", "no", lambda: self.settle(False))
        self.yes = Choice("Yes", "yes", lambda: self.settle(True))
        row.addWidget(self.no)
        row.addWidget(self.yes)
        for widget in (header, text, hint):
            layout.addWidget(widget)
        layout.addLayout(row)
        self.setFixedWidth(520)
        self.adjustSize()

    def armed(self) -> bool:
        return self.shown_at is not None and time.monotonic() - self.shown_at >= self.ARM_S

    def keyPressEvent(self, event) -> None:
        if event.isAutoRepeat() or not self.isActiveWindow():
            return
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
        self.shown_at = time.monotonic()

    def settle(self, yes: bool) -> None:
        if self._answered or not self.armed():
            return
        self._answered = True
        self._answer(yes)
        self.close()

    def closeEvent(self, event) -> None:
        if not self._answered:
            self._answered = True
            self._answer(False)
        super().closeEvent(event)


class RemoteBadge(PersonOnly):
    """"Remy is working from <device>" at the top of the screen while a run another device asked for
    acts on this PC, with a Stop that takes only the person's own click."""

    def __init__(self, device: str, on_stop: Callable[[], None]):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setStyleSheet("#pill { background: #1c1c1f; border: 1px solid #3ccf6e; border-radius: 18px; }"
                           "QLabel { color: #f2f2f2; font: 600 11pt 'Segoe UI'; }"
                           "#stop { background: #e85262; color: white; padding: 4px 14px; border-radius: 12px; }")
        pill = QWidget(self, objectName="pill")
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.addWidget(pill)
        row = QHBoxLayout(pill)
        row.setContentsMargins(18, 8, 8, 8)
        row.setSpacing(14)
        self.text = QLabel(f"Remy is working from {device}")
        self.text.setTextFormat(Qt.TextFormat.PlainText)
        row.addWidget(self.text)
        row.addWidget(Choice("Stop", "stop", on_stop))
        self.adjustSize()

    def show_top(self) -> None:
        screen = QApplication.primaryScreen().availableGeometry()
        self.move(screen.center().x() - self.width() // 2, screen.top() + 12)
        self.show()
        self.raise_()


STATE_COLORS = {"connected": "#3ccf6e", "connecting": "#9a9aa2", "offline": "#9a9aa2",
                "invite_required": "#f4b242", "revoked": "#e85262", "error": "#e85262", "wrong_device": "#e85262",
                "replaced": "#f4b242", "relink_required": "#e85262"}
STATE_TEXT = {"connected": "Connected to Remy", "connecting": "Connecting…", "offline": "Offline, retrying",
              "invite_required": "Waiting to be added to your home", "revoked": "This PC was removed from Remy",
              "error": "Can't reach Remy",
              "wrong_device": "Remy knows this install as another kind of device, so it stopped. Reinstall Remy",
              "replaced": "Remy is running somewhere else on this PC",
              "relink_required": "This PC's security key is gone. Sign in to Remy again"}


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
    _remote = Signal(str, str)
    _remote_hide = Signal(str)
    _notice = Signal(str)

    def __init__(self, on_stop: Callable[..., None], on_quit: Callable[[], None],
                 on_reconnect: Callable[[], None] = lambda: None):
        """on_stop(run=None): stop that run, or every run on this PC."""
        super().__init__()
        self.cursors: dict[str, CursorWindow] = {}
        self.prompts: dict[str, PromptWindow] = {}
        self.waiting: list[tuple[str, PromptWindow]] = []
        self.badges: dict[str, RemoteBadge] = {}
        self._on_stop = on_stop
        self._rects: list[Rect] = []
        self._rects_lock = threading.Lock()
        self.voice_text = ""
        self.last_state, self.last_detail = "connecting", ""
        self._cursor.connect(self._on_cursor)
        self._hide.connect(self._on_hide)
        self._hide_all.connect(self._on_hide_all)
        self._ask.connect(self._on_ask)
        self._close.connect(self._on_close)
        self._state.connect(self._on_state)
        self._notice.connect(lambda text: self.tray.showMessage("Remy", text))
        self._remote.connect(self._on_remote)
        self._remote_hide.connect(self._on_remote_hide)
        self.tray = QSystemTrayIcon(_tray_icon(STATE_COLORS["connecting"]))
        menu = QMenu()
        self.status_action = QAction(STATE_TEXT["connecting"], menu, enabled=False)
        self.reconnect_action = QAction("Reconnect", menu, visible=False)
        self.reconnect_action.triggered.connect(on_reconnect)
        stop = QAction("Stop Remy on this PC", menu)
        stop.triggered.connect(lambda: on_stop())
        quit_ = QAction("Quit Remy", menu)
        quit_.triggered.connect(on_quit)
        menu.addAction(self.status_action)
        menu.addAction(self.reconnect_action)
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

    def notice(self, text):
        self._notice.emit(text)

    def show_remote(self, run, device):
        self._remote.emit(run, device)

    def hide_remote(self, run):
        self._remote_hide.emit(run)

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
            self._next_prompt()
            answer(yes)

        self.waiting.append((call_id, PromptWindow(prompt, label, slot, settled)))
        self._next_prompt()

    def _next_prompt(self) -> None:
        """One question on screen at a time, each armed afresh, so stacked questions can't be answered
        by a click meant for the one before."""
        if not self.prompts and self.waiting:
            call_id, window = self.waiting.pop(0)
            self.prompts[call_id] = window
            window.show_centered()
        self._publish_rects()

    @Slot(str)
    def _on_close(self, call_id):
        for queued in [entry for entry in self.waiting if entry[0] == call_id]:
            self.waiting.remove(queued)
            queued[1]._answered = True
            queued[1].deleteLater()
        if window := self.prompts.pop(call_id, None):
            window._answered = True
            window.close()
        self._next_prompt()

    @Slot(str, str)
    def _on_remote(self, run, device):
        if run not in self.badges:
            badge = self.badges[run] = RemoteBadge(device, lambda: self._on_stop(run))
            badge.show_top()

    @Slot(str)
    def _on_remote_hide(self, run):
        if badge := self.badges.pop(run, None):
            badge.close()

    def _publish_rects(self):
        rects = [(float(w.x()), float(w.y()), float(w.width()), float(w.height())) for w in self.prompts.values()]
        with self._rects_lock:
            self._rects = rects

    def set_voice(self, text: str) -> None:
        """Qt thread: the voice state beside the connection state in the tray."""
        self.voice_text = text
        self._on_state(self.last_state, self.last_detail)

    @Slot(str, str)
    def _on_state(self, state, detail):
        self.last_state, self.last_detail = state, detail
        text = STATE_TEXT.get(state, state) + (f" · {detail}" if detail else "")
        if self.voice_text:
            text += f" · {self.voice_text}"
        self.tray.setIcon(_tray_icon(STATE_COLORS.get(state, "#9a9aa2")))
        self.tray.setToolTip("Remy: " + text)
        self.status_action.setText(text)
        self.reconnect_action.setVisible(state == "replaced")
