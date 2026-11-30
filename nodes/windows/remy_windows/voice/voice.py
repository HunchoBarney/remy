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
Remy off and sends exactly "stop" or "no", so it can never name a command.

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

from . import live
from .audio import EARCONS, RATE, AudioEngine
from .relay import InputRelay
from .wake import SAMPLE_RATE, Confirmed, Hit, Recognizer, Unconfirmed, WakePhraseSpotter

log = logging.getLogger("remy.voice")

NAME = "Remy"
LISTEN_FOR = 25.0
STANDBY_FOR = 60.0
TRAILING = 0.6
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

Do not delegate when:
- It's plain conversation or a fact you know. Answer it yourself.
- The person is complaining or chatting; respond kindly, and delegate only if they ask for something to be done.

When you delegate, say at most two or three words first, like "On it." Then wait. Never say something is done before the backend's result arrives, and never guess the result.
When the backend's result arrives, say it in your own words, briefly. Keep any "according to" it gives, naming the same site: that's where a fact came from. Never add a source it didn't give. If it asks a question, ask it.
When the PC shows a question on its screen, a spoken yes doesn't count: ask the person to tap Yes or Not now on the PC's screen.

Interruption policy: stop speaking as soon as the person talks."""

ASKING_NOTE = ("The PC is showing a question on its screen before a step that matters. "
               "Ask the person to tap Yes or Not now on the PC's screen; a spoken yes doesn't count.")
TAP_NOTE = "That yes wasn't used: on the PC only a tap on Yes approves. Ask the person to tap Yes on the screen."
BARGED_NOTE = "The person cut you off, so they didn't hear the rest of what you were saying."
LOST_BRAIN = "I lost the connection to Remy's brain, so I don't know if that finished. Ask me again in a moment."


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
        self.failed: str | None = None
        self._spotter: WakePhraseSpotter | None = None
        self._barge: Recognizer | None = None
        self._barging = False
        self._barged = False
        self._window = 0
        self.dropped = 0
        self._reset = False
        threading.Thread(target=self._run, name="wake-word", daemon=True).start()

    def feed(self, samples: np.ndarray, end: float, echo: bool = False) -> None:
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
            model = self._loader()
            self._spotter = WakePhraseSpotter(model, NAME)
            self._barge = Recognizer(model, sorted(BARGE))
        except Exception as error:
            self.failed = str(error)
            log.error("wake_word_unavailable %s", type(error).__name__)
            self.ready.set()
            return
        self.ready.set()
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
        try:
            self._queue.put_nowait((None, 0.0, False))
        except queue.Full:
            pass


class Voice:
    """Runs on the node's asyncio loop; the capture and wake threads hand it events."""

    def __init__(self, loop: asyncio.AbstractEventLoop, broker: Any, request: Callable[[str, str], bool],
                 show: Callable[[View], None], model_loader: Callable[[], Any],
                 make_transport: Callable[[InputRelay, Callable[[np.ndarray], None]], Any] | None = None,
                 engine: AudioEngine | None = None, earcons: bool = True, asking: Callable[[], bool] = lambda: False):
        self.loop = loop
        self.broker = broker
        self.request = request
        self.show = show
        self.asking = asking
        self.earcons = earcons
        self.relay = InputRelay(RATE)
        self.engine = engine or AudioEngine(self._heard)
        self.engine.on_input = self._heard
        if make_transport is None:
            from .webrtc import WebRTCTransport
            make_transport = WebRTCTransport
        self.make_transport = make_transport
        self.wake_worker = WakeWorker(model_loader, lambda event, end: loop.call_soon_threadsafe(self._wake, event, end))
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
        self.error = ""
        self._resend: asyncio.TimerHandle | None = None
        self._watch: asyncio.Task | None = None
        self._connecting: asyncio.Task | None = None
        self.counts = {"hits": 0, "wakes": 0, "dropped": 0}
        self.opened_at = 0.0

    # ------------------------------------------------------------ arm / disarm

    def arm(self, cancelled: threading.Event | None = None) -> None:
        if self.armed:
            return
        if cancelled is None:
            self.engine.start()
        else:
            self.engine.start(cancelled)
            if cancelled.is_set():
                self.engine.stop()
                return
        self.armed = True
        self.error = ""
        self.wake_worker.listen(True)
        self._watch = asyncio.ensure_future(self._watchdog())
        self._render()

    def disarm(self) -> asyncio.Task | None:
        self.armed = False
        self.wake_worker.listen(False)
        if self._watch:
            self._watch.cancel()
        if self._connecting:
            self._connecting.cancel()
        self.relay.stop()
        try:
            self.engine.stop()
        finally:
            closing = self._ended(self.session)
        return closing

    # capture thread
    def _heard(self, samples: np.ndarray, end: float, echo: bool = False) -> None:
        self.relay.write(np.zeros_like(samples) if echo else samples, end)
        self.wake_worker.feed(samples, end, echo)

    # ------------------------------------------------------------ wake

    def _wake(self, event: Any, end: float) -> None:
        if not self.armed:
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
        session, self.session = self.session, None
        self.awaiting_confirm = False
        self.ready = False
        asyncio.ensure_future(session.close())

    def listen_now(self) -> None:
        """The tray's "Talk to Remy": as if the wake word was just heard."""
        if self.armed and (self.session is None or self.awaiting_confirm or self.gated):
            self.wake(time.monotonic())

    def wake(self, moment: float) -> None:
        if not self.armed:
            return
        log.info("wake warm=%s", self.session is not None)
        self.wake_worker.listen(False)
        self.awaiting_confirm = False
        self.gated = False
        self.relay.capture(moment)
        self.woke_at = time.monotonic()
        self.heard = ""
        self._active()
        self._earcon("wake")
        if self.session is None:
            self._start(self._make_session())
        elif not self.starting:
            self._start(self.session)
        elif self.ready:
            self._start_listening()
        self._render()

    def _make_session(self) -> live.LiveSession:
        transport = self.make_transport(self.relay, self.engine.playback.add)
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
            if self.session is not session:
                return
            try:
                await session.start()
            except Exception as error:
                log.error("live_start_failed %s", type(error).__name__)
                if self.session is session:
                    self._fail("Remy's voice couldn't connect.")
                    self._ended(session)
                return
            log.info("live_start_steps %s", " ".join(f"{k}={v}" for k, v in session.steps))
            if self.session is session:
                self.ready = True
                if not self.awaiting_confirm and not self.gated:
                    self._start_listening()

        self._connecting = asyncio.ensure_future(go())

    def _start_listening(self) -> None:
        self.relay.start_sending()
        if self.woke_at:
            log.info("live_listening after=%.3fs", time.monotonic() - self.woke_at)
        self._render()

    # ------------------------------------------------------------ Live events

    def _receive(self, event: live.LiveEvent) -> None:
        now = time.monotonic()
        if isinstance(event, live.InputTranscript):
            if self.engine.playback.sounding:
                self.counts["dropped"] += 1
                return
            flight = self.in_flight
            if flight and now - flight["at"] < TRAILING:
                flight["text"] += event.text
                if self._resend:
                    self._resend.cancel()
                self._resend = self.loop.call_later(0.15, self._send_flight, flight)
            else:
                self.heard += event.text
                self.ambient = True
                if dismisses(self.heard):
                    log.info("live_dismissed")
                    self._ended(self.session)
                    return
        elif isinstance(event, live.OutputTranscript):
            self._active()
            if self.woke_at:
                log.info("live_first_word after=%.3fs", now - self.woke_at)
                self.woke_at = None
        elif isinstance(event, live.Delegation):
            self._delegated(event.id, now)
        elif isinstance(event, live.LiveError):
            log.error("live_error %s %s", event.type, event.code or "")
        elif isinstance(event, live.Closed):
            self._ended(None)
            return
        self._render()

    def _delegated(self, delegation: str, now: float) -> None:
        self._active()
        self.working.add(delegation)
        text = self.heard.strip()
        self.heard = ""
        if self.woke_at:
            log.info("live_delegated after=%.3fs", now - self.woke_at)
        self.in_flight = {"id": delegation, "text": text, "at": now}
        if text:
            self._send_flight(self.in_flight)
            return

        def nothing() -> None:
            flight = self.in_flight
            if flight and flight["id"] == delegation and not flight["text"].strip():
                self.reply(delegation, "I didn't catch that. Say it again?")

        self.loop.call_later(TRAILING, nothing)

    def _send_flight(self, flight: dict[str, Any]) -> None:
        text = flight["text"].strip()
        if flight is not self.in_flight or not text:
            return
        if self.asking() and is_bare_yes(text):
            log.info("spoken_yes_not_used id=%s", flight["id"])
            self.reply(flight["id"], TAP_NOTE)
            return
        log.info("request id=%s chars=%d", flight["id"], len(text))
        if not self.request(flight["id"], text):
            self.reply(flight["id"], "I can't reach Remy's brain right now.")

    # ------------------------------------------------------------ from the brain

    def reply(self, request_id: str, text: str, quiet: bool = False) -> None:
        """Puts the brain's answer to one delegation into the conversation for Live to say."""
        delegated = request_id in self.working
        log.info("reply id=%s quiet=%s delegated=%s", request_id, quiet, delegated)
        self.working.discard(request_id)
        if self.in_flight and self.in_flight["id"] == request_id:
            self.in_flight = None
        self._active()
        if self.session:
            self.session.send(live.append(live.THINKING if quiet else live.COMMENTARY, text,
                                          request_id if delegated else None))
        self._render()

    def progress(self, run: str) -> None:
        """The brain is still working on one of this session's requests."""
        if run in self.working:
            self._active()

    def lost_brain(self) -> None:
        """The brain's socket dropped: it ends every run on it, so no reply is coming."""
        for run in list(self.working):
            self.reply(run, LOST_BRAIN)

    def _barge(self, word: str) -> None:
        if self.session is None:
            return
        log.info("barge_in %s", word)
        self.engine.playback.cut()
        self.heard = ""
        self._active()
        self.session.send(live.append(live.THINKING, BARGED_NOTE, None))
        request_id = "barge_" + uuid.uuid4().hex[:16]
        log.info("request id=%s chars=%d", request_id, len(word))
        if not self.request(request_id, word):
            self.reply(request_id, "I can't reach Remy's brain right now.")
        self._render()

    def ended(self, run: str) -> None:
        if run in self.working:
            self.reply(run, "A newer request replaced this one.", quiet=True)

    def asked(self, run: str | None) -> None:
        """The PC opened its own consent question for a call of `run`."""
        if self.session:
            self.session.send(live.append(live.COMMENTARY, ASKING_NOTE, run if run in self.working else None))
        self._active()

    def sleep(self) -> None:
        if self.session:
            self._ended(self.session)

    # ------------------------------------------------------------ idle and recovery

    def _active(self) -> None:
        """The person spoke to Remy (a wake or a request) or Remy spoke: speech since then is the room's."""
        self.last_activity = time.monotonic()
        self.ambient = False

    async def _watchdog(self) -> None:
        while self.armed:
            await asyncio.sleep(0.15)
            self._close_if_idle()
            if not self.engine.running:
                pass
            elif time.monotonic() - self.engine.heard_at > 3:
                self._fail("The microphone stopped. Check Settings > Privacy & security > Microphone.")
            elif self.engine.silent_since and time.monotonic() - self.engine.silent_since > 5:
                self._fail("Windows is muting the microphone for Remy. Turn on Settings > Privacy & security > "
                           "Microphone > Let desktop apps access your microphone.")
            elif self.error and not self.engine.silent_since and time.monotonic() - self.engine.heard_at < 1:
                self.error = ""
            if self.wake_worker.failed and not self.error:
                self._fail("The wake word isn't installed. Run: python -m remy_windows voice-fetch")
            self._render()

    def _close_if_idle(self) -> None:
        if self.session is None:
            return
        now = time.monotonic()
        quiet = now - self.last_activity
        if now - self.opened_at > MAX_SESSION:
            log.info("live_max_close")
            self._ended(self.session)
        elif self.awaiting_confirm:
            return
        elif self.working:
            if quiet > WORK_IDLE:
                log.info("live_idle_close working=%d", len(self.working))
                self._ended(self.session)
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

    def _ended(self, closing: live.LiveSession | None) -> asyncio.Task | None:
        was_open = self.session is not None
        self.session = None
        self.ready = False
        self.awaiting_confirm = False
        self.starting = False
        self.gated = False
        self.in_flight = None
        self.working.clear()
        self.woke_at = None
        self.relay.stop()
        self.engine.playback.flush()
        closing_task = asyncio.create_task(closing.close()) if closing is not None else None
        if self.armed:
            self.wake_worker.listen(True)
            if was_open:
                self._earcon("sleep")
        self._render()
        return closing_task

    def _log_closed(self, event: live.Closed) -> None:
        usage = event.usage
        log.info("live_closed reason=%s confirmed=%s seconds=%s", event.reason, usage is not None,
                 usage.seconds if usage else -1)

    def _fail(self, message: str) -> None:
        if message != self.error:
            log.warning("voice_problem %s", message.split(".")[0])
            self._earcon("error")
        self.error = message

    def _earcon(self, name: str) -> None:
        if self.earcons:
            self.engine.playback.earcon(EARCONS[name])

    # ------------------------------------------------------------ what shows

    def _render(self) -> None:
        mic_live = self.session is not None and self.relay.sending
        if not self.armed:
            view = View("off")
        elif self.error:
            view = View("error", mic_live, self.session is not None, self.error)
        elif self.session is not None and self.engine.playback.sounding:
            view = View("speaking", mic_live, True)
        elif self.session is not None and self.working:
            view = View("thinking", mic_live, True)
        elif self.session is not None and not self.gated:
            view = View("listening", mic_live, True)
        else:
            view = View("idle", False, self.session is not None)
        if view != self.view:
            self.view = view
            self.show(view)
