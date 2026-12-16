"""What the node shows on this PC: agent cursors, the consent prompt and the
tray state. The node and tools call these from the asyncio thread; the Qt
surface (ui.QtSurface) hands each call to the Qt thread. Tests use this
no-op base or a scripted subclass."""

from __future__ import annotations

from typing import Callable

from .cursor import GLIDE_MS

Rect = tuple[float, float, float, float]


class Surface:
    def show_cursor(self, run: str, slot: int, label: str, x: float, y: float, action: str, glide_ms: int = GLIDE_MS) -> None:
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

    def ask_confirm(self, call_id: str, prompt: str, label: str, answer: Callable[[bool], None]) -> None:
        self.ask(call_id, prompt, label, 0, answer)

    def prompt_rects(self) -> list[Rect]:
        """Where consent prompts are on screen, in logical pixels. Thread-safe."""
        return []

    def set_state(self, state: str, detail: str = "") -> None:
        pass

    def notice(self, text: str) -> None:
        """Tell the person something that needs no answer, such as why a relayed confirm was declined."""

    def show_remote(self, run: str, device: str) -> None:
        """Show "Remy is working from <device>" while that run, asked for on another device, acts here."""

    def update_remote(self, run: str, detail: str) -> None:
        """Update the active run's badge without replacing its Stop action."""

    def hide_remote(self, run: str) -> None:
        pass

    def ask_join(self, join_id: str, name: str, kind: str, fingerprint: str, answer: Callable[[bool], None]) -> None:
        """Show "Allow <name> to join your home?" with the new device's key fingerprint, on the consent
        prompt (hardware taps only); call answer(True/False) once. close_prompt(join_id) closes it unanswered."""
        answer(False)

    def set_can_link(self, can: bool) -> None:
        """Whether to offer Link another device: only while the brain lists devices.link for this socket."""

    def show_link_code(self, code: str, seconds: float) -> None:
        """Show a link code for another device to type, for at most seconds."""

    def link_failed(self, text: str, *, action: str = "", retry_after: float | None = None) -> None:
        """Settle the link card; retry_after is a local cooldown in seconds, not a server reset time."""

    def set_fingerprint(self, fingerprint: str) -> None:
        """This install's short ID (the start of its token's SHA-256), for the owner to add the PC by."""
