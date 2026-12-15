"""Voice on this PC: "Hey Remy" (Vosk), a GPT-Live session through jarvis-keys
(WebRTC, aiortc) with echo cancellation, and the hand-off of each spoken
request to the brain over the node's own socket. See README "Voice"."""

import re

_CUES = ("nope", "no", "not that", "wrong", "actually", "i meant", "instead", "correction")
_LEADS = ("hey remy", "remy", "please", "no", "actually", "wait")
_CORRECTION = re.compile(rf"(?:{'|'.join(_CUES)}|wait(?=[,!]))(?=$|[,.!:?\s])[,.:!?]?\s*", re.I)
_STOP = re.compile(rf"(?:(?:{'|'.join(_LEADS)})[, ]+)*(?:stop|cancel)"
                   r"(?:[, ]+(?:it|that|this|now|please|right now))?[.!?\s]*", re.I)
_STARTS = _CUES + tuple(f"{lead} {verb}".strip() for lead in ("", *_LEADS) for verb in ("stop", "cancel"))


def is_stop(text: str) -> bool:
    return bool(_STOP.fullmatch(text.strip()))


def partial_interrupt(text: str) -> bool:
    fragment = " ".join(text.casefold().replace(",", " ").split())
    return fragment in ("no", "nope") or bool(fragment) and any(
        cue.startswith(fragment) and cue != fragment for cue in _STARTS)


def is_rejection(text: str) -> bool:
    return bool(re.fullmatch(r"no(?:pe)?[.!?]?", text.strip(), re.I))


def correction_prefix(text: str) -> bool:
    return bool(_CORRECTION.fullmatch(text.strip())) and not is_rejection(text)


def is_correction(text: str) -> bool:
    text = text.strip()
    cue = _CORRECTION.match(text)
    if not cue:
        return False
    rest = text[cue.end():]
    return bool(rest) and not re.match(r"(?:stop|cancel|thanks|thank you|problem|worries|yes|okay|ok)\b", rest, re.I)
