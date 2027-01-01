"""The voice front end on this PC, the Mac's design (nodes/mac Voice.swift):
Vosk hears "Hey Remy" here, a GPT-Live session hears the rest of the breath
(the relay plays it in from just after the wake phrase) and talks back. Live
never acts. Each client delegation goes to the brain as `request {id, text}`
with what the person said, and the brain's reply goes back into the session
for Live to say in its own voice.

Consent stays tap-only on this PC: a spoken yes never answers the PC's own
question and spoken words never skip one (see README "Voice and consent").
While that question is open, a bare spoken yes isn't sent to the brain
either; Live tells the person to tap.

What the mic hears while Remy's voice plays, and for 300 ms after, never
reaches Live or the wake word: they get silence for it, so Remy's own voice
(or anything said over it) can't become a request. A barge-in in that window
is heard here by a grammar that knows only "stop", "cancel" and "no": it cuts
Remy off and can only stop work or pass on a refusal, never name a command.

Logs hold event names, ids, counts and timings, never what anyone said.
"""

from __future__ import annotations

import asyncio
import logging
import queue
import re
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np

from . import live, model, recovery
from .audio import EARCONS, RATE, AudioCloseError, AudioEngine, CaptureError, microphone_blocked
from .intent import (clear_revision, correction_prefix, describing_target, is_correction, is_rejection, is_stop,
                     may_name_object, needs_target, partial_interrupt, pending_choice, restates, retargets,
                     starts_new_turn)
from .relay import InputRelay
from .wake import SAMPLE_RATE, Confirmed, Hit, Recognizer, Unconfirmed, WakePhraseSpotter

log = logging.getLogger("remy.voice")

NAME = "Remy"
LISTEN_FOR = 25.0
STANDBY_FOR = 60.0
TRAILING = 0.6
CORRECTION_QUIET = 0.22
MAX_SESSION = 600.0
WORK_IDLE = 120.0
BARGE = {"stop": "stop", "cancel": "stop", "no": "no"}
DISMISSALS = ["not talking to you", "wasn't talking to you", "talking to someone else"]
YES = {"yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "send it", "yes please",
       "yes go ahead", "yes send it", "yes do it", "approve", "approved", "confirm", "confirmed", "go for it"}

INSTRUCTIONS = f"""You are {NAME}, a calm, friendly voice for a personal agent that runs the person's Windows PC. Talk like a person: short, warm, natural. One short sentence at a time.
The person wakes you by saying "Hey {NAME}", usually with the request in the same breath.

Delegation policy:
Backend tools:
- PC: open apps and web pages, search the web, type into any app, read and describe what is on the screen, play and pause media, and do multi-step work across apps.
- Their other devices, like their Mac or TV, when the person names one ("on my Mac").

Delegate to the backend when:
- The person asks the PC or another device to do anything, asks about what's on their screen, corrects what was just done ("no, not that one"), or says stop or cancel.
- The person answers a question the backend asked. Delegate their answer.
- The person asks for a current fact, such as hours, prices, weather, scores, or news. Delegate it and wait for a sourced answer.

Do not delegate when:
- It's plain conversation or a settled fact that doesn't change, like a definition. Answer it yourself.
- The person is complaining or chatting; respond kindly, and delegate only if they ask for something to be done.

When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
When the backend's result arrives, say it in your own words, briefly. Keep any "according to" it gives, naming the same site. Never add a source the backend didn't give. If it asks a question, ask it.
When the PC shows a question on its screen, a spoken yes doesn't count: ask the person to tap Yes or Not now on the PC's screen.

Interruption policy: stop speaking as soon as the person talks."""

ASKING_NOTE = ("The PC is showing a question on its screen before a step that matters. "
               "Ask the person to tap Yes or Not now on the PC's screen; a spoken yes doesn't count.")
TAP_NOTE = "That yes wasn't used: on the PC only a tap on Yes approves. Ask the person to tap Yes on the screen."
RESTATED_NOTE = ("The person repeated the request that's already in progress. It's still running once; don't start it "
                 "again, and don't say it's done before its result arrives.")
BARGED_NOTE = "The person cut you off, so they didn't hear the rest of what you were saying."
LOST_BRAIN = "I lost the connection, so I can't tell what finished. I won't repeat the request."
RETRY_WINDOW = 25.0


@dataclass(frozen=True)
class Barge:
    """The person said one of BARGE's words over Remy's voice."""
    word: str


def words(text: str) -> str:
    return " ".join(re.findall(r"[a-z']+", text.lower().replace("\u2019", "'")))


def dismisses(said: str) -> bool:
    spaced = f" {words(said)} "
    return any(f" {d} " in spaced for d in DISMISSALS)


def is_bare_yes(said: str) -> bool:
    return words(said).replace("'", "") in YES


@dataclass(frozen=True)
class View:
    """What the tray and the overlay show. `mic_live`: the microphone is streaming into Live right now."""

    state: str = "off"  # off, idle, listening, thinking, speaking, error
    mic_live: bool = False
    live_open: bool = False
    detail: str = ""
    issue: recovery.VoiceIssue | None = None
    answer: recovery.VoiceAnswer | None = None
    can_stop: bool = False


