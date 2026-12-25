"""The Qt side of the node, all on the Qt thread: one click-through agent
cursor per run, the consent prompt, the "working from" badge for a run another
device asked for, and the tray icon. Calls arrive from the
asyncio thread as queued signals; nothing here opens a port or a pipe."""

from __future__ import annotations

import ctypes
import re
import threading
import time
from ctypes import wintypes
from typing import TYPE_CHECKING, Callable
from urllib.parse import urlsplit

from PySide6.QtCore import (QDateTime, QEasingCurve, QLocale, QObject, QPointF, QRectF, QSignalBlocker, Qt, QTimer,
                            QVariantAnimation, Signal, Slot)
from PySide6.QtCore import QUrl
from PySide6.QtCore import QSize
from PySide6.QtGui import (QAction, QColor, QDesktopServices, QFont, QFontMetrics, QGuiApplication, QIcon, QImage,
                           QPainter, QPainterPath, QPen, QPixmap)
from PySide6.QtWidgets import (QApplication, QCheckBox, QComboBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QMenu,
                               QPushButton, QScrollArea, QSizePolicy, QSystemTrayIcon, QVBoxLayout, QWidget)

from . import config, cursor as look, devicelink, preferences, theme
from .surface import Rect, Surface

if TYPE_CHECKING:
    from .voice.recovery import VoiceAnswer, VoiceIssue

LISTEN_LABEL = "Listen for Hey Remy"

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]
user32.GetClipboardSequenceNumber.restype = wintypes.DWORD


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
        self.tag_fill, self.tag_text = theme.tag_colors(look.slot_color(slot))
        self.label = look.short_label(label)
        self.font_ = theme.ui_font(10, QFont.Weight.DemiBold)
        width = QFontMetrics(self.font_).horizontalAdvance(self.label)
        self.resize(int(self.TIP.x() + 60 + width + 40), 130)
        self.path = _cursor_path(self.SCALE, self.TIP)
        self.ripple = 0.0
        self.glide = QVariantAnimation(self, duration=look.GLIDE_MS, easingCurve=QEasingCurve.Type.OutCubic)
        self.glide.valueChanged.connect(lambda p: self.move((p - self.TIP).toPoint()))
        self.pulse_anim = QVariantAnimation(self, startValue=0.0, endValue=1.0, duration=450)
        self.pulse_anim.valueChanged.connect(self._set_ripple)
        self.pulse_delay = QTimer(self, singleShot=True)
        self.pulse_delay.timeout.connect(self.pulse_anim.start)
        self.fade = QVariantAnimation(self, startValue=1.0, endValue=0.0, duration=600)
        self.fade.valueChanged.connect(self.setWindowOpacity)
        self.fade.finished.connect(self.hide)
        self.idle = QTimer(self, singleShot=True, interval=self.IDLE_MS)
        self.idle.timeout.connect(self.fade.start)

    def _set_ripple(self, value: float) -> None:
        self.ripple = value
        self.update()

    def stop_motion(self) -> None:
        self.glide.stop()
        self.pulse_delay.stop()
        self.pulse_anim.stop()
        self._set_ripple(0.0)

    def point_to(self, x: float, y: float, action: str, glide_ms: int = look.GLIDE_MS) -> None:
        self.fade.stop()
        self.setWindowOpacity(1.0)
        target = QPointF(x, y)
        self.stop_motion()
        self.glide.setDuration(glide_ms)
        if not self.isVisible():
            self.move((target - self.TIP).toPoint())
            self.show()
        else:
            self.glide.setStartValue(QPointF(self.pos()) + self.TIP)
            self.glide.setEndValue(target)
            self.glide.start()
        self.raise_()
        if action in ("click", "double_click", "drag"):
            self.pulse_delay.start(glide_ms)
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
        pill = QRectF(self.TIP.x() + 30, self.TIP.y() + 36, metrics.horizontalAdvance(self.label) + 22,
                      metrics.height() + 8)
        painter.setPen(Qt.PenStyle.NoPen)
        for spread, alpha in ((6, 10), (4, 16), (2, 22)):
            painter.setBrush(QColor(0, 0, 0, alpha))
            grown = pill.adjusted(-spread / 2, -spread / 2 + 2, spread / 2, spread / 2 + 2)
            painter.drawRoundedRect(grown, grown.height() / 2, grown.height() / 2)
        painter.setBrush(self.tag_fill)
        painter.drawRoundedRect(pill, pill.height() / 2, pill.height() / 2)
        painter.setPen(self.tag_text)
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


class DitherCard(QFrame):
    def __init__(self, appearance: theme.Appearance, radius: float, *, band: str = "card", **kwargs):
        super().__init__(**kwargs)
        self.appearance = appearance
        self.radius = radius
        self.band = band
        appearance.changed.connect(self.update)

    def paintEvent(self, event) -> None:
        super().paintEvent(event)
        if not self.appearance.dither:
            return
        rect = QRectF(self.rect()).adjusted(1, 1, -1, -1)
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        path = QPainterPath()
        path.addRoundedRect(rect, self.radius - 1, self.radius - 1)
        painter.setClipPath(path)
        theme.paint_dither(painter, rect, theme.dark(), band=self.band)


def _plain(text: str, name: str, font: QFont) -> QLabel:
    label = QLabel(text, objectName=name)
    label.setTextFormat(Qt.TextFormat.PlainText)
    label.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)
    label.setFont(font)
    return label


