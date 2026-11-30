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
import time
from dataclasses import dataclass
from typing import Callable

from . import devicekey, devicelink
from .node import confirm_seconds_left

log = logging.getLogger("remy.account")

MESSAGES = {
    "invalid": "That code didn't work. Check it and try again.",
    "invalid_code": "That code didn't work. Check it and try again.",
    "used_up": "That code has expired or was already used. Ask for a new one: a link code from Remy on your "
               "other device (Link another device), or a new invite.",
    "already_bound": "This PC is already signed in to another Remy home. Use Sign out first.",
    "rate_limited": "Too many tries. Wait an hour, then try again.",
    "unavailable": "Remy can't sign you in right now. Try again in a few minutes.",
    "unknown_install": "Remy doesn't know this PC yet. Quit Remy and open it again.",
}
EMPTY = "Type the code from your invite, or a link code from Remy on your other device."
WAITING = "Approve on your other device"
NOT_ALLOWED = "Your other device didn't allow this PC, or the code ran out. Ask for a new link code and try again."
MISMATCH = ("The security code Remy got back isn't this PC's, so Remy stopped signing in. Ask for a new link code "
            "and try again.")
STOPPED = "Signing in stopped."
RELINK = ("Signed in, but this PC's security key couldn't be registered, because this install signed in before. "
          "Click Start over, then sign in with a new code.")
POLL_S = 3.0
APPROVAL_NOTICES = {
    "missing": "Windows Hello wasn't set up for Remy payments. Set up Hello, then sign in here with a fresh invite or device-link code.",
    "invalid": "Remy couldn't register the Windows Hello payment key. Sign out and sign in with a fresh invite or device-link code.",
    "pending": "Check the Windows Hello payment key on your other device or the Remy dashboard. It can approve payments only after it's trusted.",
}


def sign_out(store, targets: tuple[str, str], key: devicekey.DeviceKey) -> None:
    """Sign out / start over: forget this brain's install token and its TPM key, and nothing else (the other
    brain's token and key, and the device id, stay). The next connect registers a new token, which signs in
    with a new code."""
    store.delete(targets[0])
    try:
        key.forget()
    except devicekey.NoTpm:
        pass
    log.info("signed out of this brain")


@dataclass
class SignIn:
    ok: bool
    message: str
    relink: bool = False
    approval_key: str | None = None


def sign_in(base: str, token: str, code: str, key: devicekey.DeviceKey, name: str,
            http: devicekey.Http = devicekey.brain_request,
            on_waiting: Callable[[str, float], None] = lambda fingerprint, seconds: None,
            sleep: Callable[[float], None] = time.sleep, now: Callable[[], float] = time.time,
            stopped: Callable[[], bool] = lambda: False, renew: bool = True,
            approval: Callable[[str, str], dict[str, str] | None] | None = None) -> SignIn:
    """Redeem code (blocking; run it off the UI thread). on_waiting(fingerprint, seconds left) is called on
    each 202 while a join waits for the other device."""
    code = code.strip()
    if not code:
        return SignIn(False, EMPTY)
    device = {"kind": "windows", "name": name}
    approval_status = "missing" if approval is not None else None
    deadline = None
    mine = ""
    try:
        while True:
            try:
                answer = devicekey.redeem(base, token, code, key, http, device=device,
                                          renew=renew and deadline is None, stopped=stopped, approval=approval)
                approval = None
                if answer.get("approval_key") in ("pending", "trusted", "invalid"):
                    approval_status = answer["approval_key"]
            except devicekey.Retryable:
                if deadline is None:
                    raise
            else:
                if answer.get("waiting") is not True:
                    break
                mine = mine or key.fingerprint()
                if answer.get("fingerprint") != mine:
                    log.warning("the join's fingerprint isn't this PC's key; stopped")
                    return SignIn(False, MISMATCH)
                current = now()
                left = confirm_seconds_left(answer.get("expires_at"), current, devicelink.LINK_MAX_S)
                if left is None:
                    return SignIn(False, NOT_ALLOWED)
                deadline = current + left if deadline is None else min(deadline, current + left)
            if stopped():
                return SignIn(False, STOPPED)
            left = deadline - now()
            if left <= 0:
                return SignIn(False, NOT_ALLOWED)
            on_waiting(mine, left)
            sleep(min(POLL_S, left))
            if stopped():
                return SignIn(False, STOPPED)
            if now() >= deadline:
                return SignIn(False, NOT_ALLOWED)
    except devicekey.RedeemCancelled:
        return SignIn(False, STOPPED)
    except (devicekey.NoTpm, devicekey.KeyLost, devicekey.SignedOut) as error:
        return SignIn(False, str(error))
    except devicekey.DeviceKeyError as error:
        reason = str(error)
        if deadline is not None and reason == "used_up":
            return SignIn(False, NOT_ALLOWED)
        return SignIn(False, MESSAGES.get(reason, f"Remy couldn't sign you in ({reason}). Try again in a minute."))
    if answer.get("device_key") == devicekey.RELINK:
        return SignIn(False, RELINK, relink=True)
    account = answer.get("account")
    shown = account.get("name") if isinstance(account, dict) else None
    return SignIn(True, f"Signed in{f' as {shown}' if isinstance(shown, str) and shown else ''}. Connecting…",
                  approval_key=approval_status)
