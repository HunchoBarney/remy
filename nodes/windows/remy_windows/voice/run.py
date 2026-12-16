"""Wiring voice into the node: one Voice on the node's asyncio loop, its
indicator on the Qt thread, and the brain's replies routed to it.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from functools import partial
from pathlib import Path
from typing import Any, Callable

from .audio import AudioCloseError, AudioEngine, EchoCanceller
from .recovery import MODEL, STOP_FAILED, WIRING, sources_from_reply

log = logging.getLogger("remy.voice")


def attach(node: Any, voice: Any) -> Callable[[], None]:
    """Routes the brain's messages for spoken requests (and the PC's own consent questions) to voice."""
    previous = node.on_brain
    if hold := getattr(node, "hold_voice", None):
        voice.hold_run = hold

    def on_brain(message: dict[str, Any]) -> None:
        kind, request_id = message.get("type"), str(message.get("id"))
        if kind == "reply":
            private, quiet = bool(message.get("private")), bool(message.get("quiet"))
            sources = () if private or quiet else sources_from_reply(message.get("sources"))
            voice.reply(request_id, str(message.get("text") or ""), quiet=quiet, sources=sources, private=private)
        elif kind == "status":
            voice.progress(request_id)
        elif kind == "ended":
            voice.ended(request_id)
        elif kind == "run.stopped":
            voice.stopped(request_id)
        elif kind == "local.stop":
            voice.stopped_all()
        elif kind == "asking":
            voice.asked(message.get("run"))
        elif kind == "offline":
            voice.lost_brain()
        if previous:
            previous(message)

    node.on_brain = on_brain
    return lambda: setattr(node, "on_brain", previous)


def start(loop: asyncio.AbstractEventLoop, node: Any, surface: Any, install_token, test: Any = None, *,
          enabled: bool = True, save_enabled: Callable[[bool], bool | None] = bool,
          model_directory: Path | None = None):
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
    closing: asyncio.Future | None = None
    stop_failed = View("stop_failed", detail=STOP_FAILED.summary, issue=STOP_FAILED)

    def disable(*, drop: bool) -> asyncio.Future | None:
        nonlocal voice, detach, shutdown_failed, closing
        if forget := getattr(node, "forget_voice_context", None):
            forget()
        if voice is None:
            return closing
        try:
            closing = voice.disarm()
        except AudioCloseError:
            shutdown_failed = True
            closing = None
        finally:
            if drop:
                shutdown_failed = shutdown_failed or voice.stop_failed
                voice.wake_worker.stop()
                voice = None
                if detach is not None:
                    detach()
                    detach = None
        return closing

    def toggle(on: bool, cancelled: threading.Event) -> None:
        nonlocal voice, detach, shutdown_failed
        if not on:
            stopping = disable(drop=test is None)

            def stopped(task: asyncio.Future | None = None) -> None:
                nonlocal shutdown_failed
                shutdown_failed = shutdown_failed or (
                    task is not None and (task.cancelled() or task.exception() is not None))
                indicator.show(stop_failed if shutdown_failed else View(), cancelled)

            if stopping is None:
                stopped()
            else:
                stopping.add_done_callback(stopped)
            return
        if cancelled.is_set():
            return
        if closing is not None and closing.done() and (closing.cancelled() or closing.exception() is not None):
            shutdown_failed = True
        if shutdown_failed or voice is not None and voice.stop_failed:
            indicator.show(stop_failed, cancelled)
            return
        if closing is not None and not closing.done():
            closing.add_done_callback(lambda _: toggle(True, cancelled))
            return
        try:
            if voice is None:
                directory = model.model_dir() if model_directory is None else model_directory
                if test is None:
                    model.verify(directory)
                    if cancelled.is_set():
                        return
                broker = live.Broker(test.keys_url if test else KEYS_URL, install_token, tls_context())
                voice = Voice(loop, broker, node.request, lambda view: indicator.show(view, cancelled),
                              partial(wake.load_model, directory),
                              engine=AudioEngine(lambda *_: None, EchoCanceller()),
                              asking=lambda: bool(node.asking_calls), stop_run=getattr(node, "stop_runs", lambda _: None))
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
            issue = MODEL if isinstance(error, model.ModelError) else WIRING
            indicator.show(stop_failed if shutdown_failed else View("unavailable", detail=issue.summary, issue=issue),
                           cancelled)

    def listen(cancelled: threading.Event) -> None:
        if not cancelled.is_set() and voice is not None:
            voice.listen_now()

    def request_toggle(on: bool) -> None:
        nonlocal current
        current.set()
        current = threading.Event()
        loop.call_soon_threadsafe(toggle, on, current)

    def recover(action: str, cancelled: threading.Event) -> None:
        if cancelled.is_set() or voice is None:
            return
        if action == "retry_capture":
            voice.retry_capture()
        elif action == "retry_request":
            voice.retry_request()

    def stop_turn() -> None:
        if voice is not None:
            voice.stop_turn()

    indicator = VoiceIndicator(surface, on_listen=lambda: loop.call_soon_threadsafe(listen, current),
                               on_toggle=request_toggle, enabled=enabled, save_enabled=save_enabled,
                               on_recover=lambda action: loop.call_soon_threadsafe(recover, action, current),
                               on_stop=lambda: loop.call_soon_threadsafe(stop_turn))

    def close() -> None:
        """Before the app quits: end Live and close the audio devices."""
        current.set()
        if test is not None:
            test.stop()
        done = threading.Event()

        def disarm() -> None:
            stopping = disable(drop=True)
            if stopping is not None:
                stopping.add_done_callback(lambda _: done.set())
            else:
                done.set()

        loop.call_soon_threadsafe(disarm)
        done.wait(3)

    indicator.close = close
    if enabled:
        loop.call_soon_threadsafe(toggle, True, current)
    return indicator
