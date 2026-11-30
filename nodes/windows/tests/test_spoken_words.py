"""Enter in a terminal stays tap-only, whatever the person said to Remy on
this PC (JARA-170 V-01, JARA-116): a video, a call on speaker or anyone in
the room can say a command too, so spoken words never skip the question."""

from __future__ import annotations

import asyncio
import contextlib

from conftest import FakeDesktop, ScriptedSurface, make_toolbox, run

from remy_windows import policy
from remy_windows.fake_brain import FakeBrain
from remy_windows.node import Node
from remy_windows.policy import Ask, Focus, WindowInfo
from remy_windows.token import dev_token

TERMINAL = WindowInfo(pid=300, process="WindowsTerminal.exe", class_name="CASCADIA_HOSTING_WINDOW_CLASS",
                      title="PowerShell", hwnd=1)
PROMPT = Focus(name="Terminal input", control_type="Edit", class_name="TermControl")


def test_policy_has_no_spoken_exemption():
    assert not hasattr(policy, "spoken_runs")
    assert isinstance(policy.keypress_decision(["enter"], PROMPT, TERMINAL, typed="git status"), Ask)


def test_a_spoken_command_never_skips_the_tap():
    async def body():
        brain = FakeBrain()
        url = await brain.start()
        token = dev_token()
        brain.tokens.add(token)
        surface = ScriptedSurface("no")
        desktop = FakeDesktop()
        desktop.front = desktop.at = TERMINAL
        desktop.windows = [(1, TERMINAL)]
        desktop.focused = PROMPT
        desktop.line = "PS C:\\Users\\k> git status"
        node = Node(url, lambda: token, make_toolbox(surface, desktop), surface, "PC", "UTC")
        task = asyncio.create_task(node.run_forever())
        try:
            await brain.wait_connected()
            await brain.until(lambda: node.state == "connected")
            assert node.request("req1", "run git status in the terminal")
            assert (await brain.until(lambda: brain.messages("request")))[0]["via"] == "voice"
            node.toolbox._typed[TERMINAL.hwnd] = "git status"
            pressed = await brain.run_call("computer", {"action": {"type": "keypress", "keys": ["enter"]}}, run="req1")
            typed = await brain.run_call("computer", {"action": {"type": "type", "text": "git status\n"}}, run="req1")
            assert not pressed["ok"] and not typed["ok"] and len(surface.asked) == 2
            assert not [a for a in desktop.actions if a[0] in ("press", "type")]
        finally:
            node._stopping = True
            task.cancel()
            with contextlib.suppress(BaseException):
                await task
            await brain.stop()
    run(body())
