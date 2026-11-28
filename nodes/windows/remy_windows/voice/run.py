"""Wiring voice into the node: one Voice on the node's asyncio loop, its
indicator on the Qt thread, and the brain's replies routed to it.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any, Callable

from .audio import AudioEngine, EchoCanceller

log = logging.getLogger("remy.voice")


def attach(node: Any, voice: Any) -> Callable[[], None]:
    """Routes the brain's messages for spoken requests (and the PC's own consent questions) to voice."""
    previous = node.on_brain

    def on_brain(message: dict[str, Any]) -> None:
        kind, request_id = message.get("type"), str(message.get("id"))
        if kind == "reply":
            voice.reply(request_id, str(message.get("text") or ""), quiet=bool(message.get("quiet")))
        elif kind == "status":
            voice.progress(request_id)
        elif kind == "ended":
            voice.ended(request_id)
        elif kind == "asking":
            voice.asked(message.get("run"))
        elif kind == "offline":
            voice.lost_brain()
        if previous:
            previous(message)

    node.on_brain = on_brain
    return lambda: setattr(node, "on_brain", previous)


def start(loop: asyncio.AbstractEventLoop, node: Any, surface: Any, install_token, test: Any = None, *,
          enabled: bool = True, save_enabled: Callable[[bool], bool] = bool):
    """Builds Voice on loop and its indicator on the calling (Qt) thread; returns the indicator.
    test: the end-to-end harness (tests/e2e_voice.py), which arms voice with its own input.
    The shipping CLI never sets it."""
    from ..token import KEYS_URL, tls_context
    from . import live, model, wake
    from .indicator import VoiceIndicator
    from .voice import View, Voice

    voice: Voice | None = None
    detach: Callable[[], None] | None = None
    requested = enabled

    def disable(*, drop: bool) -> None:
        nonlocal voice, detach
        if voice is not None:
            voice.disarm()
            if drop:
                voice.wake_worker.stop()
                voice = None
        if drop and detach is not None:
            detach()
            detach = None
        indicator.show(View())

    def toggle(on: bool) -> None:
        nonlocal voice, detach
        if not on:
            disable(drop=test is None)
            return
        if not requested:
            return
        try:
            if voice is None:
                if test is None:
                    model.verify()
                    if not requested:
                        return
                broker = live.Broker(test.keys_url if test else KEYS_URL, install_token, tls_context())
                voice = Voice(loop, broker, node.request, indicator.show, wake.load_model,
                              engine=AudioEngine(lambda *_: None, EchoCanceller()),
                              asking=lambda: bool(node.asking_calls))
                detach = attach(node, voice)
                if test is not None:
                    test.attach(voice)
                    return
            if requested:
                voice.arm()
        except Exception as error:
            log.error("voice_unavailable %s", type(error).__name__)
            disable(drop=True)
            detail = ("The wake-word model is missing or damaged." if isinstance(error, model.ModelError)
                      else "Remy couldn't start voice. Check Windows microphone settings.")
            indicator.show(View("unavailable", detail=detail))

    def listen() -> None:
        if requested and voice is not None:
            voice.listen_now()

    def request_toggle(on: bool) -> None:
        nonlocal requested
        requested = on
        loop.call_soon_threadsafe(toggle, on)

    indicator = VoiceIndicator(surface, on_listen=lambda: loop.call_soon_threadsafe(listen),
                               on_toggle=request_toggle, enabled=enabled, save_enabled=save_enabled)

    def close() -> None:
        """Before the app quits: end Live and close the audio devices."""
        if test is not None:
            test.stop()
        done = threading.Event()

        def disarm() -> None:
            had_voice = voice is not None
            disable(drop=True)
            if had_voice:
                loop.call_later(0.5, done.set)
            else:
                done.set()

        loop.call_soon_threadsafe(disarm)
        done.wait(3)

    indicator.close = close
    if enabled:
        loop.call_soon_threadsafe(toggle, True)
    return indicator
