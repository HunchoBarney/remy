"""Remy's look on Windows, from the brand book (remy-brand-book, Brand/ on the Mac repo): the Spectrum and
ink/paper tokens, light and dark following the Windows app theme, the mark drawn from its own SVG, Open
Runde for headings (SIL OFL, assets/OFL.txt) and the system's Segoe UI Variable for everything else.

Every file in assets/ is pinned in assets/SHA256SUMS; a file that doesn't match is never loaded."""

from __future__ import annotations

import hashlib
import math
import re
import winreg
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from PySide6.QtCore import QObject, QPointF, QRectF, Qt, Signal
from PySide6.QtGui import (QColor, QFont, QFontDatabase, QGuiApplication, QIcon, QImage, QLinearGradient, QPainter,
                           QPainterPath, QPainterPathStroker, QPixmap, QRadialGradient)

ASSETS = Path(__file__).resolve().parent / "assets"

INK, PAPER = "#1B1E26", "#F5F5F7"
CORAL, LIME, BLUE, PINK = "#E85262", "#B8DC36", "#507EEC", "#F784AA"
TAG_BLUE = "#3F6BDB"
MIC_LIVE = "#FF3B30"


class Appearance(QObject):
    changed = Signal()

    def __init__(self, dither: bool = True):
        super().__init__()
        self.dither = dither

    def set_dither(self, enabled: bool) -> None:
        if enabled != self.dither:
            self.dither = enabled
            self.changed.emit()


@dataclass(frozen=True)
class Palette:
    dark: bool
    bg: str
    raised: str
    sunken: str
    fg: str
    fg2: str
    fg3: str
    line: str
    line2: str
    btn: str
    btn_fg: str
    attention: str
    danger: str
    shadow: int


LIGHT = Palette(False, bg="#FFFFFF", raised="#FFFFFF", sunken="#F4F4F6", fg=INK, fg2="#5F5F66", fg3="#86868E",
                line="rgba(27,30,38,0.09)", line2="rgba(27,30,38,0.16)", btn=INK, btn_fg="#FFFFFF",
                attention="#F4B242", danger="#D93A4A", shadow=34)
DARK = Palette(True, bg="#1D1E22", raised="#25262B", sunken="#2A2B30", fg=PAPER, fg2="#A1A1A8", fg3="#6F6F77",
               line="rgba(245,245,247,0.10)", line2="rgba(245,245,247,0.18)", btn=PAPER, btn_fg="#000000",
               attention="#F4B242", danger="#FF6B78", shadow=110)


def qcolor(value: str) -> QColor:
    """A token as a QColor, including the rgba(r,g,b,a) lines."""
    match = re.fullmatch(r"rgba\((\d+),(\d+),(\d+),([\d.]+)\)", value)
    if not match:
        return QColor(value)
    color = QColor(int(match[1]), int(match[2]), int(match[3]))
    color.setAlphaF(float(match[4]))
    return color


def dark() -> bool:
    """Remy's windows follow the Windows app theme (Settings > Personalisation > Colours)."""
    app = QGuiApplication.instance()
    return app is not None and app.styleHints().colorScheme() == Qt.ColorScheme.Dark


def current() -> Palette:
    return DARK if dark() else LIGHT


def taskbar_dark() -> bool:
    """The taskbar and tray follow the Windows mode, which can differ from the app mode."""
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize") as key:
            return winreg.QueryValueEx(key, "SystemUsesLightTheme")[0] == 0
    except OSError:
        return True


def _pinned() -> dict[str, str]:
    sums = {}
    for line in (ASSETS / "SHA256SUMS").read_text(encoding="ascii").splitlines():
        digest, name = line.split(maxsplit=1)
        sums[name.strip()] = digest
    return sums


