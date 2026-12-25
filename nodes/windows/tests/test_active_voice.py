from __future__ import annotations

import asyncio
import time

import pytest
from conftest import run
from test_protocol import session
from test_voice_recovery import local, talk, until

from remy_windows import node as node_module
from remy_windows.voice import live, recovery, voice
from remy_windows.voice.run import attach


def say(instance, request, *parts):
    for part in parts:
        instance._receive(live.InputTranscript(part))
    instance._receive(live.Delegation(request))


def test_immediate_correction_stops_only_the_old_goal_and_keeps_the_same_conversation(monkeypatch):
    async def body():
        async with session("hold") as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                v._receive(live.InputTranscript("pick the red one"))
                assert not brain.messages("request") and not desktop.actions
                v._receive(live.Delegation("del_original"))
                await brain.until(lambda: brain.messages("request"))
                desktop.label = "Send"
                held = await brain.call("computer", {"action": {"type": "click", "x": 1, "y": 2}}, run="del_original")
                await brain.asking(held)
                say(v, "del_2", ".", "No, ", "the blue one instead.")
                v._receive(live.Delegation("del_2"))
                assert held not in node.calls and held in surface.closed
                await brain.until(lambda: len(brain.messages("request")) == 2)
                frames = [m for m in brain.received if m["type"] in ("request", "stop")]
                assert frames == [
                    {"type": "request", "id": "del_original", "text": "pick the red one", "via": "voice"},
                    {"type": "stop", "run": "del_original"},
                    {"type": "request", "id": "del_2", "text": "No, the blue one instead.",
                     "via": "voice", "revises": "del_original"},
                ]
                await brain.send({"type": "reply", "id": "del_original", "text": "obsolete"})
                await brain.send({"type": "reply", "id": "del_2", "text": "new answer"})
                await until(lambda: not v.working)
                assert v.session.transport is transport and transport.relay.sending
                assert [m["content"] for m in transport.sent if m.get("delegation_id") == "del_2"] == ["new answer"]
                assert all(m.get("content") != "obsolete" for m in transport.sent)
                assert not desktop.actions
    run(body())


@pytest.mark.parametrize("parts", [("Stop!",), ("can", "cel"), ("please ", "stop that."), ("Actually stop.",)])
def test_delegated_stop_takes_the_local_path_without_a_second_task(monkeypatch, parts):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            transport = await talk(v)
            say(v, "first", "pick red")
            say(v, "second", *parts)
            assert stopped == ["first"] and sent == [("first", "pick red")]
            assert not transport.relay.sending and not v.working and v.session is None
    run(body())


def test_undelivered_or_ambiguous_speech_cannot_cancel_or_authorize_work(monkeypatch):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "one", "pick yellow")
            v._receive(live.InputTranscript("stop"))
            assert not stopped and len(sent) == 1
            say(v, "two", "watch duration?")
            say(v, "three", "I meant green")
            assert not stopped and sent == [("one", "pick yellow"), ("two", "stopwatch duration?"),
                                            ("three", "I meant green")]
    run(body())


@pytest.mark.parametrize("over_playback", [True, False])
def test_no_interrupts_one_active_run_without_turning_the_rejection_into_a_new_task(monkeypatch, over_playback):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            transport = await talk(v)
            say(v, "first", "choose the long one")
            if over_playback:
                v._barge("no")
            else:
                say(v, "negative", "No.")
            assert stopped == ["first"] and sent == [("first", "choose the long one")]
            assert not v.working and v.session.transport is transport and transport.relay.sending
            say(v, "second", "I meant the short one")
            assert sent[-1] == ("second", "I meant the short one") and stopped == ["first"]
    run(body())


