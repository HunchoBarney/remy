from __future__ import annotations

import asyncio
import json
import threading
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace

import numpy as np
import pytest

from conftest import run
from remy_windows.voice import audio, live, model, recovery, voice
from remy_windows.voice.run import attach


class Worker:
    def __init__(self, *_):
        self.ready = threading.Event()
        self.ready.set()
        self.failed = None
        self.listening = False

    def listen(self, on):
        self.listening = on

    def stop(self):
        self.listening = False


class Engine(audio.AudioEngine):
    def __init__(self):
        super().__init__(lambda *_: None)
        self.state = None
        self.opens = 0
        self.closes = 0
        self.active = False

    @property
    def running(self):
        return self.active

    def probe(self):
        if self.state:
            raise audio.CaptureError(self.state)
        return 1, 2

    def refresh_devices(self):
        pass

    def start(self, cancelled=None):
        self.probe()
        self.opens += 1
        self.active = True
        self.heard_at = time.monotonic()
        self.silent_since = None

    def stop(self):
        self.closes += 1
        self.active = False


class Broker:
    def __init__(self):
        self.creates = 0
        self.error = None

    async def create(self, *_):
        self.creates += 1
        if self.error:
            raise self.error
        return "fake", "sdp"


class Transport:
    def __init__(self, relay, play):
        self.relay, self.play = relay, play
        self.events = asyncio.Queue()
        self.sent = []
        self.offer_error = None
        self.send_error = False
        self.close_gate = None

    async def offer(self):
        if self.offer_error:
            raise self.offer_error
        return "sdp"

    async def accept(self, _):
        self.events.put_nowait(json.dumps({"type": "session.started", "session": {"id": "fake"}}))

    async def incoming(self):
        return await self.events.get()

    def send(self, payload):
        if self.send_error:
            raise ConnectionError("dropped")
        event = json.loads(payload)
        self.sent.append(event)
        if event["type"] == "session.close":
            self.events.put_nowait(None)

    def close(self):
        if self.close_gate is not None:
            return asyncio.create_task(self.close_gate.wait())


@asynccontextmanager
async def local(monkeypatch, request=lambda *_: True, make=Transport, *, engine=None, broker=None, stop=lambda _: None):
    monkeypatch.setattr(voice, "WakeWorker", Worker)
    instance = voice.Voice(asyncio.get_running_loop(), broker or Broker(), request, lambda _: None, lambda: None,
                           make_transport=make, engine=engine or Engine(), earcons=False, stop_run=stop)
    instance.arm()
    try:
        yield instance
    finally:
        if instance.armed or instance.session:
            pending = instance.disarm()
            if pending:
                await pending
        instance.wake_worker.stop()


async def until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(0.01)


async def talk(instance):
    instance.listen_now()
    await until(lambda: instance.ready)
    return instance.session.transport


def test_source_records_have_verified_host_labels_and_skip_unsafe_urls():
    accepted = "https://news.example.com/story"
    assert recovery.sources_from_reply([
        {"url": accepted, "site": "another site"}, {"url": accepted},
        {"url": "https://doi.org/abc"}, {"url": "javascript:alert(1)"},
        {"url": "https://a.example@127.0.0.1/a"}, {"url": "http://127.0.0.0x1/"},
        {"url": "http://a.localhost./"}, {"url": "https://127.0.0.1/"},
        {"url": "https://192.168.0.1/"}, {"url": "https://a.example.net\\p"},
    ]) == (recovery.VoiceSource("news.example.com", accepted),
           recovery.VoiceSource("doi.org", "https://doi.org/abc"))


def test_permission_and_missing_default_rearm_only_after_change(monkeypatch):
    async def body():
        engine = Engine()
        engine.state = recovery.MIC_PRIVACY
        async with local(monkeypatch, engine=engine) as instance:
            assert instance.view.issue is recovery.MIC_PRIVACY
            instance.listen_now()
            assert instance.session is None
            for target in (recovery.MIC_PRIVACY, recovery.MIC_DEVICE, None):
                engine.state = target
                instance._next_probe = 0
                instance._check_capture()
                assert instance.view.issue is target
            assert engine.opens == 1 and instance.wake_worker.listening
    run(body())


def test_zero_frames_are_not_denial_and_stalled_capture_reopens_once(monkeypatch):
    monkeypatch.setattr(voice, "microphone_blocked", lambda: False)

    async def body():
        async with local(monkeypatch) as instance:
            engine = instance.engine
            engine.silent_since = time.monotonic() - 10
            instance._next_probe = 0
            instance._check_capture()
            assert instance.view.issue is None and engine.opens == 1
            old = await talk(instance)
            for opens, expected in ((2, None), (2, recovery.MIC_INPUT)):
                engine.heard_at -= 4
                instance._next_probe = 0
                instance._check_capture()
                assert instance.view.issue is expected and engine.opens == opens
                assert not old.relay.sending
            assert not engine.active and instance.session is None
    run(body())


