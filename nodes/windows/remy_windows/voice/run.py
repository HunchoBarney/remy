"""Wiring voice into the node: one Voice on the node's asyncio loop, its
indicator on the Qt thread, and the brain's replies routed to it.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any

from .audio import AudioEngine, EchoCanceller

log = logging.getLogger("remy.voice")


def attach(node: Any, voice: Any) -> None:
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


def start(loop: asyncio.AbstractEventLoop, node: Any, surface: Any, install_token, test: Any = None):
    """Builds Voice on loop and its indicator on the calling (Qt) thread; returns the indicator.
    test: the end-to-end harness (tests/e2e_voice.py), which arms voice with its own input.
    The shipping CLI never sets it."""
    from ..token import KEYS_URL, tls_context
    from . import live, wake
    from .indicator import VoiceIndicator
    from .voice import Voice

    holder: dict[str, Any] = {}
    indicator = VoiceIndicator(
        surface,
        on_listen=lambda: loop.call_soon_threadsafe(lambda: holder["voice"].listen_now()),
        on_toggle=lambda on: loop.call_soon_threadsafe(lambda: _toggle(holder["voice"], on)))

    def build() -> None:
        broker = live.Broker(test.keys_url if test else KEYS_URL, install_token, tls_context())
        voice = holder["voice"] = Voice(loop, broker, node.request, indicator.show, wake.load_model,
                                        engine=AudioEngine(lambda *_: None, EchoCanceller()),
                                        asking=lambda: bool(node.asking_calls))
        attach(node, voice)
        if test is not None:
            test.attach(voice)
            return
        try:
            voice.arm()
        except Exception as error:
            log.error("voice_unavailable %s", type(error).__name__)
            voice.armed = True
            voice._fail("Remy can't open the microphone. Check Settings > Privacy & security > Microphone.")
            voice._render()

    def close() -> None:
        """Before the app quits: end Live and close the audio devices."""
        if test is not None:
            test.stop()
        if voice := holder.get("voice"):
            done = threading.Event()

            def disarm() -> None:
                voice.disarm()
                voice.wake_worker.stop()
                loop.call_later(0.5, done.set)

            loop.call_soon_threadsafe(disarm)
            done.wait(3)

    indicator.close = close
    loop.call_soon_threadsafe(build)
    return indicator


def _toggle(voice: Any, on: bool) -> None:
    if on:
        try:
            voice.arm()
        except Exception as error:
            log.error("voice_unavailable %s", type(error).__name__)
    else:
        voice.disarm()
