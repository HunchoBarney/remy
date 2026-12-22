"""The node against the fake brain: the contract's shapes and flows end to end."""

from __future__ import annotations

import asyncio
import base64
import contextlib

from conftest import FakeDesktop, ScriptedSurface, make_toolbox, run

from remy_windows.fake_brain import FakeBrain, hello_problems
from remy_windows.node import Node
from remy_windows.token import dev_token

TOOL_NAMES = ["computer", "open_app", "open_url", "media", "list_windows", "focus_window"]


@contextlib.asynccontextmanager
async def session(answer: str = "yes", desktop: FakeDesktop | None = None, known: bool = True):
    brain = FakeBrain()
    url = await brain.start()
    token = dev_token()
    if known:
        brain.tokens.add(token)
    surface = ScriptedSurface(answer)
    desktop = desktop or FakeDesktop()
    node = Node(url, lambda: token, make_toolbox(surface, desktop), surface, "Karanvir's PC", "America/Los_Angeles")
    task = asyncio.create_task(node.run_forever())
    try:
        if known:
            await brain.wait_connected()
        yield brain, node, surface, desktop
    finally:
        node._stopping = True
        task.cancel()
        with contextlib.suppress(BaseException):
            await task
        await brain.stop()


def test_hello_shape(monkeypatch):
    monkeypatch.setenv("COMPUTERNAME", "KARANVIR-PC")

    async def body():
        async with session() as (brain, node, surface, _):
            hello = brain.hellos[0]
            assert hello_problems(hello) == []
            assert hello["device"] == {"kind": "windows", "name": "Karanvir's PC", "remote": True, "computer": "KARANVIR-PC"}
            assert [t["name"] for t in hello["tools"]] == TOOL_NAMES
            assert hello["runs"] is True and hello["time_zone"] == "America/Los_Angeles"
            await brain.until(lambda: node.state == "connected")
    run(body())


def test_hello_problems_catches_contract_breaks():
    bad = {"type": "hello", "device": {"kind": "pc", "name": "x" * 41},
           "tools": [{"name": "t", "description": "d" * 201, "input_schema": {"type": "string"}}],
           "time_zone": "PST", "runs": False}
    assert len(hello_problems(bad)) == 6
    assert "tools must be 1-16 entries" in hello_problems({**bad, "tools": bad["tools"] * 17})


def test_call_result_round_trip():
    async def body():
        async with session() as (brain, _, surface, desktop):
            shot = await brain.run_call("computer", {"action": {"type": "screenshot"}}, run="r1", label="Search", slot=3)
            assert shot["ok"] and not shot["image"].startswith("data:")
            assert base64.b64decode(shot["image"])[:8] == b"\x89PNG\r\n\x1a\n"
            click = await brain.run_call("computer", {"action": {"type": "click", "x": 200, "y": 150}},
                                         run="r1", label="Search", slot=3)
            assert click == {"type": "result", "id": click["id"], "ok": True, "text": "Clicked at (200, 150)."}
            assert ("click", 200.0, 150.0, "left", 1) in desktop.actions
            assert surface.cursors[-1] == ("r1", 3, "Search", 200.0, 150.0, "click")
            unknown = await brain.run_call("nope", {})
            assert unknown["ok"] is False and "no tool" in unknown["error"]
    run(body())


def test_asking_then_yes_runs_the_step():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("yes", desktop) as (brain, _, surface, _):
            call_id = await brain.call("computer", {"action": {"type": "click", "x": 10, "y": 10}}, run="r1")
            asking = await brain.asking(call_id)
            assert asking == {"type": "asking", "id": call_id, "kind": "send", "app": "Notepad.exe"}
            assert "Send" in surface.asked[0][1]
            result = await brain.result(call_id)
            assert result["ok"] is True
            assert brain.received.index(asking) < brain.received.index(result)
            assert any(a[0] == "click" for a in desktop.actions)
    run(body())


def test_asking_then_no_is_declined():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Delete"
        async with session("no", desktop) as (brain, _, _, _):
            result = await brain.run_call("computer", {"action": {"type": "click", "x": 10, "y": 10}})
            assert result["ok"] is False and result["error"] == "declined"
            assert not any(a[0] == "click" for a in desktop.actions)
    run(body())


def test_cancel_closes_the_prompt_and_sends_nothing():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("hold", desktop) as (brain, node, surface, _):
            call_id = await brain.call("computer", {"action": {"type": "click", "x": 10, "y": 10}})
            await brain.asking(call_id)
            await brain.send({"type": "cancel", "id": call_id})
            await brain.until(lambda: call_id in surface.closed)
            await asyncio.sleep(0.5)
            assert brain.messages("result", call_id) == []
            assert call_id not in node.calls
            assert not any(a[0] == "click" for a in desktop.actions)
    run(body())


def test_ended_cancels_that_runs_calls():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("hold", desktop) as (brain, node, surface, _):
            call_id = await brain.call("computer", {"action": {"type": "click", "x": 10, "y": 10}}, run="r9")
            await brain.asking(call_id)
            await brain.send({"type": "ended", "id": "r9"})
            await brain.until(lambda: "r9" in surface.hidden)
            assert call_id in surface.closed and call_id not in node.calls
    run(body())


