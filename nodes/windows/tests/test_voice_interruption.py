from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest
from conftest import NOTEPAD, FakeDesktop, make_toolbox, run
from test_protocol import session
from test_voice_recovery import local, talk, until

from remy_windows.policy import Focus
from remy_windows.tools import Call
from remy_windows.voice import live, recovery
from remy_windows.voice.run import attach

CLICK = {"action": {"type": "click", "x": 10, "y": 20}}


def speak(v, key, text):
    v._receive(live.InputTranscript(text))
    v._receive(live.Delegation(key))


@pytest.mark.parametrize("early", [False, True])
@pytest.mark.parametrize("intent,words", [
    ("stop", "Sorry, stop."),
    ("stop", "Um, could you please cancel that?"),
    ("stop", "Excuse me, Remy, stop right now."),
    ("stop", "Sorry, scratch that."),
    ("stop", "Okay, stop."),
    ("stop", "Would you stop doing that?"),
    ("stop", "Please cancel this request."),
    ("change", "Sorry, change the selection to blue."),
    ("change", "Sorry, change it to the blue one instead."),
    ("change", "Um, I meant the blue one."),
    ("change", "Could you use the blue one instead?"),
    ("change", "Would you mind picking the larger option instead?"),
    ("change", "Oops, replace it with the narrow one."),
    ("change", "Can we switch the current choice to amber?"),
    ("change", "Please go with the other option."),
    ("change", "I'd prefer the narrow one instead, please."),
    ("change", "Can you pick amber rather than red?"),
    ("change", "Go for the striped one instead, thanks!"),
    ("change", "Wait, I mean the other row."),
    ("change", "Sorry, switch to the purple one."),
    ("change", "Could you switch it over to green?"),
    ("change", "Tap the small one instead."),
    ("change", "Not the red one, the blue one."),
    ("change", "Select orange, not green."),
    ("change", "On second thought, use the other row."),
    ("change", "Let's use the smaller one instead."),
    ("ordinary", "Actually, what is a haiku?"),
    ("ordinary", "Actually, separately, tell me a joke."),
    ("ordinary", "Well, actually, could you explain why ice floats?"),
    ("ordinary", "No worries, give me a weather update."),
    ("ordinary", "Actually, on a different note, write a short poem."),
    ("ordinary", "Sorry, don't stop."),
    ("ordinary", "Please cancel the dentist appointment."),
    ("ordinary", "Type the words 'please stop' in my draft."),
    ("ordinary", "What's another word for instead?"),
    ("ordinary", "Actually, could you open my calendar?"),
    ("ordinary", "Actually, I have a different question."),
    ("ordinary", "Actually, cancel the lunch meeting."),
    ("ordinary", "Actually, keep going."),
    ("ordinary", "No, actually, what is an anagram?"),
    ("ordinary", "Could you explain how to change it to blue?"),
    ("ordinary", "Please don't use the next one instead."),
    ("ordinary", "No changes needed."),
    ("ordinary", "Actually, change of subject: how is the weather?"),
    ("ordinary", "Sorry, I meant to ask you what a sonnet is."),
    ("ordinary", "Type the words use the blue one instead."),
    ("ordinary", "The joke was not funny."),
])
def test_only_a_confirmed_change_or_stop_retires_the_pending_goal(monkeypatch, early, intent, words):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                speak(v, "A", "select the red card")
                await brain.until(lambda: brain.messages("request"))
                if early:
                    v._receive(live.Delegation("B"))
                    await asyncio.sleep(.047)
                    assert not brain.messages("stop") and len(brain.messages("request")) == 1
                    v._receive(live.InputTranscript(words))
                else:
                    speak(v, "B", words)
                if intent == "stop":
                    assert not v.working and not transport.relay.sending
                    await brain.until(lambda: brain.messages("stop"))
                else:
                    await brain.until(lambda: brain.messages("request", "B"))
                assert brain.messages("stop") == ([] if intent == "ordinary" else [{"type": "stop", "run": "A"}])
                expected = {"type": "request", "id": "B", "text": words, "via": "voice"}
                if intent == "change":
                    expected["revises"] = "A"
                assert brain.messages("request")[1:] == ([] if intent == "stop" else [expected])
                old = await brain.run_call("computer", CLICK, run="A")
                if intent == "ordinary":
                    assert old["ok"] and desktop.actions == [("click", 10, 20, "left", 1)]
                else:
                    assert old["code"] == "stopped" and not desktop.actions
                await brain.send({"type": "reply", "id": "A", "text": "old reply"})
                if intent != "stop":
                    await brain.send({"type": "reply", "id": "B", "text": "second reply"})
                await until(lambda: not v.working)
                said = [m["content"] for m in transport.sent if "content" in m]
                assert said == {"ordinary": ["old reply", "second reply"], "change": ["second reply"], "stop": []}[intent]
    run(body())


