"""Signing this PC in: the brain's POST /v1/account/redeem {code, device}, with the install token as the
bearer and a fresh proof from this PC's TPM device key (devicekey.redeem), the same route the Mac's first-run
step uses. One field takes every kind of code: an invite code from the invite email, a 6-character link code
from Remy on another device, or an owner code. The brain ignores case, spaces and dashes.

A link code is a join (#172): the first redeem answers 202 {waiting, expires_at, fingerprint}, and this PC
redeems again every few seconds with the same key until the device that made the code allows it (200) or it's
denied or expires (410). While it waits, this PC shows "Approve on your other device", the time left, and its
own key's fingerprint, which the other device's Allow prompt shows too. The fingerprint the brain sends back
must be the one this PC computes from its own key, or the sign-in stops."""

from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass
from typing import Callable

from . import devicekey, devicelink
from .node import confirm_seconds_left

log = logging.getLogger("remy.account")

MESSAGES = {
    "invalid": "Remy didn't recognize this code. Paste a corrected code if you have one.",
    "invalid_code": "Remy didn't recognize this code. Paste a corrected code if you have one.",
    "used_up": "This code is expired or already used. Remy can't request a replacement from this PC yet.",
    "already_bound": "This PC is still signed in to a different Remy home. Switching signs it out of that home.",
    "rate_limited": "Remy temporarily paused sign-in after too many attempts. It didn't send a retry time.",
    "unknown_install": "Remy no longer recognizes this install. Repair makes a new PC identity for sign-in.",
}
EMPTY = "Paste an invite code or a six-character link code to let Remy start sign-in."
WAITING = "Approve on your other device"
NOT_ALLOWED = "This link expired or wasn't approved. Remy stopped this attempt."
EXPIRED = "The link timed out. Remy stopped this attempt."
MISMATCH = "The security code didn't match this PC, so Remy stopped. Don't approve that request."
STOPPED = "Signing in stopped."
RELINK = ("Signed in, but this PC's security key couldn't be registered, because this install signed in before. "
          "Repair sign-in makes a fresh PC identity. The old code may already be used.")
POLL_S = 3.0


def valid_code_format(code: str) -> bool:
    typed = re.sub(r"[^0-9A-Z]", "", code.upper())
    if devicelink.LINK_CODE.fullmatch(typed):
        return True
    if len(typed) == 12 and typed.startswith("REMY"):
        typed = typed[4:]
    return bool(re.fullmatch(r"[0-9A-HJ-KM-NP-TV-Z]{8}", typed.translate(str.maketrans("OIL", "011"))))


def sign_out(store, targets: tuple[str, str], key: devicekey.DeviceKey) -> None:
    """Sign out / start over: forget this brain's install token and its TPM key, and nothing else (the other
    brain's token and key, and the device id, stay). The next connect registers a new token, which signs in
    with a new code."""
    try:
        key.forget()
    except devicekey.NoTpm:
        pass
    store.delete(targets[0])
    log.info("signed out of this brain")


@dataclass
class SignIn:
    ok: bool
    message: str
    relink: bool = False
    action: str = ""


def sign_in(base: str, token: str, code: str, key: devicekey.DeviceKey, name: str,
            http: devicekey.Http = devicekey.brain_request,
            on_waiting: Callable[[str, float], None] = lambda fingerprint, seconds: None,
            sleep: Callable[[float], None] = time.sleep, now: Callable[[], float] = time.time,
            stopped: Callable[[], bool] = lambda: False, renew: bool = True,
            on_retry: Callable[[], None] = lambda: None) -> SignIn:
    """Redeem code (blocking; run it off the UI thread). on_waiting(fingerprint, seconds left) is called on
    each 202 while a join waits for the other device."""
    code = code.strip()
    if not code:
        return SignIn(False, EMPTY)
    device = {"kind": "windows", "name": name}
    uncertain = ("Remy couldn't verify whether sign-in finished. It's checking this PC's connection "
                 "instead of submitting the code again.")
    deadline = None
    mine = ""
    try:
        if stopped():
            return SignIn(False, STOPPED)
        if renew:
            key.renew()
        retries = 0
        while True:
            try:
                answer = devicekey.redeem(base, token, code, key, http, device=device,
                                          renew=False, stopped=stopped)
            except devicekey.RetryableBeforeRedeem:
                if deadline is None:
                    if retries >= 2:
                        return SignIn(False, "Remy couldn't reach sign-in. No code was submitted.", action="retry")
                    retries += 1
                    on_retry()
                    sleep(retries)
                    continue
            except devicekey.Retryable:
                if deadline is None:
                    return SignIn(False, uncertain, action="recheck")
            else:
                if answer.get("waiting") is not True:
                    break
                mine = mine or key.fingerprint()
                if answer.get("fingerprint") != mine:
                    log.warning("the join's fingerprint isn't this PC's key; stopped")
                    return SignIn(False, MISMATCH, action="fresh")
                current = now()
                left = confirm_seconds_left(answer.get("expires_at"), current, devicelink.LINK_MAX_S)
                if left is None:
                    return SignIn(False, NOT_ALLOWED, action="fresh")
                deadline = current + left if deadline is None else min(deadline, current + left)
            if stopped():
                return SignIn(False, STOPPED)
            left = deadline - now()
            if left <= 0:
                return SignIn(False, EXPIRED, action="fresh")
            on_waiting(mine, left)
            sleep(min(POLL_S, left))
            if stopped():
                return SignIn(False, STOPPED)
            if now() >= deadline:
                return SignIn(False, EXPIRED, action="fresh")
    except devicekey.RedeemCancelled:
        return SignIn(False, STOPPED)
    except devicekey.RedeemUncertain:
        return SignIn(False, uncertain, action="recheck")
    except devicekey.NoTpm as error:
        return SignIn(False, str(error), action="tpm")
    except (devicekey.KeyLost, devicekey.SignedOut) as error:
        return SignIn(False, str(error), action="repair")
    except devicekey.DeviceKeyError as error:
        reason = str(error)
        if deadline is not None and reason == "used_up":
            return SignIn(False, NOT_ALLOWED, action="fresh")
        actions = {"invalid": "correct", "invalid_code": "correct", "used_up": "fresh",
                   "already_bound": "switch", "unknown_install": "repair"}
        return SignIn(False, MESSAGES.get(reason, "Remy couldn't complete this PC's security check."),
                      action=actions.get(reason, "update" if reason == devicekey.REDEEM_UNSUPPORTED else ""))
    if answer.get("device_key") == devicekey.RELINK:
        return SignIn(False, RELINK, relink=True, action="repair")
    account = answer.get("account")
    shown = account.get("name") if isinstance(account, dict) else None
    return SignIn(True, f"Signed in{f' as {shown}' if isinstance(shown, str) and shown else ''}. Connecting…")
