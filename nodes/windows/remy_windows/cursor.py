"""The agent cursor's look, shared with nodes/mac: cua-driver's cursor artwork
(cursor-overlay/assets/build_default_theme.py, MIT, (c) 2025 Cua AI, Inc.)
and its session palette (cursor-overlay/src/theme.rs). A run's colour slot n
is palette[ORDER[n]], the same mapping as nodes/mac's AgentRun.order: blue,
lime, pink, red, amber, mint, violet, cyan."""

from __future__ import annotations

import re

CURSOR_PATH = (
    "M55 30C48 28 42 33 43 41C43 41 64 98 64 98C67 106 73 106 77 99C77 99 86 79 86 79C88 75 91 72 95 70"
    "C95 70 108 63 108 63C115 59 114 53 107 50C107 50 55 30 55 30Z"
)
CANVAS = 128
GLIDE_MS = 320
DIRECT_GLIDE_MS = 70
TIP = (44.0, 33.0)
GLOW = [(44, 0.02), (36, 0.024), (29, 0.03), (23, 0.038), (18, 0.048), (14, 0.06), (10, 0.075), (7, 0.095)]

PALETTE = [
    (178, 132, 255), (247, 132, 170), (96, 218, 174), (244, 178, 66), (76, 204, 224),
    (221, 113, 236), (232, 82, 98), (184, 220, 54), (80, 126, 236),
]
ORDER = [8, 7, 1, 6, 3, 2, 0, 4]


def slot_color(slot: int | None) -> tuple[int, int, int]:
    return PALETTE[ORDER[(slot or 0) % len(ORDER)]]


def path_segments() -> list[tuple[str, list[float]]]:
    """The path as (command, absolute coordinates): M, C and Z only."""
    segments = []
    for command, numbers in re.findall(r"([MCZ])([^MCZ]*)", CURSOR_PATH):
        values = [float(n) for n in re.findall(r"-?\d+(?:\.\d+)?", numbers)]
        if command == "C":
            for i in range(0, len(values), 6):
                segments.append(("C", values[i:i + 6]))
        else:
            segments.append((command, values))
    return segments


def short_label(label: str | None) -> str:
    words = (label or "").replace("-", " ").replace("_", " ").split()
    name = ""
    for word in words:
        longer = f"{name} {word}".strip()
        if len(longer) > 24:
            break
        name = longer
    return name or (words[0][:24] if words else "Remy")