def asset(name: str) -> bytes:
    """An asset's bytes, only if they match their pin."""
    data = (ASSETS / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != _pinned().get(name):
        raise ValueError(f"{name} doesn't match its SHA-256 pin")
    return data


@lru_cache(maxsize=1)
def heading_family() -> str:
    try:
        font_id = QFontDatabase.addApplicationFontFromData(asset("OpenRunde-Semibold.otf"))
    except (OSError, ValueError):
        font_id = -1
    families = QFontDatabase.applicationFontFamilies(font_id) if font_id >= 0 else []
    return families[0] if families else "Segoe UI Variable Display"


def ui_font(points: float, weight: QFont.Weight = QFont.Weight.Normal) -> QFont:
    font = QFont()
    font.setFamilies(["Segoe UI Variable Text", "Segoe UI Variable", "Segoe UI"])
    font.setPointSizeF(points)
    font.setWeight(weight)
    return font


def heading_font(points: float) -> QFont:
    font = QFont()
    font.setFamilies([heading_family(), "Segoe UI Variable Display", "Segoe UI"])
    font.setPointSizeF(points)
    font.setWeight(QFont.Weight.DemiBold)
    font.setLetterSpacing(QFont.SpacingType.PercentageSpacing, 98)
    return font


def mono_font(points: float) -> QFont:
    font = QFont()
    font.setFamilies(["Cascadia Mono", "Consolas"])
    font.setStyleHint(QFont.StyleHint.Monospace)
    font.setPointSizeF(points)
    font.setWeight(QFont.Weight.DemiBold)
    return font


def install(app) -> None:
    app.setFont(ui_font(9.5))
    app.setWindowIcon(app_icon())
    heading_family()


def _luminance(color: QColor) -> float:
    def channel(v: float) -> float:
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    return 0.2126 * channel(color.redF()) + 0.7152 * channel(color.greenF()) + 0.0722 * channel(color.blueF())


def contrast(a: QColor, b: QColor) -> float:
    x, y = _luminance(a), _luminance(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def tag_colors(rgb: tuple[int, int, int]) -> tuple[QColor, QColor]:
    """A cursor or task tag: the agent's colour with whichever of white or ink reads better on it, as the brand
    book sets it. Blue tags take the darker #3F6BDB, since neither reads 4.5:1 on #507EEC."""
    fill = QColor(*rgb)
    if fill == QColor(BLUE):
        fill = QColor(TAG_BLUE)
    white, ink = QColor("#FFFFFF"), QColor(INK)
    return fill, (white if contrast(fill, white) >= contrast(fill, ink) else ink)


# The mark, drawn from assets/remy.svg. Qt's SVG renderer ignores <clipPath> and <mask>, so the geometry is
# read from the file and painted with the same clip and mask: four Spectrum triangles clipped to the D-pad,
# with the diagonals and the ring around the face cut out, then the face and the eyes.

_NUM = r"-?\d+(?:\.\d+)?"


def _svg_path(d: str) -> QPainterPath:
    path = QPainterPath()
    tokens = re.findall(r"[MLHVAZ]|" + _NUM, d)
    i, command, point = 0, "", QPointF()

    def take(n: int) -> list[float]:
        nonlocal i
        values = [float(v) for v in tokens[i:i + n]]
        i += n
        return values

    while i < len(tokens):
        if tokens[i] in "MLHVAZ":
            command = tokens[i]
            i += 1
        if command == "M":
            point = QPointF(*take(2))
            path.moveTo(point)
            command = "L"
        elif command == "L":
            point = QPointF(*take(2))
            path.lineTo(point)
        elif command == "H":
            point = QPointF(take(1)[0], point.y())
            path.lineTo(point)
        elif command == "V":
            point = QPointF(point.x(), take(1)[0])
            path.lineTo(point)
        elif command == "A":
            rx, _ry, _rotation, large, sweep, x, y = take(7)
            _arc(path, point, QPointF(x, y), rx, bool(large), bool(sweep))
            point = QPointF(x, y)
        elif command == "Z":
            path.closeSubpath()
            command = ""
        else:
            raise ValueError(f"unsupported path data near {tokens[i:i + 3]}")
    return path


def _arc(path: QPainterPath, start: QPointF, end: QPointF, r: float, large: bool, sweep: bool) -> None:
    """SVG's endpoint arc (circular, unrotated) as Qt's centre arc."""
    x1, y1 = (start.x() - end.x()) / 2, (start.y() - end.y()) / 2
    r = max(r, math.hypot(x1, y1))
    root = math.sqrt(max(0.0, (r * r - x1 * x1 - y1 * y1) / (x1 * x1 + y1 * y1)))
    if large == sweep:
        root = -root
    cx, cy = root * y1, -root * x1
    centre = QPointF(cx + (start.x() + end.x()) / 2, cy + (start.y() + end.y()) / 2)
    begin = math.degrees(math.atan2((y1 - cy) / r, (x1 - cx) / r))
    delta = math.degrees(math.atan2((-y1 - cy) / r, (-x1 - cx) / r)) - begin
    if sweep and delta < 0:
        delta += 360
    elif not sweep and delta > 0:
        delta -= 360
    path.arcTo(QRectF(centre.x() - r, centre.y() - r, 2 * r, 2 * r), -begin, -delta)


@dataclass(frozen=True)
class _Mark:
    clip: QPainterPath
    cuts: QPainterPath
    arms: list[tuple[QPainterPath, QColor]]
    face: QPainterPath
    eyes: list[QPainterPath]
    face_color: tuple[QColor, QColor]
    eye_color: tuple[QColor, QColor]


@lru_cache(maxsize=1)
def _mark() -> _Mark:
    svg = asset("remy.svg").decode("utf-8")
    mask = re.search(r"<mask[^>]*>(.*?)</mask>", svg, re.S).group(1)
    lines, width = re.search(r'<path d="([^"]+)" stroke="#000" stroke-width="(' + _NUM + ')"', mask).groups()
    stroker = QPainterPathStroker()
    stroker.setWidth(float(width))
    cuts = stroker.createStroke(_svg_path(lines))
    for cx, cy, r in re.findall(r'<circle cx="(' + _NUM + ')" cy="(' + _NUM + ')" r="(' + _NUM + ')" fill="#000"',
                                mask):
        cuts.addEllipse(QPointF(float(cx), float(cy)), float(r), float(r))
    clip = _svg_path(re.search(r'<clipPath[^>]*><path d="([^"]+)"', svg).group(1))
    group = re.search(r'<g clip-path[^>]*>(.*?)</g>', svg, re.S).group(1)
    arms = [(_svg_path(d), QColor(fill)) for d, fill in re.findall(r'<path d="([^"]+)" fill="(#[0-9A-Fa-f]{6})"', group)]
    cx, cy, r = re.search(r'<circle class="fc" cx="(' + _NUM + ')" cy="(' + _NUM + ')" r="(' + _NUM + ')"', svg).groups()
    face = QPainterPath()
    face.addEllipse(QPointF(float(cx), float(cy)), float(r), float(r))
    eyes = [_svg_path(d) for d in re.findall(r'<path d="([^"]+)" class="ey"', svg)]
    style = re.search(r"<style>(.*?)</style>", svg, re.S).group(1)
    light_rules, dark_rules = style.split("@media", 1)

    def fill(rules: str, cls: str) -> QColor:
        return QColor(re.search(r"\." + cls + r"\{fill:(#[0-9A-Fa-f]{6})\}", rules).group(1))

    if len(arms) != 4 or len(eyes) != 2:
        raise ValueError("remy.svg isn't the mark this code draws")
    return _Mark(clip, cuts, arms, face, eyes, (fill(light_rules, "fc"), fill(dark_rules, "fc")),
                 (fill(light_rules, "ey"), fill(dark_rules, "ey")))


SNAP_EYES_AT = 24


def mark_image(pixels: int, dark_face: bool, grey: bool = False) -> QImage:
    """The mark drawn at pixels x pixels from its geometry, antialiased: white face and ink eyes on light, black
    face and paper eyes on dark. At 24 px and below the eyes snap to whole pixels, as Brand/Mark/MenuBar does,
    so they stay two crisp dots. grey: the arms in grey, for a Remy that is offline or signed out."""
    mark = _mark()
    image = QImage(pixels, pixels, QImage.Format.Format_ARGB32_Premultiplied)
    image.fill(Qt.GlobalColor.transparent)
    painter = QPainter(image)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    painter.scale(pixels / 100, pixels / 100)
    painter.setPen(Qt.PenStyle.NoPen)
    for shape, color in mark.arms:
        if grey:
            level = int(_luminance(color) ** (1 / 2.2) * 255 * 0.82 + (40 if dark_face else 30))
            color = QColor(level, level, min(255, level + 6))
        painter.fillPath(shape, color)
    outside = QPainterPath()
    outside.addRect(QRectF(-1, -1, 102, 102))
    outside.addPath(mark.clip)
    outside.setFillRule(Qt.FillRule.OddEvenFill)
    painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_DestinationOut)
    painter.fillPath(outside, QColor("black"))
    painter.fillPath(mark.cuts, QColor("black"))
    painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_SourceOver)
    painter.fillPath(mark.face, mark.face_color[dark_face])
    if pixels > SNAP_EYES_AT:
        for eye in mark.eyes:
            painter.fillPath(eye, mark.eye_color[dark_face])
    else:
        painter.resetTransform()
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, False)
        for eye in mark.eyes:
            box = eye.boundingRect()
            scale = pixels / 100
            left, right = round(box.left() * scale), round(box.right() * scale)
            top, bottom = round(box.top() * scale), round(box.bottom() * scale)
            painter.fillRect(left, top, max(1, right - left), max(2, bottom - top), mark.eye_color[dark_face])
    painter.end()
    return image


