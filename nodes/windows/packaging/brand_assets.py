"""The brand images the installer carries, drawn from the pinned mark (remy_windows/assets/remy.svg,
through remy_windows.theme) and the Instrument Sans wordmark outlines (packaging/wordmark.svg, from the brand
book). Called by packaging/build.ps1:

  python -I packaging/brand_assets.py images <out dir>    remy.ico and the wizard images, light and dark"""

from __future__ import annotations

import os
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

ICO_SIZES = (16, 20, 24, 32, 40, 48, 64, 256)
WIZARD = {"100": (164, 314), "150": (246, 471), "200": (328, 628)}
SMALL = {"100": 55, "150": 83, "200": 110}


def _png(image) -> bytes:
    from PySide6.QtCore import QBuffer, QIODevice

    buffer = QBuffer()
    buffer.open(QIODevice.OpenModeFlag.WriteOnly)
    image.save(buffer, "PNG")
    return bytes(buffer.data())


def _dib(image) -> bytes:
    """A 32-bit icon image the way every Windows icon reader takes it: BITMAPINFOHEADER, BGRA rows bottom-up,
    then the 1-bit AND mask."""
    from PySide6.QtGui import QImage

    image = image.convertToFormat(QImage.Format.Format_ARGB32)
    width, height = image.width(), image.height()
    header = struct.pack("<IiiHHIIiiII", 40, width, height * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    stride = image.bytesPerLine()
    bits = bytes(image.constBits())
    rows = b"".join(bits[y * stride:y * stride + width * 4] for y in reversed(range(height)))
    mask_stride = ((width + 31) // 32) * 4
    return header + rows + bytes(mask_stride * height)


def ico(images) -> bytes:
    """An .ico holding every size: PNG for 256 px, DIB for the rest."""
    blobs = [_png(image) if image.width() >= 256 else _dib(image) for image in images]
    offset = 6 + 16 * len(blobs)
    directory, data = b"", b""
    for image, blob in zip(images, blobs):
        size = image.width() % 256
        directory += struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(blob), offset + len(data))
        data += blob
    return struct.pack("<HHH", 0, 1, len(blobs)) + directory + data


def _wordmark(height: int, dark: bool):
    from PySide6.QtCore import QByteArray, QRectF, Qt
    from PySide6.QtGui import QImage, QPainter
    from PySide6.QtSvg import QSvgRenderer

    from remy_windows import theme

    svg = (HERE / "wordmark.svg").read_text(encoding="utf-8")
    if dark:
        svg = svg.replace(theme.INK, theme.PAPER)
    renderer = QSvgRenderer(QByteArray(svg.encode("utf-8")))
    width = round(height * renderer.viewBoxF().width() / renderer.viewBoxF().height())
    image = QImage(width, height, QImage.Format.Format_ARGB32_Premultiplied)
    image.fill(Qt.GlobalColor.transparent)
    painter = QPainter(image)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    renderer.render(painter, QRectF(0, 0, width, height))
    painter.end()
    return image


def wizard_image(width: int, height: int, dark: bool):
    """The tall image on the welcome and finish pages: the calm canvas with the Spectrum blooms and the lockup."""
    from PySide6.QtCore import QRectF
    from PySide6.QtGui import QColor, QImage, QPainter

    from remy_windows import theme

    palette = theme.DARK if dark else theme.LIGHT
    image = QImage(width, height, QImage.Format.Format_ARGB32_Premultiplied)
    image.fill(QColor(palette.bg))
    painter = QPainter(image)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    theme.paint_wash(painter, QRectF(0, 0, width, height), dark)
    mark = round(width * 0.46)
    painter.drawImage(round((width - mark) / 2), round(height * 0.30), theme.mark_image(mark, dark))
    word = _wordmark(round(width * 0.17), dark)
    painter.drawImage(round((width - word.width()) / 2), round(height * 0.30 + mark * 1.18), word)
    painter.end()
    return image


def images(out: Path) -> None:
    from remy_windows import theme

    out.mkdir(parents=True, exist_ok=True)
    (out / "remy.ico").write_bytes(ico([theme.mark_image(size, False) for size in ICO_SIZES]))
    for scale, (width, height) in WIZARD.items():
        for dark in (False, True):
            suffix = "-dark" if dark else ""
            wizard_image(width, height, dark).save(str(out / f"wizard-{scale}{suffix}.png"))
            small = SMALL[scale]
            theme.mark_image(small, dark).save(str(out / f"wizard-small-{scale}{suffix}.png"))


def main(args: list[str]) -> int:
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtGui import QGuiApplication

    app = QGuiApplication.instance() or QGuiApplication([])  # noqa: F841 (Qt needs it to paint)
    if args[:1] == ["images"] and len(args) == 2:
        images(Path(args[1]))
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