def test_echo_and_bare_approval_stay_out_of_the_active_turn(monkeypatch):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            transport = await talk(v)
            say(v, "one", "make a draft")
            v.engine.playback.last_sound = time.monotonic()
            v._receive(live.InputTranscript("Actually, publish it"))
            assert not v.heard and v.counts["dropped"] == 1
            v.engine.playback.last_sound = 0
            v.asking = lambda: True
            say(v, "two", "Yes, ", "send it.")
            assert not stopped and sent == [("one", "make a draft")]
            assert transport.sent[-1]["content"] == voice.TAP_NOTE
            v._barge("stop")
            assert stopped == ["one"] and not transport.relay.sending
    run(body())


def test_idle_stops_the_relay_and_updates_the_indicator_without_another_provider_event(monkeypatch):
    async def body():
        sent, views = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as v:
            v.show = views.append
            transport = await talk(v)
            assert views[-1].mic_live
            v.last_activity -= voice.LISTEN_FOR + 1
            v._close_if_idle()
            assert v.gated and not transport.relay.sending and not views[-1].mic_live
            assert views[-1].state == "idle" and v.wake_worker.listening
            say(v, "late", "do not act")
            assert not v.working and not sent
            v.listen_now()
            assert views[-1].mic_live
            say(v, "new", "new request")
            assert sent == [("new", "new request")]
    run(body())


def test_empty_delegation_rejects_whitespace_and_late_dismissal(monkeypatch):
    async def body():
        sent = []
        async with local(monkeypatch, lambda *args: sent.append(args) or True) as v:
            await talk(v)
            v._receive(live.Delegation("empty"))
            v._receive(live.InputTranscript(" "))
            v._receive(live.InputTranscript("."))
            await until(lambda: v.view.issue is recovery.EMPTY)
            v.listen_now()
            v._receive(live.Delegation("late"))
            v._receive(live.InputTranscript("not talking to you"))
            await until(lambda: v.session is None)
            assert not sent
    run(body())


@pytest.mark.parametrize("prefix,tail", [
    ("Actually,", " use gray"), ("I meant", " the other page"), ("I meant ", "the other page"), ("", "No use blue"),
])
def test_corrections_straddling_delegation_are_one_request(monkeypatch, prefix, tail):
    async def body():
        sent, stopped, holds = [], [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            v.hold_run = lambda key, held: holds.append((key, held))
            await talk(v)
            say(v, "first", "use the red one")
            say(v, "next", prefix)
            assert len(sent) == 1 and not stopped and holds == [("first", True)]
            v._receive(live.InputTranscript(tail))
            assert stopped == ["first"] and holds == [("first", True), ("first", False)]
            await until(lambda: len(sent) > 1)
            v._receive(live.Delegation("next"))
            assert sent == [("first", "use the red one"), ("next", prefix + tail)]
            assert stopped == ["first"] and v.working == {"next"}
    run(body())


def test_a_trailing_politeness_fragment_does_not_swallow_a_correction_or_rewrite_dictation(monkeypatch):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "first", "pick red")
            say(v, "next", " please.", "No, blue instead")
            say(v, "more", "Type this sentence. ", "Actually, use green.")
            assert stopped == ["first"]
            assert sent[1:] == [("next", "No, blue instead"), ("more", "Type this sentence. Actually, use green.")]
    run(body())


@pytest.mark.parametrize("prefix,tail", [("St", "op"), ("please c", "ancel"), ("", "stop"), ("", "cancel it")])
def test_delegation_during_an_unfinished_stop_does_not_dispatch_a_fragment(monkeypatch, prefix, tail):
    async def body():
        sent, stopped, holds = [], [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            v.hold_run = lambda key, held: holds.append((key, held))
            transport = await talk(v)
            say(v, "first", "select red")
            say(v, "next", prefix)
            assert not stopped and sent == [("first", "select red")] and holds == [("first", True)]
            v._receive(live.InputTranscript(tail))
            if (prefix + tail).casefold() == "please cancel":
                await asyncio.sleep(.055)
                assert not stopped and holds == [("first", True)]
            else:
                assert v._resend.when() - v.loop.time() < 0.05
            await until(lambda: stopped)
            assert stopped == ["first"] and sent == [("first", "select red")]
            assert not transport.relay.sending
    run(body())


@pytest.mark.parametrize("prefix,tail", [("I mea", "nt blue"), ("Act", "ually green"), ("No", ", blue"),
                                         ("Nope", ", green")])
def test_a_delegation_inside_a_cue_keeps_the_whole_correction(monkeypatch, prefix, tail):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "first", "select red")
            say(v, "next", prefix)
            assert not stopped and sent == [("first", "select red")]
            if prefix in ("No", "Nope"):
                await until(lambda: stopped)
            v._receive(live.InputTranscript(tail))
            await until(lambda: len(sent) == 2)
            assert sent[-1] == ("next", prefix + tail) and stopped == ["first"]
    run(body())


