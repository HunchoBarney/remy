from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest
from conftest import OWN_PID, FakeDesktop, ScriptedSurface, direct, make_toolbox, run
from test_protocol import session

from remy_windows import cursor, frames, tools
from remy_windows.policy import WindowInfo
from remy_windows.tools import Call, ToolBox

CLICK = {"action": {"type": "click", "x": 10, "y": 20}}
SHOT = {"action": {"type": "screenshot"}}


@pytest.mark.parametrize("source", ["run.stopped", "ended", "voice", "global"])
@pytest.mark.parametrize("origin", [None, "Mac"])
def test_stop_fences_current_and_late_calls_without_blocking_other_runs(source, origin):
    async def body():
        async with session("hold") as (brain, node, surface, desktop):
            desktop.label = "Send"
            held = await brain.call("computer", CLICK, run="old", origin=origin)
            await brain.asking(held)
            if source in ("voice", "global"):
                node.stop_runs("old" if source == "voice" else None)
            else:
                await brain.send({"type": source, "id": "old"})
            await brain.until(lambda: held not in node.calls)
            await brain.send({"type": "approval", "id": held, "yes": True})
            desktop.label = "Test control"
            late = await brain.run_call("computer", CLICK, run="old", origin=origin)
            assert held in surface.closed and not brain.messages("result", held)
            assert not late["ok"] and late["code"] == "stopped" and late["completion"] == "not_applied"
            assert not desktop.actions
            assert (await brain.run_call("computer", CLICK, run="new", origin=origin))["ok"]
            assert desktop.actions == [("click", 10, 20, "left", 1)]
    run(body())


def test_stop_between_local_voice_steps_also_rejects_a_late_observation(monkeypatch):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            assert node.request("old", "look at the window")
            await brain.until(lambda: brain.messages("request"))
            assert (await brain.run_call("list_windows", run="old"))["ok"]
            node.stop_runs()
            monkeypatch.setattr(desktop, "capture_image", lambda *_: pytest.fail("capture after stop"))
            assert (await brain.run_call("computer", SHOT, run="old"))["code"] == "stopped"
    run(body())


def test_duplicate_call_does_not_escape_cancellation():
    async def body():
        async with session("hold") as (brain, node, surface, desktop):
            desktop.label = "Send"
            call = await brain.call("computer", CLICK, run="old")
            await brain.asking(call)
            await brain.send({"type": "call", "id": call, "run": "old", "tool": "media", "args": {"key": "mute"}})
            await brain.send({"type": "cancel", "id": call})
            await brain.until(lambda: call in surface.closed)
            assert call not in node.calls and not desktop.actions and not brain.messages("result", call)
    run(body())


def test_ordinary_motion_is_shorter_but_reviewed_and_remote_steps_keep_their_preview(monkeypatch):
    surface, desktop = ScriptedSurface(), FakeDesktop()
    box = ToolBox(surface, desktop, OWN_PID, direct)
    waits, durations = [], []

    async def pause(seconds):
        waits.append(seconds)

    async def approve(_):
        return True

    monkeypatch.setattr(tools, "asyncio", SimpleNamespace(sleep=pause))
    monkeypatch.setattr(surface, "show_cursor", lambda *args: durations.append(args[-1]))
    for label, origin in [("Open settings", None), ("Send", None), ("Test control", "Mac")]:
        desktop.label = label
        assert run(box.run(Call("c", "computer", CLICK, origin=origin), approve)).ok
    assert durations == [cursor.DIRECT_GLIDE_MS, cursor.GLIDE_MS, cursor.GLIDE_MS]
    assert 0 < durations[0] / 1000 < waits[0] < 0.15
    assert waits[1:] == [0.35, 0.35]


def test_new_target_during_fast_motion_is_never_pressed(monkeypatch):
    desktop = FakeDesktop()
    box = make_toolbox(desktop=desktop)
    monkeypatch.setattr(box.surface, "show_cursor", lambda *_: setattr(desktop, "label", "Different control"))
    result = run(box.run(Call("c", "computer", CLICK), None))
    assert result.code == "target_changed" and result.completion == "not_applied"
    assert "unsure" not in result.message("c") and not desktop.actions


def test_stopped_input_releases_held_buttons_and_keys_but_never_continues(monkeypatch):
    from remy_windows import desktop

    sent, moves = [], []
    monkeypatch.setattr(desktop, "move", lambda *point: moves.append(point))
    monkeypatch.setattr(desktop, "_send", lambda *items: sent.extend(items))
    monkeypatch.setattr(desktop, "_mouse", lambda flag: flag)
    monkeypatch.setattr(desktop, "_key", lambda vk, up: (vk, up))
    monkeypatch.setattr(desktop, "time", SimpleNamespace(sleep=lambda _: None))
    desktop.click(1, 2, count=2, stopped=lambda: bool(sent))
    assert sent == [2, 4]
    sent.clear()
    desktop.drag([(2, 3), (4, 5), (6, 7)], stopped=lambda: bool(sent))
    assert sent == [2, 4] and moves == [(1, 2), (2, 3)]
    sent.clear()
    desktop.press(["ctrl", "enter"], stopped=lambda: bool(sent))
    assert sent == [(desktop.VK["ctrl"], False), (desktop.VK["ctrl"], True)]


def test_stop_before_a_move_or_between_wheel_events(monkeypatch):
    from remy_windows import desktop

    moved, sent = [], []
    monkeypatch.setattr(desktop, "move", lambda *point: moved.append(point))
    monkeypatch.setattr(desktop, "_send", lambda *items: sent.extend(items))
    monkeypatch.setattr(desktop, "_mouse", lambda *fields: fields)
    desktop.click(3, 4, stopped=lambda: True)
    desktop.drag([(3, 4), (5, 6)], stopped=lambda: True)
    desktop.scroll(3, 4, 1, 1, stopped=lambda: True)
    assert not moved and not sent
    desktop.scroll(3, 4, 1, 1, stopped=lambda: bool(sent))
    assert moved == [(3, 4)] and sent == [(0x800, -120)]


