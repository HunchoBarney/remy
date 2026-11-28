"""The microphone and the speaker, with echo cancellation.

Capture and playback are WASAPI shared-mode streams at 48 kHz (PortAudio,
through sounddevice) on the default devices. Every 10 ms of microphone audio
goes through WebRTC's audio processing module (AEC3 echo cancellation, noise
suppression, high-pass and gain control; LiveKit's build, the libwebrtc the
Mac's Live transport uses) with every 10 ms Remy plays as its far end, so Remy
doesn't hear itself: not Live's voice, not an earcon. Everything downstream
(the wake word, the relay into Live) hears only the cleaned signal.

Nothing here opens a port; audio never leaves this process except as the
Live session's input track.
"""

from __future__ import annotations

import logging
import threading
import time
from contextlib import ExitStack
from typing import Callable

import numpy as np

log = logging.getLogger("remy.voice.audio")

RATE = 48_000
FRAME = RATE // 100


class AudioCloseError(Exception):
    pass


def _close_stream(stream) -> None:
    try:
        stream.close(ignore_errors=False)
    except Exception as error:
        log.warning("audio_stop_failed %s", type(error).__name__)
        raise AudioCloseError("Windows didn't confirm that an audio stream closed.") from error


class Playback:
    """Remy's voice and earcons waiting to play, as mono int16. Starts once
    60 ms are queued so network jitter doesn't stutter it, and holds at most
    1 s, so a barge-in flush is quick."""

    START = RATE * 60 // 1000
    LIMIT = RATE
    CUT_GAP = 1.0
    TAIL = 0.3

    def __init__(self):
        self._lock = threading.Lock()
        self._voice = np.zeros(0, dtype=np.int16)
        self._earcon = np.zeros(0, dtype=np.int16)
        self._playing = False
        self._cut = False
        self._loud_at = 0.0
        self.last_sound = 0.0

    def add(self, samples: np.ndarray) -> None:
        with self._lock:
            if self._cut:
                if not np.any(np.abs(samples) > 64):
                    return
                now = time.monotonic()
                if now - self._loud_at < self.CUT_GAP:
                    self._loud_at = now
                    return
                self._cut = False
            self._voice = np.concatenate([self._voice, samples.astype(np.int16)])[-self.LIMIT:]

    def earcon(self, samples: np.ndarray) -> None:
        with self._lock:
            self._earcon = samples.astype(np.int16)

    def flush(self) -> None:
        with self._lock:
            self._voice = np.zeros(0, dtype=np.int16)
            self._playing = False

    def cut(self) -> None:
        """A barge-in: drops what's queued and the rest of the reply Live is
        still sending, until it has been quiet for CUT_GAP seconds."""
        with self._lock:
            self._voice = np.zeros(0, dtype=np.int16)
            self._playing = False
            self._cut = True
            self._loud_at = time.monotonic()

    def take(self, count: int) -> np.ndarray:
        out = np.zeros(count, dtype=np.int32)
        with self._lock:
            if not self._playing and len(self._voice) >= self.START:
                self._playing = True
            if self._playing:
                n = min(count, len(self._voice))
                out[:n] += self._voice[:n]
                if np.any(np.abs(self._voice[:n]) > 64):
                    self.last_sound = time.monotonic()
                self._voice = self._voice[n:]
                if not len(self._voice):
                    self._playing = False
            if len(self._earcon):
                n = min(count, len(self._earcon))
                out[:n] += self._earcon[:n]
                self._earcon = self._earcon[n:]
        return np.clip(out, -32768, 32767).astype(np.int16)

    @property
    def sounding(self) -> bool:
        """Remy's voice (not an earcon) played in the last 300 ms."""
        return self.echoes(time.monotonic())

    def echoes(self, captured: float) -> bool:
        """Whether audio the microphone captured at `captured` (time.monotonic()) may hold Remy's voice:
        Remy's voice played at most TAIL seconds before it, or has played since."""
        return captured - self.last_sound < self.TAIL


class EchoCanceller:
    """AEC3 and friends on 10 ms mono int16 frames; both directions share one lock."""

    def __init__(self):
        from livekit import rtc

        self._rtc = rtc
        self._apm = rtc.AudioProcessingModule(echo_cancellation=True, noise_suppression=True,
                                              high_pass_filter=True, auto_gain_control=True)
        self._lock = threading.Lock()

    def _frame(self, samples: np.ndarray):
        return self._rtc.AudioFrame(bytearray(samples.astype("<i2").tobytes()), RATE, 1, len(samples))

    def far(self, samples: np.ndarray) -> None:
        frame = self._frame(samples)
        with self._lock:
            self._apm.process_reverse_stream(frame)

    def near(self, samples: np.ndarray) -> np.ndarray:
        frame = self._frame(samples)
        with self._lock:
            self._apm.process_stream(frame)
        return np.frombuffer(bytes(frame.data), dtype="<i2").astype(np.int16)

    def delay(self, ms: int) -> None:
        with self._lock:
            self._apm.set_stream_delay_ms(max(0, min(ms, 500)))


