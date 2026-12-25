"""Classify an interruption without changing the words sent to the brain."""

import re

_FILLERS = ("hey remy", "remy", "please", "hey", "sorry to interrupt", "sorry", "excuse me", "pardon me",
            "pardon", "oops", "um", "uh", "ah", "er", "hmm", "well", "could you", "would you", "can you",
            "will you", "would you mind", "could we", "can we", "let's")
_OPENERS = ("nope", "no", "actually", "wait", "on second thought")
_CUES = _OPENERS + ("not that", "wrong", "i meant", "i mean", "instead", "correction", "make that",
                    "i'd rather", "i would rather", "scratch that")
_FILLER = re.compile(rf"(?:{'|'.join(sorted(_FILLERS, key=len, reverse=True))}|um+|uh+|hmm+)\b[\s,;:!.-]*")
_CUE = re.compile(rf"({'|'.join(_CUES)})\b[\s,.!:?-]*")
_CONTROL = ("stop", "cancel", "never mind", "nevermind", "forget it", "don't do that")
_STOP = re.compile(rf"(?:(?:ok|okay|all right) )?(?:{'|'.join(_CONTROL)})"
                   r"(?: (?:it|that|this|doing (?:that|this)|what you(?:'re| are) doing|"
                   r"(?:the current|this|that) (?:task|step|request|action|command)))?"
                   r"(?: (?:right )?now)?(?: please| thanks| thank you)?")
_QUESTIONS = ("what", "why", "when", "where", "which", "whose", "how", "who", "is", "are", "do", "does",
              "did", "was", "were", "has", "have", "would", "can", "could", "will", "should", "tell me",
              "explain", "define", "describe", "give me", "show me", "do you know")
_SEPARATE = ("separately", "also", "by the way", "unrelated", "on another note", "on a different note",
             "different question", "another question", "new question", "one more thing", "in addition",
             "while you're at it", "meanwhile", "thanks", "thank you", "problem", "worries", "yes", "okay", "ok",
             "don't", "do not", "never", "not now", "not sure", "stop", "cancel", "keep", "continue", "carry on",
             "rush", "change of subject", "switch topics", "let me ask", "to ask", "type the word", "type the words")
_INDEPENDENT = re.compile(rf"(?:{'|'.join((*_QUESTIONS, *_SEPARATE))})\b")
_DICTATION = re.compile(r"""(?:type|enter|write|say|repeat|spell|dictate) (?:["'“‘]|(?:the |these )?(?:words?|sentence|phrase|text)\b)""")
_REPLACE = re.compile(r"(?:change|switch|replace|swap|set|adjust|move|turn|update) "
                      r"(?:(?:it|that|this|them)|(?:(?:the|my|our|that|this|your) )?(?:(?:current|selected|previous) )?"
                      r"(?:selection|choice|target|option|pick|item|one|color|colour|value|destination)) "
                      r"(?:over )?(?:to|for|with|into)\b")
_RETARGET = re.compile(r"(?:(?:change|switch|move) to (?:the|that|this) .+|make it (?:a|the) .+|"
                       r"(?:use|pick|select|choose|go with|i want) (?:the other|a different)) (?:one|option|choice)$")
_CONTRAST = re.compile(r"(?:(?:switch|change) from .+ to .+|"
                       r"not (?:the )?[\w'-]+(?: one)?, (?:the )?[\w'-]+(?: one)?)$")
_ALTERNATIVE = re.compile(r"(?:\b(?:instead(?: of\b.*)?|rather than\b.+|in place of\b.+)|, not .+)"
                          r"(?:,? (?:please|thanks|thank you))?$")
_SUBSTITUTE = re.compile(r"(?:choose|choosing|select(?:ing)?|click(?:ing)?|pick(?:ing)?|use|using|open|press|tap|"
                         r"go(?:ing)? (?:with|for)|i(?:'d| would)? (?:prefer|like|want)|take|try(?:ing)?|make|change|switch|"
                         r"replace|swap|move|set|adjust|turn|update|put|focus|highlight|mark|enter|type|"
                         r"(?:not )?(?:the|that|this))\b")
_STARTS = _CUES + _FILLERS + _CONTROL
_NEEDS_TARGET = re.compile(r"(?:\b(?:a|an|the|my|your|our|to|on|in|from|with|of|and|or|called|named|marked|labelled|labeled)|"
                           r"^(?:please|can you|would you|could you)|"
                           r"^(?:please )?(?:choose|select|pick|use|open|click|press|switch|move|change|make|go|take))$", re.I)
_DESCRIPTION = re.compile(r"\b(?:a|an|the|my|your|our|this|that|another)\s+[\w'-]+$", re.I)
_NEW_REQUEST = re.compile(r"(?:(?:hey )?remy|please|also|now|can you|could you|would you|"
                          r"what|when|where|who|how|why|tell|show|open|close|start|find|search|set|type|check|"
                          r"schedule|write|play|switch|shift|read|send|create|add|rename|delete|launch)\b", re.I)