@pytest.mark.parametrize("prefix,tail", [("No", "w tell me the time"), ("St", "art a timer")])
def test_neighboring_tokens_are_not_an_interruption(monkeypatch, prefix, tail):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "first", "select red")
            say(v, "next", prefix)
            v._receive(live.InputTranscript(tail))
            await until(lambda: len(sent) == 2)
            assert sent[-1] == ("next", prefix + tail) and not stopped
    run(body())


@pytest.mark.parametrize("prefix,events,expected", [
    ("Actually, the", [(0.06, " blue one.")], "Actually, the blue one."),
    ("Actually,", [(0.035, " the blue one."), (0.04, None)], "Actually, the blue one."),
    ("Actually,", [(0.03, " the blue"), (0.06, " one.")], "Actually, the blue one."),
    ("I meant the blue", [(0.045, " one"), (0.04, None)], "I meant the blue one"),
    ("No, select the", [(0.22, " larger"), (0.04, None), (0.05, " card.")], "No, select the larger card."),
    ("Actually, use bl", [(0.05, "ue"), (0.06, " instead")], "Actually, use blue instead"),
    ("Actually, press", [(0.04, " Open.")], "Actually, press Open."),
    ("Actually, the bl", [(0.35, "ue one.")], "Actually, the blue one."),
    ("Actually, the blue", [(0.3, " one instead of red.")], "Actually, the blue one instead of red."),
    ("I meant open the Power", [(0.08, "Point file.")], "I meant open the PowerPoint file."),
    ("No, the row named", [(0.04, " Start.")], "No, the row named Start."),
    ("Actually, choose gray", [(0.04, " please.")], "Actually, choose gray please."),
])
def test_pending_target_stays_with_its_delegation_until_settled(monkeypatch, prefix, events, expected):
    async def body():
        async with session("hold") as (brain, node, surface, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                say(v, "A", "choose red")
                await brain.until(lambda: brain.messages("request"))
                desktop.label = "Send"
                old = await brain.call("computer", {"action": {"type": "click", "x": 1, "y": 2}}, run="A")
                await brain.asking(old)

                def stop(run):
                    node.stop_runs(run)
                    assert old not in node.calls and old in surface.closed and not v._submitted

                v.stop_run = stop
                say(v, "B", prefix)
                if prefix == "Actually,":
                    assert node.calls[old][0].held and v._submitted == {"A"} and not brain.messages("stop")
                else:
                    assert old not in node.calls and old in surface.closed and not v._submitted
                for delay, fragment in events:
                    await asyncio.sleep(delay)
                    v._receive(live.Delegation("C") if fragment is None else live.InputTranscript(fragment))
                await brain.until(lambda: len(brain.messages("request")) >= 2)
                assert old not in node.calls and old in surface.closed and v._submitted == {"B"}
                await asyncio.sleep(voice.TRAILING + 0.02)
                assert brain.messages("stop") == [{"type": "stop", "run": "A"}]
                assert brain.messages("request")[1:] == [
                    {"type": "request", "id": "B", "text": expected, "via": "voice", "revises": "A"}]
                assert v.working == {"B"} and not v.heard and v.view.issue is None
                assert transport.relay.sending and not desktop.actions
    run(body())


@pytest.mark.parametrize("words", ["Actually, the", "I meant select", "Instead, move to the"])
def test_missing_correction_target_asks_instead_of_sending_a_fragment(monkeypatch, words):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "A", "choose red")
            say(v, "B", words)
            assert stopped == ["A"]
            await until(lambda: v.view.issue is recovery.EMPTY)
            assert sent == [("A", "choose red")] and not v.working and not v.heard
    run(body())