def _wasapi() -> tuple[int | None, int | None]:
    import sounddevice as sd

    for api in sd.query_hostapis():
        if "WASAPI" in api["name"]:
            return api["default_input_device"], api["default_output_device"]
    return None, None


class AudioEngine:
    """Owns the microphone and the speaker. `on_input(samples, end, echo)` gets
    each cleaned 10 ms frame as float32 on the capture thread, `end` being
    time.monotonic() of its last sample and `echo` whether Remy's voice was
    playing while it was captured (or up to 300 ms before). Tests and the voice demo replace the
    microphone with `feed` and run without opening a device."""

    def __init__(self, on_input: Callable[[np.ndarray, float, bool], None], echo: EchoCanceller | None = None):
        self.on_input = on_input
        self.echo = echo
        self.playback = Playback()
        self.level = 0.0
        self.heard_at = time.monotonic()
        self.silent_since: float | None = None
        self._streams: list = []
        self._lock = threading.Lock()

    # capture thread
    def input_frame(self, samples: np.ndarray, end: float | None = None) -> None:
        arrived = time.monotonic()
        end = arrived if end is None else end
        self.heard_at = arrived
        if np.any(samples):
            self.silent_since = None
        elif self.silent_since is None:
            self.silent_since = arrived
        clean = self.echo.near(samples) if self.echo else samples
        floats = clean.astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(np.square(floats)))) if len(floats) else 0.0
        self.level = min(max((20 * np.log10(max(rms, 1e-6)) + 50) / 40, 0.0), 1.0)
        self.on_input(floats, end, self.playback.echoes(end))

    # playback thread
    def output_frame(self, count: int) -> np.ndarray:
        frame = self.playback.take(count)
        if self.echo:
            for start in range(0, count - FRAME + 1, FRAME):
                self.echo.far(frame[start:start + FRAME])
        return frame

    def start(self, cancelled: threading.Event | None = None) -> None:
        """Opens the default microphone and speaker. Raises when Windows refuses the microphone."""
        import sounddevice as sd

        stopped = cancelled.is_set if cancelled is not None else lambda: False
        with self._lock:
            if self._streams or stopped():
                return
            mic, speaker = _wasapi()
            settings = sd.WasapiSettings(auto_convert=True)
            channels = max(1, min(2, sd.query_devices(speaker)["max_output_channels"])) if speaker is not None else 2
            pending = np.zeros(0, dtype=np.int16)

            def captured(data, frames, info, status) -> None:
                nonlocal pending
                if stopped():
                    return
                pending = np.concatenate([pending, data[:, 0]])
                end = time.monotonic()
                while len(pending) >= FRAME:
                    chunk, pending = pending[:FRAME], pending[FRAME:]
                    self.input_frame(chunk, end - len(pending) / RATE)

            def played(out, frames, info, status) -> None:
                frame = self.output_frame(frames)
                out[:] = frame[:, None]

            with ExitStack() as rollback:
                if stopped():
                    return
                inp = sd.InputStream(device=mic, samplerate=RATE, channels=1, dtype="int16", blocksize=FRAME,
                                     extra_settings=settings, callback=captured)
                rollback.callback(_close_stream, inp)
                if stopped():
                    return
                out = sd.OutputStream(device=speaker, samplerate=RATE, channels=channels, dtype="int16",
                                      blocksize=FRAME, extra_settings=settings, callback=played)
                rollback.callback(_close_stream, out)
                if stopped():
                    return
                inp.start()
                if stopped():
                    return
                out.start()
                if self.echo:
                    self.echo.delay(int((inp.latency + out.latency) * 1000))
                if stopped():
                    return
                self._streams = [inp, out]
                rollback.pop_all()
            self.heard_at = time.monotonic()
            log.info("audio_started in_ms=%d out_ms=%d", inp.latency * 1000, out.latency * 1000)

    def stop(self) -> None:
        with self._lock:
            streams, self._streams = self._streams, []
        self.playback.flush()
        with ExitStack() as closing:
            for stream in reversed(streams):
                closing.callback(_close_stream, stream)

    @property
    def running(self) -> bool:
        return bool(self._streams)


def tone(notes: list[tuple[float, float]], volume: float = 0.12) -> np.ndarray:
    """A soft earcon: (Hz, seconds) notes, each with a short fade in and out."""
    parts = []
    for hz, seconds in notes:
        t = np.arange(int(RATE * seconds)) / RATE
        envelope = np.minimum(1, np.minimum(t / 0.012, (seconds - t) / 0.06))
        parts.append(np.sin(2 * np.pi * hz * t) * envelope)
    return (np.concatenate(parts) * volume * 32767).astype(np.int16)


EARCONS = {
    "wake": tone([(660, 0.07), (880, 0.11)]),
    "error": tone([(392, 0.12), (330, 0.16)]),
    "sleep": tone([(880, 0.07), (660, 0.11)], volume=0.08),
}
