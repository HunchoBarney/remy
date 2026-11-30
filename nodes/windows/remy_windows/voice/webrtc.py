"""GPT-Live over WebRTC with aiortc: the session's input track plays the
relay (silence until a wake starts sending), Live's voice goes to the audio
engine's playback (and from there to the echo canceller's far end), and the
JSON events ride the "oai-events" data channel. No ICE servers: Live's end is
public, so host candidates are enough, as on the Mac.
"""

from __future__ import annotations

import asyncio
import fractions
import logging
import time

import numpy as np

from .audio import RATE
from .relay import InputRelay

log = logging.getLogger("remy.voice.webrtc")

PACKET = RATE // 50


def _track_class():
    import av
    from aiortc import MediaStreamTrack

    class RelayTrack(MediaStreamTrack):
        """20 ms frames from the relay, paced in real time."""

        kind = "audio"

        def __init__(self, relay: InputRelay):
            super().__init__()
            self.relay = relay
            self._sent = 0
            self._start: float | None = None
            self.streamed = 0

        async def recv(self):
            if self._start is None:
                self._start = time.monotonic()
            wait = self._start + self._sent / RATE - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            samples, real = self.relay.read(PACKET)
            if real:
                self.streamed += PACKET
            pcm = (np.clip(samples, -1, 1) * 32767).astype(np.int16).reshape(1, -1)
            frame = av.AudioFrame.from_ndarray(pcm, format="s16", layout="mono")
            frame.sample_rate = RATE
            frame.pts = self._sent
            frame.time_base = fractions.Fraction(1, RATE)
            self._sent += PACKET
            return frame

    return RelayTrack


class WebRTCTransport:
    def __init__(self, relay: InputRelay, play):
        self.relay = relay
        self.play = play
        self._pc = None
        self._channel = None
        self._messages: asyncio.Queue[str | None] = asyncio.Queue()
        self._closed = False
        self._tasks: list[asyncio.Task] = []

    async def offer(self) -> str:
        from aiortc import RTCConfiguration, RTCPeerConnection

        pc = self._pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        pc.addTrack(_track_class()(self.relay))
        channel = self._channel = pc.createDataChannel("oai-events", ordered=True)
        channel.on("message", lambda message: self._messages.put_nowait(
            message if isinstance(message, str) else message.decode("utf-8", "replace")))
        channel.on("close", self._finish)

        @pc.on("track")
        def on_track(track) -> None:
            if track.kind == "audio":
                self._tasks.append(asyncio.ensure_future(self._listen(track)))

        @pc.on("connectionstatechange")
        def on_state() -> None:
            if pc.connectionState in ("failed", "closed"):
                self._finish()

        await pc.setLocalDescription(await pc.createOffer())
        return pc.localDescription.sdp

    async def _listen(self, track) -> None:
        while True:
            try:
                frame = await track.recv()
            except Exception:
                return
            pcm = frame.to_ndarray()
            if frame.format.is_planar:
                mono = pcm.mean(axis=0)
            else:
                mono = pcm.reshape(-1, len(frame.layout.channels)).mean(axis=1)
            if frame.sample_rate != RATE:
                continue
            self.play(mono.astype(np.int16))

    async def accept(self, answer: str) -> None:
        from aiortc import RTCSessionDescription

        if self._pc is None:
            raise ConnectionError("The voice connection closed.")
        await self._pc.setRemoteDescription(RTCSessionDescription(sdp=answer, type="answer"))

    def send(self, message: str) -> None:
        if self._channel is None or self._channel.readyState != "open":
            raise ConnectionError("The voice event channel isn't open.")
        self._channel.send(message)

    async def incoming(self) -> str | None:
        return await self._messages.get()

    def _finish(self) -> None:
        if not self._closed:
            self._closed = True
            self._messages.put_nowait(None)

    def close(self) -> asyncio.Task | None:
        pc, self._pc, self._channel = self._pc, None, None
        for task in self._tasks:
            task.cancel()
        self._finish()
        if pc is not None:
            return asyncio.ensure_future(pc.close())
        return None