def test_replaced_4000_waits_and_reconnect_brings_it_back():
    async def body():
        async with session() as (brain, node, surface, _):
            await brain.close(4000, "replaced")
            await brain.until(lambda: node.state == "replaced")
            await asyncio.sleep(1.5)
            assert brain.connects == 1
            node.reconnect_now()
            await brain.wait_connected(connects=2, timeout=10)
            assert len(brain.hellos) == 2 and hello_problems(brain.hellos[1]) == []
            result = await brain.run_call("list_windows", {})
            assert result["ok"] and "Notepad" in result["text"]
    run(body())


def test_replaced_4000_retries_once_after_a_long_wait_then_stops(monkeypatch):
    from remy_windows import node as node_module

    monkeypatch.setattr(node_module, "REPLACED_RETRY_S", 0.5)

    async def body():
        async with session() as (brain, node, surface, _):
            await brain.close(4000, "replaced")
            await brain.wait_connected(connects=2, timeout=5)
            await brain.until(lambda: node.state == "connected")
            await brain.close(4000, "replaced")
            await brain.wait_connected(connects=3, timeout=5)
            await brain.until(lambda: node.state == "connected")
            brain.send_ready = False
            await brain.close(4000, "replaced")
            await brain.wait_connected(connects=4, timeout=5)
            await brain.close(4000, "replaced")
            await brain.until(lambda: node.state == "replaced")
            await asyncio.sleep(2)
            assert brain.connects == 4 and surface.states[-1] == "replaced"
    run(body())


def test_a_second_copy_on_the_same_windows_user_exits():
    import subprocess
    import sys

    import uuid

    from remy_windows.__main__ import _single_instance

    name = f"Local\\RemyWindowsNodeTest-{uuid.uuid4().hex}"
    holder = subprocess.Popen([sys.executable, "-c", "import sys, time; sys.path.insert(0, '.'); "
                               "from remy_windows.__main__ import _single_instance; "
                               f"print(_single_instance({name!r}), flush=True); time.sleep(20)"],
                              stdout=subprocess.PIPE, text=True)
    try:
        assert holder.stdout.readline().strip() == "True"
        assert _single_instance(name) is False
    finally:
        holder.kill()
        holder.wait()


def test_disconnect_drops_calls_in_flight():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("hold", desktop) as (brain, node, surface, _):
            call_id = await brain.call("computer", {"action": {"type": "click", "x": 10, "y": 10}})
            await brain.asking(call_id)
            await brain.close(1011, "gone")
            await brain.until(lambda: call_id in surface.closed)
            await brain.wait_connected(connects=2)
            assert brain.messages("result", call_id) == []
    run(body())


def test_revoked_4003_stops_retrying_soon():
    async def body():
        async with session() as (brain, node, surface, _):
            await brain.close(4003, "revoked")
            await brain.until(lambda: node.state == "revoked")
            await asyncio.sleep(1)
            assert brain.connects == 1
    run(body())


def test_wrong_device_4400_waits_for_explicit_repair_before_reconnecting():
    async def body():
        async with session() as (brain, node, surface, _):
            await brain.close(4400, "wrong_device")
            await brain.until(lambda: node.state == "wrong_device")
            node.reconnect_now()
            await asyncio.sleep(0.2)
            assert brain.connects == 1 and node.state == "wrong_device"
            node.restart_connection()
            await brain.wait_connected(connects=2)
            await brain.until(lambda: node.state == "connected")
    run(body())


def test_unbound_install_is_invite_required():
    async def body():
        async with session(known=False) as (brain, node, surface, _):
            await brain.until(lambda: brain.refused >= 1)
            await brain.until(lambda: node.state == "invite_required")
            assert brain.hellos == []
    run(body())


def test_stop_from_the_tray():
    async def body():
        desktop = FakeDesktop()
        desktop.label = "Send"
        async with session("hold", desktop) as (brain, node, surface, _):
            call_id = await brain.call("computer", {"action": {"type": "click", "x": 10, "y": 10}}, run="r1")
            await brain.asking(call_id)
            node.stop_runs("r1")
            stops = await brain.until(lambda: brain.messages("stop"))
            assert stops[0] == {"type": "stop", "run": "r1"}
            await brain.until(lambda: call_id in surface.closed)
            node.stop_runs()
            await brain.until(lambda: len(brain.messages("stop")) == 2)
            assert brain.messages("stop")[1] == {"type": "stop"}
            assert brain.messages("result", call_id) == []
    run(body())


def test_pushes_and_status_are_ignored():
    async def body():
        async with session() as (brain, node, _, _):
            await brain.send({"type": "status", "id": "r1", "started_at": 1, "state": "acting", "device": "pc",
                              "step": "Opening Chrome"})
            await brain.send({"type": "activity", "item": {}})
            await brain.send({"type": "something_new"})
            result = await brain.run_call("media", {"key": "mute"})
            assert result["ok"]
    run(body())
