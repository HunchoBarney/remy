"""Link and connection recovery against local fakes; never contact a real service."""

from __future__ import annotations

import asyncio
import contextlib
import errno
import time

import pytest
import test_protocol
from conftest import ScriptedSurface, make_toolbox, run
from test_devicelink import join_message
from test_protocol import session
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response

from remy_windows import fake_brain, node as node_module
from remy_windows.node import Node
from remy_windows.token import RegistrationError, dev_token, sha256_hex


async def offer_links(brain, node):
    await brain.send({"type": "features", "types": ["devices.link"]})
    await brain.until(lambda: node.can_link)


async def mint(brain, node):
    count = len(brain.messages("devices.link"))
    node.link_device()
    await brain.until(lambda: len(brain.messages("devices.link")) > count)
    return brain.messages("devices.link")[-1]["id"]


def code_reply(request, code="ABC234"):
    return {"type": "devices.link", "id": request, "code": code, "expires_at": int((time.time() + 600) * 1000)}


def test_mint_times_out_once_and_ignores_a_delayed_reply(monkeypatch):
    monkeypatch.setattr(node_module, "LINK_RESPONSE_S", 0.2)

    async def body():
        async with session() as (brain, node, surface, _):
            await offer_links(brain, node)
            request = await mint(brain, node)
            node.link_device()
            await brain.until(lambda: surface.link_recoveries)
            await brain.send(code_reply(request))
            await brain.run_call("list_windows")
            assert surface.link_recoveries == [("uncertain", None)] and surface.link_codes == []
            assert len(brain.messages("devices.link")) == 1
    run(body())


def test_disconnect_settles_a_mint_without_replaying_it():
    async def body():
        async with session() as (brain, node, surface, _):
            await offer_links(brain, node)
            request = await mint(brain, node)
            await brain.close(1011)
            await brain.until(lambda: surface.link_recoveries)
            assert surface.link_recoveries == [("uncertain", None)] and not node.can_link
            node.reconnect_now()
            await brain.wait_connected(connects=2)
            await offer_links(brain, node)
            await brain.send(code_reply(request))
            await brain.run_call("list_windows")
            assert surface.link_codes == [] and len(brain.messages("devices.link")) == 1
    run(body())


@pytest.mark.parametrize("error,action", [
    ("unavailable", "uncertain"),
    ("Too many requests at once. Try again in a moment.", "retry"),
])
def test_only_a_known_pre_mint_failure_gets_retry(error, action):
    async def body():
        async with session() as (brain, node, surface, _):
            await offer_links(brain, node)
            request = await mint(brain, node)
            kind = "devices.link" if error == "unavailable" else "error"
            await brain.send({"type": kind, "id": request, "error": error})
            await brain.until(lambda: surface.link_recoveries)
            assert surface.link_recoveries == [(action, None)]
            assert surface.link_codes == [] and len(brain.messages("devices.link")) == 1
    run(body())


def test_a_link_limit_blocks_further_mints_even_after_reconnect(monkeypatch):
    monkeypatch.setattr(node_module, "LINK_LIMIT_WINDOW_S", 10)

    async def body():
        async with session() as (brain, node, surface, _):
            await offer_links(brain, node)
            request = await mint(brain, node)
            await brain.send({"type": "devices.link", "id": request, "error": "rate_limited"})
            await brain.until(lambda: surface.link_recoveries)
            assert surface.link_recoveries == [("rate_limited", 10)]
            await brain.close(1011)
            await brain.until(lambda: not node.can_link)
            node.reconnect_now()
            await brain.wait_connected(connects=2)
            await offer_links(brain, node)
            node.link_device()
            await brain.until(lambda: len(surface.link_recoveries) == 2)
            action, seconds = surface.link_recoveries[-1]
            assert action == "rate_limited" and 0 < seconds < 10
            assert len(brain.messages("devices.link")) == 1
    run(body())


