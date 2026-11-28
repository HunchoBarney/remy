"""What the node shows on this PC: agent cursors, the consent prompt and the
tray state. The node and tools call these from the asyncio thread; the Qt
surface (ui.QtSurface) hands each call to the Qt thread. Tests use this
no-op base or a scripted subclass."""

from __future__ import annotations

from typing import Callable

Rect = tuple[float, float, float, float]


class Surface:
    def show_cursor(self, run: str, slot: int, label: str, x: float, y: float, action: str) -> None:
        pass

    def hide_cursor(self, run: str) -> None:
        pass

    def hide_all(self) -> None:
        pass

    def ask(self, call_id: str, prompt: str, label: str, slot: int, answer: Callable[[bool], None]) -> None:
        """Show the consent prompt; call answer(True/False) once, from any thread."""
        answer(False)

    def close_prompt(self, call_id: str) -> None:
        pass

    def prompt_rects(self) -> list[Rect]:
        """Where consent prompts are on screen, in logical pixels. Thread-safe."""
        return []

    def set_state(self, state: str, detail: str = "") -> None:
        pass

    def notice(self, text: str) -> None:
        """Tell the person something that needs no answer, such as why a relayed confirm was declined."""

    def show_remote(self, run: str, device: str) -> None:
        """Show "Remy is working from <device>" while that run, asked for on another device, acts here."""

    def hide_remote(self, run: str) -> None:
        pass