def test_wake_worker_restarts_once_and_model_fault_requires_repair(monkeypatch):
    async def body():
        async with local(monkeypatch) as instance:
            first = instance.wake_worker
            first.failed = RuntimeError("fake worker error")
            instance._check_worker()
            assert instance.wake_worker is not first and not first.listening
            instance._check_worker()
            assert instance.wake_worker.listening and instance.view.issue is None
            instance.wake_worker.failed = model.ModelError("fake pin mismatch")
            instance._check_worker()
            assert instance.view.issue is recovery.MODEL and not instance.engine.running
    run(body())


def test_live_retry_only_before_broker_post_and_keeps_the_fresh_relay(monkeypatch):
    async def body():
        broker, transports = Broker(), []

        def make(*args):
            transport = Transport(*args)
            if not transports:
                transport.offer_error = ConnectionError("before any post")
            transports.append(transport)
            return transport

        async with local(monkeypatch, make=make, broker=broker) as instance:
            await talk(instance)
            assert len(transports) == 2 and broker.creates == 1
            assert transports[0].relay is transports[1].relay
        broker.error = live.LiveBrokerError(503, None, "unavailable")
        async with local(monkeypatch, broker=broker) as instance:
            instance.listen_now()
            await until(lambda: instance.view.issue is recovery.LIVE_BROKER)
            assert broker.creates == 2 and not instance.relay.sending
    run(body())


def test_late_words_send_once_and_empty_turn_offers_talk(monkeypatch):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as instance:
            await talk(instance)
            instance._receive(live.Delegation("empty"))
            await until(lambda: instance.view.issue is recovery.EMPTY)
            assert not sent
            instance.listen_now()
            assert instance.view.issue is None
            instance._receive(live.Delegation("late"))
            instance._receive(live.InputTranscript("open "))
            instance._receive(live.InputTranscript("Notepad"))
            await until(lambda: sent)
            instance.reply("late", "Opened")
            instance._receive(live.Delegation("late"))
            assert sent == [("late", "open Notepad")]
    run(body())


def test_only_provably_unsent_request_can_be_retried_and_stop_discards_it(monkeypatch):
    async def body():
        sent, online = [], False

        def request(*args):
            sent.append(args)
            return online

        async with local(monkeypatch, request) as instance:
            await talk(instance)
            instance.heard = "open Notepad"
            instance._receive(live.Delegation("unsent"))
            assert instance.view.issue is recovery.OFFLINE
            online = True
            instance._receive(live.InputTranscript("."))
            await asyncio.sleep(0.2)
            assert sent == [("unsent", "open Notepad")]
            instance.retry_request()
            instance.retry_request()
            assert sent == [("unsent", "open Notepad"), ("unsent", "open Notepad.")]
            instance.lost_brain()
            instance.retry_request()
            assert len(sent) == 2 and instance.view.issue is recovery.LOST
            online = False
            instance.heard = "open Calculator"
            instance._receive(live.Delegation("discard"))
            instance.stop_turn()
            instance.retry_request()
            assert len(sent) == 3 and not instance.relay.sending
    run(body())


def test_timeout_and_drop_keep_run_for_late_answer_or_explicit_stop(monkeypatch):
    async def body():
        stopped = []
        async with local(monkeypatch, stop=stopped.append) as instance:
            transport = await talk(instance)
            instance.heard = "find a forecast"
            instance._receive(live.Delegation("pending"))
            instance.last_activity -= voice.WORK_IDLE + 1
            instance._close_if_idle()
            assert instance.view.issue is recovery.STUCK and instance.view.can_stop and not transport.relay.sending
            node = SimpleNamespace(on_brain=None)
            attach(node, instance)
            node.on_brain({"type": "reply", "id": "pending", "text": "Rain", "sources": [{"url": "https://weather.gov/x"}]})
            assert instance.view.answer.sources[0].label == "weather.gov"
            assert instance.view.issue is None and not instance.view.can_stop
            transport = await talk(instance)
            instance.heard = "find a forecast"
            instance._receive(live.Delegation("stop-me"))
            transport.events.put_nowait(None)
            await until(lambda: instance.view.issue is recovery.DROP_PENDING)
            instance.stop_turn()
            assert stopped == ["stop-me"] and instance.view.answer is None and not instance.view.can_stop
    run(body())


