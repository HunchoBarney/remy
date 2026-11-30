"""python -m remy_windows: run Remy's Windows node on this PC.

  app [--startup]                     the installed Remy: tray, window, sign-in, updates, voice
  run --brain wss://<brain>/v1/node   connect to a brain (registers this PC's token on first run)
  fake-demo [--wait-for-answer]       a scripted session against the local fake brain
  register                            register this PC's install token if it has none
  token-hash                          print the token's SHA-256 (never the token)
  redeem --brain wss://<brain>/v1/node  sign in with a code, registering this PC's TPM device key
  device-key                          whether this PC has a TPM 2.0 and a device key (never the key)
  relink                              after a lost device key: forget the token and key to sign in again
  voice-fetch                         download and check the pinned wake-word model
"""

from __future__ import annotations

import argparse
import asyncio
import ctypes
import logging
import sys
import threading
from pathlib import Path

DEFAULT_NAME = "Karanvir's PC"
log = logging.getLogger("remy")


def _single_instance(name: str = "Local\\RemyWindowsNode") -> bool:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    _single_instance.handle = kernel32.CreateMutexW(None, False, name)
    return ctypes.get_last_error() != 183


def _time_zone() -> str:
    try:
        import tzlocal

        return tzlocal.get_localzone_name() or "UTC"
    except Exception:
        return "UTC"


def run_node(url: str, name: str, demo: bool = False, wait_for_answer: bool = False, voice: bool = False,
             voice_test=None, *, model_directory: Path | None = None) -> int:
    from PySide6.QtWidgets import QApplication

    from . import desktop, devicekey, token
    from .fake_brain import FakeBrain, run_demo
    from .node import Node, check_brain_url, is_loopback
    from .tools import ToolBox
    from .ui import QtSurface

    if desktop.is_elevated():
        print("Remy won't run as administrator. Start it normally, without \"Run as administrator\".",
              file=sys.stderr)
        return 1
    if not _single_instance():
        print("Remy is already running on this PC (see the tray).", file=sys.stderr)
        return 1
    desktop.make_dpi_aware()
    loop = asyncio.new_event_loop()
    brain = FakeBrain() if demo else None
    if brain:
        url = loop.run_until_complete(brain.start())
    check_brain_url(url)
    if is_loopback(url):
        secret = token.dev_token()
        if brain:
            brain.tokens.add(secret)
        get_token = lambda: secret  # noqa: E731
    else:
        token.install_token()
        get_token = lambda: token.install_token(register=False)  # noqa: E731

    app = QApplication.instance() or QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    holder: dict[str, Node] = {}
    surface = QtSurface(on_stop=lambda run=None: holder["node"].stop_runs(run), on_quit=app.quit,
                        on_reconnect=lambda: holder["node"].reconnect_now())
    node = holder["node"] = Node(url, get_token, ToolBox(surface), surface, name, _time_zone(),
                                 ssl_context=None if is_loopback(url) else token.tls_context(),
                                 device_key=None if is_loopback(url) else devicekey.DeviceKey())
    if voice:
        from .voice import run as voice_run

        holder["voice"] = voice_run.start(loop, node, surface, lambda: token.install_token(register=False),
                                          voice_test, model_directory=model_directory)

    async def main() -> None:
        runner = asyncio.create_task(node.run_forever())
        if brain:
            for line in await run_demo(brain, wait_for_answer):
                log.info("demo %s", line)
            await asyncio.sleep(2)
            node.shutdown()
            await brain.stop()
            app.quit()
        await runner

    thread = threading.Thread(target=lambda: loop.run_until_complete(main()), name="brain", daemon=True)
    thread.start()
    log.info("Remy for Windows is running as %s", name)
    code = app.exec()
    if "voice" in holder:
        holder["voice"].close()
    node.shutdown()
    thread.join(timeout=3)
    return code


