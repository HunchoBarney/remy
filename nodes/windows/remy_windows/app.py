"""The installed Remy (python -m remy_windows app): the tray, Remy's window, sign-in, Link another device,
the update notice, open-at-sign-in and voice, on the production brain. A dev build can also pick staging.

Every brain keeps its own install token and TPM key (config.credential_targets, config.key_name), so the two
never overwrite each other, and Sign out / start over forgets only the current brain's."""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
from typing import Callable

log = logging.getLogger("remy.app")

UPDATE_EVERY_S = 6 * 3600


def run_app(single_instance: Callable[[], bool], time_zone: str, startup: bool = False) -> int:
    from PySide6.QtWidgets import QApplication, QMessageBox

    from . import account, autostart, build_info, config, desktop, devicekey, token, updates
    from .node import Node, check_brain_url
    from .tools import ToolBox
    from .ui import HomeWindow, QtSurface

    app = QApplication.instance() or QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    if desktop.is_elevated():
        QMessageBox.warning(None, "Remy", "Remy won't run as administrator. Open it normally from the Start menu.")
        return 1
    if not single_instance():
        return 0
    desktop.make_dpi_aware()

    state = {"url": config.PRODUCTION_BRAIN}
    store = token.CredentialStore()
    name = config.device_name()

    def targets() -> tuple[str, str]:
        return config.credential_targets(state["url"])

    def get_token() -> str:
        return token.install_token(store, targets=targets())

    exe = autostart.installed_exe()
    home = HomeWindow(build_info.VERSION, autostart.enabled() if exe else None,
                      config.brain_choices() if config.developer_build() else None, "")
    loop = asyncio.new_event_loop()
    surface = QtSurface(on_stop=lambda run=None: node.stop_runs(run), on_quit=app.quit,
                        on_reconnect=lambda: node.reconnect_now(), home=home)
    node = Node(state["url"], get_token, ToolBox(surface), surface, name, time_zone,
                ssl_context=token.tls_context(), device_key=devicekey.DeviceKey(name=config.key_name(state["url"])))
    stopping = threading.Event()

    def restart_connection() -> None:
        def close() -> None:
            if node.ws is not None:
                asyncio.ensure_future(node.ws.close())
        loop.call_soon_threadsafe(close)
        node.reconnect_now()

    def redeem(code: str) -> None:
        if node.state != "invite_required":
            surface.redeemed(False, "Click Start over before signing in with a new code.")
            return
        url, key = state["url"], node.device_key

        def work() -> None:
            try:
                install = get_token()
            except token.RegistrationError:
                surface.redeemed(False, "Remy couldn't register this PC. Check its internet connection and try again.")
                return
            result = account.sign_in(devicekey.http_base(url), install, code, key, name,
                                     on_waiting=surface.show_join_wait, sleep=stopping.wait, stopped=stopping.is_set)
            if result.ok:
                node.reconnect_now()
            elif result.relink:
                loop.call_soon_threadsafe(node._set_state, devicekey.RELINK)
            surface.redeemed(result.ok, result.message)
        threading.Thread(target=work, name="sign-in", daemon=True).start()

    def sign_out() -> None:
        answer = QMessageBox.question(home, "Remy", "Sign this PC out of Remy and start over? You'll need a new code "
                                      "to sign in again.")
        if answer != QMessageBox.StandardButton.Yes:
            return
        account.sign_out(store, targets(), node.device_key)
        restart_connection()

    def choose_brain(url: str) -> None:
        state["url"] = node.url = check_brain_url(url)
        node.device_key = devicekey.DeviceKey(name=config.key_name(url))
        log.info("brain switched to %s", url)
        restart_connection()

    def toggle_autostart(on: bool) -> None:
        try:
            autostart.set_enabled(on)
        except (OSError, RuntimeError) as error:
            log.warning("open at sign-in not changed: %s", type(error).__name__)

    home.redeem_requested.connect(redeem)
    home.link_requested.connect(node.link_device)
    home.sign_out_requested.connect(sign_out)
    home.brain_chosen.connect(choose_brain)
    home.autostart_toggled.connect(toggle_autostart)

    voice = None
    try:
        from .voice import model
        from .voice import run as voice_run

        model.verify()
        voice = voice_run.start(loop, node, surface, get_token)
    except Exception as error:
        log.warning("voice off: %s", type(error).__name__)

    def check_updates() -> None:
        stopping.wait(30)
        while not stopping.is_set():
            if update := updates.check():
                surface.set_update(update.version, update.notes, update.url)
            stopping.wait(UPDATE_EVERY_S)

    async def main() -> None:
        await node.run_forever()

    thread = threading.Thread(target=lambda: loop.run_until_complete(main()), name="brain", daemon=True)
    thread.start()
    threading.Thread(target=check_updates, name="updates", daemon=True).start()
    if not startup:
        surface.show_home()
    log.info("Remy %s (%s) is running as %s", build_info.VERSION, build_info.CHANNEL, name)
    code = app.exec()
    stopping.set()
    if voice is not None:
        voice.close()
    node.shutdown()
    thread.join(timeout=3)
    return code
