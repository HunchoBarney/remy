from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from urllib.parse import urlsplit


@dataclass(frozen=True)
class VoiceIssue:
    code: str
    summary: str
    detail: str
    action: str = ""
    action_label: str = ""


@dataclass(frozen=True)
class VoiceSource:
    label: str
    url: str
    checked_at: int | None = None


@dataclass(frozen=True)
class VoiceAnswer:
    text: str
    sources: tuple[VoiceSource, ...] = ()


MIC_PRIVACY = VoiceIssue("mic_privacy", "Windows is blocking the microphone",
                         "After you allow desktop apps to use the microphone, Remy will check it again.",
                         "mic_privacy", "Open microphone privacy")
MIC_DEVICE = VoiceIssue("mic_device", "There's no default microphone",
                        "Choose an input in Windows. Remy will check again when the default changes.",
                        "sound_settings", "Choose microphone")
MIC_INPUT = VoiceIssue("mic_input", "Remy can't hear the microphone",
                       "Remy tried the Windows default again but isn't getting audio. Check the input and its mute control.",
                       "retry_capture", "Retry microphone")
MIC_REOPEN = VoiceIssue("mic_reopen", "Reopening the microphone",
                        "The input stopped. Remy is checking the Windows default without resending your request.")
AUDIO_UNAVAILABLE = VoiceIssue("audio_unavailable", "Remy couldn't open audio",
                               "Windows didn't open the input or output. Remy will check again if the default changes.",
                               "retry_capture", "Retry audio")
STOP_FAILED = VoiceIssue("stop_failed", "Remy couldn't confirm voice stopped",
                         "Remy cut off the microphone relay and won't start it again in this session.",
                         "quit", "Quit Remy now")
MODEL = VoiceIssue("wake_model", "The wake-word model needs repair",
                   "Remy won't load a missing or changed model. Use a trusted Remy update or reinstall to restore it.",
                   "repair", "Repair voice")
WORKER = VoiceIssue("wake_worker", "The wake word couldn't start",
                    "Remy tried restarting local recognition. Voice won't resume until the worker can start.",
                    "repair", "Repair voice")
WIRING = VoiceIssue("voice_wiring", "Voice isn't available",
                    "Remy couldn't initialize local voice. Check for a trusted Remy update or repair.",
                    "repair", "Repair voice")
SAVE_ON = VoiceIssue("save_voice_on", "Voice is still off",
                     "Windows couldn't save your choice to turn voice on. Remy won't listen until the change is saved.",
                     "save", "Save preference")
SAVE_OFF = VoiceIssue("save_voice_off", "Voice is off for this session",
                      "Windows couldn't save your choice. Voice may be on after a restart.",
                      "save", "Save preference")
LIVE_NETWORK = VoiceIssue("live_network", "Voice couldn't connect",
                          "Your request wasn't sent. Reconnect to open a fresh voice turn.",
                          "talk", "Reconnect voice")
LIVE_BROKER = VoiceIssue("live_broker", "The voice service didn't start",
                         "Your request wasn't sent. Reconnect to open a fresh voice turn.",
                         "talk", "Reconnect voice")
LIVE_ACCOUNT = VoiceIssue("live_account", "The voice service refused this PC",
                          "Your request wasn't sent. Check the connection and sign-in in Remy Home.",
                          "home", "Open Remy Home")
EMPTY = VoiceIssue("empty_turn", "Remy didn't catch any words",
                   "There were no usable words to send.", "talk", "Talk again")
OFFLINE = VoiceIssue("brain_offline", "The request hasn't been sent",
                     "Remy kept the words briefly. Retry after it reconnects, or stop to discard them.",
                     "retry_request", "Send request")
UNSENT = VoiceIssue("request_unsent", "The request wasn't sent",
                    "Remy didn't keep the words. Nothing was retried.", "talk", "Talk again")
LOST = VoiceIssue("brain_lost", "Remy lost the connection during the request",
                  "Remy can't tell what finished, so it won't repeat the request.")
BARGE_OFFLINE = VoiceIssue("barge_offline", "Remy stopped speaking",
                           "The interruption wasn't sent because Remy is offline.")
STUCK = VoiceIssue("run_stalled", "The voice turn ended while work was pending",
                   "Remy hasn't verified what finished. It won't repeat your request.", "stop_turn", "Stop work")
DROP = VoiceIssue("live_dropped", "The voice connection dropped",
                  "Remy may not have spoken the whole answer.", "talk", "Reconnect voice")
DROP_PENDING = VoiceIssue("live_dropped_pending", "Voice dropped while work was pending",
                          "Remy won't repeat your request. A reply that arrives can still appear in Home.",
                          "stop_turn", "Stop work")


def sources_from_reply(value: object) -> tuple[VoiceSource, ...]:
    if not isinstance(value, list):
        return ()
    sources: dict[str, VoiceSource] = {}
    for entry in value[:12]:
        if not isinstance(entry, dict):
            continue
        url = entry.get("url")
        if not isinstance(url, str):
            continue
        if len(url) > 2048 or any(char.isspace() or ord(char) < 32 or char == "\\" for char in url):
            continue
        try:
            parts = urlsplit(url)
            host = (parts.hostname or "").rstrip(".")
            if (parts.scheme != "https" or parts.username is not None
                    or parts.port is not None and parts.port != 443
                    or host.endswith((".localhost", ".local", ".internal", ".test", ".invalid", ".onion"))):
                continue
            try:
                address = ipaddress.ip_address(host)
                if not address.is_global or address.is_multicast:
                    continue
            except ValueError:
                if not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}", host):
                    continue
        except ValueError:
            continue
        at = entry.get("checked_at")
        checked_at = int(at) if type(at) in (int, float) and 0 < at < 253402300800000 and math.isfinite(at) else None
        sources.setdefault(url, VoiceSource(host, url, checked_at))
    return tuple(sources.values())