def _strip_fillers(text: str) -> str:
    while match := _FILLER.match(text):
        text = text[match.end():]
    return text


def _parts(text: str) -> tuple[str, str]:
    text = " ".join(text.casefold().replace("’", "'").split()).strip(" ,;:.!?")
    text = _strip_fillers(text)
    cue = ""
    while (lead := _CUE.match(text)) and (not cue or cue in _OPENERS):
        cue = lead[1]
        text = _strip_fillers(text[lead.end():])
    return cue, text


def is_stop(text: str) -> bool:
    cue, body = _parts(text)
    if cue == "scratch that" and not body:
        return True
    if cue and cue not in _OPENERS:
        return False
    return bool(_STOP.fullmatch(body.replace(",", "")))


def may_name_object(text: str) -> bool:
    text = text.strip().casefold()
    return (not text.endswith((".", "!", "?")) and text not in ("stop", "cancel")
            and _parts(text)[1] in ("stop", "cancel"))


def partial_interrupt(text: str) -> bool:
    cue, body = _parts(text)
    if is_stop(text) or text.rstrip().endswith((".", "!", "?")):
        return False
    if not body:
        return True
    if not cue and _SUBSTITUTE.match(body) and _NEEDS_TARGET.search(body) and not _REPLACE.match(body):
        return True
    starts = _QUESTIONS + _SEPARATE if cue else _STARTS
    return any(start.startswith(body) and start != body for start in starts)


def is_rejection(text: str) -> bool:
    cue, body = _parts(text)
    return cue in ("no", "nope") and not body and not text.rstrip().endswith((",", ":"))


def correction_prefix(text: str) -> bool:
    cue, body = _parts(text)
    return bool(cue) and not body and not is_rejection(text) and not is_stop(text)


def is_correction(text: str) -> bool:
    cue, body = _parts(text)
    if not body or _INDEPENDENT.match(body) or _DICTATION.match(body) or is_stop(text) or partial_interrupt(text):
        return False
    if _REPLACE.match(body) or _RETARGET.match(body) or _CONTRAST.match(body):
        return True
    if _SUBSTITUTE.match(body) and _ALTERNATIVE.search(body):
        return True
    if cue == "no" and re.match(r"(?:(?:other|more|further) )?changes?\b", body):
        return False
    if cue in _OPENERS:
        if re.search(r"\b(?:could|would|can|will) (?:you|we)\b", text, re.I):
            return False
        return bool(_SUBSTITUTE.match(body)) or bool(
            not text.rstrip().endswith("?") and re.fullmatch(r"[\w'-]+(?: [\w'-]+){0,2}", body)
            and not _NEW_REQUEST.match(body) and not re.match(r"(?:i|we|you|there|it's)\b", body))
    return bool(cue)


def clear_revision(text: str) -> bool:
    if not is_correction(text):
        return False
    cue, body = _parts(text)
    return bool(text.rstrip().endswith((".", "!", "?")) or _REPLACE.match(body) or _ALTERNATIVE.search(body)
                or _SUBSTITUTE.match(body) or cue not in _OPENERS)


def needs_target(text: str) -> bool:
    _, body = _parts(text)
    return correction_prefix(text) or (is_correction(text) and bool(_NEEDS_TARGET.search(body)))


def describing_target(text: str) -> bool:
    return bool(_DESCRIPTION.search(text))


def pending_choice(text: str) -> bool:
    _, body = _parts(text)
    return bool(_SUBSTITUTE.match(body) and not _DICTATION.match(body) and (
        _NEEDS_TARGET.search(body) or _DESCRIPTION.search(body)
        or re.search(r"\b(?:it|that|this|one|selection|choice|target|option|item)$", body)))


_FUNCTION_WORDS = frozenset("""a an the this that these those it its it's that's there there's here is are was be been being am
i i'm i'd i'll me my mine we we're our you you're your one ones thing to of on in at for with from by as please thanks
thank kindly just really okay ok yeah yes so um uh hmm oh well hey remy sorry actually wait need needs needed want wants
wanted like would could can will should must have has had get got make sure do does said same""".split())
_REPEAT_OR_NEW = frozenset("""again twice thrice more another also too additional extra then and or but plus both all every
each after before next other else different instead rather not no never don't without except undo unselect deselect
uncheck stop cancel""".split())
_ACTIONS = frozenset("select click choose pick press open use tap highlight mark check".split())
_SAME_ACTION = {"chosen": "select", "chose": "select", "choose": "select", "pick": "select", "click": "select",
                "tap": "select", "tapped": "select", "tapping": "select", "press": "select", "mark": "highlight"}
