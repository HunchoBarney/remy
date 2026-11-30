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


def run_app(single_instance: Callable[[], bool], time_zone: str, startup: bool = False,
            update_failed: bool = False) -> int:
    import pywintypes
    from PySide6.QtWidgets import QApplication, QMessageBox

    from . import account, autostart, build_info, config, desktop, devicekey, preferences, token, updates
    from .node import Node, check_brain_url
    from .tools import ToolBox
    from .ui import HomeWindow, QtSurface, input_is_from_person

    app = QApplication.instance() or QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    from . import theme
    theme.install(app)
    if desktop.is_elevated():
        QMessageBox.warning(None, "Remy", "Remy won't run as administrator. Open it normally from the Start menu.")
        return 1
    if not single_instance():
        return 0
    desktop.make_dpi_aware()

    store = token.CredentialStore()
    name = config.device_name()

    def get_token(*, register: bool = True) -> str:
        try:
            return token.install_token(store, register=register, targets=config.credential_targets(node.url))
        except (OSError, pywintypes.error):
            raise token.RegistrationError("Windows couldn't access this PC's saved sign-in.") from None

    exe = autostart.installed_exe()
    home = HomeWindow(build_info.VERSION, autostart.enabled() if exe else None,
                      config.brain_choices() if config.developer_build() else None,
                      dither=preferences.dither_background(), save_dither=preferences.set_dither_background)
    loop = asyncio.new_event_loop()
    surface = QtSurface(on_stop=lambda run=None: node.stop_runs(run), on_quit=app.quit,
                        on_reconnect=lambda: node.reconnect_now(), home=home)
    node = Node(config.PRODUCTION_BRAIN, get_token, ToolBox(surface), surface, name, time_zone,
                ssl_context=token.tls_context(), device_key=devicekey.DeviceKey(name=config.key_name(config.PRODUCTION_BRAIN)))
    stopping = threading.Event()
    updating = threading.Lock()
    redeem_stop: threading.Event | None = None
    repair_code = ""
    continue_code = ""
    resume_link = False
    repair_asked = False

    def cancel_redeem() -> None:
        if redeem_stop is not None:
            redeem_stop.set()
            surface.redeemed(False, "Stopping sign-in. Checking whether it already finished…", "busy")

    def continue_redeem() -> None:
        nonlocal continue_code
        if continue_code and node.state == "invite_required":
            code, continue_code = continue_code, ""
            start_redeem(code)

    def finish_link_sign_in(repair: bool) -> None:
        nonlocal resume_link
        if not input_is_from_person():
            return
        if repair:
            sign_out(resume=True, for_link=True)
        else:
            resume_link = True
            surface.show_home()
            home.code.setFocus()

    def start_redeem(code: str) -> None:
        nonlocal redeem_stop, repair_code
        if redeem_stop is not None:
            return
        if not code.strip():
            surface.redeemed(False, account.EMPTY, "correct")
            return
        if not account.valid_code_format(code):
            surface.redeemed(False, "Remy needs a six-character link code or an eight-character invite code.",
                             "correct")
            return
        if node.state != "invite_required":
            repair_code = code
            surface.redeemed(False, "Remy can't start sign-in until this PC's old sign-in is removed.", "repair")
            return
        url, key = node.url, node.device_key
        try:
            install = get_token()
        except (token.RegistrationError, OSError):
            surface.redeemed(False, "Remy couldn't register this PC. No sign-in code was submitted.", "retry")
            return
        cancelled = redeem_stop = threading.Event()

        def waiting(fingerprint: str, seconds: float) -> None:
            if redeem_stop is cancelled and not cancelled.is_set():
                surface.show_join_wait(fingerprint, seconds)

        def finish(result: account.SignIn) -> None:
            nonlocal redeem_stop, repair_code, resume_link
            if redeem_stop is not cancelled:
                return
            redeem_stop = None
            if cancelled.is_set():
                resume_link = False
                node.restart_connection()
                surface.redeemed(False, account.STOPPED, "fresh")
                return
            repair_code = code if result.action == "switch" else ""
            if result.ok or result.action == "recheck":
                node.restart_connection(resume_link=result.ok and resume_link)
                resume_link = False
            elif result.relink:
                node._set_state(devicekey.RELINK)
            surface.redeemed(result.ok, result.message, result.action)

        def work() -> None:
            try:
                result = account.sign_in(devicekey.http_base(url), install, code, key, name,
                                         on_waiting=lambda fp, left: loop.call_soon_threadsafe(waiting, fp, left),
                                         on_retry=lambda: loop.call_soon_threadsafe(waiting, "", 0),
                                         sleep=cancelled.wait, stopped=cancelled.is_set)
            except Exception as error:
                log.warning("sign-in interrupted: %s", type(error).__name__)
                result = account.SignIn(False, "Remy couldn't verify sign-in. It's checking this PC's connection.",
                                        action="recheck")
            loop.call_soon_threadsafe(finish, result)

        threading.Thread(target=work, name="sign-in", daemon=True).start()

    def sign_out(resume: bool = False, for_link: bool = False) -> None:
        nonlocal resume_link, repair_asked
        if repair_asked or not input_is_from_person():
            return
        repair_asked = True
        question = ("Remove this PC's current Remy sign-in? Remy will make a new sign-in and continue if it "
                    "still has an unused code." if resume else
                    "Sign this PC out of Remy? You'll need a new code to sign in again.")
        target, target_key = node.url, node.device_key
        def forget() -> None:
            nonlocal repair_code, continue_code
            if redeem_stop is not None or node.url != target or node.device_key is not target_key:
                return
            pending = repair_code if resume else ""
            repair_code = continue_code = ""
            surface.redeemed(False, "Removing this PC's old sign-in…", "busy")
            try:
                account.sign_out(store, config.credential_targets(node.url), node.device_key)
            except (devicekey.DeviceKeyError, OSError, pywintypes.error):
                node.restart_connection()
                surface.redeemed(False, "Remy couldn't clear this PC's saved sign-in. It didn't submit a code.",
                                 "repair")
                return
            node.restart_connection()
            if pending:
                continue_code = pending
                surface.redeemed(False, "Remy removed the old sign-in. It's preparing this PC to continue.", "busy")
            else:
                surface.redeemed(False, "Remy removed the old sign-in. It can continue with a fresh code.", "fresh")

        def answer(yes: bool) -> None:
            nonlocal resume_link, repair_asked
            repair_asked = False
            resume_link = yes and for_link
            if yes:
                if voice is not None:
                    voice.stop_turn()
                surface.set_voice_answer(None)
                loop.call_soon_threadsafe(forget)

        surface.ask_confirm("local-account-repair", question, "This PC", answer)

    def choose_brain(url: str) -> None:
        if url not in config.brain_choices().values() or not config.developer_build():
            return
        if voice is not None:
            voice.stop_turn()
        surface.set_voice_answer(None)

        def switch() -> None:
            nonlocal repair_code, continue_code, resume_link
            if redeem_stop is not None:
                return
            repair_code = continue_code = ""
            resume_link = False
            node.url = check_brain_url(url)
            node.device_key = devicekey.DeviceKey(name=config.key_name(url))
            log.info("brain switched to %s", url)
            node.restart_connection()

        loop.call_soon_threadsafe(switch)

    def toggle_autostart(on: bool) -> None:
        try:
            autostart.set_enabled(on)
            if autostart.enabled() != on:
                raise OSError("Open at sign-in did not stick")
        except (OSError, RuntimeError) as error:
            log.warning("open at sign-in not changed: %s", type(error).__name__)
            home.set_autostart_result(autostart.enabled(), "Windows didn't save the change. The switch shows "
                                      "the saved setting.")
        else:
            home.set_autostart_result(on, "")

    home.redeem_requested.connect(lambda code: loop.call_soon_threadsafe(start_redeem, code))
    home.redeem_cancelled.connect(lambda: loop.call_soon_threadsafe(cancel_redeem))
    home.link_requested.connect(node.link_device)
    home.sign_out_requested.connect(sign_out)
    home.repair_requested.connect(lambda: sign_out(resume=True))
    home.link_sign_in_requested.connect(finish_link_sign_in)
    home.ready_to_redeem.connect(lambda: loop.call_soon_threadsafe(continue_redeem))
    home.brain_chosen.connect(choose_brain)
    home.autostart_toggled.connect(toggle_autostart)

    def save_listening(on: bool) -> bool:
        preferences.set_listening(on)
        return on

    voice = None

    def start_voice() -> None:
        nonlocal voice
        if voice is not None:
            return
        try:
            from .voice import run as voice_run
            voice = voice_run.start(loop, node, surface, lambda: get_token(register=False),
                                    enabled=preferences.listening(), save_enabled=save_listening)
        except Exception as error:
            log.warning("voice off: %s", type(error).__name__)
            from .voice.recovery import WIRING
            surface.set_voice_recovery(WIRING, surface.repair_voice)
    start_voice()

    def restart_update(update: updates.Update) -> None:
        if update.prepared is None or exe is None:
            return
        if not updating.acquire(blocking=False):
            surface.set_update(update.version, update.notes, lambda: restart_update(update),
                               detail="Remy is already checking the installer. It won't restart without your approval.")
            return

        def install() -> None:
            def failed(reason: str) -> None:
                surface.set_update(update.version, update.notes,
                                   detail=f"{reason} Your current version still works.",
                                   retry=lambda: retry_update(update))

            try:
                if updates.install(update.prepared, exe, on_failure=failed):
                    app.quit()
            finally:
                updating.release()

        threading.Thread(target=install, name="update-install", daemon=True).start()

    def show_update(update: updates.Update, detail: str = "") -> None:
        restart = (lambda: restart_update(update)) if update.prepared else None
        if not detail and restart is None:
            detail = "Remy couldn't get the update ready. Your current version still works."
        retry = (lambda: retry_update(update)) if exe is not None and restart is None else None
        surface.set_update(update.version, update.notes, restart, detail, retry)

    def retry_update(previous: updates.Update) -> None:
        if not updating.acquire(blocking=False):
            show_update(previous, "Remy is already checking the installer. It won't restart without your approval.")
            return

        def prepare() -> None:
            try:
                update = updates.check(exe=exe)
                if update is None:
                    show_update(previous, "Remy couldn't find a newer update. Your current version still works.")
                else:
                    show_update(update)
            finally:
                updating.release()

        threading.Thread(target=prepare, name="update-retry", daemon=True).start()

    def check_updates() -> None:
        stopping.wait(0 if update_failed else 30)
        last = None
        while not stopping.is_set():
            if updating.acquire(blocking=False):
                try:
                    update = updates.check(exe=None if update_failed else exe)
                    if update is not None:
                        detail = ("The last update didn't finish. Your current version still works."
                                  if update_failed else "")
                        show_update(update, detail)
                    elif last is not None and last.prepared is not None:
                        surface.set_update(last.version, last.notes,
                                           detail="Remy couldn't confirm this update is still current.")
                    last = update
                finally:
                    updating.release()
            stopping.wait(UPDATE_EVERY_S)

    if update_failed:
        log.warning("silent update did not complete; using the download notice")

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
    loop.call_soon_threadsafe(cancel_redeem)
    node.shutdown()
    thread.join(timeout=3)
    return code
