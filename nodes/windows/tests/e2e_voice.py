"""End-to-end voice on a real PC against a staging brain, for testing only.
The installer doesn't ship tests/, so nothing here is in the shipping CLI.

  uv run python tests/e2e_voice.py --brain wss://<staging>/v1/node --input-wav script.wav --model-dir <fixture-dir> \
      [--seconds 50] [--playback remy.wav]

--input-wav plays a mono 16-bit WAV into the capture path in place of the
microphone (the speaker stays real). --playback keeps a WAV of what Remy said.
REMY_KEYS_URL points the Live broker at another jarvis-keys, for this harness only.
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from remy_windows import logs  # noqa: E402
from remy_windows.__main__ import DEFAULT_NAME, run_node  # noqa: E402
from remy_windows.token import KEYS_URL  # noqa: E402
from remy_windows.voice.audio import FRAME, RATE, AudioEngine, _wasapi  # noqa: E402

log = logging.getLogger("remy.voice")


def read_wav_48k(path: Path) -> np.ndarray:
    """A mono 16-bit WAV at any rate, as 48 kHz int16 (linear interpolation)."""
    with wave.open(str(path)) as handle:
        if handle.getsampwidth() != 2:
            raise ValueError("The test WAV must be 16-bit.")
        data = np.frombuffer(handle.readframes(handle.getnframes()), dtype="<i2").astype(np.float64)
        data = data.reshape(-1, handle.getnchannels()).mean(axis=1)
        rate = handle.getframerate()
    times = np.arange(int(len(data) * RATE / rate)) / RATE
    return np.interp(times, np.arange(len(data)) / rate, data).astype(np.int16)


class Harness:
    """What run_node's voice_test needs: keys_url, attach(voice) and stop()."""

    def __init__(self, input_wav: Path, playback: Path | None, keys_url: str):
        self.samples = read_wav_48k(input_wav)
        self.playback = playback
        self.keys_url = keys_url
        self._stop = threading.Event()

    def attach(self, voice: Any) -> None:
        engine = voice.engine
        if self.playback:
            self._record(engine)
        engine.start = lambda: self._open_speaker(engine)
        voice.arm()

        def feed() -> None:
            voice.wake_worker.ready.wait(10)
            self._feed(engine, delay=1.5)

        threading.Thread(target=feed, name="test-input", daemon=True).start()
        log.info("voice_test_input seconds=%.1f", len(self.samples) / RATE)

    def stop(self) -> None:
        self._stop.set()

    def _feed(self, engine: AudioEngine, delay: float) -> None:
        """The WAV into the capture path in real time, then silence."""
        silence = np.zeros(FRAME, dtype=np.int16)
        sent, start = 0, time.monotonic()
        while not self._stop.is_set():
            now = time.monotonic() - start
            if sent / RATE > now:
                time.sleep(min(0.005, sent / RATE - now))
                continue
            offset = sent - int(delay * RATE)
            frame = self.samples[offset:offset + FRAME] if 0 <= offset < len(self.samples) else silence
            if len(frame) < FRAME:
                frame = np.pad(frame, (0, FRAME - len(frame)))
            engine.input_frame(frame.astype(np.int16) + np.random.randint(-2, 3, FRAME).astype(np.int16))
            sent += FRAME

    def _record(self, engine: AudioEngine) -> None:
        record = wave.open(str(self.playback), "wb")
        record.setnchannels(1)
        record.setsampwidth(2)
        record.setframerate(RATE)
        output = engine.output_frame

        def output_frame(count: int) -> np.ndarray:
            frame = output(count)
            record.writeframes(frame.astype("<i2").tobytes())
            return frame

        engine.output_frame = output_frame

    @staticmethod
    def _open_speaker(engine: AudioEngine) -> None:
        """engine.start that opens only the speaker: the WAV stands in for the microphone."""
        import sounddevice as sd

        if engine._streams:
            return
        _, speaker = _wasapi()
        channels = max(1, min(2, sd.query_devices(speaker)["max_output_channels"])) if speaker is not None else 2

        def played(out, frames, info, status) -> None:
            out[:] = engine.output_frame(frames)[:, None]

        stream = sd.OutputStream(device=speaker, samplerate=RATE, channels=channels, dtype="int16", blocksize=FRAME,
                                 extra_settings=sd.WasapiSettings(auto_convert=True), callback=played)
        stream.start()
        engine._streams = [stream]
        engine.heard_at = time.monotonic()


def main() -> int:
    from PySide6.QtCore import QTimer
    from PySide6.QtWidgets import QApplication

    parser = argparse.ArgumentParser(description="Remy's Windows voice, end to end, with a WAV for the microphone.")
    parser.add_argument("--brain", required=True, help="a staging brain's node endpoint, wss://<host>/v1/node")
    parser.add_argument("--name", default=DEFAULT_NAME)
    parser.add_argument("--input-wav", required=True, type=Path)
    parser.add_argument("--playback", type=Path, help="keep a WAV of what Remy played")
    parser.add_argument("--seconds", type=float, default=50, help="quit after this long")
    model_paths = parser.add_mutually_exclusive_group(required=True)
    model_paths.add_argument("--model-dir", type=Path, help="a separately fetched pinned Vosk model; logs go to a temp folder")
    model_paths.add_argument("--use-installed-model-and-logs", action="store_true",
                             help="opt in to Remy's normal model and rotating log paths")
    args = parser.parse_args()
    log_directory = None if args.use_installed_model_and_logs else Path(tempfile.mkdtemp(prefix="remy-voice-"))
    logs.setup(directory=log_directory)
    if log_directory is not None:
        print(f"Voice harness logs: {log_directory}", file=sys.stderr)
    app = QApplication(sys.argv)
    QTimer.singleShot(int(args.seconds * 1000), app.quit)
    harness = Harness(args.input_wav, args.playback, os.environ.get("REMY_KEYS_URL", KEYS_URL))
    return run_node(args.brain, args.name, voice=True, voice_test=harness, model_directory=args.model_dir)


if __name__ == "__main__":
    sys.exit(main())
