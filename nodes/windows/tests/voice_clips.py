"""Spoken test clips, made on this PC with Windows' own voices (System.Speech,
David and Zira) at 16 kHz mono, so no recorded audio is checked in. Cached
under %TEMP%\\remy-voice-clips.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

VOICES = ["Microsoft David Desktop", "Microsoft Zira Desktop"]
SPEAK = Path(__file__).with_name("speak.ps1")
CACHE = Path(tempfile.gettempdir()) / "remy-voice-clips"


def clip(text: str, voice: str = VOICES[0], rate: int = 0) -> np.ndarray:
    """The text spoken by a Windows voice, as 16 kHz mono int16."""
    CACHE.mkdir(exist_ok=True)
    path = CACHE / (hashlib.sha256(f"{voice}|{rate}|{text}".encode()).hexdigest()[:16] + ".wav")
    if not path.exists():
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(SPEAK),
                        "-Text", text, "-Out", str(path), "-Rate", str(rate), "-Voice", voice],
                       check=True, capture_output=True, timeout=60)
    with wave.open(str(path)) as handle:
        assert handle.getframerate() == 16000 and handle.getnchannels() == 1
        return np.frombuffer(handle.readframes(handle.getnframes()), dtype=np.int16)


def with_room(samples: np.ndarray, before: float = 0.5, after: float = 2.0, noise: float = 0.0,
              seed: int = 0) -> np.ndarray:
    """Silence (or quiet noise at `noise` RMS, in int16 units) around a clip."""
    out = np.concatenate([np.zeros(int(16000 * before)), samples.astype(np.float64), np.zeros(int(16000 * after))])
    if noise:
        out += np.random.default_rng(seed).normal(0, noise, len(out))
    return np.clip(out, -32768, 32767).astype(np.int16)


def available() -> bool:
    return os.name == "nt"