def _mark_label(size: int) -> QLabel:
    mark = QLabel()
    mark.setPixmap(theme.mark_pixmap(size))
    mark.setFixedSize(size, size)
    return mark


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

    def __init__(self, prompt: str, label: str, slot: int, answer: Callable[[bool], None], fingerprint: str = "",
                 yes_text: str = "Yes", no_text: str = "Not now", tap_only: bool = False,
                 appearance: theme.Appearance | None = None):
        """fingerprint: a device-link Allow prompt's key fingerprint, shown large for comparing."""
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self._answer = answer
        self._answered = False
        self._tap_only = tap_only
        self.shown_at: float | None = None
        self.slot = slot
        self.card = card = DitherCard(appearance or theme.Appearance(), 18, band="dialog", parent=self,
                                      objectName="card")
        outer = QVBoxLayout(self)
        outer.setContentsMargins(16, 12, 16, 20)
        outer.addWidget(card)
        layout = QVBoxLayout(card)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(12)
        header = QHBoxLayout()
        header.setSpacing(8)
        self.mark = _mark_label(18)
        header.addWidget(self.mark)
        eyebrow = _plain("New device" if fingerprint else "Needs your yes", "eyebrow",
                         theme.ui_font(9.5, QFont.Weight.DemiBold))
        tag = _plain(look.short_label(label), "ntag" if tap_only else "tag", theme.ui_font(9, QFont.Weight.DemiBold))
        tag.setFixedHeight(20)
        header.addWidget(eyebrow)
        header.addWidget(tag)
        header.addStretch(1)
        text = QLabel(prompt, wordWrap=True)
        text.setFont(theme.ui_font(13.5, QFont.Weight.DemiBold))
        text.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)
        text.setTextFormat(Qt.TextFormat.PlainText)
        hint = _plain(f"Click {yes_text} only if the new device shows this same code." if fingerprint
                      else f"Click {yes_text} or {no_text}.", "hint", theme.ui_font(9))
        hint.setWordWrap(True)
        row = QHBoxLayout()
        row.setSpacing(8)
        row.addWidget(hint, 1)
        self.no = Choice(no_text, "no", lambda: self.settle(False))
        self.yes = Choice(yes_text, "yes", lambda: self.settle(True))
        for choice in (self.no, self.yes):
            choice.setFont(theme.ui_font(10.5, QFont.Weight.DemiBold))
        row.addWidget(self.no)
        row.addWidget(self.yes)
        layout.addLayout(header)
        widgets = [text]
        if fingerprint:
            self.fingerprint = QLabel(fingerprint, objectName="fingerprint")
            self.fingerprint.setFont(theme.mono_font(20))
            self.fingerprint.setTextFormat(Qt.TextFormat.PlainText)
            self.fingerprint.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)
            self.fingerprint.setAlignment(Qt.AlignmentFlag.AlignCenter)
            widgets.append(self.fingerprint)
        for widget in widgets:
            layout.addWidget(widget)
        layout.addSpacing(4)
        layout.addLayout(row)
        self.setFixedWidth(552)
        self._restyle()
        QGuiApplication.styleHints().colorSchemeChanged.connect(self._restyle)
        self.adjustSize()

    def _restyle(self, *_scheme) -> None:
        self.palette_ = palette = theme.current()
        tag_fill, tag_text = theme.tag_colors(look.slot_color(self.slot))
        self.mark.setPixmap(theme.mark_pixmap(18, palette.dark))
        self.setStyleSheet(
            f"#card {{ background: {palette.raised}; border: 1px solid {palette.line}; border-radius: 18px; }}"
            f"QLabel {{ color: {palette.fg}; background: transparent; border: none; }}"
            f"#hint {{ color: {palette.fg2}; }}"
            f"#tag {{ background: {tag_fill.name()}; color: {tag_text.name()}; border-radius: 9px; padding: 0 8px; }}"
            f"#ntag {{ color: {palette.fg}; border: 1px solid {palette.line2}; border-radius: 9px; padding: 0 7px; }}"
            f"#fingerprint {{ background: {palette.sunken}; border-radius: 12px; padding: 10px; }}"
            f"#yes, #no {{ padding: 8px 22px; border-radius: 16px; }}"
            f"#yes {{ background: {palette.btn}; color: {palette.btn_fg}; }}"
            f"#no {{ color: {palette.fg}; border: 1px solid {palette.line2}; }}")
        self.update()

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        theme.paint_shadow(painter, QRectF(self.card.geometry()), 18, self.palette_)

    def armed(self) -> bool:
        return self.shown_at is not None and time.monotonic() - self.shown_at >= self.ARM_S

    def keyPressEvent(self, event) -> None:
        if self._tap_only or event.isAutoRepeat() or not self.isActiveWindow():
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
        if self._tap_only and not self._answered:
            event.ignore()
            return
        if not self._answered:
            self._answered = True
            self._answer(False)
        super().closeEvent(event)