def mark_pixmap(size: float, dark_face: bool | None = None, ratio: float = 2.0) -> QPixmap:
    pixmap = QPixmap.fromImage(mark_image(max(1, round(size * ratio)), dark() if dark_face is None else dark_face))
    pixmap.setDevicePixelRatio(ratio)
    return pixmap


ICON_SIZES = (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)


def app_icon(dark_face: bool | None = None) -> QIcon:
    face = taskbar_dark() if dark_face is None else dark_face
    icon = QIcon()
    for size in ICON_SIZES:
        icon.addPixmap(QPixmap.fromImage(mark_image(size, face)))
    return icon


def paint_wash(painter: QPainter, rect: QRectF, dark_mode: bool) -> None:
    """The brand's soft Spectrum blooms (the website's --wash), kept to the top corners and faded out well before
    the content they sit behind."""
    for colour, x, y, reach, light, dark in (
            (CORAL, 0.02, -0.02, 0.80, 0.22, 0.06), (PINK, 0.34, -0.12, 0.42, 0.22, 0.06),
            (BLUE, 1.00, 0.02, 0.78, 0.22, 0.10), (LIME, 0.74, -0.14, 0.38, 0.22, 0.09)):
        alpha = dark if dark_mode else light
        centre = QPointF(rect.left() + rect.width() * x, rect.top() + rect.width() * y)
        gradient = QRadialGradient(centre, rect.width() * reach)
        for stop, share in ((0.0, 1.0), (0.3, 0.7), (0.55, 0.35), (0.75, 0.12), (0.9, 0.03), (1.0, 0.0)):
            shade = QColor(colour)
            shade.setAlphaF(alpha * share)
            gradient.setColorAt(stop, shade)
        painter.fillRect(rect, gradient)