@pytest.mark.parametrize("error,action", [
    ("no_account", "finish_sign_in"),
    ("device_key_required", "repair_sign_in"),
])
def test_mint_resumes_once_only_if_explicit_sign_in_requests_it(monkeypatch, error, action):
    monkeypatch.setattr(fake_brain, "PUSHES", [{"type": "features", "types": ["devices.link"]}])

    async def body():
        async with session() as (brain, node, surface, _):
            await brain.until(lambda: node.can_link)
            request = await mint(brain, node)
            kind = "devices.link" if error == "no_account" else "error"
            await brain.send({"type": kind, "id": request, "error": error})
            await brain.until(lambda: surface.link_recoveries)
            assert surface.link_recoveries == [(action, None)]
            if error == "no_account":
                await brain.wait_connected(connects=2)
                await brain.run_call("list_windows")
                assert not node.can_link and len(brain.messages("devices.link")) == 1
            else:
                await brain.until(lambda: node.state == "relink_required")
                node.reconnect_now()
                await asyncio.sleep(0.1)
                assert brain.connects == 1 and not node.can_link

            node.restart_connection(resume_link=True)
            await brain.until(lambda: len(brain.messages("devices.link")) == 2)
            resumed = brain.messages("devices.link")[-1]["id"]
            assert resumed != request
            await brain.send(code_reply(resumed))
            await brain.until(lambda: surface.link_codes)
            await offer_links(brain, node)
            await brain.run_call("list_windows")
            assert len(brain.messages("devices.link")) == 2
    run(body())


def test_an_unverified_join_only_invalidates_the_locally_minted_code():
    async def body():
        async with session("hold") as (brain, node, surface, _):
            await offer_links(brain, node)
            await brain.send(code_reply(await mint(brain, node)))
            await brain.until(lambda: surface.link_codes)
            join = sha256_hex("ABC234")
            await brain.send(join_message("unrelated", fingerprint=None))
            await brain.run_call("list_windows")
            assert surface.link_recoveries == []
            await brain.send(join_message(join, fingerprint=None))
            await brain.until(lambda: surface.link_recoveries)
            assert surface.link_recoveries == [("restart_verified", None)] and surface.joins == []

            await brain.close(1011)
            await brain.until(lambda: not node.can_link)
            node.reconnect_now()
            await brain.wait_connected(connects=2)
            await offer_links(brain, node)
            await brain.send(join_message(join))
            await brain.send(code_reply(await mint(brain, node), "ABC235"))
            await brain.until(lambda: len(surface.link_codes) == 2)
            await brain.send(join_message(sha256_hex("ABC235")))
            await brain.until(lambda: surface.joins)
            assert surface.joins[0][0] == f"join:{sha256_hex('ABC235')}"
            assert not brain.messages("devices.join.answer")
    run(body())


@pytest.mark.parametrize("status,body,state,detail", [
    (401, "access error", "error", "didn't accept"),
    (403, "Unknown install", "revoked", "doesn't recognize"),
    (404, "not found", "error", "doesn't support"),
    (503, "backend unavailable", "error", "isn't available"),
])
def test_connection_failure_maps_impact_without_rendering_raw_http(status, body, state, detail, monkeypatch):
    def fail(*args, **kwargs):
        raise InvalidStatus(Response(status, "Not upgraded", Headers(), body.encode()))

    monkeypatch.setattr(node_module, "connect", fail)
    surface = ScriptedSurface()
    node = Node("ws://127.0.0.1/v1/node", dev_token, make_toolbox(surface), surface, "PC", "UTC")
    run(node._connect_once(1))
    key, text = surface.state_details[-1]
    assert key == state and detail in text and str(status) not in text
    assert ("try again at" in text) == (state == "error")