class RemoteBadge(PersonOnly):
    """"Remy is working from <device>" at the top of the screen while a run another device asked for
    acts on this PC, with a Stop that takes only the person's own click."""

    def __init__(self, device: str, on_stop: Callable[[], None], appearance: theme.Appearance | None = None):
        super().__init__(None, Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                         | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.pill = pill = DitherCard(appearance or theme.Appearance(), 17, parent=self, objectName="pill")
        outer = QVBoxLayout(self)
        outer.setContentsMargins(14, 8, 14, 16)
        outer.addWidget(pill)
        row = QHBoxLayout(pill)
        row.setContentsMargins(12, 7, 7, 7)
        row.setSpacing(10)
        self.mark = _mark_label(20)
        row.addWidget(self.mark)
        self.title = f"Remy is working from {device}"
        self.text = _plain(self.title, "text", theme.ui_font(10.5, QFont.Weight.DemiBold))
        row.addWidget(self.text)
        row.addSpacing(4)
        stop = Choice("Stop", "stop", on_stop)
        stop.setFont(theme.ui_font(10, QFont.Weight.DemiBold))
        row.addWidget(stop)
        self._restyle()
        QGuiApplication.styleHints().colorSchemeChanged.connect(self._restyle)
        self.adjustSize()

    def _restyle(self, *_scheme) -> None:
        self.palette_ = palette = theme.current()
        self.mark.setPixmap(theme.mark_pixmap(20, palette.dark))
        self.setStyleSheet(
            f"#pill {{ background: {palette.raised}; border: 1px solid {palette.line2}; border-radius: 17px; }}"
            f"QLabel {{ color: {palette.fg}; background: transparent; border: none; }}"
            f"#stop {{ background: {palette.btn}; color: {palette.btn_fg}; padding: 5px 16px; border-radius: 12px; }}")
        self.update()

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        theme.paint_shadow(painter, QRectF(self.pill.geometry()), 17, self.palette_, spread=8)

    def show_top(self) -> None:
        screen = QApplication.primaryScreen().availableGeometry()
        self.move(screen.center().x() - self.width() // 2, screen.top() + 4)
        self.show()
        self.raise_()

    def set_detail(self, detail: str) -> None:
        self.text.setText(f"{self.title}\n{detail}" if detail else self.title)
        self.adjustSize()
        self.show_top()


STATE_TONES = {"connected": "ready", "connecting": "idle", "offline": "idle", "network_unavailable": "idle",
               "invite_required": "attention",
               "replaced": "attention", "revoked": "danger", "error": "danger", "wrong_device": "danger",
               "relink_required": "danger"}
STATE_TEXT = {"connected": "Connected to Remy", "connecting": "Connecting…", "offline": "Offline, retrying",
              "network_unavailable": "Windows network is unavailable",
              "invite_required": "Waiting to be added to your home", "revoked": "This PC was removed from Remy",
              "error": "Can't reach Remy",
              "wrong_device": "This install isn't registered as a Windows PC",
              "replaced": "Remy is running somewhere else on this PC",
              "relink_required": "This PC's security key is gone. Sign in to Remy again"}
STATE_HELP = {
    "connected": "Remy can use this PC now.",
    "invite_required": "Remy can finish sign-in with a code from an invite or an already signed-in device.",
    "revoked": "Remy can't act on this PC. A new sign-in still needs approval.",
    "relink_required": "Remy can't act without this PC's security key.",
    "wrong_device": "Remy stopped this connection. Repair removes the old PC sign-in without reusing it.",
    "offline": "Remy will keep trying to connect.",
    "network_unavailable": "Remy will reconnect when this PC's network comes back.",
    "error": "Remy will keep trying.",
    "connecting": "",
}


def format_fingerprint(fingerprint: str) -> str:
    return "-".join(fingerprint[i:i + 4] for i in range(0, len(fingerprint), 4)).upper()


class _UpdateLabel(QLabel):
    def __init__(self):
        super().__init__(textFormat=Qt.TextFormat.PlainText)
        self.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)

    def set_copy(self, text: str) -> None:
        self.setAccessibleName(text)
        self.setText(self.fontMetrics().elidedText(text, Qt.TextElideMode.ElideRight, self.contentsRect().width()))

    def resizeEvent(self, event) -> None:
        super().resizeEvent(event)
        self.set_copy(self.accessibleName())


class HomeWindow(QWidget):
    """Remy's small window: whether this PC is connected, the sign-in code
    field when the brain says invite_required, this install's short ID, the
    update notice, and open-at-sign-in. Closing it only hides it."""

    redeem_requested = Signal(str)
    redeem_cancelled = Signal()
    ready_to_redeem = Signal()
    repair_requested = Signal()
    link_requested = Signal()
    link_sign_in_requested = Signal(bool)
    sign_out_requested = Signal()
    autostart_toggled = Signal(bool)
    brain_chosen = Signal(str)

    def __init__(self, version: str, autostart: bool | None, brains: dict[str, str] | None, *,
                 dither: bool = True, save_dither: Callable[[bool], None] | None = None):
        super().__init__(None, Qt.WindowType.Window)
        self.setWindowTitle("Remy")
        self.setWindowIcon(theme.app_icon())
        self.setFixedWidth(460)
        self.tone = "idle"
        self.appearance = theme.Appearance(dither)
        self.appearance.changed.connect(self.update)
        self._save_dither = save_dither
        self._state = "connecting"
        self._redeem_action = ""
        layout = QVBoxLayout(self)
        layout.setContentsMargins(28, 26, 28, 22)
        layout.setSpacing(14)
        header = QHBoxLayout()
        header.setSpacing(12)
        self.mark = QLabel()
        self.mark.setFixedSize(40, 40)
        header.addWidget(self.mark)
        titles = QVBoxLayout()
        titles.setSpacing(0)
        title = QLabel("Remy", objectName="title")
        title.setFont(theme.heading_font(19))
        titles.addWidget(title)
        titles.addWidget(QLabel(f"for Windows · {version}"))
        header.addLayout(titles, 1)
        layout.addLayout(header)
        layout.addSpacing(4)

        card = QFrame(objectName="card")
        card_layout = QVBoxLayout(card)
        card_layout.setContentsMargins(18, 16, 18, 16)
        card_layout.setSpacing(6)
        row = QHBoxLayout()
        row.setSpacing(10)
        self.dot = StatusDot()
        self.status = QLabel(STATE_TEXT["connecting"], wordWrap=True)
        self.status.setFont(theme.ui_font(11.5, QFont.Weight.DemiBold))
        row.addWidget(self.dot)
        row.addWidget(self.status, 1)
        card_layout.addLayout(row)
        self.help = QLabel("", wordWrap=True, objectName="muted")
        self.help.setContentsMargins(20, 0, 0, 0)
        card_layout.addWidget(self.help)
        self.state_action = QPushButton("", objectName="quiet")
        self.state_action.clicked.connect(self._state_action)
        self.state_action.hide()
        card_layout.addWidget(self.state_action, 0, Qt.AlignmentFlag.AlignLeft)
        layout.addWidget(card)

        self.signin = QWidget()
        signin_layout = QVBoxLayout(self.signin)
        signin_layout.setContentsMargins(0, 4, 0, 0)
        signin_layout.setSpacing(8)
        signin_layout.addWidget(QLabel("Sign-in code", objectName="label"))
        code_row = QHBoxLayout()
        code_row.setSpacing(8)
        self.code = QLineEdit(placeholderText="Invite or link code", maxLength=40)
        self.code.setEchoMode(QLineEdit.EchoMode.PasswordEchoOnEdit)
        self.code.returnPressed.connect(self._redeem)
        self.signin_button = QPushButton("Sign in")
        self.signin_button.clicked.connect(self._redeem)
        code_row.addWidget(self.code, 1)
        code_row.addWidget(self.signin_button)
        signin_layout.addLayout(code_row)
        self.signin_message = QLabel("", wordWrap=True, objectName="muted")
        self.signin_message.setTextFormat(Qt.TextFormat.PlainText)
        self.signin_message.hide()
        signin_layout.addWidget(self.signin_message)
        self.signin_action = QPushButton("", objectName="quiet")
        self.signin_action.clicked.connect(self._signin_action)
        self.signin_action.hide()
        self.waiting_fingerprint = QWidget()
        fingerprint_layout = QHBoxLayout(self.waiting_fingerprint)
        fingerprint_layout.setContentsMargins(0, 0, 0, 0)
        self.waiting_code = QLabel("", objectName="securityCode")
        self.waiting_code.setFont(theme.mono_font(16))
        self.waiting_code.setMinimumHeight(44)
        self.waiting_code.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.waiting_code.setTextFormat(Qt.TextFormat.PlainText)
        self.waiting_time = QLabel("", objectName="label")
        fingerprint_layout.addWidget(self.waiting_code, 1)
        fingerprint_layout.addWidget(self.waiting_time)
        self.waiting_code.hide()
        self.waiting_fingerprint.hide()
        signin_layout.addWidget(self.waiting_fingerprint)
        signin_layout.addWidget(self.signin_action, 0, Qt.AlignmentFlag.AlignLeft)
        self.signin.hide()
        layout.addWidget(self.signin)

        self.link = QWidget()
        link_layout = QVBoxLayout(self.link)
        link_layout.setContentsMargins(0, 0, 0, 0)
        link_layout.setSpacing(8)
        self.link_button = QPushButton("Link another device", objectName="quiet")
        self.link_button.clicked.connect(self._link)
        self.link_code = QLabel("", objectName="code")
        self.link_code.setFont(theme.mono_font(22))
        self.link_code.setMinimumHeight(52)
        self.link_code.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.link_text = QLabel("", wordWrap=True, objectName="muted")
        link_layout.addWidget(self.link_button, 0, Qt.AlignmentFlag.AlignLeft)
        link_layout.addWidget(self.link_code)
        link_layout.addWidget(self.link_text)
        self.copy_link = QPushButton("Copy link code", objectName="quiet")
        self.copy_link.clicked.connect(self._copy_link_code)
        self.copy_link.hide()
        self._link_clipboard = None
        link_layout.addWidget(self.copy_link, 0, Qt.AlignmentFlag.AlignLeft)
        self.link_code.hide()
        self.link_text.hide()
        self.link.hide()
        layout.addWidget(self.link)
        self._link_until = 0.0
        self._link_action = ""
        self._can_mint = False
        self._link_retry_at = 0.0
        self._wait_until = 0.0
        self._ticker = QTimer(self, interval=1000)
        self._ticker.timeout.connect(self._tick)

        self.update_banner = QFrame(objectName="updateBanner")
        update_layout = QVBoxLayout(self.update_banner)
        update_layout.setContentsMargins(16, 12, 12, 12)
        update_layout.setSpacing(2)
        update_row = QHBoxLayout()
        update_row.setSpacing(12)
        self.update_mark = QLabel()
        self.update_mark.setFixedSize(18, 18)
        self.update_text = _UpdateLabel()
        self._restart_update: Callable[[], None] | None = None
        self.update_action = QPushButton("Download")
        self.update_action.clicked.connect(self._on_update_action)
        self.update_fallback = QPushButton("Download from heyremy.net", objectName="quiet")
        self.update_fallback.setMinimumHeight(29)
        self.update_fallback.clicked.connect(lambda: QDesktopServices.openUrl(QUrl(config.UPDATE_PAGE)))
        self.update_fallback.hide()
        self.update_detail = QLabel("", wordWrap=True, textFormat=Qt.TextFormat.PlainText, objectName="muted")
        self.update_detail.hide()
        self._retry_update: Callable[[], None] | None = None
        update_row.addWidget(self.update_mark)
        update_row.addWidget(self.update_text, 1)
        update_layout.addLayout(update_row)
        update_layout.addWidget(self.update_detail)
        update_links = QHBoxLayout()
        update_links.addWidget(self.update_action)
        update_links.addWidget(self.update_fallback)
        update_links.addStretch()
        update_layout.addLayout(update_links)
        self.update_banner.hide()
        layout.addWidget(self.update_banner)

        self.identity = QWidget()
        id_row = QHBoxLayout(self.identity)
        id_row.setContentsMargins(0, 0, 0, 0)
        id_row.setSpacing(10)
        id_row.addWidget(QLabel("This PC's ID", objectName="muted"))
        self.fingerprint = QLabel("")
        self.fingerprint.setFont(theme.mono_font(10.5))
        self.fingerprint.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        id_row.addWidget(self.fingerprint, 1)
        copy = QPushButton("Copy", objectName="small")
        copy.clicked.connect(lambda: QApplication.clipboard().setText(self.fingerprint.text()))
        id_row.addWidget(copy)
        self.identity.hide()
        layout.addWidget(self.identity)

        self.listen_for_wake = Switch(LISTEN_LABEL)
        self.listen_for_wake.setEnabled(False)
        layout.addWidget(self.listen_for_wake)
        self.talk_button = QPushButton("Talk to Remy", objectName="quiet")
        self._talk: Callable[[], None] | None = None
        self.talk_button.clicked.connect(lambda: self._talk() if self._talk else None)
        self.talk_button.hide()
        layout.addWidget(self.talk_button, 0, Qt.AlignmentFlag.AlignLeft)
        self.voice_issue = DitherCard(self.appearance, 14, objectName="card")
        voice_layout = QVBoxLayout(self.voice_issue)
        self.voice_summary = QLabel("", wordWrap=True, textFormat=Qt.TextFormat.PlainText)
        self.voice_detail = QLabel("", wordWrap=True, textFormat=Qt.TextFormat.PlainText, objectName="muted")
        self.voice_action = QPushButton("", objectName="quiet")
        self._voice_action: Callable[[], None] | None = None
        self.voice_action.clicked.connect(lambda: self._voice_action() if self._voice_action else None)
        voice_layout.addWidget(self.voice_summary)
        voice_layout.addWidget(self.voice_detail)
        voice_layout.addWidget(self.voice_action, 0, Qt.AlignmentFlag.AlignLeft)
        self.voice_issue.hide()
        layout.addWidget(self.voice_issue)

        self.voice_answer = DitherCard(self.appearance, 14, objectName="card")
        self._shown_answer: VoiceAnswer | None = None
        answer_layout = QVBoxLayout(self.voice_answer)
        answer_layout.addWidget(QLabel("Voice answer", objectName="label"))
        self.answer_text = QLabel("", wordWrap=True, textFormat=Qt.TextFormat.PlainText)
        self.answer_scroll = QScrollArea(frameShape=QFrame.Shape.NoFrame, widgetResizable=True,
                                         objectName="answerScroll")
        self.answer_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.answer_scroll.setWidget(self.answer_text)
        answer_layout.addWidget(self.answer_scroll)
        self.answer_sources = QVBoxLayout()
        answer_layout.addLayout(self.answer_sources)
        self.answer_checked = QLabel("", objectName="faint")
        self.answer_checked.hide()
        answer_layout.addWidget(self.answer_checked)
        self.voice_answer.hide()
        layout.addWidget(self.voice_answer)

        if autostart is not None:
            self.autostart = Switch("Open Remy when I sign in to Windows", checked=autostart)
            self.autostart.toggled.connect(self.autostart_toggled.emit)
            layout.addWidget(self.autostart)
            self.autostart_message = QLabel("", wordWrap=True, objectName="muted")
            self.autostart_message.hide()
            layout.addWidget(self.autostart_message)
            microphone = QPushButton("Windows microphone settings", objectName="quiet")
            microphone.clicked.connect(lambda: QDesktopServices.openUrl(QUrl("ms-settings:privacy-microphone")))
            layout.addWidget(microphone, 0, Qt.AlignmentFlag.AlignLeft)

        if brains:
            layout.addWidget(QLabel("Developer build: brain", objectName="warn"))
            self.brains = QComboBox()
            for name, url in brains.items():
                self.brains.addItem(f"{name}  ({url})", url)
            self.brains.currentIndexChanged.connect(lambda i: self.brain_chosen.emit(self.brains.itemData(i)))
            layout.addWidget(self.brains)

        layout.addSpacing(4)
        layout.addWidget(QLabel("Appearance", objectName="label"))
        self.dither_toggle = Switch("Dither background", checked=dither)
        self.dither_toggle.toggled.connect(self._toggle_dither)
        layout.addWidget(self.dither_toggle)
        self.dither_message = QLabel("", wordWrap=True, objectName="muted")
        self.dither_message.hide()
        layout.addWidget(self.dither_message)
        layout.addSpacing(4)
        footer = QHBoxLayout()
        footer.addWidget(QLabel("Remy stays in the tray when closed.", objectName="faint", wordWrap=True), 1)
        self.sign_out = QPushButton("Sign out / start over", objectName="small")
        self.sign_out.clicked.connect(self.sign_out_requested.emit)
        footer.addWidget(self.sign_out)
        layout.addLayout(footer)
        self._restyle()
        self._restyle_update()
        QGuiApplication.styleHints().colorSchemeChanged.connect(self._restyle)
        self.set_state("connecting", "")

    def nativeEvent(self, event_type, message):
        if (event_type == b"windows_generic_MSG" and wintypes.MSG.from_address(int(message)).message == 0x001A
                and hasattr(self, "update_banner")):
            self._restyle_update()
        return super().nativeEvent(event_type, message)

    def showEvent(self, event) -> None:
        self._restyle_update()
        super().showEvent(event)
        user32.SetWindowDisplayAffinity(int(self.winId()), 0x11)

    def _restyle_update(self) -> None:
        dark = theme.taskbar_dark()
        p = theme.DARK if dark else theme.LIGHT
        ink, paper = theme.DARK.bg, theme.PAPER
        self.update_mark.setPixmap(theme.mark_pixmap(18, dark))
        self.update_banner.setStyleSheet(
            f"QFrame#updateBanner {{ background: {p.bg}; border: 1px solid {p.line}; border-radius: 14px; }}"
            f"QLabel {{ color: {paper if dark else ink}; }}"
            f"QPushButton {{ background: {paper if dark else ink}; color: {ink if dark else paper}; }}"
            f"QPushButton:disabled {{ background: {p.sunken}; color: {p.fg2}; }}")

    def _restyle(self, *_scheme) -> None:
        p = self.palette_ = theme.current()
        self.mark.setPixmap(theme.mark_pixmap(40, p.dark))
        self.setStyleSheet(
            f"QLabel {{ color: {p.fg}; background: transparent; }}"
            f"QLabel#muted, QLabel#label, QLabel#faint {{ color: {p.fg2}; }}"
            f"QLabel#warn {{ color: {p.danger}; }}"
            f"QFrame#card {{ background: {p.raised}; border: 1px solid {p.line}; border-radius: 14px; }}"
            f"QLabel#securityCode, QLabel#code {{ background: {p.sunken}; border-radius: 12px; padding: 10px; }}"
            f"QLineEdit {{ background: {p.raised}; color: {p.fg}; border: 1px solid {p.line2}; border-radius: 10px;"
            f" padding: 8px 12px; font-size: 13pt; letter-spacing: 2px; placeholder-text-color: {p.fg2};"
            f" selection-background-color: {p.btn}; selection-color: {p.btn_fg}; }}"
            f"QLineEdit:focus {{ border-color: {theme.BLUE}; }} QLineEdit:disabled {{ color: {p.fg2}; }}"
            f"QPushButton {{ background: {p.btn}; color: {p.btn_fg}; border: none; border-radius: 14px;"
            f" padding: 7px 18px; font-weight: 600; }}"
            f"QPushButton:disabled {{ background: {p.sunken}; color: {p.fg2}; }}"
            f"QPushButton#quiet, QPushButton#small {{ background: transparent; color: {p.fg};"
            f" border: 1px solid {p.line2}; }}"
            f"QPushButton#quiet:hover, QPushButton#small:hover {{ background: {p.sunken}; }}"
            f"QPushButton#small {{ padding: 4px 12px; border-radius: 11px; font-weight: 500; }}"
            f"QScrollArea#answerScroll, QScrollArea#answerScroll QWidget {{ background: transparent; }}"
            f"QPushButton#sourceChip {{ padding: 3px 9px; border-radius: 12px; font-weight: 500;"
            f" background: {p.sunken}; border: 1px solid {p.line2}; color: {p.fg}; }}"
            f"QPushButton#sourceChip:hover {{ text-decoration: underline; }}"
            f"QComboBox {{ background: {p.raised}; color: {p.fg}; border: 1px solid {p.line2}; border-radius: 8px;"
            f" padding: 4px 8px; }}")
        self.update()

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.fillRect(self.rect(), QColor(self.palette_.bg))
        if self.appearance.dither:
            theme.paint_dither(painter, QRectF(self.rect()), self.palette_.dark)

    def _toggle_dither(self, enabled: bool) -> None:
        try:
            if self._save_dither is not None:
                self._save_dither(enabled)
        except OSError:
            with QSignalBlocker(self.dither_toggle):
                self.dither_toggle.setChecked(self.appearance.dither)
            self.dither_message.setText("Windows couldn't save this setting.")
            self.dither_message.show()
        else:
            self.appearance.set_dither(enabled)
            self.dither_message.hide()
        self.adjustSize()

    def _redeem(self) -> None:
        if not self.signin_button.isEnabled():
            return
        self.signin_button.setEnabled(False)
        self.code.setEnabled(False)
        self._redeem_action = "cancel"
        self.signin_action.setText("Cancel")
        self.signin_action.show()
        if hasattr(self, "brains"):
            self.brains.setEnabled(False)
        self.signin_message.setText("Signing in…")
        self.signin_message.show()
        self.redeem_requested.emit(self.code.text())

    def _link(self) -> None:
        if self._link_action in ("finish_sign_in", "repair_sign_in"):
            self.link_sign_in_requested.emit(self._link_action == "repair_sign_in")
            return
        self._link_action = ""
        self.link_button.setEnabled(False)
        self.link_text.setText("Making a code…")
        self.link_text.show()
        self.link_requested.emit()

    def set_can_link(self, can: bool) -> None:
        self._can_mint = can
        if can and self._link_action in ("finish_sign_in", "repair_sign_in"):
            self._link_action = ""
            self.link_text.hide()
            self.link_button.setText("Link another device")
            self.link_button.setEnabled(True)
        self.link.setVisible(can or self._link_action in ("finish_sign_in", "repair_sign_in", "uncertain"))
        if not can:
            self._link_until = 0.0
            self._clear_link_code()
            if self._link_action not in ("finish_sign_in", "repair_sign_in", "uncertain"):
                self.link_text.hide()
                self.link_button.setEnabled(True)
        self.adjustSize()

    def show_link_code(self, code: str, seconds: float) -> None:
        self._clear_link_code()
        self._link_action = ""
        self._link_retry_at = 0.0
        self.link_button.setText("Link another device")
        self.link_button.setEnabled(True)
        self.link_code.setText(f"{code[:3]} {code[3:]}")
        self.link_code.show()
        self.copy_link.show()
        self._link_until = time.monotonic() + seconds
        self._tick()
        self._ticker.start()

    def link_failed(self, text: str, action: str = "", retry_after: float | None = None) -> None:
        self._link_action = action
        if action == "uncertain":
            retry_after = devicelink.LINK_MAX_S
        self._link_retry_at = time.monotonic() + retry_after if retry_after else 0.0
        self.link_button.setText({"finish_sign_in": "Finish sign-in", "repair_sign_in": "Repair sign-in",
                                  "retry": "Retry link", "restart_verified": "Start a new verified link",
                                  "uncertain": "Link status unknown"}.get(action, "Link another device"))
        self.link_button.setEnabled(not self._link_retry_at and action != "uncertain")
        if self._link_retry_at:
            self._ticker.start()
        if action in ("finish_sign_in", "repair_sign_in", "uncertain"):
            self.link.show()
        self._clear_link_code()
        self._link_until = 0.0
        self.link_text.setText(text)
        self.link_text.show()
        self.adjustSize()

    def set_waiting(self, fingerprint: str, seconds: float) -> None:
        """The joining side: approve on the other device, with this PC's key fingerprint to compare."""
        if not fingerprint:
            self.signin_message.setText("Sign-in didn't start. Remy is reconnecting before it submits your code…")
            return
        self.waiting_code.setText(fingerprint)
        self._wait_until = time.monotonic() + seconds
        self._tick()
        self._ticker.start()

    def _copy_link_code(self) -> None:
        if not input_is_from_person() or time.monotonic() >= self._link_until:
            return
        import pywintypes
        import win32clipboard
        import win32con

        try:
            win32clipboard.OpenClipboard(int(self.winId()))
            try:
                history = win32clipboard.RegisterClipboardFormat("CanIncludeInClipboardHistory")
                cloud = win32clipboard.RegisterClipboardFormat("CanUploadToCloudClipboard")
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(history, bytes(4))
                win32clipboard.SetClipboardData(cloud, bytes(4))
                win32clipboard.SetClipboardText(self.link_code.text().replace(" ", ""), win32con.CF_UNICODETEXT)
                self._link_clipboard = user32.GetClipboardSequenceNumber()
            finally:
                win32clipboard.CloseClipboard()
        except (OSError, pywintypes.error):
            self.copy_link.setText("Copy failed · try again")
            return
        self.copy_link.setText("Copied")

    def _clear_link_code(self) -> None:
        self.link_code.clear()
        self.link_code.hide()
        self.copy_link.hide()
        self.copy_link.setText("Copy link code")
        sequence, self._link_clipboard = self._link_clipboard, None
        if sequence is None:
            return
        import pywintypes
        import win32clipboard

        try:
            win32clipboard.OpenClipboard(int(self.winId()))
            try:
                if user32.GetClipboardSequenceNumber() == sequence:
                    win32clipboard.EmptyClipboard()
            finally:
                win32clipboard.CloseClipboard()
        except (OSError, pywintypes.error):
            pass

    def _tick(self) -> None:
        now = time.monotonic()
        if self._link_until:
            left = max(1, int(self._link_until - now)) if now < self._link_until else 0
            if left <= 0:
                self._link_until = 0.0
                self._clear_link_code()
                self.link_text.setText("That code expired. Remy closed the pairing window.")
                self.link_button.setText("Make a fresh code")
            else:
                self.link_text.setText(f"Type this code in Remy on the new device. It works once, for "
                                       f"{left // 60}:{left % 60:02d} more. Then check that both devices show "
                                       f"the same security code before you click Allow here.")
            self.link_text.show()
        if self._wait_until:
            left = max(1, int(self._wait_until - now)) if now < self._wait_until else 0
            if left <= 0:
                self._wait_until = 0.0
                self.signin_message.setText("The link code expired.")
                self.waiting_code.hide()
                self.waiting_fingerprint.hide()
            else:
                self.signin_message.setText("Approve on your other device. Check that both screens show this code:")
                self.signin_message.show()
                self.waiting_time.setText(f"{left // 60}:{left % 60:02d} left")
                self.waiting_code.show()
                self.waiting_fingerprint.show()
                self.signin.setMinimumHeight(self.signin.layout().sizeHint().height())
        if self._link_retry_at and now >= self._link_retry_at:
            self._link_retry_at = 0.0
            self._link_action = ""
            self.link_button.setText("Make a fresh code")
            self.link_button.setEnabled(self._can_mint)
        if not self._link_until and not self._wait_until and not self._link_retry_at:
            self._ticker.stop()
        self.adjustSize()

    def _signin_action(self) -> None:
        if self._redeem_action == "cancel":
            self.redeem_cancelled.emit()
        elif self._redeem_action in ("repair", "switch"):
            self.repair_requested.emit()
        elif self._redeem_action == "tpm":
            QDesktopServices.openUrl(QUrl("ms-settings:windowsdefender"))
        elif self._redeem_action == "update":
            QDesktopServices.openUrl(QUrl(config.UPDATE_PAGE))

    def _state_action(self) -> None:
        if self._state in ("revoked", "relink_required", "wrong_device"):
            self.repair_requested.emit()
        elif self._state == "network_unavailable":
            QDesktopServices.openUrl(QUrl("ms-settings:network-status"))

    def set_autostart_result(self, saved: bool, message: str) -> None:
        with QSignalBlocker(self.autostart):
            self.autostart.setChecked(saved)
        self.autostart_message.setText(message)
        self.autostart_message.setVisible(bool(message))
        self.adjustSize()

    def set_voice_recovery(self, issue: VoiceIssue | None, act: Callable[[], None] | None) -> None:
        self._voice_action = act if issue else None
        self.voice_summary.setText(issue.summary if issue else "")
        self.voice_detail.setText(issue.detail if issue else "")
        self.voice_action.setText(issue.action_label if issue else "")
        self.voice_action.setVisible(bool(issue and act))
        self.voice_issue.setVisible(issue is not None)
        self.adjustSize()

    def set_voice_answer(self, answer: VoiceAnswer | None) -> None:
        if answer == self._shown_answer:
            return
        self._shown_answer = answer
        while self.answer_sources.count():
            button = self.answer_sources.takeAt(0).widget()
            button.hide()
            button.deleteLater()
        self.answer_text.setText(answer.text if answer else "")
        margins = self.layout().contentsMargins()
        card_margins = self.voice_answer.layout().contentsMargins()
        width = self.width() - margins.left() - margins.right() - card_margins.left() - card_margins.right()
        height = self.answer_text.heightForWidth(width - 18) if answer else 0
        self.answer_text.setMinimumHeight(height)
        self.answer_scroll.setFixedHeight(min(height, 134))
        self.answer_scroll.verticalScrollBar().setValue(0)
        if answer:
            for source in answer.sources[:3]:
                domain = (urlsplit(source.url).hostname or "Source").removeprefix("www.")
                button = QPushButton(f"{domain}  ↗", objectName="sourceChip")
                button.setMinimumHeight(24)
                button.setToolTip(source.url)
                button.clicked.connect(lambda _checked=False, url=source.url: QDesktopServices.openUrl(QUrl(url)))
                self.answer_sources.addWidget(button, 0, Qt.AlignmentFlag.AlignLeft)
        checked = [source.checked_at for source in answer.sources if source.checked_at is not None] if answer else []
        if checked:
            at = QDateTime.fromMSecsSinceEpoch(min(checked))
            shown = QLocale().toString(at.time() if at.date() == QDateTime.currentDateTime().date() else at.date(),
                                       QLocale.FormatType.ShortFormat)
            self.answer_checked.setText(f"Checked {shown}")
        self.answer_checked.setVisible(bool(checked))
        self.voice_answer.setVisible(answer is not None)
        self.adjustSize()

    def set_redeem_result(self, ok: bool, message: str, action: str = "") -> None:
        self._redeem_action = action
        self._wait_until = 0.0
        self.signin.setMinimumHeight(0)
        self.waiting_code.clear()
        self.waiting_code.hide()
        self.waiting_fingerprint.hide()
        busy = action == "busy"
        self.signin_button.setEnabled(not busy)
        self.signin_button.setText("Retry sign-in" if action == "retry" else "Sign in")
        self.code.setEnabled(not busy)
        self.sign_out.setEnabled(not busy)
        if hasattr(self, "brains"):
            self.brains.setEnabled(not busy)
        self.signin_message.setText(message)
        self.signin_message.show()
        if ok or action in ("fresh", "repair", "recheck"):
            self.code.clear()
        if action in ("correct", "fresh"):
            self.code.setFocus()
            self.code.selectAll()
        label = {"switch": "Switch home", "repair": "Repair sign-in", "tpm": "Open Windows Security",
                 "update": "Open Remy updates"}.get(action, "")
        self.signin_action.setText(label)
        self.signin_action.setVisible(bool(label))
        self.adjustSize()

    def set_state(self, state: str, detail: str) -> None:
        previous, self._state = self._state, state
        self.dot.set_tone(STATE_TONES.get(state, "idle"))
        self.status.setText(STATE_TEXT.get(state, state))
        self.help.setText(detail or STATE_HELP.get(state, ""))
        self.help.setVisible(bool(self.help.text()))
        action = {"revoked": "Repair sign-in", "relink_required": "Repair sign-in",
                  "wrong_device": "Repair this install", "network_unavailable": "Open network settings"}.get(state, "")
        self.state_action.setText(action)
        self.state_action.setVisible(bool(action))
        self.signin.setVisible(state in ("invite_required", "revoked", "relink_required", "wrong_device"))
        if state == "invite_required" and state != previous:
            self.ready_to_redeem.emit()
        self.adjustSize()

    def set_fingerprint(self, fingerprint: str) -> None:
        self.fingerprint.setText(format_fingerprint(fingerprint))
        self.identity.setVisible(bool(fingerprint))
        self.adjustSize()

    def _on_update_action(self) -> None:
        if self._retry_update is not None:
            self.update_action.setEnabled(False)
            self.update_detail.setText("Checking for the update again. Remy won't restart.")
            self._retry_update()
        elif self._restart_update is None:
            QDesktopServices.openUrl(QUrl(config.UPDATE_PAGE))
        elif input_is_from_person():
            self.update_action.setEnabled(False)
            self._restart_update()

    def set_update(self, version: str, notes: str, restart: Callable[[], None] | None = None,
                   detail: str = "", retry: Callable[[], None] | None = None) -> None:
        self._restart_update = restart
        self._retry_update = retry
        self.update_detail.setText(detail)
        self.update_detail.setMinimumHeight(self.update_detail.heightForWidth(372) if detail else 0)
        self.update_detail.setVisible(bool(detail))
        self.update_fallback.setVisible(retry is not None)
        self.update_action.setText("Try again" if retry else "Restart to update" if restart else "Download")
        self.update_action.setEnabled(True)
        first_sentence = re.split(r"(?<=[.!?])\s+", " ".join(notes.split()), maxsplit=1)[0]
        headline = f"Remy {version} is available." if detail else f"Remy {version} is ready."
        self.update_text.set_copy(f"{headline} {first_sentence}" if first_sentence and not detail else headline)
        self.update_banner.show()
        self.adjustSize()

    def closeEvent(self, event) -> None:
        event.ignore()
        self.hide()


class StatusDot(QWidget):
    """The connection at a glance in the brand book's status glyphs: filled ink when Remy can use this PC, a ring
    while it can't, amber while it waits on you and red when it can't go on."""

    def __init__(self):
        super().__init__()
        self.tone = "idle"
        self.setFixedSize(10, 10)

    def set_tone(self, tone: str) -> None:
        self.tone = tone
        self.update()

    def paintEvent(self, _event) -> None:
        p = theme.current()
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = QRectF(1, 1, 8, 8)
        if self.tone == "idle":
            painter.setPen(QPen(QColor(p.fg3), 1.5))
            painter.setBrush(Qt.BrushStyle.NoBrush)
        else:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor({"ready": p.fg, "attention": p.attention}.get(self.tone, p.danger)))
        painter.drawEllipse(rect)