@pytest.mark.parametrize("order", ["first", "inside", "last"])
@pytest.mark.parametrize("prefix,suffix,change", [
    ("Actually, wh", "at is an eclipse?", False),
    ("No wor", "ries, how long is a marathon?", False),
    ("Actually, se", "parately, tell me a joke.", False),
    ("Actually,", " what's the time?", False),
    ("No", " worries, where is Porto?", False),
    ("Actually, se", "lect the teal one.", True),
    ("Sor", "ry, replace that with the third one.", True),
    ("Could you use the small one", " instead?", True),
    ("Please cancel", " the meeting.", False),
    ("Actually, can you op", "en the calendar?", False),
    ("Please ", "swap the choice for the next one.", True),
    ("No, actually, wh", "y is the sky blue?", False),
    ("Could you type 'choose amber instead", "' into my notes?", False),
    ("Actually, change", " of subject: tell me a joke.", False),
])
def test_ambiguous_words_hold_an_existing_preview_until_the_intent_is_clear(monkeypatch, order, prefix, suffix, change):
    async def body():
        async with session() as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                await talk(v)
                speak(v, "A", "choose the left card")
                await brain.until(lambda: brain.messages("request"))
                node.toolbox.GLIDE_S = .05
                old = await brain.call("computer", CLICK, run="A")
                await brain.until(lambda: surface.cursors)
                if order == "first":
                    v._receive(live.Delegation("B"))
                v._receive(live.InputTranscript(prefix))
                if order == "inside":
                    v._receive(live.Delegation("B"))
                await asyncio.sleep(.13)
                assert node.calls[old][0].held and not desktop.actions and not brain.messages("stop")
                assert len(brain.messages("request")) == 1
                v._receive(live.InputTranscript(suffix))
                if order == "last":
                    v._receive(live.Delegation("B"))
                await brain.until(lambda: brain.messages("request", "B"))
                request, = brain.messages("request", "B")
                assert request["text"] == prefix + suffix and not v.heard
                if change:
                    assert request["revises"] == "A" and old not in node.calls
                    assert brain.messages("stop") == [{"type": "stop", "run": "A"}] and not desktop.actions
                else:
                    assert "revises" not in request and not brain.messages("stop")
                    assert (await brain.result(old))["ok"] and desktop.actions == [("click", 10, 20, "left", 1)]
    run(body())


def test_an_undelegated_fragment_only_pauses_its_own_input_and_rechecks_the_target(monkeypatch):
    async def body():
        async with session() as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                await talk(v)
                speak(v, "A", "select the left one")
                await brain.until(lambda: brain.messages("request"))
                v._receive(live.InputTranscript("Um, actu"))
                old = await brain.call("computer", CLICK, run="A")
                await brain.until(lambda: surface.cursors)
                assert node.calls[old][0].held and not desktop.actions
                assert (await brain.run_call("media", {"key": "mute"}, run="other"))["ok"]
                desktop.label = "Different button"
                assert (await brain.result(old))["code"] == "target_changed"
                assert desktop.actions == [("media", "mute")] and not brain.messages("stop")
                assert len(brain.messages("request")) == 1
    run(body())


