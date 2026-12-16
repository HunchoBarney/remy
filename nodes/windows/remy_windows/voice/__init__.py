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
_NEEDS_TARGET = re.compile(r"(?:\b(?:a|an|the|my|your|our|to|on|in|from|with|of|and|or|called|named|marked|labelled|labeled)|"
                           r"^(?:please|can you|would you|could you)|"
                           r"^(?:please )?(?:choose|select|pick|use|open|click|press|switch|move|change|make|go|take))$", re.I)
_DESCRIPTION = re.compile(r"\b(?:a|an|the|my|your|our|this|that|another)\s+[\w'-]+$", re.I)
_NEW_REQUEST = re.compile(r"(?:(?:hey )?remy|please|also|now|can you|could you|would you|"
                          r"what|when|where|who|how|why|tell|show|open|close|start|find|search|set|type|check|"
                          r"schedule|write|play|switch|shift|read|send|create|add|rename|delete|launch)\b", re.I)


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


def needs_target(text: str) -> bool:
    text = text.strip()
    cue = _CORRECTION.match(text)
    if not cue or is_rejection(text):
        return False
    rest = text[cue.end():].rstrip(" \t\r\n,;:.!?")
    return not rest or bool(_NEEDS_TARGET.search(rest))


def describing_target(text: str) -> bool:
    return bool(_DESCRIPTION.search(text))


def starts_new_turn(previous: str, delta: str) -> bool:
    if not is_correction(previous) or not (word := delta.strip()):
        return False
    if word.casefold().startswith("instead of ") or word.casefold().rstrip(".!?") in ("please", "now", "instead"):
        return False
    if is_stop(word) or is_rejection(word) or is_correction(word):
        return True
    joined = previous[-1].isalnum() and delta[0].isalnum()
    return (joined or not needs_target(previous)) and bool(_NEW_REQUEST.match(word))
