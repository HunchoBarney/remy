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
from PySide6.QtCore import QUrl
from PySide6.QtGui import (QAction, QColor, QDesktopServices, QFont, QFontMetrics, QIcon, QPainter, QPainterPath,
                           QPen, QPixmap)
from PySide6.QtWidgets import (QApplication, QCheckBox, QComboBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QMenu,
                               QPushButton, QSystemTrayIcon, QVBoxLayout, QWidget)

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

    def __init__(self, prompt: str, label: str, slot: int, answer: Callable[[bool], None], fingerprint: str = "",
                 yes_text: str = "Yes", no_text: str = "Not now", tap_only: bool = False):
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
        hint = QLabel(f"Click {yes_text} only if the new device shows this same code." if fingerprint
                      else f"Click {yes_text} or {no_text}.")
        hint.setFont(QFont("Segoe UI", 9))
        row = QHBoxLayout()
        row.addStretch(1)
        self.no = Choice(no_text, "no", lambda: self.settle(False))
        self.yes = Choice(yes_text, "yes", lambda: self.settle(True))
        row.addWidget(self.no)
        row.addWidget(self.yes)
        widgets = [header, text]
        if fingerprint:
            self.fingerprint = QLabel(fingerprint, objectName="fingerprint")
            self.fingerprint.setFont(QFont("Consolas", 22, QFont.Weight.DemiBold))
            self.fingerprint.setTextFormat(Qt.TextFormat.PlainText)
            self.fingerprint.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)
            self.fingerprint.setAlignment(Qt.AlignmentFlag.AlignCenter)
            widgets.append(self.fingerprint)
        for widget in (*widgets, hint):
            layout.addWidget(widget)
        layout.addLayout(row)
        self.setFixedWidth(520)
        self.adjustSize()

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
STATE_HELP = {
    "connected": "Remy can use this PC now. Ask on your Mac: “Hey Remy, on my PC…”.",
    "invite_required": "Sign in with the code from your Remy invite, or a link code from Remy on your other "
                       "device (Link another device).",
    "revoked": "To use Remy here again, click Start over, then sign in with a new code.",
    "relink_required": "Click Start over, then sign in with a new code.",
    "offline": "Remy will keep trying. Check this PC's internet connection.",
    "error": "Remy will keep trying.",
    "connecting": "",
}


def format_fingerprint(fingerprint: str) -> str:
    return "-".join(fingerprint[i:i + 4] for i in range(0, len(fingerprint), 4)).upper()


