"""Carries what the person says from the wake word into the Live session, so
"Hey Remy, open Notepad" works in one breath (nodes/mac LiveInputRelay.swift).

The microphone writes here all the time and a short ring keeps the last few
seconds. On a wake, capture starts just before the wake phrase ended. Until
the session starts the input track gets silence and the speech waits; once
it starts, the track plays the speech in real time from where capture
began, so Live's own turn detection works unchanged. While playback is
behind, quiet 10 ms frames are skipped, so the lag is gone after the first
pause. Beyond `max_behind` the backlog is dropped.

Mono float32 at the engine's rate. `write` and `read` run on audio
threads; everything else on any thread.
"""

from __future__ import annotations

import threading

import numpy as np

SHORTEST_WORD = 0.2


def _rms(samples: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(samples, dtype=np.float64)))) if len(samples) else 0.0


def _threshold(floor: float) -> float:
    return max(floor * 3, 0.003)


class InputRelay:
    def __init__(self, sample_rate: int = 48_000, lead: float = 0.1, ring_seconds: float = 4,
                 max_behind: float = 10):
        self.sample_rate = sample_rate
        self.lead = lead
        self.max_behind = max_behind
        self._ring_length = int(sample_rate * ring_seconds)
        self._frame = max(1, sample_rate // 100)
        self._lock = threading.Lock()
        self._ring = np.zeros(0, dtype=np.float32)
        self._ring_end = 0.0
        self._queue = np.zeros(0, dtype=np.float32)
        self._head = 0
        self.capturing = False
        self.sending = False
        self.overflowed = False
        self.skipped = 0
        self._floor = 0.001

    def write(self, samples: np.ndarray, end: float) -> None:
        """Microphone samples whose last one was heard at `end` (time.monotonic())."""
        level = _rms(samples)
        with self._lock:
            if self.capturing:
                self._queue = np.concatenate([self._queue, samples])
                if (len(self._queue) - self._head) / self.sample_rate > self.max_behind:
                    self.overflowed = True
                    self._queue = np.zeros(0, dtype=np.float32)
                    self._head = 0
            self._ring = np.concatenate([self._ring, samples])[-self._ring_length:]
            self._ring_end = end
            self._floor = level if level < self._floor else self._floor * 1.002 + 0.000_001

    def capture(self, since: float) -> None:
        """Keeps what follows `since`, the moment the wake phrase ended."""
        with self._lock:
            back = int(((self._ring_end - since) + self.lead) * self.sample_rate)
            kept = min(max(back, 0), len(self._ring))
            self._queue = self._ring[len(self._ring) - kept:].copy()
            self._head = 0
            self.capturing = True
            self.sending = False
            self.skipped = 0
            self.overflowed = False

    def start_sending(self) -> None:
        with self._lock:
            self.sending = True

    def stop(self, *, clear_ring: bool = False) -> None:
        """Stops capturing and sending; the input track hears silence again."""
        with self._lock:
            self.capturing = False
            self.sending = False
            self._queue = np.zeros(0, dtype=np.float32)
            self._head = 0
            if clear_ring:
                self._ring = np.zeros(0, dtype=np.float32)
                self._ring_end = 0.0

    @property
    def behind(self) -> float:
        with self._lock:
            return (len(self._queue) - self._head) / self.sample_rate

    def read(self, count: int) -> tuple[np.ndarray, bool]:
        """The next `count` samples for the session's input, and whether they
        are captured audio rather than silence. Short of a whole buffer it
        plays silence and waits, so capture jitter never cuts a word apart."""
        out = np.zeros(count, dtype=np.float32)
        with self._lock:
            if not self.sending:
                return out, False
            threshold = _threshold(self._floor)
            while len(self._queue) - self._head > count + self._frame:
                if _rms(self._queue[self._head:self._head + self._frame]) >= threshold:
                    break
                self._head += self._frame
                self.skipped += self._frame
            if len(self._queue) - self._head < count:
                return out, False
            out[:] = self._queue[self._head:self._head + count]
            self._head += count
            if self._head > 1 << 16:
                self._queue = self._queue[self._head:]
                self._head = 0
            return out, True