@pytest.mark.parametrize("following", ["What's the weather?", "Open Calendar.", " show tomorrow's schedule"])
@pytest.mark.parametrize("early", [False, True])
def test_the_next_delegated_task_is_not_part_of_the_corrected_target(monkeypatch, following, early):
    async def body():
        async with session() as (brain, node, _, _):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                await talk(v)
                say(v, "A", "choose red")
                await brain.until(lambda: brain.messages("request"))
                say(v, "B", "Actually,")
                v._receive(live.InputTranscript(" the blue one"))
                if early:
                    v._receive(live.Delegation("C"))
                v._receive(live.InputTranscript(following))
                if not early:
                    v._receive(live.Delegation("C"))
                await brain.until(lambda: len(brain.messages("request")) >= 3)
                assert [(m["id"], m["text"], m.get("revises")) for m in brain.messages("request")] == [
                    ("A", "choose red", None), ("B", "Actually, the blue one", "A"), ("C", following.strip(), None)]
                assert brain.messages("stop") == [{"type": "stop", "run": "A"}]
                assert not v.heard and v.working == {"B", "C"}
    run(body())


def test_split_follow_up_waits_for_its_own_delegation(monkeypatch):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "A", "choose red")
            say(v, "B", "Actually, select blue")
            for delta in ("Op", "en", " Calendar."):
                v._receive(live.InputTranscript(delta))
            await until(lambda: len(sent) > 1)
            assert sent == [("A", "choose red"), ("B", "Actually, select blue")]
            assert v.heard == "Open Calendar."
            v._receive(live.Delegation("C"))
            assert sent[2:] == [("C", "Open Calendar.")] and stopped == ["A"]
    run(body())


def test_spoken_approval_cannot_be_joined_to_a_settling_correction(monkeypatch):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            transport = await talk(v)
            say(v, "A", "choose red")
            say(v, "B", "Actually, choose blue")
            v.asking = lambda: True
            say(v, "C", "Ye", "s, send it.")
            assert sent == [("A", "choose red"), ("B", "Actually, choose blue")] and stopped == ["A"]
            assert transport.sent[-1]["content"] == voice.TAP_NOTE and not v.heard
    run(body())


@pytest.mark.parametrize("words", ["Stop.", "No."])
def test_pending_replacement_can_still_be_withdrawn_before_submission(monkeypatch, words):
    async def body():
        sent, stopped = [], []
        async with local(monkeypatch, lambda *args: sent.append(args) or True, stop=stopped.append) as v:
            await talk(v)
            say(v, "A", "choose red")
            say(v, "B", "Actually, the blue one")
            say(v, "C", words)
            await asyncio.sleep(0.2)
            assert sent == [("A", "choose red")] and stopped == ["A"]
            assert not v.working and not v.heard
    run(body())


@pytest.mark.parametrize("event", ["tray", "reconnect", "unrelated"])
def test_a_settling_correction_is_bound_to_the_original_connection_and_scope(monkeypatch, event):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                say(v, "A", "select red")
                await brain.until(lambda: brain.messages("request"))
                say(v, "B", "Actually, select blue")
                await brain.until(lambda: brain.messages("stop"))
                assert not v._submitted and v.working == {"B"}
                if event == "reconnect":
                    await brain.close(1011)
                    await brain.until(lambda: node.state == "offline")
                    node.reconnect_now()
                    await brain.wait_connected(connects=2)
                    await brain.until(lambda: node.state == "connected")
                    v.retry_request()
                else:
                    await asyncio.to_thread(node.stop_runs, None if event == "tray" else "remote")
                await asyncio.sleep(voice.CORRECTION_QUIET + 0.1)
                assert not desktop.actions
                if event == "unrelated":
                    assert brain.messages("request")[1:] == [
                        {"type": "request", "id": "B", "text": "Actually, select blue", "via": "voice", "revises": "A"}]
                    assert transport.relay.sending
                else:
                    assert not v.working and v.in_flight is None and not transport.relay.sending
                    assert len(brain.messages("request")) == 1
                    if event == "tray":
                        assert brain.messages("stop") == [{"type": "stop", "run": "A"}, {"type": "stop"}]
                    else:
                        assert v.view.issue is recovery.LOST
    run(body())


