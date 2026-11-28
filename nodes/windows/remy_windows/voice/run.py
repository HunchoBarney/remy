"""Wiring voice into the node: one Voice on the node's asyncio loop, its
indicator on the Qt thread, and the brain's replies routed to it.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any, Callable

from .audio import AudioCloseError, AudioEngine, EchoCanceller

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
    current = threading.Event()
    shutdown_failed = False

    def disable(*, drop: bool) -> asyncio.Task | None:
        nonlocal voice, detach, shutdown_failed
        if voice is None:
            return None
        try:
            return voice.disarm()
        except AudioCloseError:
            shutdown_failed = True
            return None
        finally:
            if drop:
                voice.wake_worker.stop()
                voice = None
                if detach is not None:
                    detach()
                    detach = None

    def toggle(on: bool, cancelled: threading.Event) -> None:
        nonlocal voice, detach, shutdown_failed
        stop_failed = View("stop_failed", detail="Remy couldn't confirm voice stopped. Quit Remy from the tray.")
        if not on:
            closing = disable(drop=test is None)

            def stopped(task: asyncio.Task | None = None) -> None:
                failed = shutdown_failed or (task is not None and (task.cancelled() or task.exception() is not None))
                indicator.show(stop_failed if failed else View(), cancelled)

            if closing is None:
                stopped()
            else:
                closing.add_done_callback(stopped)
            return
        if shutdown_failed:
            indicator.show(stop_failed, cancelled)
            return
        if cancelled.is_set():
            return
        try:
            if voice is None:
                if test is None:
                    model.verify()
                    if cancelled.is_set():
                        return
                broker = live.Broker(test.keys_url if test else KEYS_URL, install_token, tls_context())
                voice = Voice(loop, broker, node.request, lambda view: indicator.show(view, cancelled), wake.load_model,
                              engine=AudioEngine(lambda *_: None, EchoCanceller()),
                              asking=lambda: bool(node.asking_calls))
                detach = attach(node, voice)
                if test is not None:
                    test.attach(voice)
                    return
            if not cancelled.is_set():
                voice.show = lambda view: indicator.show(view, cancelled)
                voice.arm(cancelled)
        except Exception as error:
            log.error("voice_unavailable %s", type(error).__name__)
            if isinstance(error, AudioCloseError):
                shutdown_failed = True
            disable(drop=True)
            detail = ("The wake-word model is missing or damaged." if isinstance(error, model.ModelError)
                      else "Remy couldn't start voice. Check Windows microphone settings.")
            indicator.show(stop_failed if shutdown_failed else View("unavailable", detail=detail), cancelled)

    def listen(cancelled: threading.Event) -> None:
        if not cancelled.is_set() and voice is not None:
            voice.listen_now()

    def request_toggle(on: bool) -> None:
        nonlocal current
        current.set()
        current = threading.Event()
        loop.call_soon_threadsafe(toggle, on, current)

    indicator = VoiceIndicator(surface, on_listen=lambda: loop.call_soon_threadsafe(listen, current),
                               on_toggle=request_toggle, enabled=enabled, save_enabled=save_enabled)

    def close() -> None:
        """Before the app quits: end Live and close the audio devices."""
        current.set()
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
        loop.call_soon_threadsafe(toggle, True, current)
    return indicator