@lru_cache(maxsize=2)
def _dither_image(dark_mode: bool) -> QImage:
    name = "dark" if dark_mode else "light"
    try:
        return QImage.fromData(asset(f"dither-still.{name}.png"), "PNG").convertToFormat(
            QImage.Format.Format_ARGB32_Premultiplied)
    except (OSError, ValueError):
        return QImage()


@lru_cache(maxsize=6)
def _dither_band(dark_mode: bool, band: str) -> QImage:
    source = _dither_image(dark_mode)
    if source.isNull():
        return source
    full, end = {"header": (48, 166), "dialog": (8, 44), "card": (2, 12)}[band]
    image = source.copy(0, 0, source.width(), end)
    tint = QColor(0, 0, 0)
    tint.setAlphaF(0.26 if dark_mode else 0.36)
    mask = QLinearGradient(0, 0, 0, end)
    mask.setColorAt(0, tint)
    mask.setColorAt(full / end, tint)
    mask.setColorAt(1, Qt.GlobalColor.transparent)
    painter = QPainter(image)
    painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_DestinationIn)
    painter.fillRect(image.rect(), mask)
    painter.end()
    return image


def paint_dither(painter: QPainter, rect: QRectF, dark_mode: bool, *, band: str = "header") -> None:
    image = _dither_band(dark_mode, band)
    width, height = min(rect.width(), image.width()), min(rect.height(), image.height())
    if width <= 0 or height <= 0:
        return
    dest = QRectF(rect.x() + (rect.width() - width) / 2, rect.y(), width, height)
    source = QRectF((image.width() - width) / 2, 0, width, height)
    painter.drawImage(dest, image, source)


def paint_shadow(painter: QPainter, rect: QRectF, radius: float, palette: Palette, spread: int = 10) -> None:
    """A soft drop shadow under a card drawn on a translucent window (Qt has no box-shadow)."""
    painter.setPen(Qt.PenStyle.NoPen)
    for step in range(spread, 0, -1):
        shade = QColor(0, 0, 0, max(1, palette.shadow * (spread - step + 1) // (spread * spread * 2)))
        painter.setBrush(shade)
        grown = rect.adjusted(-step, -step + 3, step, step + 3)
        painter.drawRoundedRect(grown, radius + step, radius + step)