@pytest.mark.parametrize("prefix,tail", [
    ("Sorry, change the selection", " to jade."),
    ("Could you use the other blue one", " instead?"),
    ("Would you please pick the", " other option instead?"),
])
def test_a_choice_that_might_be_a_replacement_stays_reversible_across_a_longer_pause(monkeypatch, prefix, tail):
    async def body():
        sent, stopped, holds = [], [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            v.hold_run = lambda key, held: holds.append((key, held))
            await talk(v)
            speak(v, "A", "choose the red one")
            speak(v, "B", prefix)
            await asyncio.sleep(.35)
            assert holds == [("A", True)] and len(sent) == 1 and not stopped
            v._receive(live.InputTranscript(tail))
            assert stopped == ["A"] and sent[1:] == [("B", prefix + tail)]
    run(body())


@pytest.mark.parametrize("suffix,expected", [("parately, what is a comet?", True), ("lect the blue one.", False)])
def test_approval_during_a_hold_cannot_cross_to_another_target(monkeypatch, suffix, expected):
    async def body():
        async with session("hold") as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                await talk(v)
                speak(v, "A", "send this draft")
                await brain.until(lambda: brain.messages("request"))
                answers = []
                surface.ask = lambda *args: answers.append(args[-1])
                desktop.label = "Send"
                old = await brain.call("computer", CLICK, run="A")
                await brain.until(lambda: answers)
                speak(v, "B", "Actually, se")
                answers[0](True)
                await asyncio.sleep(.06)
                assert not desktop.actions and not brain.messages("stop")
                v._receive(live.InputTranscript(suffix))
                await brain.until(lambda: brain.messages("request", "B"))
                if expected:
                    assert (await brain.result(old))["ok"] and len(desktop.actions) == 1
                else:
                    assert not desktop.actions and old not in node.calls
                    next_call = await brain.call("computer", CLICK, run="B")
                    await brain.until(lambda: len(answers) == 2)
                    answers[1](False)
                    assert not (await brain.result(next_call))["ok"] and not desktop.actions
    run(body())


@pytest.mark.parametrize("suffix", ["at is an eclipse?", "ich color was chosen?"])
def test_an_ordinary_reply_paused_mid_fragment_is_delivered_exactly_once(monkeypatch, suffix):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as v:
            transport = await talk(v)
            speak(v, "A", "choose a color")
            speak(v, "B", "Actually, wh")
            v.reply("A", "first reply")
            assert not transport.sent
            v._receive(live.InputTranscript(suffix))
            await until(lambda: len(sent) == 2)
            v.reply("B", "second reply")
            assert [m["content"] for m in transport.sent] == ["first reply", "second reply"]
    run(body())


def test_a_terminal_reply_does_not_release_pending_or_future_input(monkeypatch):
    async def body():
        async with session() as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                speak(v, "A", "choose the left card")
                await brain.until(lambda: brain.messages("request"))
                speak(v, "B", "Actually, wh")
                old = await brain.call("computer", CLICK, run="A")
                await brain.until(lambda: surface.cursors)
                assert node.calls[old][0].held and not desktop.actions
                await brain.send({"type": "reply", "id": "A", "text": "first reply"})
                await brain.until(lambda: old not in node.calls)
                assert not transport.sent and not desktop.actions
                assert (await brain.run_call("computer", CLICK, run="A"))["code"] == "stopped"
                v._receive(live.InputTranscript("at was your answer?"))
                await brain.until(lambda: brain.messages("request", "B"))
                assert [m["content"] for m in transport.sent] == ["first reply"]
                assert not desktop.actions and not brain.messages("stop")
    run(body())


@pytest.mark.parametrize("private,quiet", [(False, False), (True, False), (False, True)])
def test_a_live_drop_during_a_deferred_answer_does_not_lose_it_or_leave_a_phantom_run(monkeypatch, private, quiet):
    async def body():
        async with local(monkeypatch) as v:
            transport = await talk(v)
            speak(v, "A", "give me a fact")
            speak(v, "B", "Actually, wh")
            v.reply("A", "first reply", private=private, quiet=quiet)
            assert not transport.sent
            v._interrupt(recovery.DROP_PENDING)
            assert not v.working and not v._pending and not v._held_run
            assert v.view.answer == (None if private or quiet else recovery.VoiceAnswer("first reply"))
            assert not transport.sent
    run(body())


def test_a_failed_held_reply_cannot_submit_new_speech_through_a_closed_session(monkeypatch):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as v:
            transport = await talk(v)
            speak(v, "A", "give me a fact")
            speak(v, "B", "Actually, wh")
            v.reply("A", "first reply")
            transport.send_error = True
            v._receive(live.InputTranscript("at is a noun?"))
            assert v.session is None and not v.working and not v._submitted
            assert sent == [("A", "give me a fact")]
    run(body())


def test_a_hold_arriving_inside_the_final_target_check_requires_a_fresh_check():
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            assert node.request("A", "choose a card")
            await brain.until(lambda: brain.messages("request"))
            inspected = []

            def change_during_check():
                inspected.append(desktop.label)
                if len(inspected) == 2:
                    node.hold_voice("A", True)

            desktop.on_window_at = change_during_check
            old = await brain.call("computer", CLICK, run="A")
            await brain.until(lambda: len(inspected) == 2)
            assert not desktop.actions
            desktop.label = "Different target"
            node.hold_voice("A", False)
            assert (await brain.result(old))["code"] == "target_changed"
            assert inspected == ["Test control", "Test control", "Different target"] and not desktop.actions
    run(body())


def test_a_hold_in_the_middle_of_a_press_sequence_never_replays_partial_input(monkeypatch):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            assert node.request("A", "double click")
            await brain.until(lambda: brain.messages("request"))
            observed = []

            def interrupted_click(x, y, button, count, stopped):
                desktop.actions.append(("first", x, y))
                node.hold_voice("A", True)
                observed.append(stopped())
                node.hold_voice("A", False)
                observed.append(stopped())

            monkeypatch.setattr(desktop, "click", interrupted_click)
            result = await brain.run_call("computer", {"action": {"type": "double_click", "x": 10, "y": 20}}, run="A")
            assert result["code"] == "stopped" and result["completion"] == "unknown" and result["unsure"] is True
            assert observed == [True, True] and desktop.actions == [("first", 10, 20)]
    run(body())


@pytest.mark.parametrize("interruption", ["stop", "hold", "changed"])
def test_a_hold_or_stop_during_keyboard_revalidation_also_guards_restoring_focus(monkeypatch, interruption):
    async def body():
        desktop = FakeDesktop()
        desktop.focused = Focus("Send", "Button")
        box = make_toolbox(desktop=desktop)
        ready = asyncio.Event()
        ready.set()
        action = {"type": "keypress", "keys": ["enter"]}
        call = Call("c", "computer", {"action": action}, run="A", ready=ready)
        inspected = []

        def inspect(hwnd):
            inspected.append(hwnd)
            if len(inspected) == 1:
                if interruption == "stop":
                    call.stopped = True
                else:
                    ready.clear()
            elif interruption == "changed":
                return replace(NOTEPAD, title="Another draft")
            return NOTEPAD

        async def approve(_):
            desktop.front = None
            monkeypatch.setattr(desktop, "window_info", inspect)
            return True

        task = asyncio.create_task(box.run(call, approve))
        await until(lambda: inspected)
        assert not desktop.actions
        ready.set()
        result = await task
        if interruption == "hold":
            assert result.ok and desktop.actions == [("focus", NOTEPAD.hwnd), ("press", ("enter",))]
        else:
            assert result.code == ("stopped" if interruption == "stop" else "target_changed")
            assert result.completion == "not_applied" and not desktop.actions
    run(body())


@pytest.mark.parametrize("order", ["transcript", "delegated", "split"])
@pytest.mark.parametrize("words,joined", [
    ("It's the red one that needs to be selected.", True),
    ("The one I want is the red tile.", True),
    ("Select the red tile, please.", True),
    ("Could you select the red tile on this window?", True),
    ("Pick the red one.", True),
    ("Choose the red tile.", True),
    ("Click the red one, please.", True),
    ("I'd like the red tile picked.", True),
    ("It's the red tile that needs to be tapped.", True),
    ("Pick the blue one.", False),
    ("Open the red tile.", False),
    ("Select the red tile again.", False),
    ("Click the red tile one more time.", False),
    ("Wait, is that the red one?", False),
    ("Actually, is the red tile on the left?", False),
    ("No, does it matter?", False),
    ("It's going to rain later.", False),
    ("Also select the blue tile.", False),
    ("Don't select the red tile.", False),
])
def test_restating_the_pending_goal_keeps_it_running_once(monkeypatch, order, words, joined):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                speak(v, "A", "Select the red tile on this window.")
                await brain.until(lambda: brain.messages("request"))
                if order == "delegated":
                    v._receive(live.Delegation("B"))
                    await asyncio.sleep(.047)
                    v._receive(live.InputTranscript(words))
                elif order == "split":
                    v._receive(live.InputTranscript(words[:9]))
                    v._receive(live.Delegation("B"))
                    await asyncio.sleep(.047)
                    v._receive(live.InputTranscript(words[9:]))
                else:
                    speak(v, "B", words)
                if joined:
                    await until(lambda: "B" not in v.working)
                    await asyncio.sleep(.3)
                else:
                    await brain.until(lambda: brain.messages("request", "B"))
                assert not brain.messages("stop")
                assert brain.messages("request")[1:] == ([] if joined else [
                    {"type": "request", "id": "B", "text": words, "via": "voice"}])
                assert (await brain.run_call("computer", CLICK, run="A"))["ok"]
                assert desktop.actions == [("click", 10, 20, "left", 1)]
                await brain.send({"type": "reply", "id": "A", "text": "Red selected."})
                await until(lambda: any(m.get("content") == "Red selected." for m in transport.sent))
                notes = [m for m in transport.sent if m.get("delegation_id") == "B"]
                assert bool(notes) == joined and all(m["type"] == live.THINKING for m in notes)
    run(body())


@pytest.mark.parametrize("order", ["transcript", "delegated", "split"])
@pytest.mark.parametrize("words,replaced", [
    ("The one I want is the blue tile.", True),
    ("It's the blue one that needs to be selected.", True),
    ("It's the blue one.", True),
    ("The one I want is blue.", True),
    ("I want the blue tile selected.", True),
    ("The green tile is the one I'd like.", True),
    ("The blue one needs to be tapped.", True),
    ("It's the right one.", False),
    ("It's the correct one.", False),
    ("The one I want is the right tile.", False),
    ("Select the blue tile.", False),
    ("I want the blue tile too.", False),
    ("The one I want is not the blue tile.", False),
    ("Is the blue tile the one I want?", False),
    ("It's the blue one that needs to be opened.", False),
])
def test_naming_a_different_target_for_the_pending_goal_replaces_it(monkeypatch, order, words, replaced):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                await talk(v)
                speak(v, "A", "Select the red tile on this window.")
                await brain.until(lambda: brain.messages("request"))
                if order == "delegated":
                    v._receive(live.Delegation("B"))
                    await asyncio.sleep(.047)
                    v._receive(live.InputTranscript(words))
                elif order == "split":
                    v._receive(live.InputTranscript(words[:9]))
                    v._receive(live.Delegation("B"))
                    await asyncio.sleep(.047)
                    v._receive(live.InputTranscript(words[9:]))
                else:
                    speak(v, "B", words)
                await brain.until(lambda: brain.messages("request", "B"))
                expected = {"type": "request", "id": "B", "text": words, "via": "voice"}
                if replaced:
                    expected["revises"] = "A"
                assert brain.messages("request")[1:] == [expected]
                assert brain.messages("stop") == ([{"type": "stop", "run": "A"}] if replaced else [])
                old = await brain.run_call("computer", CLICK, run="A")
                if replaced:
                    assert old["code"] == "stopped" and not desktop.actions
                else:
                    assert old["ok"] and desktop.actions == [("click", 10, 20, "left", 1)]
    run(body())
