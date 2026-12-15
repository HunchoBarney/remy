"""Voice on this PC: "Hey Remy" (Vosk), a GPT-Live session through jarvis-keys
(WebRTC, aiortc) with echo cancellation, and the hand-off of each spoken
request to the brain over the node's own socket. See README "Voice"."""

import re

_CORRECTION = re.compile(r"(?:no(?:pe)?|not that|wrong|actually|i meant|instead|correction|wait(?=[,!]))"
                         r"(?=$|[,.!:?\s])[,.:!?]?\s*", re.I)


def is_stop(text: str) -> bool:
    return bool(re.fullmatch(r"(?:(?:hey remy|remy|please|no|actually|wait)[, ]+)*(?:stop|cancel)"
                             r"(?:[, ]+(?:it|that|this|now|please|right now))?[.!?\s]*", text.strip(), re.I))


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
