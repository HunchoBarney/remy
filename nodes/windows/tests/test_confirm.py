"""Relayed confirms with the PC as requester (JARA-165's v3 shape): only a tap on this PC's prompt answers
yes, the answer echoes the action, a payment needs Windows Hello, and anything malformed, expired or unknown
fails closed."""

from __future__ import annotations

import asyncio
import ctypes
import time

import pytest
from conftest import run
from test_protocol import session

from remy_windows import node as node_module

TARGET, ACTION = "a" * 64, "0123456789abcdef" * 4


def confirm(**fields):
    message = {"type": "confirm", "id": "k1", "kind": "other", "remote": True,
               "prompt": "On your Mac: Send the email to Sam?", "device": "Mac", "target": TARGET, "action": ACTION,
               "tier": "ordinary", "expires_at": time.time() + 60}
    message.update(fields)
    return message


def answers(brain):
    return [{k: v for k, v in m.items()} for m in brain.messages("confirm.answer")]


@pytest.mark.parametrize("tap,yes", [("yes", True), ("no", False)])
def test_a_tap_answers_and_echoes_the_action(tap, yes):
    async def body():
        async with session(tap) as (brain, _, surface, _):
            await brain.send(confirm())
            await brain.until(lambda: brain.messages("confirm.answer"))
            assert answers(brain) == [{"type": "confirm.answer", "id": "k1", "yes": yes, "source": "tap", "action": ACTION}]
            assert surface.asked == [("confirm:k1", "On your Mac: Send the email to Sam?")]
    run(body())


def test_a_payment_is_declined_with_windows_hello_and_never_shown():
    async def body():
        async with session("yes") as (brain, _, surface, _):
            await brain.send(confirm(tier="payment", prompt="On your Mac: Pay $40 to Sam?"))
            await brain.until(lambda: brain.messages("confirm.answer"))
            assert answers(brain) == [{"type": "confirm.answer", "id": "k1", "yes": False, "action": ACTION}]
            assert surface.asked == [] and surface.notices and "Windows Hello" in surface.notices[0]
    run(body())


def test_an_expired_confirm_closes_and_a_late_tap_answers_nothing():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            taps = []
            surface.ask = lambda call_id, prompt, label, slot, answer: taps.append(answer)
            await brain.send(confirm(expires_at=time.time() + 0.4))
            await brain.until(lambda: "confirm:k1" in surface.closed, timeout=5)
            taps[0](True)
            await asyncio.sleep(0.3)
            assert answers(brain) == [] and node.confirms == {}
    run(body())


@pytest.mark.parametrize("fields", [
    {"expires_at": 1}, {"expires_at": time.time() - 5}, {"expires_at": None}, {"expires_at": "soon"},
    {"action": "not-a-hash"}, {"action": ACTION.upper()}, {"action": None}, {"target": "x"}, {"target": None},
    {"prompt": ""}, {"prompt": None}, {"prompt": "\u202e\u200b"}, {"tier": None}, {"tier": "urgent"},
])
def test_a_confirm_the_pc_cant_read_whole_is_declined_and_never_shown(fields):
    async def body():
        async with session("yes") as (brain, _, surface, _):
            await brain.send(confirm(**fields))
            await brain.until(lambda: brain.messages("confirm.answer"))
            answer = answers(brain)[0]
            assert answer["yes"] is False and answer["id"] == "k1" and surface.asked == []
    run(body())


def test_an_unknown_or_repeated_id_is_ignored():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await brain.send(confirm())
            await brain.send(confirm(prompt="On your Mac: Delete everything?"))
            await brain.send({**confirm(), "id": 7})
            await brain.send({**confirm(), "id": ""})
            await brain.until(lambda: surface.asked)
            await asyncio.sleep(0.3)
            assert surface.asked == [("confirm:k1", "On your Mac: Send the email to Sam?")] and answers(brain) == []
            node._confirm_answered("nope", True)
            await brain.send({"type": "approval", "id": "k1", "yes": True})
            await asyncio.sleep(0.3)
            assert answers(brain) == [] and list(node.confirms) == ["k1"]
    run(body())


def test_the_brain_clearing_a_confirm_closes_it_without_an_answer():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            taps = []
            surface.ask = lambda call_id, prompt, label, slot, answer: taps.append(answer)
            await brain.send(confirm())
            await brain.until(lambda: taps)
            await brain.send({"type": "confirm.cleared", "id": "another-confirm"})
            await brain.send({"type": "confirm.cleared", "id": "k1"})
            await brain.until(lambda: surface.closed)
            taps[0](True)
            await asyncio.sleep(0)
            await brain.run_call("list_windows")
            assert surface.closed == ["confirm:k1"] and node.confirms == {} and answers(brain) == []
    run(body())


def test_a_dropped_connection_closes_an_open_confirm():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await brain.send(confirm())
            await brain.until(lambda: surface.asked)
            await brain.close(1011, "drop")
            await brain.until(lambda: "confirm:k1" in surface.closed, timeout=5)
            assert node.confirms == {}
    run(body())


def test_the_prompt_is_one_line_of_plain_text():
    shown = node_module.plain_prompt("On your Mac: <a href='https://x'>Send</a>\u202e\u200b\nto Sam" + "x" * 400)
    assert "\u202e" not in shown and "\u200b" not in shown and "\n" not in shown
    assert shown.startswith("On your Mac: <a href='https://x'>Send</a> to Sam") and len(shown) == 300


@pytest.mark.parametrize("origin,person", [(1, True), (2, False), (4, False), (0, False)])
def test_only_hardware_input_reaches_the_prompt(monkeypatch, origin, person):
    from remy_windows import ui

    class FakeUser32:
        @staticmethod
        def GetCurrentInputMessageSource(pointer):
            ctypes.cast(pointer, ctypes.POINTER(ui._InputSource)).contents.originId = origin
            return True

    monkeypatch.setattr(ui, "user32", FakeUser32())
    assert ui.input_is_from_person() is person