class Downsampler:
    """48 kHz to 16 kHz for the wake word: a windowed-sinc low-pass at 7 kHz, then every third sample."""

    def __init__(self):
        n = np.arange(-24, 25)
        self.taps = (np.sinc(2 * 7000 / RATE * n) * np.hamming(len(n)) * 2 * 7000 / RATE).astype(np.float32)
        self.tail = np.zeros(len(self.taps) - 1, dtype=np.float32)
        self.phase = 0

    def __call__(self, samples: np.ndarray) -> np.ndarray:
        joined = np.concatenate([self.tail, samples])
        filtered = np.convolve(joined, self.taps, mode="valid")
        self.tail = joined[-(len(self.taps) - 1):]
        out = filtered[self.phase::3]
        self.phase = (self.phase - len(filtered)) % 3
        return (np.clip(out, -1, 1) * 32767).astype(np.int16)


class WakeWorker:
    """Spots on its own thread, so the capture thread only copies. Audio that
    overlapped Remy's voice (`echo`) reaches the wake word as silence and only
    the barge-in grammar hears it."""

    def __init__(self, model_loader: Callable[[], Any], on_event: Callable[[Any, float], None]):
        self._queue: queue.Queue = queue.Queue(maxsize=500)
        self._stopped = threading.Event()
        self._loader = model_loader
        self._on_event = on_event
        self.listening = False
        self.ready = threading.Event()
        self.failed: Exception | None = None
        self._spotter: WakePhraseSpotter | None = None
        self._barge: Recognizer | None = None
        self._barging = False
        self._barged = False
        self._window = 0
        self.dropped = 0
        self._reset = False
        threading.Thread(target=self._run, name="wake-word", daemon=True).start()

    def feed(self, samples: np.ndarray, end: float, echo: bool = False) -> None:
        if self._stopped.is_set():
            return
        try:
            self._queue.put_nowait((samples, end, echo))
        except queue.Full:
            self.dropped += 1

    def listen(self, on: bool) -> None:
        if on and not self.listening:
            self._reset = True
        self.listening = on

    def _run(self) -> None:
        try:
            loaded = self._loader()
            self._spotter = WakePhraseSpotter(loaded, NAME)
            self._barge = Recognizer(loaded, sorted(BARGE))
            self.ready.set()
            self._recognize()
        except Exception as error:
            self.failed = error
            log.error("wake_word_unavailable %s", type(error).__name__)
        finally:
            self.ready.set()

    def _recognize(self) -> None:
        down = Downsampler()
        batch: list[tuple[np.ndarray, bool]] = []
        while not self._stopped.is_set():
            samples, end, echo = self._queue.get()
            if samples is None:
                return
            batch.append((down(samples), echo))
            if sum(len(b) for b, _ in batch) < SAMPLE_RATE // 10:
                continue
            overlapped = any(e for _, e in batch)
            heard = np.concatenate([b for b, _ in batch])
            chunk = np.concatenate([np.zeros_like(b) if e else b for b, e in batch])
            batch = []
            self._hear_barge(heard if overlapped else None, end)
            if not self.listening:
                continue
            if self._reset:
                self._reset = False
                self._spotter.reset()
            event = self._spotter.accept(chunk)
            if event is not None and self.listening:
                self._on_event(event, end)

    def _hear_barge(self, heard: np.ndarray | None, end: float) -> None:
        """heard: audio that overlapped Remy's voice, or None once it no longer does."""
        if heard is None:
            if self._barging:
                log.info("barge_window seconds=%.1f barged=%s behind=%d dropped=%d", self._window / SAMPLE_RATE,
                         self._barged, self._queue.qsize(), self.dropped)
                self._barging = self._barged = False
                self._window = 0
                self._barge.restart()
            return
        self._barging = True
        self._window += len(heard)
        if self._barged:
            return
        word = next((w for w in self._barge.hear(heard).split() if w in BARGE), None)
        if word:
            self._barged = True
            self._barge.restart()
            self._on_event(Barge(BARGE[word]), end)

    def stop(self) -> None:
        self._stopped.set()
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break
        try:
            self._queue.put_nowait((None, 0.0, False))
        except queue.Full:
            pass