class HomeWindow(QWidget):
    """Remy's small window: whether this PC is connected, the sign-in code
    field when the brain says invite_required, this install's short ID, the
    update notice, and open-at-sign-in. Closing it only hides it."""

    redeem_requested = Signal(str)
    link_requested = Signal()
    sign_out_requested = Signal()
    autostart_toggled = Signal(bool)
    brain_chosen = Signal(str)

    def __init__(self, version: str, autostart: bool | None, brains: dict[str, str] | None,
                 download_url: str):
        super().__init__(None, Qt.WindowType.Window)
        self.setWindowTitle("Remy")
        self.setWindowIcon(_tray_icon(STATE_COLORS["connected"]))
        self.setFixedWidth(460)
        self.download_url = download_url
        self.setStyleSheet(
            "QWidget { background: #1c1c1f; color: #f2f2f2; font: 10pt 'Segoe UI'; }"
            "QLineEdit { background: #2a2a2f; border: 1px solid #44444c; border-radius: 8px; padding: 8px;"
            " font: 13pt 'Segoe UI'; letter-spacing: 2px; }"
            "QPushButton { background: #507eec; border: none; border-radius: 8px; padding: 8px 16px;"
            " font: 600 10pt 'Segoe UI'; color: white; }"
            "QPushButton:disabled { background: #3a3a40; color: #9a9aa2; }"
            "#quiet { background: #3a3a40; } #muted { color: #9a9aa2; } #warn { color: #f4b242; }"
            "#securityCode { color: #f2f2f2; font: 600 16pt 'Consolas'; }"
            "#card { background: #26262b; border-radius: 12px; }"
            "QComboBox { background: #2a2a2f; border: 1px solid #44444c; border-radius: 6px; padding: 4px 8px; }")
        layout = QVBoxLayout(self)
        layout.setContentsMargins(24, 22, 24, 20)
        layout.setSpacing(12)
        title = QLabel("Remy")
        title.setFont(QFont("Segoe UI Semibold", 20))
        subtitle = QLabel(f"for Windows · {version}", objectName="muted")
        layout.addWidget(title)
        layout.addWidget(subtitle)

        card = QFrame(objectName="card")
        card_layout = QVBoxLayout(card)
        card_layout.setContentsMargins(16, 14, 16, 14)
        row = QHBoxLayout()
        self.dot = QLabel("●")
        self.status = QLabel(STATE_TEXT["connecting"])
        self.status.setFont(QFont("Segoe UI Semibold", 12))
        row.addWidget(self.dot)
        row.addWidget(self.status, 1)
        card_layout.addLayout(row)
        self.help = QLabel("", wordWrap=True, objectName="muted")
        card_layout.addWidget(self.help)
        layout.addWidget(card)

        self.signin = QWidget()
        signin_layout = QVBoxLayout(self.signin)
        signin_layout.setContentsMargins(0, 0, 0, 0)
        signin_layout.addWidget(QLabel("Sign-in code"))
        code_row = QHBoxLayout()
        self.code = QLineEdit(placeholderText="XXXX-XXXX-XXXX", maxLength=40)
        self.code.returnPressed.connect(self._redeem)
        self.signin_button = QPushButton("Sign in")
        self.signin_button.clicked.connect(self._redeem)
        code_row.addWidget(self.code, 1)
        code_row.addWidget(self.signin_button)
        signin_layout.addLayout(code_row)
        self.signin_message = QLabel("", wordWrap=True, objectName="warn")
        self.signin_message.setTextFormat(Qt.TextFormat.PlainText)
        self.signin_message.hide()
        signin_layout.addWidget(self.signin_message)
        self.waiting_code = QLabel("", objectName="securityCode")
        self.waiting_code.setTextFormat(Qt.TextFormat.PlainText)
        self.waiting_code.hide()
        signin_layout.addWidget(self.waiting_code)
        self.signin.hide()
        layout.addWidget(self.signin)

        self.link = QWidget()
        link_layout = QVBoxLayout(self.link)
        link_layout.setContentsMargins(0, 0, 0, 0)
        self.link_button = QPushButton("Link another device", objectName="quiet")
        self.link_button.clicked.connect(self._link)
        self.link_code = QLabel("", objectName="code")
        self.link_code.setFont(QFont("Consolas", 22, QFont.Weight.DemiBold))
        self.link_code.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        self.link_text = QLabel("", wordWrap=True, objectName="muted")
        for widget in (self.link_button, self.link_code, self.link_text):
            link_layout.addWidget(widget)
        self.link_code.hide()
        self.link_text.hide()
        self.link.hide()
        layout.addWidget(self.link)
        self._link_until = 0.0
        self._wait_until = 0.0
        self._ticker = QTimer(self, interval=1000)
        self._ticker.timeout.connect(self._tick)

        id_row = QHBoxLayout()
        id_row.addWidget(QLabel("This PC's ID", objectName="muted"))
        self.fingerprint = QLabel("…")
        self.fingerprint.setFont(QFont("Consolas", 12))
        self.fingerprint.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        id_row.addWidget(self.fingerprint, 1)
        copy = QPushButton("Copy", objectName="quiet")
        copy.clicked.connect(lambda: QApplication.clipboard().setText(self.fingerprint.text()))
        id_row.addWidget(copy)
        layout.addLayout(id_row)

        self.update_banner = QWidget()
        update_row = QHBoxLayout(self.update_banner)
        update_row.setContentsMargins(0, 0, 0, 0)
        self.update_text = QLabel("", wordWrap=True)
        self.update_text.setTextFormat(Qt.TextFormat.PlainText)
        download = QPushButton("Download")
        download.clicked.connect(lambda: QDesktopServices.openUrl(QUrl(self.download_url)))
        update_row.addWidget(self.update_text, 1)
        update_row.addWidget(download)
        self.update_banner.hide()
        layout.addWidget(self.update_banner)

        if autostart is not None:
            self.autostart = QCheckBox("Open Remy when I sign in to Windows", checked=autostart)
            self.autostart.toggled.connect(self.autostart_toggled.emit)
            layout.addWidget(self.autostart)
            microphone = QPushButton("Windows microphone settings", objectName="quiet")
            microphone.clicked.connect(lambda: QDesktopServices.openUrl(QUrl("ms-settings:privacy-microphone")))
            layout.addWidget(microphone)

        if brains:
            layout.addWidget(QLabel("Developer build: brain", objectName="warn"))
            self.brains = QComboBox()
            for name, url in brains.items():
                self.brains.addItem(f"{name}  ({url})", url)
            self.brains.currentIndexChanged.connect(lambda i: self.brain_chosen.emit(self.brains.itemData(i)))
            layout.addWidget(self.brains)

        footer = QHBoxLayout()
        footer.addWidget(QLabel("Remy stays in the tray when closed.", objectName="muted", wordWrap=True), 1)
        self.sign_out = QPushButton("Sign out / start over", objectName="quiet")
        self.sign_out.clicked.connect(self.sign_out_requested.emit)
        footer.addWidget(self.sign_out)
        layout.addLayout(footer)
        self.set_state("connecting", "")

    def _redeem(self) -> None:
        if not self.signin_button.isEnabled():
            return
        self.signin_button.setEnabled(False)
        self.code.setEnabled(False)
        self.sign_out.setEnabled(False)
        if hasattr(self, "brains"):
            self.brains.setEnabled(False)
        self.signin_message.setText("Signing in…")
        self.signin_message.show()
        self.redeem_requested.emit(self.code.text())

    def _link(self) -> None:
        self.link_button.setEnabled(False)
        self.link_text.setText("Making a code…")
        self.link_text.show()
        self.link_requested.emit()

    def set_can_link(self, can: bool) -> None:
        self.link.setVisible(can)
        if not can:
            self._link_until = 0.0
            self.link_code.hide()
            self.link_text.hide()
            self.link_button.setEnabled(True)
        self.adjustSize()

    def show_link_code(self, code: str, seconds: float) -> None:
        self.link_button.setEnabled(True)
        self.link_code.setText(f"{code[:3]} {code[3:]}")
        self.link_code.show()
        self._link_until = time.monotonic() + seconds
        self._tick()
        self._ticker.start()

    def link_failed(self, text: str) -> None:
        self.link_button.setEnabled(True)
        self.link_code.hide()
        self._link_until = 0.0
        self.link_text.setText(text)
        self.link_text.show()
        self.adjustSize()

    def set_waiting(self, fingerprint: str, seconds: float) -> None:
        """The joining side: approve on the other device, with this PC's key fingerprint to compare."""
        self.waiting_code.setText(fingerprint)
        self._wait_until = time.monotonic() + seconds
        self._tick()
        self._ticker.start()

    def _tick(self) -> None:
        now = time.monotonic()
        if self._link_until:
            left = int(self._link_until - now)
            if left <= 0:
                self._link_until = 0.0
                self.link_code.hide()
                self.link_text.setText("That code ran out. Make a new one if you still need it.")
            else:
                self.link_text.setText(f"Type this code in Remy on the new device. It works once, for "
                                       f"{left // 60}:{left % 60:02d} more. Then check that both devices show "
                                       f"the same security code before you click Allow here.")
            self.link_text.show()
        if self._wait_until:
            left = int(self._wait_until - now)
            if left <= 0:
                self._wait_until = 0.0
                self.signin_message.setText("The link code expired.")
                self.waiting_code.hide()
            else:
                self.signin_message.setText(f"Approve on your other device ({left // 60}:{left % 60:02d} left). "
                                            "Check that both screens show this code:")
                self.signin_message.show()
                self.waiting_code.show()
        if not self._link_until and not self._wait_until:
            self._ticker.stop()
        self.adjustSize()

    def set_redeem_result(self, ok: bool, message: str) -> None:
        self._wait_until = 0.0
        self.waiting_code.hide()
        self.signin_button.setEnabled(True)
        self.code.setEnabled(True)
        self.sign_out.setEnabled(True)
        if hasattr(self, "brains"):
            self.brains.setEnabled(True)
        self.signin_message.setText(message)
        self.signin_message.show()
        if ok:
            self.code.clear()

    def set_state(self, state: str, detail: str) -> None:
        self.dot.setStyleSheet(f"color: {STATE_COLORS.get(state, '#9a9aa2')}; font-size: 16pt;")
        self.status.setText(STATE_TEXT.get(state, state))
        self.help.setText(detail or STATE_HELP.get(state, ""))
        self.help.setVisible(bool(self.help.text()))
        self.signin.setVisible(state in ("invite_required", "revoked", "relink_required"))
        self.adjustSize()

    def set_fingerprint(self, fingerprint: str) -> None:
        self.fingerprint.setText(format_fingerprint(fingerprint))

    def set_update(self, version: str, notes: str, url: str) -> None:
        self.download_url = url
        self.update_text.setText(f"Remy {version} is available." + (f" {notes}" if notes else ""))
        self.update_banner.show()
        self.adjustSize()

    def closeEvent(self, event) -> None:
        event.ignore()
        self.hide()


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
    _link_failed = Signal(str)
    _waiting = Signal(str, float)
    _update = Signal(str, str, str)
    _redeemed = Signal(bool, str)

    def __init__(self, on_stop: Callable[..., None], on_quit: Callable[[], None],
                 on_reconnect: Callable[[], None] = lambda: None, home: HomeWindow | None = None):
        """on_stop(run=None): stop that run, or every run on this PC."""
        super().__init__()
        self.home = home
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
        if home is not None:
            show = QAction("Show Remy", menu)
            show.triggered.connect(self.show_home)
            menu.addAction(show)
            self.tray.activated.connect(
                lambda reason: reason == QSystemTrayIcon.ActivationReason.Trigger and self.show_home())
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

    def link_failed(self, text):
        self._link_failed.emit(text)

    def show_join_wait(self, fingerprint: str, seconds: float) -> None:
        self._waiting.emit(fingerprint, float(seconds))

    def set_update(self, version: str, notes: str, url: str) -> None:
        self._update.emit(version, notes, url)

    def redeemed(self, ok: bool, message: str) -> None:
        self._redeemed.emit(ok, message)

    @Slot()
    def show_home(self):
        if self.home is not None:
            self.home.show()
            self.home.raise_()
            self.home.activateWindow()

    @Slot(str, str, str)
    def _on_update(self, version, notes, url):
        if self.home is not None:
            self.home.set_update(version, notes, url)
        self.tray.showMessage("Remy", f"Remy {version} is available. Open Remy to download it.")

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
    def _on_ask(self, call_id, prompt, label, slot, answer, **options):
        def settled(yes: bool) -> None:
            self.prompts.pop(call_id, None)
            self._next_prompt()
            answer(yes)

        self.waiting.append((call_id, PromptWindow(prompt, label, slot, settled, **options)))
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
        previous = self.last_state
        self.last_state, self.last_detail = state, detail
        text = STATE_TEXT.get(state, state) + (f" · {detail}" if detail else "")
        if self.voice_text:
            text += f" · {self.voice_text}"
        self.tray.setIcon(_tray_icon(STATE_COLORS.get(state, "#9a9aa2")))
        self.tray.setToolTip("Remy: " + text)
        self.status_action.setText(text)
        self.reconnect_action.setVisible(state == "replaced")
        if self.home is not None:
            self.home.set_state(state, detail)
            if state in ("invite_required", "revoked", "relink_required") and state != previous:
                self.show_home()
        self.last_state = state