_TARGET = r"the (?P<target>(?:[\w'-]+ ){0,2}?[\w'-]+)"
_DONE = r"(?:selected|chosen|picked|clicked|tapped|pressed)"
_WANT = r"(?:i|we)(?:'d| would)? (?:really )?(?:want|wanted|need|needed|meant|mean|like|prefer)"
_SPECIFIES = tuple(re.compile(p) for p in (
    rf"the one (?:that )?{_WANT}(?: {_DONE})? (?:is|was) (?:the )?(?P<target>(?:[\w'-]+ ){{0,2}}?[\w'-]+)",
    rf"{_WANT} {_TARGET}(?: {_DONE})?",
    rf"{_TARGET} (?:is|was) the one (?:that )?{_WANT}",
    rf"{_TARGET} (?:needs|has) to be {_DONE}",
    rf"(?:it's|it is|it should be) {_TARGET}(?: (?:that|which) (?:needs|has) to be {_DONE}| (?:that )?{_WANT})?"))
_GOAL = re.compile(r"(?P<action>[\w'-]+) (?:the|that|this) (?P<target>(?:[\w'-]+ ){1,2}?[\w'-]+)"
                   r"(?: (?:on|in|at|from|of|inside|under|near)\b.*)?")
_JUDGES = frozenset("right correct proper intend actual exact real usual current original good fine better best".split())


def _words(text: str) -> list[str]:
    stems = []
    for word in re.findall(r"[a-z0-9']+", text.casefold().replace("’", "'")):
        word = _SAME_ACTION.get(word, word)
        if word.endswith("s") and not word.endswith(("ss", "'s")) and len(word) > 3:
            word = word[:-1]
        for suffix in ("ing", "ed"):
            if word.endswith(suffix) and len(word) - len(suffix) >= 3:
                word = word[:-len(suffix)]
                break
        stems.append(_SAME_ACTION.get(word, word))
    return stems


def _about_goal(goal: str, text: str) -> tuple[list[str], list[str]] | None:
    said, wanted = _words(text), _words(goal)
    if not said or any(w in _REPEAT_OR_NEW or w.endswith("n't") for w in said):
        return None
    if any(w in ("and", "or", "then", "plus", "both", "all", "every") for w in wanted) or "," in goal.strip(" .!?"):
        return None
    _, body = _parts(text)
    if _INDEPENDENT.match(body) or _DICTATION.match(body):
        return None
    if text.rstrip().endswith("?") and not (body.split() or [""])[0] in _ACTIONS:
        return None
    return said, wanted


def restates(goal: str, text: str) -> bool:
    """True when text asks for the single pending goal again and adds no word the goal doesn't already have:
    no question, negation, repeat or added target. Select, pick, choose, click, tap and press count as one action.
    The caller keeps the goal running once instead."""
    if not (words := _about_goal(goal, text)):
        return False
    said, wanted = words
    content = {w for w in said if w not in _FUNCTION_WORDS}
    return bool(content) and content <= set(wanted) - _FUNCTION_WORDS and bool(content - _ACTIONS)


def retargets(goal: str, text: str) -> bool:
    """True only when text unambiguously replaces the single pending goal's target with another of the same kind:
    a statement of what the person wants ("The one I want is the blue tile.", "It's the blue one." while
    selecting the red tile) whose describing words take the place of the goal's: as many as the goal has, none
    shared with it, on the goal's own noun, "one", or nothing after "the one I want is". Judging words say whether
    the target is the intended one rather than describe another ("It's the right one."), so they are never enough;
    nor are instructions, questions, negation, repeats, added tasks or other actions. The caller then keeps the
    goal and sends the words as before."""
    if not _about_goal(goal, text) or restates(goal, text):
        return False
    _, body = _parts(text)
    body = re.sub(r",? (?:please|thanks|thank you)$", "", body.strip(" ,;:.!?"))
    match = next(filter(None, (p.fullmatch(body) for p in _SPECIFIES)), None)
    pending = _GOAL.fullmatch(_parts(goal)[1].strip(" ,;:.!?"))
    if not match or not pending or (action := _words(pending["action"])[:1]) == [] or action[0] not in _ACTIONS:
        return False
    if any(w in _ACTIONS and w != action[0] for w in _words(body)):
        return False
    *old, noun = _words(pending["target"])
    new = _words(match["target"])
    if new[-1] in (noun, "one"):
        new = new[:-1]
    elif not body.startswith("the one "):
        return False
    return (len(new) == len(old) and not set(new) & set(old)
            and not set(new) & (_FUNCTION_WORDS | _ACTIONS | _JUDGES))


def starts_new_turn(previous: str, delta: str) -> bool:
    if not is_correction(previous) or not (word := delta.strip()):
        return False
    if word.casefold().startswith("instead of ") or word.casefold().rstrip(".!?") in ("please", "now", "instead"):
        return False
    if is_stop(word) or is_rejection(word) or (_parts(word)[0] and is_correction(word)):
        return True
    joined = previous[-1].isalnum() and delta[0].isalnum()
    return (joined or not needs_target(previous)) and bool(_NEW_REQUEST.match(word))