class Voice:
    """Runs on the node's asyncio loop; the capture and wake threads hand it events."""

    def __init__(self, loop: asyncio.AbstractEventLoop, broker: Any, request: Callable[[str, str], bool],
                 show: Callable[[View], None], model_loader: Callable[[], Any],
                 make_transport: Callable[[InputRelay, Callable[[np.ndarray], None]], Any] | None = None,
                 engine: AudioEngine | None = None, earcons: bool = True, asking: Callable[[], bool] = lambda: False,
                 stop_run: Callable[[str], None] = lambda _: None):
        self.loop = loop
        self.broker = broker
        self.request = request
        self.show = show
        self.asking = asking
        self.stop_run = stop_run
        self.hold_run: Callable[[str, bool], None] = lambda *_: None
        self._held_run: str | None = None
        self._hold_timeout: asyncio.TimerHandle | None = None
        self._held_reply: Callable[[], None] | None = None
        self._goals: dict[str, str] = {}
        self.earcons = earcons
        self.relay = InputRelay(RATE)
        self.engine = engine or AudioEngine(self._heard)
        self.engine.on_input = self._heard
        if make_transport is None:
            from .webrtc import WebRTCTransport
            make_transport = WebRTCTransport
        self.make_transport = make_transport
        self._model_loader = model_loader
        self._worker_restarted = False
        self.wake_worker = self._new_worker()
        self.session: live.LiveSession | None = None
        self.armed = False
        self.ready = False
        self.awaiting_confirm = False
        self.starting = False
        self.gated = False
        self.heard = ""
        self.working: set[str] = set()
        self.in_flight: dict[str, Any] | None = None
        self._active()
        self.ambient = False
        self.woke_at: float | None = None
        self.view = View()
        self._capture_issue: recovery.VoiceIssue | None = None
        self._turn_issue: recovery.VoiceIssue | None = None
        self._wake_issue: recovery.VoiceIssue | None = None
        self.stop_failed = False
        self._answer: recovery.VoiceAnswer | None = None
        self._last_spoken_answer: recovery.VoiceAnswer | None = None
        self._last_answer_event: str | None = None
        self._submitted: set[str] = set()
        self._delegations: set[str] = set()
        self._pending: set[str] = set()
        self._closing: set[asyncio.Task] = set()
        self._capture_cancelled: threading.Event | None = None
        self._capture_retry = False
        self._capture_stable_after = 0.0
        self._capture_probe: object = None
        self._next_probe = 0.0
        self._resend: asyncio.TimerHandle | None = None
        self._expiry: asyncio.TimerHandle | None = None
        self._watch: asyncio.Task | None = None
        self._connecting: asyncio.Task | None = None
        self.counts = {"hits": 0, "wakes": 0, "dropped": 0}
        self.opened_at = 0.0

    def _new_worker(self) -> WakeWorker:
        def deliver(event, end) -> None:
            if self.wake_worker is worker:
                self._wake(event, end)

        worker = WakeWorker(self._model_loader, lambda event, end: self.loop.call_soon_threadsafe(deliver, event, end))
        return worker

    # ------------------------------------------------------------ arm / disarm

    def arm(self, cancelled: threading.Event | None = None) -> None:
        if self.armed or self.stop_failed or cancelled is not None and cancelled.is_set():
            return
        self.armed = True
        self._capture_cancelled = cancelled
        self._open_capture()
        if cancelled is not None and cancelled.is_set():
            self.armed = False
            self.engine.stop()
            return
        self._watch = asyncio.ensure_future(self._watchdog())
        self._render()

    def disarm(self) -> asyncio.Task | None:
        self.armed = False
        self.wake_worker.listen(False)
        if self._watch:
            self._watch.cancel()
        self._pending.clear()
        self._answer = None
        self._turn_issue = None
        self.relay.stop(clear_ring=True)
        try:
            self.engine.stop()
        finally:
            self._ended(self.session)
        if self._closing:
            return asyncio.ensure_future(asyncio.gather(*self._closing))
        return None

    def _probe_capture(self, *, refresh: bool = False) -> tuple[object, recovery.VoiceIssue | None]:
        try:
            if refresh:
                self.engine.refresh_devices()
            return self.engine.probe(), None
        except CaptureError as error:
            return error.issue.code, error.issue
        except Exception:
            return None, recovery.AUDIO_UNAVAILABLE

    def _open_capture(self) -> None:
        if not self.armed or self.stop_failed or self._capture_cancelled is not None and self._capture_cancelled.is_set():
            return
        try:
            if self._capture_cancelled is None:
                self.engine.start()
            else:
                self.engine.start(self._capture_cancelled)
        except CaptureError as error:
            self._capture_issue = error.issue
            self._capture_probe = error.issue.code
        except AudioCloseError:
            self._fail_closed()
        except Exception as error:
            log.warning("audio_open_failed %s", type(error).__name__)
            self._capture_issue = recovery.AUDIO_UNAVAILABLE
            self._capture_probe, _ = self._probe_capture()
        else:
            self._capture_issue = None
            self.wake_worker.listen(not self._wake_issue)
            self._capture_stable_after = time.monotonic() + 6
        self._next_probe = time.monotonic() + 2
        self._render()

    def retry_capture(self) -> None:
        if self._capture_issue is not None:
            self._probe_capture(refresh=True)
            self._capture_retry = False
            self._open_capture()

    def _fail_closed(self) -> None:
        if self.stop_failed:
            return
        self.stop_failed = True
        self.armed = False
        self.wake_worker.listen(False)
        self.relay.stop(clear_ring=True)
        try:
            self.engine.stop()
        except AudioCloseError:
            pass
        self._ended(self.session)
        self._render()

    # capture thread
    def _heard(self, samples: np.ndarray, end: float, echo: bool = False) -> None:
        self.relay.write(np.zeros_like(samples) if echo else samples, end)
        self.wake_worker.feed(samples, end, echo)

    # ------------------------------------------------------------ wake

    def _wake(self, event: Any, end: float) -> None:
        if not self.armed or self._capture_issue or self._wake_issue:
            return
        if isinstance(event, Barge):
            self._barge(event.word)
        elif isinstance(event, Hit):
            self.counts["hits"] += 1
            self._prewarm()
        elif isinstance(event, Unconfirmed):
            self._drop_prewarm()
        elif isinstance(event, Confirmed):
            self.counts["wakes"] += 1
            self.wake(end - event.back)

    def _prewarm(self) -> None:
        if self.session is not None:
            return
        log.info("wake_hit")
        self.awaiting_confirm = True
        self._make_session().prepare()
        asyncio.ensure_future(self.broker.warm())

    def _drop_prewarm(self) -> None:
        if not self.awaiting_confirm or self.session is None:
            return
        log.info("live_prewarm_dropped")
        self._ended(self.session)

    def listen_now(self) -> None:
        """The tray's "Talk to Remy": as if the wake word was just heard."""
        if self.armed and not self._capture_issue and not self._wake_issue and (
                self.session is None or self.awaiting_confirm or self.gated
                or self._turn_issue in (recovery.EMPTY, recovery.UNSENT)):
            self.wake(time.monotonic())

    def wake(self, moment: float) -> None:
        if not self.armed or self._capture_issue or self._wake_issue:
            return
        self._turn_issue = None
        self._answer = None
        self._last_spoken_answer = None
        self._last_answer_event = None
        log.info("wake warm=%s", self.session is not None)
        self.wake_worker.listen(False)
        self.awaiting_confirm = False
        self.gated = False
        self.relay.capture(moment)
        self.woke_at = time.monotonic()
        self.heard = ""
        self._active()
        self.engine.playback.resume()
        self._earcon("wake")
        if self.session is None:
            self._start(self._make_session())
        elif not self.starting:
            self._start(self.session)
        elif self.ready:
            self._start_listening()
        self._render()

    def _make_session(self) -> live.LiveSession:
        def play(samples: np.ndarray) -> None:
            if self.armed and self.session is session:
                self.engine.playback.add(samples)

        transport = self.make_transport(self.relay, play)
        session = live.LiveSession(transport, self.broker, live.LiveConfig(INSTRUCTIONS))
        self.session = session
        self.opened_at = time.monotonic()
        self.ready = False
        self.starting = False

        def on_event(event: live.LiveEvent) -> None:
            if isinstance(event, live.Closed):
                self._log_closed(event)
            if self.session is session:
                self._receive(event)

        session.on_event = on_event
        return session

    def _start(self, session: live.LiveSession) -> None:
        self.starting = True

        async def go() -> None:
            attempt = session
            for retry in range(2):
                if self.session is not attempt or not self.armed:
                    return
                try:
                    await attempt.start()
                except Exception as error:
                    log.error("live_start_failed %s", type(error).__name__)
                    if self.session is not attempt:
                        return
                    if (retry == 0 and isinstance(error, live.LiveOfferError) and not self.relay.overflowed
                            and time.monotonic() - self.opened_at < 3):
                        try:
                            await attempt.close()
                        except Exception:
                            self._fail_closed()
                            return
                        await asyncio.sleep(0.25)
                        if self.session is not attempt or not self.armed:
                            return
                        if not self.relay.overflowed:
                            attempt = self._make_session()
                            self.starting = True
                            continue
                    issue = recovery.LIVE_NETWORK
                    if isinstance(error, live.LiveBrokerError):
                        issue = recovery.LIVE_ACCOUNT if error.status in (401, 403) else recovery.LIVE_BROKER
                    self._issue(issue)
                    self._ended(attempt)
                    return
                log.info("live_start_steps %s", " ".join(f"{k}={v}" for k, v in attempt.steps))
                if self.session is attempt:
                    if self.relay.overflowed:
                        self._issue(recovery.UNSENT)
                        self._ended(attempt)
                        return
                    self.ready = True
                    if not self.awaiting_confirm and not self.gated:
                        self._start_listening()
                return

        self._connecting = asyncio.ensure_future(go())

    def _start_listening(self) -> None:
        if not self.armed or self._capture_cancelled is not None and self._capture_cancelled.is_set():
            return
        self.relay.start_sending()
        if self.woke_at:
            log.info("live_listening after=%.3fs", time.monotonic() - self.woke_at)
        self._render()

    # ------------------------------------------------------------ Live events

    def _receive(self, event: live.LiveEvent) -> None:
        now = time.monotonic()
        if isinstance(event, (live.InputTranscript, live.Delegation)) and self.session and not self.relay.sending:
            return
        if isinstance(event, live.InputTranscript):
            if self.engine.playback.sounding:
                self.counts["dropped"] += 1
                return
            flight = self.in_flight
            delta = event.text
            punctuation = not delta.strip(" \t\n\r.,!?")
            if (flight and not flight["submitted"] and not self.heard and now - flight["at"] < TRAILING
                    and (self._turn_issue is not recovery.OFFLINE or punctuation)):
                if punctuation and not flight["text"].strip():
                    return
                delta = self._append_words(flight, delta)
                if not delta and self._turn_issue is not recovery.OFFLINE:
                    if dismisses(flight["text"]):
                        self.stop_turn()
                        return
                    self._wait_for_words(flight, now)
            if delta and (self.heard or delta.strip(" \t\n\r.,!?")):
                if not self.heard:
                    self._hold_single()
                if (self._submitted and self.heard.rstrip().endswith((".", "!", "?"))
                        and self.heard.strip(" \t\r\n.!?,").casefold() in ("please", "thanks", "thank you")
                        and (is_correction(delta) or correction_prefix(delta) or is_stop(delta))):
                    self.heard = ""
                self.heard += delta
                self.ambient = True
                if dismisses(self.heard):
                    log.info("live_dismissed")
                    self.stop_turn()
                    return
                if flight and (following := flight.pop("following", None)):
                    delegation, at, boundary = following
                    if now - at < TRAILING and boundary == len(flight["text"]):
                        self._begin_flight(delegation, now, trailing=True)
        elif isinstance(event, live.OutputTranscript):
            self._active()
            if self.woke_at:
                log.info("live_first_word after=%.3fs", now - self.woke_at)
                self.woke_at = None
        elif isinstance(event, live.Delegation):
            self._delegated(event.id, now)
        elif isinstance(event, live.LiveError):
            log.error("live_error %s %s", event.type, event.code or "")
            if event.client_event_id is not None and event.client_event_id == self._last_answer_event:
                self._interrupt(recovery.DROP_PENDING if self._submitted else recovery.DROP)
                return
        elif isinstance(event, live.Closed):
            self._interrupt(recovery.DROP_PENDING if self._submitted else recovery.DROP)
            return
        self._render()

    def _append_words(self, flight: dict[str, Any], delta: str) -> str:
        """Return the words of a separate turn, including a start split across deltas."""
        text = flight["text"] + delta
        if flight.get("correcting"):
            cuts = flight.setdefault("cuts", [])
            cuts.append(len(flight["text"]))
            del cuts[:-8]
            for cut in cuts:
                if starts_new_turn(text[:cut], text[cut:]) or (self.asking() and is_bare_yes(text[cut:])):
                    flight["text"] = text[:cut]
                    return text[cut:]
        flight["text"] = text
        return ""

    def _delegated(self, delegation: str, now: float) -> None:
        if delegation in self._delegations or delegation in self._pending:
            return
        self._delegations.add(delegation)
        flight = self.in_flight
        if (flight and not self.heard.strip() and now - flight["at"] < TRAILING
                and self._turn_issue is not recovery.OFFLINE and flight["text"].strip()
                and (flight.get("correcting") or not flight["submitted"])):
            flight["following"] = (delegation, now, len(flight["text"]))
            return
        self._begin_flight(delegation, now)

    def _begin_flight(self, delegation: str, now: float, *, trailing: bool = False) -> None:
        previous = self.in_flight
        if previous and not previous["submitted"]:
            if previous.get("correcting") and self._turn_issue is not recovery.OFFLINE:
                if is_stop(self.heard) and (previous.get("interrupted") or len(self._submitted | self._pending) == 1):
                    self.stop_turn()
                    return
                if is_rejection(self.heard) and previous.get("interrupted"):
                    self.heard = ""
                    self.reply(previous["id"], "The person rejected this change. Don't resume it.", quiet=True)
                    return
                if not (needs_target(previous["text"]) or is_correction(self.heard) or correction_prefix(self.heard)
                        or is_rejection(self.heard) or is_stop(self.heard)):
                    self._send_flight(previous)
            if not previous["submitted"]:
                self.working.discard(previous["id"])
            self._cancel_waits()
        self._active()
        self._turn_issue = None
        self._answer = None
        self._last_spoken_answer = None
        self._last_answer_event = None
        self.working.add(delegation)
        text = self.heard
        self.heard = ""
        if self.woke_at:
            log.info("live_delegated after=%.3fs", now - self.woke_at)
        self.in_flight = {"id": delegation, "text": text, "at": now, "submitted": False}
        self._hold_single(delegated=True)
        if (trailing or not text.strip() or needs_target(text) or may_name_object(text)
                or (self._submitted and partial_interrupt(text))
                or (self._held_run and not is_stop(text) and not text.rstrip().endswith((".", "!", "?")))):
            self._wait_for_words(self.in_flight, now)
        else:
            self._send_flight(self.in_flight)

    def _hold_single(self, *, delegated: bool = False) -> None:
        if len(self._submitted) != 1 or self._pending:
            return
        run = next(iter(self._submitted))
        if self._held_run != run:
            self._release_hold()
            self._held_run = run
            self.hold_run(run, True)
        if self._hold_timeout:
            self._hold_timeout.cancel()
        self._hold_timeout = None if delegated else self.loop.call_later(TRAILING, self._release_hold)

    def _release_hold(self, *, discard: bool = False) -> None:
        if self._hold_timeout:
            self._hold_timeout.cancel()
            self._hold_timeout = None
        if run := self._held_run:
            self._held_run = None
            self.hold_run(run, False)
        reply, self._held_reply = self._held_reply, None
        if reply and not discard:
            reply()

    def _interrupt_single(self) -> bool:
        if len(self._submitted) != 1 or self._pending:
            return False
        previous = next(iter(self._submitted))
        self.stop_run(previous)
        self.stopped(previous)
        self.engine.playback.flush()
        return True

    def _wait_for_words(self, flight: dict[str, Any], now: float) -> None:
        if self._resend:
            self._resend.cancel()
        text = flight["text"].strip()
        remaining = max(0.0, TRAILING - (now - flight["at"]))
        if correction_prefix(text) or is_correction(text):
            flight["correcting"] = True
            if clear_revision(text) and not flight.get("interrupted") and self._interrupt_single():
                flight["interrupted"] = True
            if not needs_target(text) and text.endswith((".", "!", "?")):
                self._send_flight(flight)
                return
        if is_stop(text) or is_rejection(text):
            if text.endswith((".", "!", "?")):
                self._send_flight(flight)
            else:
                delay = 0.025 if is_stop(text) and not may_name_object(text) else CORRECTION_QUIET
                self._resend = self.loop.call_later(min(delay, remaining), self._settle_interrupt, flight)
            return
        if self._held_run and text.endswith((".", "!", "?")) and not needs_target(text):
            self._send_flight(flight)
            return
        delay = min(CORRECTION_QUIET if flight.get("correcting") or self._held_run else 0.15, remaining)
        if (not text or needs_target(text) or partial_interrupt(text)
                or (self._held_run and pending_choice(text))
                or (flight.get("correcting") and describing_target(text))):
            delay = remaining
        self._resend = self.loop.call_later(delay, self._send_flight, flight)

    def _settle_interrupt(self, flight: dict[str, Any]) -> None:
        if flight is not self.in_flight or flight["submitted"]:
            return
        if is_rejection(flight["text"]) and self._interrupt_single():
            flight["interrupted"] = True
            remaining = max(0.0, TRAILING - (time.monotonic() - flight["at"]))
            self._resend = self.loop.call_later(min(CORRECTION_QUIET, remaining), self._send_flight, flight)
            return
        self._send_flight(flight)

    def _send_flight(self, flight: dict[str, Any], *, retry: bool = False) -> None:
        text = flight["text"].strip()
        if flight is not self.in_flight or flight["submitted"]:
            return
        if self._turn_issue is recovery.OFFLINE and not retry:
            return
        if not text or needs_target(text) or (self._submitted and partial_interrupt(text) and not is_rejection(text)):
            self._release_hold()
            self.reply(flight["id"], "What did you want instead?" if text else "I didn't catch that.")
            self._issue(recovery.EMPTY)
            self._render()
            return
        if dismisses(text) or (is_stop(text) and (flight.get("interrupted") or len(self._submitted | self._pending) == 1)):
            self.stop_turn()
            return
        if is_rejection(text) and (flight.get("interrupted") or self._interrupt_single()):
            self.reply(flight["id"], "The person stopped the previous request. Don't assume what finished.", quiet=True)
            return
        if self.asking() and is_bare_yes(text):
            self._release_hold()
            log.info("spoken_yes_not_used id=%s", flight["id"])
            self.reply(flight["id"], TAP_NOTE)
            return
        if (not is_correction(text) and len(self._submitted) == 1 and not self._pending
                and restates(self._goals.get(next(iter(self._submitted)), ""), text)):
            self._release_hold()
            log.info("restatement_joined id=%s", flight["id"])
            self.reply(flight["id"], RESTATED_NOTE, quiet=True)
            return
        revision = (not is_correction(text) and len(self._submitted) == 1 and not self._pending
                    and retargets(self._goals.get(next(iter(self._submitted)), ""), text))
        if (revision or is_correction(text)) and not flight.get("interrupted"):
            self._interrupt_single()
        self._release_hold()
        if flight is not self.in_flight:
            return
        log.info("request id=%s chars=%d%s", flight["id"], len(text), " retarget" if revision else "")
        if self.request(flight["id"], text, **({"revision": True} if revision else {})):
            flight["submitted"] = True
            self._submitted.add(flight["id"])
            self._goals[flight["id"]] = text
            self._turn_issue = None
            self._cancel_waits()
        else:
            if self._turn_issue is not recovery.OFFLINE:
                self._issue(recovery.OFFLINE)
                self._expiry = self.loop.call_later(RETRY_WINDOW, self._expire_unsent, flight)
                if self.session:
                    self.session.send(live.append(live.COMMENTARY,
                                                  "The request hasn't been sent. You can retry it in Remy Home.",
                                                  flight["id"]))
            self.working.discard(flight["id"])
        self._render()

    def _cancel_waits(self) -> None:
        for timer in (self._resend, self._expiry):
            if timer:
                timer.cancel()
        self._resend = self._expiry = None

    def _expire_unsent(self, flight: dict[str, Any]) -> None:
        if flight is self.in_flight and not flight["submitted"]:
            self.in_flight = None
            if self._turn_issue is recovery.OFFLINE:
                self._issue(recovery.UNSENT)
                self._render()

    def retry_request(self) -> None:
        flight = self.in_flight
        if (self.armed and self.session and self._turn_issue is recovery.OFFLINE and flight
                and time.monotonic() - flight["at"] < RETRY_WINDOW):
            self.working.add(flight["id"])
            self._send_flight(flight, retry=True)

    # ------------------------------------------------------------ from the brain

    def reply(self, request_id: str, text: str, quiet: bool = False, *,
              sources: tuple[recovery.VoiceSource, ...] = (), private: bool = False) -> None:
        """Puts the brain's answer to one delegation into the conversation for Live to say."""
        if request_id == self._held_run:
            if not self._held_reply:
                self._held_reply = lambda: self.reply(request_id, text, quiet, sources=sources, private=private)
            return
        delegated = request_id in self.working
        pending = request_id in self._pending
        if not delegated and not pending:
            return
        self._pending.discard(request_id)
        self._submitted.discard(request_id)
        self._goals.pop(request_id, None)
        log.info("reply id=%s quiet=%s delegated=%s", request_id, quiet, delegated)
        self.working.discard(request_id)
        if self.in_flight and self.in_flight["id"] == request_id:
            self.in_flight = None
            self._cancel_waits()
        self._active()
        answer = recovery.VoiceAnswer(text, sources) if text and not quiet and not private else None
        if pending and not delegated:
            if answer:
                self._answer = answer
            if not self._pending and self._turn_issue in (recovery.STUCK, recovery.DROP_PENDING):
                self._turn_issue = None
        elif self.session:
            self._last_answer_event = "remy_" + uuid.uuid4().hex
            self._last_spoken_answer = answer
            message = live.append(live.THINKING if quiet else live.COMMENTARY, text, request_id,
                                  event_id=self._last_answer_event)
            if self.session.send(message) is False:
                self._interrupt(recovery.DROP_PENDING if self._submitted else recovery.DROP)
                return
            if answer:
                if sources:
                    self._answer = answer
        self._render()

    def progress(self, run: str) -> None:
        """The brain is still working on one of this session's requests."""
        if run in self.working:
            self._active()

    def lost_brain(self) -> None:
        """The brain's socket dropped: it ends every run on it, so no reply is coming."""
        unknown = bool(self._submitted or self._pending)
        self._release_hold(discard=True)
        self._answer = self._last_spoken_answer = None
        self._pending.clear()
        if self.in_flight and not self.in_flight["submitted"] and self._turn_issue is not recovery.OFFLINE:
            self._issue(recovery.LOST)
            self._ended(self.session, silent=True)
            return
        for run in list(self._submitted):
            self.reply(run, LOST_BRAIN)
        self._last_spoken_answer = None
        self._last_answer_event = None
        if unknown:
            self._issue(recovery.LOST)
        self._render()

    def _barge(self, word: str) -> None:
        if self.session is None:
            return
        log.info("barge_in %s", word)
        if word == "stop":
            self.stop_turn()
            return
        self.engine.playback.cut()
        self.heard = ""
        self._last_spoken_answer = None
        self._last_answer_event = None
        if self.in_flight and not self.in_flight["submitted"]:
            self.working.discard(self.in_flight["id"])
            self.in_flight = None
            self._cancel_waits()
            self._turn_issue = None
        self._active()
        self.session.send(live.append(live.THINKING, BARGED_NOTE, None))
        if word == "no" and self._interrupt_single():
            return
        request_id = "barge_" + uuid.uuid4().hex[:16]
        log.info("request id=%s chars=%d", request_id, len(word))
        sent = self.request(request_id, word)
        if not sent:
            if self._submitted or self._pending:
                self._issue(recovery.LOST)
            else:
                self._issue(recovery.BARGE_OFFLINE)
        else:
            self.working.add(request_id)
            self._submitted.add(request_id)
        self._render()

    def ended(self, run: str) -> None:
        if run in self.working:
            self.reply(run, "A newer request replaced this one.", quiet=True)
        elif run in self._pending:
            self._pending.discard(run)
            if not self._pending:
                self._issue(recovery.LOST)
            self._render()

    def stopped(self, run: str) -> None:
        if self._held_run == run:
            self._release_hold(discard=True)
        if run not in self.working and run not in self._pending:
            return
        self.working.discard(run)
        self._submitted.discard(run)
        self._goals.pop(run, None)
        self._pending.discard(run)
        if self.in_flight and self.in_flight["id"] == run:
            self.in_flight = None
            self._cancel_waits()
            self.engine.playback.flush()
        if not self._pending and self._turn_issue in (recovery.STUCK, recovery.DROP_PENDING):
            self._turn_issue = None
        self._render()

    def asked(self, run: str | None) -> None:
        """The PC opened its own consent question for a call of `run`."""
        if self.session:
            self.session.send(live.append(live.COMMENTARY, ASKING_NOTE, run if run in self.working else None))
        self._active()

    def sleep(self) -> None:
        if self.session:
            self._interrupt(recovery.STUCK if self._submitted else None)

    def stop_turn(self) -> None:
        for run in self._submitted | self._pending:
            self.stop_run(run)
        self.stopped_all()

    def stopped_all(self) -> None:
        self._pending.clear()
        self._turn_issue = None
        self._answer = None
        self._ended(self.session, silent=True)

    # ------------------------------------------------------------ idle and recovery

    def _active(self) -> None:
        """The person spoke to Remy (a wake or a request) or Remy spoke: speech since then is the room's."""
        self.last_activity = time.monotonic()
        self.ambient = False

    async def _watchdog(self) -> None:
        while self.armed:
            await asyncio.sleep(0.15)
            self._close_if_idle()
            self._check_capture()
            self._check_worker()

    def _check_capture(self) -> None:
        now = time.monotonic()
        if not self.armed or self.stop_failed or now < self._next_probe:
            return
        self._next_probe = now + 2
        if self._capture_issue is not None:
            probe, issue = self._probe_capture(refresh=True)
            if probe != self._capture_probe:
                self._capture_probe = probe
                if issue is None:
                    self.retry_capture()
                else:
                    self._capture_issue = issue
                    self._render()
            return
        if not self.engine.running or self._wake_issue:
            return
        if now - self.engine.heard_at <= 3:
            if self.engine.silent_since is None or now - self.engine.silent_since < 5 or not microphone_blocked():
                if now >= self._capture_stable_after:
                    self._capture_retry = False
                return
            issue = recovery.MIC_PRIVACY
        else:
            issue = recovery.MIC_REOPEN if not self._capture_retry else recovery.MIC_INPUT
        self._capture_issue = issue
        self.wake_worker.listen(False)
        self._interrupt(recovery.STUCK if self._submitted else None)
        try:
            self.engine.stop()
        except AudioCloseError:
            self._fail_closed()
            return
        if issue is recovery.MIC_REOPEN:
            self._probe_capture(refresh=True)
            self._capture_retry = True
            self._open_capture()
        else:
            self._capture_probe, _ = self._probe_capture()
        self._render()

    def _check_worker(self) -> None:
        if not self.armed or self.stop_failed:
            return
        failure = getattr(self.wake_worker, "failed", None)
        if failure:
            if self._wake_issue in (recovery.MODEL, recovery.WORKER):
                return
            self._interrupt(recovery.STUCK if self._submitted else None)
            self.wake_worker.stop()
            if not isinstance(failure, model.ModelError) and not self._worker_restarted:
                self._worker_restarted = True
                self._wake_issue = recovery.VoiceIssue("wake_restarting", "Restarting the wake word",
                                                       "Remy is restarting local speech recognition.")
                self.wake_worker = self._new_worker()
            else:
                self._wake_issue = recovery.MODEL if isinstance(failure, model.ModelError) else recovery.WORKER
                try:
                    self.engine.stop()
                except AudioCloseError:
                    self._fail_closed()
            self._render()
        elif self._wake_issue is not None and self._wake_issue.code == "wake_restarting" and self.wake_worker.ready.is_set():
            self._wake_issue = None
            self.wake_worker.listen(self._capture_issue is None)
            self._render()

    def _close_if_idle(self) -> None:
        if self.session is None:
            return
        now = time.monotonic()
        quiet = now - self.last_activity
        if now - self.opened_at > MAX_SESSION:
            log.info("live_max_close")
            self._interrupt(recovery.STUCK if self._submitted else None)
        elif self.awaiting_confirm:
            return
        elif self.working:
            if quiet > WORK_IDLE:
                log.info("live_idle_close working=%d", len(self.working))
                self._interrupt(recovery.STUCK if self._submitted else recovery.UNSENT)
        elif quiet > STANDBY_FOR:
            log.info("live_idle_close")
            self._ended(self.session)
        elif quiet > LISTEN_FOR and self.ambient:
            log.info("live_ambient_close")
            self._ended(self.session)
        elif quiet > LISTEN_FOR and not self.gated:
            log.info("live_standby_gated")
            self.gated = True
            self.relay.stop()
            self.wake_worker.listen(True)
            self._render()

    def _interrupt(self, issue: recovery.VoiceIssue | None) -> None:
        deferred = self._held_reply
        self._pending.update(self._submitted)
        if issue is None and self._turn_issue is recovery.OFFLINE:
            issue = recovery.UNSENT
        if self._last_spoken_answer is not None and issue in (recovery.DROP, recovery.DROP_PENDING):
            self._answer = self._last_spoken_answer
        if issue is not None:
            self._issue(issue)
        self._ended(self.session)
        if deferred:
            deferred()

    def _ended(self, closing: live.LiveSession | None, *, silent: bool = False) -> None:
        self._release_hold(discard=True)
        was_open = self.session is not None
        was_listening = was_open and not self.awaiting_confirm
        self.session = None
        self.ready = False
        self.awaiting_confirm = False
        self.starting = False
        self.gated = False
        if self._connecting is not None and self._connecting is not asyncio.current_task():
            self._connecting.cancel()
        self._connecting = None
        self._cancel_waits()
        self.in_flight = None
        self.heard = ""
        self._submitted.clear()
        self._goals.clear()
        self._delegations.clear()
        self.working.clear()
        self._last_spoken_answer = None
        self._last_answer_event = None
        self.woke_at = None
        self.relay.stop(clear_ring=True)
        if was_open:
            self.relay = InputRelay(RATE)
        if silent:
            self.engine.playback.suspend()
        else:
            self.engine.playback.flush()
        if closing is not None:
            self._close_session(closing)
        if self.armed and not self._capture_issue and not self._wake_issue:
            self.wake_worker.listen(True)
            if was_listening and not silent:
                self._earcon("sleep")
        self._render()

    def _close_session(self, session: live.LiveSession) -> None:
        task = asyncio.create_task(session.close())
        self._closing.add(task)

        def closed(done: asyncio.Task) -> None:
            self._closing.discard(done)
            if done.cancelled() or done.exception() is not None:
                self._fail_closed()

        task.add_done_callback(closed)

    def _log_closed(self, event: live.Closed) -> None:
        usage = event.usage
        log.info("live_closed reason=%s confirmed=%s seconds=%s", event.reason, usage is not None,
                 usage.seconds if usage else -1)

    def _issue(self, issue: recovery.VoiceIssue) -> None:
        if self._turn_issue != issue:
            log.info("voice_recovery %s", issue.code)
        self._turn_issue = issue

    def _earcon(self, name: str) -> None:
        if self.earcons:
            self.engine.playback.earcon(EARCONS[name])

    # ------------------------------------------------------------ what shows

    def _render(self) -> None:
        mic_live = self.session is not None and self.relay.sending
        issue = self._capture_issue or self._wake_issue or self._turn_issue
        if self.stop_failed:
            state, issue = "stop_failed", recovery.STOP_FAILED
        elif not self.armed:
            state, issue = "off", None
        elif self._capture_issue or self._wake_issue:
            state = "unavailable"
        elif issue:
            state = "error"
        elif self.session is not None and self.engine.playback.sounding:
            state = "speaking"
        elif self.session is not None and self.working:
            state = "thinking"
        elif self.session is not None and not self.gated:
            state = "listening"
        else:
            state = "idle"
        view = View(state, mic_live, self.session is not None, issue.summary if issue else "",
                    issue, self._answer, bool(self.session or self._pending))
        if view != self.view:
            self.view = view
            self.show(view)