def test_unknown_effect_uses_the_brain_contract_and_never_claims_success(monkeypatch):
    async def body():
        async with session() as (brain, node, _, desktop):
            def partial_click(*args):
                desktop.actions.append(("partial",))
                raise OSError("synthetic error")

            monkeypatch.setattr(desktop, "click", partial_click)
            result = await brain.run_call("computer", CLICK)
            assert not result["ok"] and result["completion"] == "unknown" and result["unsure"] is True
            node.toolbox.LAUNCH_WAIT_S = 0
            monkeypatch.setattr(desktop, "app_window_matches", lambda *_: False)
            result = await brain.run_call("open_app", {"name": "Chrome"})
            assert not result["ok"] and result["code"] == "launch_unverified" and result["unsure"] is True
            assert desktop.actions == [("partial",), ("launch", "chrome-id")]
    run(body())


@pytest.mark.parametrize("option", ["live_desktop", "frame_ticket", "known_ticket", "wait_for_change"])
def test_unnegotiated_live_requests_cannot_fall_back_to_normal_control(monkeypatch, option):
    desktop = FakeDesktop()
    box = make_toolbox(desktop=desktop)
    monkeypatch.setattr(desktop, "capture_image", lambda *_: pytest.fail("unsolicited capture"))
    for args in ({**SHOT, option: True}, {"action": {**CLICK["action"], option: "stale"}}):
        result = run(box.run(Call("c", "computer", args), None))
        assert not result.ok and result.code == "stale_view" and result.completion == "not_applied"
    assert not desktop.actions


def test_empty_live_grants_do_not_become_regular_capture_requests(monkeypatch):
    desktop = FakeDesktop()
    box = make_toolbox(desktop=desktop)
    monkeypatch.setattr(desktop, "capture_image", lambda *_: pytest.fail("unsolicited capture"))
    for grant in (None, "", {}):
        result = run(box.run(Call("c", "computer", {**SHOT, "live_desktop": grant}), None))
        assert not result.ok and result.code == "stale_view" and result.completion == "not_applied"


def test_the_wire_never_offers_or_silently_downgrades_ticketed_work():
    async def body():
        async with session() as (brain, node, _, desktop):
            assert "desktop.live.v1" not in node.hello().get("capabilities", [])
            await brain.send({"type": "call", "id": "c", "run": "r", "tool": "computer", "frame_ticket": "old",
                              "args": CLICK})
            assert (await brain.result("c"))["code"] == "stale_view"
            assert not desktop.actions
    run(body())


def test_cancel_during_encoding_never_uploads_the_result(monkeypatch):
    async def body():
        async with session() as (brain, node, _, _):
            encoding, release = asyncio.Event(), threading.Event()
            loop = asyncio.get_running_loop()

            def slow_encode(image):
                loop.call_soon_threadsafe(encoding.set)
                assert release.wait(3)
                return "synthetic"

            monkeypatch.setattr(frames, "base64_png", slow_encode)
            call = await brain.call("computer", SHOT, run="old")
            try:
                await asyncio.wait_for(encoding.wait(), 2)
                await brain.send({"type": "run.stopped", "id": "old"})
                await brain.until(lambda: call not in node.calls)
            finally:
                release.set()
            await brain.run_call("list_windows", run="new")
            assert not brain.messages("result", call)
    run(body())


def test_observation_waiting_to_send_is_checked_again_after_an_input(monkeypatch):
    async def body():
        async with session() as (brain, node, _, desktop):
            await brain.until(lambda: node.state == "connected")
            sending = asyncio.Event()
            original = node._send

            def notify(message, guard=None):
                if "image" in message:
                    sending.set()
                return original(message, guard)

            monkeypatch.setattr(node, "_send", notify)
            async with node._send_lock:
                read = await brain.call("computer", SHOT, run="read")
                await asyncio.wait_for(sending.wait(), 2)
                change = await brain.call("computer", CLICK, run="write")
                await brain.until(lambda: desktop.actions)
            result = await brain.result(read)
            assert result["code"] == "stale_view" and "image" not in result
            assert (await brain.result(change))["ok"]
            assert (await brain.run_call("computer", SHOT))["provenance"] == "visual_only"
    run(body())


def test_explicit_capture_encodes_off_the_desktop_lane_and_discards_stale_pixels(monkeypatch):
    async def body():
        desktop = FakeDesktop()
        box = ToolBox(ScriptedSurface(), desktop, OWN_PID)
        desktop.shown = [(4, WindowInfo(99, "consent.exe", hwnd=4))]
        encoding, release = asyncio.Event(), threading.Event()
        loop = asyncio.get_running_loop()

        def slow_encode(image):
            loop.call_soon_threadsafe(encoding.set)
            assert release.wait(3)
            return "stale"

        monkeypatch.setattr(frames, "base64_png", slow_encode)
        capture = asyncio.create_task(box.run(Call("read", "computer", SHOT), None))
        try:
            await asyncio.wait_for(encoding.wait(), 2)
            assert desktop.redacted == [desktop.window_rect(4)]
            acted = await asyncio.wait_for(box.run(Call("change", "media", {"key": "mute"}), None), 1)
            assert acted.ok and not capture.done()
        finally:
            release.set()
        result = await capture
        assert result.code == "stale_view" and not result.ok and result.image is None
    run(body())
