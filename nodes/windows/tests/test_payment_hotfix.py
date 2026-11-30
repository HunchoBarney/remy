import pytest
from conftest import FakeDesktop, run
from test_protocol import session

from remy_windows import policy

CLICK = {"action": {"type": "click", "x": 10, "y": 10}}


@pytest.mark.parametrize("label,dialog", [
    ("Buy now", ""), ("Checkout", ""), ("Subscribe", ""), ("Send money", ""), ("OK", "Confirm purchase?"),
])
def test_local_payment_never_opens_a_tap_prompt(label, dialog):
    async def body():
        desktop = FakeDesktop()
        desktop.label, desktop.dialog = label, dialog
        async with session("yes", desktop) as (brain, _, surface, _):
            result = await brain.run_call("computer", CLICK)
            assert result["ok"] is False and result["error"] == "declined"
            assert result["code"] == "payment_approval_unavailable"
            assert not desktop.actions and not surface.asked and not brain.messages("asking")
            assert any("Windows Hello" in notice for notice in surface.notices)
    run(body())


@pytest.mark.parametrize("label,kind", [("Send", "send"), ("Grant", "other")])
def test_ordinary_local_consent_keeps_its_tap_policy(label, kind):
    async def body():
        desktop = FakeDesktop()
        desktop.label = label
        for tap in ("no", "yes"):
            async with session(tap, desktop) as (brain, _, surface, _):
                call = await brain.call("computer", CLICK)
                assert (await brain.asking(call))["kind"] == kind
                assert (await brain.result(call))["ok"] is (tap == "yes")
                assert len(surface.asked) == 1 and not surface.notices
                assert bool(desktop.actions) is (tap == "yes")
    run(body())


def test_an_unidentified_control_does_not_display_a_payment_or_tap_prompt():
    async def body():
        desktop = FakeDesktop()
        desktop.label = ""
        async with session("yes", desktop) as (brain, _, surface, _):
            result = await brain.run_call("computer", CLICK)
            assert not result["ok"] and result["code"] == "unresolved_action"
            assert not desktop.actions and not surface.asked and not surface.notices and not brain.messages("asking")
    run(body())


def test_payment_named_program_and_terminal_keep_their_existing_keyboard_guards():
    explorer = policy.WindowInfo(1, "explorer.exe")
    program = policy.Focus("Payment.exe", "ListItem", shell_item=True, item_path=r"C:\Downloads\Payment.exe")
    terminal = policy.WindowInfo(2, "powershell.exe")
    button = policy.Focus("Pay now", "Button")
    program_guard = policy.keypress_decision(["enter"], program, explorer)
    command_guard = policy.keypress_decision(["enter"], button, terminal, typed="Get-Date")
    denied = policy.keypress_decision(["enter"], button, terminal, typed="diskpart")
    assert isinstance(program_guard, policy.Ask) and program_guard.runs == "program"
    assert isinstance(command_guard, policy.Ask) and command_guard.runs == "command"
    assert isinstance(denied, policy.Deny)
