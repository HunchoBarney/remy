"""Hears "Hey Remy" in 16 kHz mono audio, the Mac's way (nodes/mac
WakeWordDetector.swift, KAR-102 and KAR-194), in two passes over Vosk:

1. A listener that knows only the wake phrase runs on every buffer. It
   matches almost any "hey <word>", so a match only starts the checker.
2. 0.3 s after a match the checker, which also knows "Hey <first name>" for
   every name in `propernames` (FreeBSD's list, the file macOS ships as
   /usr/share/dict/propernames) plus "Hey remedy", takes an early look; if it
   already hears the phrase, the Live connection is prepared (`HIT`).
3. 1 s after the match, the 2.5 s before and 1 s after are decoded again by
   the checker. The phrase counts when each of its words scores at least 0.6.

Nothing here leaves the PC, and nothing heard is logged.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np

log = logging.getLogger("remy.voice.wake")

SAMPLE_RATE = 16_000
CONFIDENCE = 0.6
NAMES = Path(__file__).with_name("propernames")

# Everyday words the checker must tell apart from the name (Mac: soundAlikes).
SOUND_ALIKES = {"remy": ["remedy"]}
# Names that steal the name's real wakes, left out of the checker (Mac: yields).
YIELDS = {"remy": ["raman", "winnie", "raymond", "ray", "randy"]}


@dataclass(frozen=True)
class Hit:
    """The checker already hears the phrase, 0.7 s before it confirms it or not."""


@dataclass(frozen=True)
class Confirmed:
    """The wake phrase ended `back` seconds before the end of the audio fed so far."""

    back: float


@dataclass(frozen=True)
class Unconfirmed:
    heard_nothing: bool


WakeEvent = Hit | Confirmed | Unconfirmed


@dataclass
class Word:
    word: str
    conf: float
    end: float | None


def words_of(name: str) -> list[str]:
    return [w for w in re.split(r"[^a-z']+", name.lower()) if w]


def rivals(excluding: set[str]) -> list[str]:
    names = NAMES.read_text(encoding="utf-8").split()
    return sorted({n.lower() for n in names if n.isalpha() and n.lower() not in excluding})


class Recognizer:
    """A Vosk recognizer that may only hear the given phrases, or [unk]."""

    def __init__(self, model, phrases: list[str], words: bool = False):
        from vosk import KaldiRecognizer

        self._recognizer = KaldiRecognizer(model, SAMPLE_RATE, json.dumps(phrases + ["[unk]"]))
        if words:
            self._recognizer.SetWords(True)
        self._fed = 0

    def _accept(self, samples: np.ndarray) -> bool:
        self._fed += len(samples)
        return bool(self._recognizer.AcceptWaveform(samples.astype("<i2").tobytes()))

    def hear(self, samples: np.ndarray) -> str:
        """What it hears so far: the finished utterance when one ended, else the partial one."""
        if self._accept(samples):
            return json.loads(self._recognizer.Result()).get("text", "")
        return json.loads(self._recognizer.PartialResult()).get("partial", "")

    def words(self, samples: np.ndarray) -> list[Word]:
        """Decodes a whole clip, then starts over. Vosk times words from its
        first sample ever, across resets, so each end is moved back to the clip's start."""
        start = self._fed / SAMPLE_RATE
        self._accept(samples)
        try:
            result = json.loads(self._recognizer.FinalResult()).get("result") or []
        finally:
            self.restart()
        return [Word(w.get("word", ""), float(w.get("conf", 0)), (w["end"] - start) if "end" in w else None)
                for w in result]

    def restart(self) -> None:
        self._recognizer.Reset()


def load_model(directory: Path | None = None):
    """The pinned model, checked file by file before Vosk sees it."""
    from vosk import Model, SetLogLevel

    from .model import verify

    SetLogLevel(-1)
    return Model(str(verify(directory)))


class WakePhraseSpotter:
    BEFORE = int(SAMPLE_RATE * 2.5)
    AFTER = int(SAMPLE_RATE * 1.0)
    EARLY = int(SAMPLE_RATE * 0.3)

    def __init__(self, model, name: str = "Remy"):
        words = words_of(name)
        if not words:
            raise ValueError("The assistant needs a name.")
        if unknown := next((w for w in words if model.vosk_model_find_word(w) < 0), None):
            raise ValueError(f'The wake word can\'t hear "{unknown}".')
        self.phrase = ["hey", *words]
        wake = " ".join(self.phrase)
        left_out = set(words) | {y for w in words for y in YIELDS.get(w, [])}
        others = rivals(left_out) + [s for w in words for s in SOUND_ALIKES.get(w, [])]
        self.listener = Recognizer(model, [wake])
        self.checker = Recognizer(model, [wake] + [f"hey {o}" for o in others if model.vosk_model_find_word(o) >= 0], words=True)
        self._recent = np.zeros(0, dtype=np.int16)
        self._awaiting: int | None = None
        self._previewing: int | None = None

    @property
    def confirming(self) -> bool:
        return self._awaiting is not None

    def reset(self) -> None:
        """Forgets audio and any phrase still being confirmed."""
        self._recent = np.zeros(0, dtype=np.int16)
        self._awaiting = None
        self._previewing = None
        self.listener.restart()

    def _padded(self) -> np.ndarray:
        return np.concatenate([self._recent, np.zeros(SAMPLE_RATE // 2, dtype=np.int16)])

    def accept(self, samples: np.ndarray) -> WakeEvent | None:
        """Feeds 16 kHz mono int16 audio; at most one event per call."""
        self._recent = np.concatenate([self._recent, samples])[-(self.BEFORE + self.AFTER):]
        if self._awaiting is not None:
            if self._awaiting > len(samples):
                self._awaiting -= len(samples)
                return self._preview(len(samples))
            self._awaiting = None
            self._previewing = None
            heard = self.checker.words(self._padded())
            end = self._confirmed(heard)
            if end is None:
                return Unconfirmed(heard_nothing=not heard)
            return Confirmed(back=max(0.0, len(self._recent) / SAMPLE_RATE - end))
        if not _contains(self.phrase, self.listener.hear(samples).split()):
            return None
        self.listener.restart()
        self._awaiting = self.AFTER
        self._previewing = self.EARLY
        return None

    def _preview(self, count: int) -> WakeEvent | None:
        if self._previewing is None:
            return None
        if self._previewing > count:
            self._previewing -= count
            return None
        self._previewing = None
        heard = self.checker.words(self._padded())
        return Hit() if _contains(self.phrase, [w.word for w in heard]) else None

    def _confirmed(self, heard: list[Word]) -> float | None:
        """Where in the window the phrase ended, in seconds, when the checker hears it."""
        n = len(self.phrase)
        for i in range(len(heard) - n + 1):
            span = heard[i:i + n]
            if [w.word for w in span] == self.phrase and all(w.conf >= CONFIDENCE for w in span):
                log.info("wake_word_confirmed")
                return span[-1].end if span[-1].end is not None else (len(self._recent) - self.AFTER) / SAMPLE_RATE
        log.info("wake_word_unconfirmed words=%d", len(heard))
        return None


def _contains(phrase: list[str], words: list[str]) -> bool:
    n = len(phrase)
    return any(words[i:i + n] == phrase for i in range(len(words) - n + 1))