class Switch(QCheckBox):
    """A settings row: its words on the left and an ink switch on the right. Still a QCheckBox underneath."""

    def __init__(self, text: str, checked: bool = False):
        super().__init__(text, checked=checked)
        self.setCursor(Qt.CursorShape.PointingHandCursor)

    def sizeHint(self) -> QSize:
        metrics = self.fontMetrics()
        return QSize(metrics.horizontalAdvance(self.text()) + 64, max(28, metrics.height() + 8))

    def hitButton(self, pos) -> bool:
        return self.rect().contains(pos)

    def paintEvent(self, _event) -> None:
        p = theme.current()
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setPen(QColor(p.fg if self.isEnabled() else p.fg2))
        painter.drawText(QRectF(0, 0, self.width() - 52, self.height()),
                         Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, self.text())
        track = QRectF(self.width() - 40, (self.height() - 22) / 2, 38, 22)
        if self.hasFocus():
            painter.setPen(QPen(QColor(theme.BLUE), 2))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawRoundedRect(track.adjusted(-3, -3, 3, 3), 14, 14)
        off = QColor(p.fg3)
        off.setAlphaF(0.45)
        if not self.isEnabled():
            painter.setOpacity(0.45)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor(p.btn) if self.isChecked() else off)
        painter.drawRoundedRect(track, 11, 11)
        painter.setBrush(QColor(p.btn_fg if self.isChecked() else "#FFFFFF"))
        knob = 16
        x = track.right() - knob - 3 if self.isChecked() else track.left() + 3
        painter.drawEllipse(QRectF(x, track.top() + 3, knob, knob))