@pytest.mark.parametrize("private, quiet", [(False, False), (True, False), (False, True)])
def test_failed_commentary_never_replays_or_exposes_private_result(monkeypatch, private, quiet):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as instance:
            transport = await talk(instance)
            instance.heard = "look it up"
            instance._receive(live.Delegation("once"))
            transport.send_error = True
            instance.reply("unrelated", "must not be presented")
            assert not transport.sent and instance.view.issue is None
            instance.reply("once", "answer", private=private, quiet=quiet)
            assert instance.view.issue is recovery.DROP
            assert instance.view.answer == (None if private or quiet else recovery.VoiceAnswer("answer"))
            assert sent == [("once", "look it up")]
    run(body())


def test_disarm_stops_relay_immediately_but_waits_for_transport_close(monkeypatch):
    async def body():
        async with local(monkeypatch) as instance:
            transport = await talk(instance)
            transport.close_gate = asyncio.Event()
            stopped = instance.disarm()
            assert not transport.relay.sending and not instance.engine.running and not stopped.done()
            transport.play(np.ones(audio.RATE // 10, dtype=np.int16))
            assert not instance.engine.playback.take(audio.FRAME).any()
            transport.close_gate.set()
            await stopped
            assert not instance.stop_failed
    run(body())


def test_audio_stop_error_fails_closed_and_never_rearms(monkeypatch):
    async def body():
        async with local(monkeypatch) as instance:
            def fail_close():
                raise audio.AudioCloseError()

            transport = await talk(instance)
            monkeypatch.setattr(instance.engine, "stop", fail_close)
            instance._fail_closed()
            instance.arm()
            assert instance.view.issue is recovery.STOP_FAILED
            assert not transport.relay.sending and not instance.armed and instance.engine.opens == 1
            await asyncio.gather(*instance._closing)
    run(body())


def test_offline_barge_stop_scopes_pending_and_active_work_without_resubmitting(monkeypatch):
    async def body():
        sent, stopped = [], []
        online = True

        def request(run, text):
            sent.append((run, text))
            return online

        async with local(monkeypatch, request, stop=stopped.append) as instance:
            await talk(instance)
            instance.heard = "find a forecast"
            instance._receive(live.Delegation("pending"))
            instance.last_activity -= voice.WORK_IDLE + 1
            instance._close_if_idle()
            transport = await talk(instance)
            instance.heard = "open Notepad"
            instance._receive(live.Delegation("active"))
            online = False
            instance.heard = "open Calculator"
            instance._receive(live.Delegation("unsent"))
            instance._barge("stop")
            assert not transport.relay.sending and instance.session is None
            assert set(stopped) == {"active", "pending"} and len(stopped) == 2
            assert not instance.view.can_stop and instance.in_flight is None
            instance.retry_request()
            assert sent == [("pending", "find a forecast"), ("active", "open Notepad"), ("unsent", "open Calculator")]
    run(body())


def test_provider_rejected_commentary_is_presented_without_a_new_request(monkeypatch):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as instance:
            transport = await talk(instance)
            instance.heard = "look it up"
            instance._receive(live.Delegation("once"))
            instance.reply("once", "answer")
            event_id = transport.sent[-1]["event_id"]
            instance._receive(live.LiveError("invalid_request", None, "unrelated"))
            assert instance.view.issue is None
            instance._receive(live.LiveError("invalid_request", None, event_id))
            assert instance.view.answer == recovery.VoiceAnswer("answer")
            assert sent == [("once", "look it up")]
    run(body())


def test_failed_preference_stays_off_and_can_retry_without_toggling_again(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication, QMenu

    from remy_windows.voice.indicator import VoiceIndicator

    app = QApplication.instance() or QApplication([])
    saved, toggled, views = [], [], []
    surface = SimpleNamespace(menu=QMenu(), home=None, set_voice=lambda *_: None,
                              set_voice_recovery=lambda *args: views.append(args))
    available = False

    def save(on):
        saved.append(on)
        if not available:
            raise OSError("test registry error")
        return on

    indicator = VoiceIndicator(surface, lambda: None, toggled.append, False, save)
    indicator.toggle.trigger()
    assert saved == [True] and not toggled and not indicator.toggle.isChecked()
    issue, action = views[-1]
    assert issue is recovery.SAVE_ON
    available = True
    action()
    assert saved == [True, True] and toggled == [True] and indicator.toggle.isChecked()
    available = False
    indicator.toggle.trigger()
    assert toggled[-1] is False and views[-1][0] is recovery.SAVE_OFF
    assert not indicator.toggle.isChecked()
    app.processEvents()