def device_key_command(args) -> int:
    from . import account, devicekey, token
    from .node import check_brain_url

    key = devicekey.DeviceKey()
    try:
        if args.command == "device-key":
            print(f"Device key: {key.fingerprint()} (TPM, not exportable)" if key.present() else
                  "This PC has a TPM 2.0 and no device key yet; signing in creates one.")
            return 0
        if args.command == "relink":
            if not args.yes and input("Forget this PC's install token and device key? Type relink: ").strip() != "relink":
                return 1
            devicekey.relink(key, token.CredentialStore())
            token.install_token()
            print("This PC has a new install token. Sign in with a new code: python -m remy_windows redeem --brain <url>")
            return 0
        base = devicekey.http_base(check_brain_url(args.brain))
        code = input("Code: ").strip()
    except devicekey.DeviceKeyError as error:
        print(error, file=sys.stderr)
        return 1
    result = account.sign_in(base, token.install_token(), code, key, args.name, on_waiting=lambda fingerprint, left: print(
        f"{account.WAITING} ({int(left) // 60}:{int(left) % 60:02d} left). Its prompt should show: {fingerprint}"))
    if result.ok:
        print("Signed in. This PC's device key is registered.")
        return 0
    if result.relink:
        print("Signed in, but this install token was used before, so its device key isn't registered. "
              "Run: python -m remy_windows relink, then redeem a new code.", file=sys.stderr)
        return 2
    print(result.message, file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    from . import logs, token

    parser = argparse.ArgumentParser(prog="python -m remy_windows", description="Remy's Windows node.")
    commands = parser.add_subparsers(dest="command", required=True)
    installed = commands.add_parser("app", help="the installed Remy, on the production brain")
    installed.add_argument("--startup", action="store_true", help="opened at sign-in: start in the tray")
    installed.add_argument("--update-failed", action="store_true", help=argparse.SUPPRESS)
    commands.add_parser("uninstall-cleanup", help="the uninstaller's step: stop Remy, forget its tokens and keys")
    run = commands.add_parser("run", help="connect to a brain")
    run.add_argument("--brain", required=True, help="the brain's node endpoint, wss://<host>/v1/node")
    run.add_argument("--name", default=DEFAULT_NAME, help=f"this PC's name in the home (default {DEFAULT_NAME!r})")
    run.add_argument("--no-voice", action="store_true", help="don't listen for \"Hey Remy\" on this PC")
    commands.add_parser("voice-fetch", help="download and check the pinned wake-word model")
    demo = commands.add_parser("fake-demo", help="a scripted session against the local fake brain")
    demo.add_argument("--wait-for-answer", action="store_true", help="wait for your answer to the question")
    commands.add_parser("register", help="register this PC's install token if it has none")
    commands.add_parser("token-hash", help="print the install token's SHA-256")
    redeem = commands.add_parser("redeem", help="sign in with a code and register this PC's device key")
    redeem.add_argument("--brain", required=True, help="the brain's node endpoint, wss://<host>/v1/node")
    redeem.add_argument("--name", default=DEFAULT_NAME, help=f"this PC's name in the home (default {DEFAULT_NAME!r})")
    commands.add_parser("device-key", help="whether this PC has a TPM 2.0 and a device key")
    relink = commands.add_parser("relink", help="forget the install token and device key, to sign in again")
    relink.add_argument("--yes", action="store_true", help="don't ask first")
    args = parser.parse_args(argv)

    logs.setup(to_file=args.command != "voice-fetch")
    if args.command == "app":
        from .app import run_app

        return run_app(_single_instance, _time_zone(), startup=args.startup, update_failed=args.update_failed)
    if args.command == "uninstall-cleanup":
        from . import maintenance

        maintenance.uninstall_cleanup(Path(sys.executable).parent)
        return 0
    if args.command == "register":
        token.install_token()
        print("This PC has an install token in Credential Manager.")
        return 0
    if args.command == "token-hash":
        print(token.sha256_hex(token.install_token(register=False)))
        return 0
    if args.command in ("redeem", "device-key", "relink"):
        return device_key_command(args)
    if args.command == "voice-fetch":
        from .voice import model

        print(f"The wake-word model is ready in {model.fetch(model.model_dir())}.")
        return 0
    if args.command == "fake-demo":
        return run_node("", DEFAULT_NAME, demo=True, wait_for_answer=args.wait_for_answer)
    return run_node(args.brain, args.name, voice=not args.no_voice)


if __name__ == "__main__":
    sys.exit(main())