TRAY_SIZES = (16, 20, 24, 32, 40, 48, 64)


def tray_icon(state: str, voice: str = "") -> QIcon:
    """The mark in the tray, in colour while Remy can use this PC, faded while it connects and in grey while it
    can't. The face follows the taskbar (SystemUsesLightTheme), not the app theme. A corner dot says
    what needs a look: amber while it waits on you, red when it can't go on, the microphone's red while voice is
    streaming (voice "mic"), and an ink or paper ring when "Hey Remy" is off (voice "off")."""
    tone = STATE_TONES.get(state, "idle")
    face = theme.taskbar_dark()
    connecting = state == "connecting"
    palette = theme.DARK if face else theme.LIGHT
    badge = {"attention": palette.attention, "danger": palette.danger}.get(tone) or (
        theme.MIC_LIVE if voice == "mic" else None)
    icon = QIcon()
    for size in TRAY_SIZES:
        image = theme.mark_image(size, face, grey=tone != "ready" and not connecting)
        if connecting:
            faded = QImage(image.size(), QImage.Format.Format_ARGB32_Premultiplied)
            faded.fill(Qt.GlobalColor.transparent)
            painter = QPainter(faded)
            painter.setOpacity(0.5)
            painter.drawImage(0, 0, image)
            painter.end()
            image = faded
        if badge or voice == "off":
            painter = QPainter(image)
            painter.setRenderHint(QPainter.RenderHint.Antialiasing)
            radius = size * 0.2
            gap = max(1.0, size / 16)
            centre = QPointF(size - radius - 0.5, size - radius - 0.5)
            painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_DestinationOut)
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("black"))
            painter.drawEllipse(centre, radius + gap, radius + gap)
            painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_SourceOver)
            if badge:
                painter.setBrush(QColor(badge))
                painter.drawEllipse(centre, radius, radius)
            else:
                painter.setPen(QPen(QColor(palette.fg), max(1.0, size / 14)))
                painter.setBrush(Qt.BrushStyle.NoBrush)
                painter.drawEllipse(centre, radius * 0.75, radius * 0.75)
            painter.end()
        icon.addPixmap(QPixmap.fromImage(image))
    return icon