def test_registration_reports_the_next_attempt_without_revealing_error_content(caplog):
    def fail():
        raise RegistrationError("dummy-sensitive-error")

    surface = ScriptedSurface()
    node = Node("ws://127.0.0.1/v1/node", fail, make_toolbox(surface), surface, "PC", "UTC")
    wait, delay = run(node._connect_once(1))
    assert 0.8 <= wait <= 1.2 and delay == 2
    state, text = surface.state_details[-1]
    assert state == "error" and "registration" in text and "try again at" in text
    assert "dummy-sensitive-error" not in text + caplog.text


@pytest.mark.parametrize("failure,state", [
    (OSError(errno.ENETUNREACH, "fake network failure"), "network_unavailable"),
    (TimeoutError("fake timeout"), "offline"),
])
def test_only_a_reported_unreachable_network_gets_a_local_network_state(failure, state, monkeypatch):
    def fail(*args, **kwargs):
        raise failure

    monkeypatch.setattr(node_module, "connect", fail)
    surface = ScriptedSurface()
    node = Node("ws://127.0.0.1/v1/node", dev_token, make_toolbox(surface), surface, "PC", "UTC")
    run(node._connect_once(1))
    assert surface.states[-1] == state


def test_retry_after_delays_reconnect_even_when_requested(monkeypatch):
    attempts = []

    def fail(*args, **kwargs):
        attempts.append(None)
        raise InvalidStatus(Response(429, "Limited", Headers({"Retry-After": "10"}), b"limited"))

    monkeypatch.setattr(node_module, "connect", fail)

    async def body():
        surface = ScriptedSurface()
        node = Node("ws://127.0.0.1/v1/node", dev_token, make_toolbox(surface), surface, "PC", "UTC")
        task = asyncio.create_task(node.run_forever())
        try:
            while node.state != "error":
                await asyncio.sleep(0)
            node.reconnect_now()
            await asyncio.sleep(0.1)
            assert len(attempts) == 1
            assert "next attempt is at" in surface.state_details[-1][1]
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    run(body())


def test_unanswered_hello_goes_offline_and_connects_again(monkeypatch):
    class NoReadyBrain(fake_brain.FakeBrain):
        def __init__(self):
            super().__init__()
            self.send_ready = False

    monkeypatch.setattr(test_protocol, "FakeBrain", NoReadyBrain)
    monkeypatch.setattr(node_module, "READY_TIMEOUT_S", 0.2)

    async def body():
        async with session() as (brain, node, surface, _):
            await brain.until(lambda: node.state == "offline")
            assert len(brain.hellos) == 1 and "try again at" in surface.state_details[-1][1]
            brain.send_ready = True
            node.reconnect_now()
            await brain.wait_connected(connects=2)
            await brain.until(lambda: node.state == "connected")
    run(body())


def test_remote_status_is_scoped_and_waiting_does_not_end_the_run(monkeypatch):
    monkeypatch.setattr(node_module, "REMOTE_IDLE_S", 0.2)

    async def body():
        async with session() as (brain, node, surface, desktop):
            await brain.run_call("list_windows", run="r1", origin="Mac")
            await brain.send({"type": "status", "id": "unrelated", "state": "thinking"})
            await brain.send({"type": "status", "id": "r1", "state": "acting", "stuck": "No\nprogress\u202e"})
            await brain.until(lambda: any("No progress" in detail for _, detail in surface.remote_details))
            assert all(run == "r1" for run, _ in surface.remote_details)
            await asyncio.sleep(0.3)
            assert ("r1", node_module.REMOTE_IDLE) not in surface.remote_details
            assert ("hide", "r1") not in surface.remote
            node.stop_runs("r1")
            await brain.until(lambda: brain.messages("stop") == [{"type": "stop", "run": "r1"}])
            result = await brain.run_call("media", {"key": "mute"}, run="r1", origin="Mac")
            assert not result["ok"] and ("media", "mute") not in desktop.actions
            assert surface.remote == [("show", "r1", "Mac"), ("hide", "r1")]
    run(body())