def test_remote_stop_retires_only_the_matching_voice_work_and_ignores_a_late_answer(monkeypatch):
    async def body():
        async with session() as (brain, node, _, _):
            await brain.until(lambda: node.state == "connected")
            async with local(monkeypatch, node.request, stop=node.stop_runs) as v:
                attach(node, v)
                transport = await talk(v)
                say(v, "one", "open a window")
                say(v, "two", "look up the weather")
                await brain.until(lambda: len(brain.messages("request")) == 2)
                await brain.send({"type": "run.stopped", "id": "one"})
                await until(lambda: v.working == {"two"})
                await brain.send({"type": "reply", "id": "one", "text": "obsolete"})
                await brain.send({"type": "reply", "id": "two", "text": "cool"})
                await until(lambda: not v.working)
                assert [m["content"] for m in transport.sent] == ["cool"]
    run(body())


def test_a_same_socket_revision_uses_the_exact_last_stopped_opaque_id_once():
    async def body():
        async with session() as (brain, node, _, _):
            await brain.until(lambda: node.state == "connected")
            original = "barge_ffee78507cd208a3"
            assert node.request(original, "choose the second card")
            await brain.until(lambda: brain.messages("request", original))
            node.stop_runs(original)
            assert node.request("next", "I meant the other card")
            assert node.request("another", "Actually, use green")
            await brain.until(lambda: len(brain.messages("request")) == 3)
            assert [m.get("revises") for m in brain.messages("request")] == [None, original, None]
    run(body())


@pytest.mark.parametrize("reason", ["expired", "disconnect", "unrelated", "already_done", "internal", "global", "off"])
def test_revision_is_one_shot_and_only_for_a_recent_stopped_local_goal(monkeypatch, reason):
    async def body():
        async with session() as (brain, node, _, _):
            await brain.until(lambda: node.state == "connected")
            old = "rr_not_a_client_request" if reason == "internal" else "del_a-7"
            assert node.request(old, "select a card")
            await brain.until(lambda: brain.messages("request", old))
            if reason == "already_done":
                node._handle({"type": "reply", "id": old})
            node.stop_runs(None if reason == "global" else old)
            await brain.until(lambda: brain.messages("stop"))
            if reason == "expired":
                monkeypatch.setattr(node_module, "REVISION_S", 0)
            if reason == "disconnect":
                await brain.close(1011)
                await brain.until(lambda: node.state == "offline")
                node.reconnect_now()
                await brain.wait_connected(connects=2)
                await brain.until(lambda: node.state == "connected")
            if reason == "unrelated":
                assert node.request("independent", "tell me the weather")
                await brain.until(lambda: brain.messages("request", "independent"))
            if reason == "off":
                node.forget_voice_context()
            assert node.request("del_next", "I meant the third one")
            await brain.until(lambda: brain.messages("request", "del_next"))
            assert not any("revises" in message for message in brain.messages("request"))
    run(body())


def test_stop_before_queued_request_sends_nothing_to_revise():
    async def body():
        async with session() as (brain, node, _, _):
            await brain.until(lambda: node.state == "connected")
            async with node._send_lock:
                assert node.request("unsent", "pick red")
                await asyncio.sleep(0)
                node.stop_runs("unsent")
                assert node.request("new", "Actually, blue")
            await brain.until(lambda: brain.messages("request"))
            assert brain.messages("request") == [
                {"id": "new", "type": "request", "via": "voice", "text": "Actually, blue"}]
    run(body())