class QtSurface(QObject, Surface):
    _cursor = Signal(str, int, str, float, float, str, int)
    _hide = Signal(str)
    _hide_all = Signal()
    _ask = Signal(str, str, str, int, object)
    _ask_confirm = Signal(str, str, str, object)
    _close = Signal(str)
    _state = Signal(str, str)
    _remote = Signal(str, str)
    _remote_hide = Signal(str)
    _notice = Signal(str)
    _fingerprint = Signal(str)
    _ask_join = Signal(str, str, str, str, object)
    _can_link = Signal(bool)
    _link_code = Signal(str, float)
    _link_failed = Signal(str, str, object)
    _waiting = Signal(str, float)
    _update = Signal(str, str, object, str, object)
    _redeemed = Signal(bool, str, str)
    _remote_status = Signal(str, str)

    def __init__(self, on_stop: Callable[..., None], on_quit: Callable[[], None],
                 on_reconnect: Callable[[], None] = lambda: None, home: HomeWindow | None = None):
        """on_stop(run=None): stop that run, or every run on this PC."""
        super().__init__()
        self.home = home
        self.appearance = home.appearance if home is not None else theme.Appearance(preferences.dither_background())
        self._ask_join.connect(self._on_ask_join)
        if home is not None:
            self._fingerprint.connect(home.set_fingerprint, Qt.ConnectionType.QueuedConnection)
            self._can_link.connect(home.set_can_link, Qt.ConnectionType.QueuedConnection)
            self._link_code.connect(home.show_link_code, Qt.ConnectionType.QueuedConnection)
            self._link_failed.connect(home.link_failed, Qt.ConnectionType.QueuedConnection)
            self._waiting.connect(home.set_waiting, Qt.ConnectionType.QueuedConnection)
            self._redeemed.connect(home.set_redeem_result, Qt.ConnectionType.QueuedConnection)
        self._update.connect(self._on_update)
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
        self._ask_confirm.connect(self._on_ask_confirm)
        self._close.connect(self._on_close)
        self._state.connect(self._on_state)
        self._notice.connect(lambda text: self.tray.showMessage("Remy", text))
        self._remote.connect(self._on_remote)
        self._remote_hide.connect(self._on_remote_hide)
        self._remote_status.connect(self._on_remote_status)
        self.voice_badge = ""
        self.tray = QSystemTrayIcon(tray_icon("connecting"))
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
        if home is not None:
            show = QAction("Show Remy", menu)
            show.triggered.connect(self.show_home)
            menu.addAction(show)
            self.tray.activated.connect(
                lambda reason: reason == QSystemTrayIcon.ActivationReason.Trigger and self.show_home())
            self.tray.messageClicked.connect(self.show_home)
        menu.addSeparator()
        menu.addAction(stop)
        menu.addAction(quit_)
        self.menu = menu
        self.tray.setContextMenu(menu)
        self.tray.setToolTip("Remy: " + STATE_TEXT["connecting"])
        self.tray.show()

    # Called from the asyncio thread.
    def show_cursor(self, run, slot, label, x, y, action, glide_ms=look.GLIDE_MS):
        self._cursor.emit(run, slot, label, x, y, action, glide_ms)

    def hide_cursor(self, run):
        self._hide.emit(run)

    def hide_all(self):
        self._hide_all.emit()

    def ask(self, call_id, prompt, label, slot, answer):
        self._ask.emit(call_id, prompt, label, slot, answer)

    def ask_confirm(self, call_id, prompt, label, answer):
        self._ask_confirm.emit(call_id, prompt, label, answer)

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

    def set_fingerprint(self, fingerprint: str) -> None:
        self._fingerprint.emit(fingerprint)

    def ask_join(self, join_id, name, kind, fingerprint, answer):
        self._ask_join.emit(join_id, name, kind, fingerprint, answer)

    def set_can_link(self, can):
        self._can_link.emit(can)

    def show_link_code(self, code, seconds):
        self._link_code.emit(code, float(seconds))

    def link_failed(self, text, *, action="", retry_after=None):
        self._link_failed.emit(text, action, retry_after)

    def show_join_wait(self, fingerprint: str, seconds: float) -> None:
        self._waiting.emit(fingerprint, float(seconds))

    def set_update(self, version: str, notes: str, restart: Callable[[], None] | None = None,
                   detail: str = "", retry: Callable[[], None] | None = None) -> None:
        self._update.emit(version, notes, restart, detail, retry)

    def redeemed(self, ok: bool, message: str, action: str = "") -> None:
        self._redeemed.emit(ok, message, action)

    @Slot()
    def show_home(self):
        if self.home is not None:
            self.home.show()
            self.home.raise_()
            self.home.activateWindow()

    @Slot(str, str, object, str, object)
    def _on_update(self, version, notes, restart, detail, retry):
        if self.home is not None:
            self.home.set_update(version, notes, restart, detail, retry)
        self.tray.showMessage("Remy", f"Remy {version} is available. Select this notice to review the update.")

    # Qt thread.
    @Slot(str, int, str, float, float, str, int)
    def _on_cursor(self, run, slot, label, x, y, action, glide_ms):
        window = self.cursors.get(run)
        if window is None or window.label != look.short_label(label):
            if window is not None:
                window.close()
            window = self.cursors[run] = CursorWindow(slot, label)
        window.point_to(x, y, action, glide_ms)

    @Slot(str)
    def _on_hide(self, run):
        if window := self.cursors.get(run):
            window.stop_motion()
            window.fade.start()

    @Slot()
    def _on_hide_all(self):
        for window in self.cursors.values():
            window.stop_motion()
            window.fade.start()

    @Slot(str, str, str, int, object)
    def _on_ask(self, call_id, prompt, label, slot, answer, **options):
        def settled(yes: bool) -> None:
            self.prompts.pop(call_id, None)
            self._next_prompt()
            answer(yes)

        self.waiting.append((call_id, PromptWindow(prompt, label, slot, settled, appearance=self.appearance,
                                                  **options)))
        self._next_prompt()

    @Slot(str, str, str, object)
    def _on_ask_confirm(self, call_id, prompt, label, answer):
        self._on_ask(call_id, prompt, label, 0, answer, tap_only=True)

    @Slot(str, str, str, str, object)
    def _on_ask_join(self, join_id, name, kind, fingerprint, answer):
        """The device-link Allow prompt is the consent prompt itself: hardware taps only, armed after
        ARM_S, one at a time, out of screen captures, and covered by the guard on Remy's own windows."""
        self._on_ask(join_id, f"Allow {name} to join your home?", f"new {kind}", 0, answer,
                     fingerprint=fingerprint, yes_text="Allow", no_text="Don't allow", tap_only=True)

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
            badge = self.badges[run] = RemoteBadge(device, lambda: self._on_stop(run), self.appearance)
            badge.show_top()

    @Slot(str)
    def _on_remote_hide(self, run):
        if badge := self.badges.pop(run, None):
            badge.close()

    def update_remote(self, run, detail):
        self._remote_status.emit(run, detail)

    @Slot(str, str)
    def _on_remote_status(self, run, detail):
        if (badge := self.badges.get(run)) is not None:
            badge.set_detail(detail)

    def _publish_rects(self):
        rects = [(float(w.x()), float(w.y()), float(w.width()), float(w.height())) for w in self.prompts.values()]
        with self._rects_lock:
            self._rects = rects

    def set_voice(self, text: str, badge: str = "") -> None:
        """Qt thread: the voice state beside the connection state in the tray. badge: "mic" while the microphone
        streams into Live, "off" while "Hey Remy" is off."""
        self.voice_text = text
        self.voice_badge = badge
        self._on_state(self.last_state, self.last_detail)

    def set_voice_recovery(self, issue, action=None):
        if self.home is not None:
            self.home.set_voice_recovery(issue, action)

    def set_voice_answer(self, answer):
        if self.home is not None:
            self.home.set_voice_answer(answer)

    def set_voice_talk(self, enabled: bool, action=None):
        if self.home is not None:
            self.home._talk = action
            self.home.talk_button.setVisible(enabled)
            self.home.adjustSize()

    def repair_voice(self):
        self.show_home()
        if self.home is not None and self.home.update_banner.isVisible():
            self.home.update_action.setFocus()
        else:
            QDesktopServices.openUrl(QUrl(config.UPDATE_PAGE))

    @Slot(str, str)
    def _on_state(self, state, detail):
        previous = self.last_state
        self.last_state, self.last_detail = state, detail
        text = STATE_TEXT.get(state, state) + (f" · {detail}" if detail else "")
        if self.voice_text:
            text += f" · {self.voice_text}"
        self.tray.setIcon(tray_icon(state, self.voice_badge))
        self.tray.setToolTip("Remy: " + text)
        self.status_action.setText(text)
        self.reconnect_action.setText("Reconnect here (replaces other session)" if state == "replaced" else "Reconnect")
        self.reconnect_action.setVisible(state in ("offline", "network_unavailable", "error", "replaced"))
        if self.home is not None:
            self.home.set_state(state, detail)
            if state in ("invite_required", "revoked", "relink_required", "wrong_device") and state != previous:
                self.show_home()
        self.last_state = state
