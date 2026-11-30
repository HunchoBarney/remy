# Remy for Windows changelog

## Unreleased

Next tester build: **Remy for Windows 0.1.4**.

- Signed installs can check and download a verified update, then let you choose when to restart. If an update fails, you can retry or download it yourself. Unsigned installs still use a manual download. (#247, #271)
- If sign-in or pairing is interrupted, Home tells you what happened and how to continue. It checks whether sign-in finished before asking you to start over. (#270)
- Remy stops instead of clicking when the window or control has changed. It tells you when it can't tell whether an action worked. (#269)
- Voice recovers from more microphone and connection hiccups. Saying Stop cancels the current request, and Home shows the sources for answers that use current information. (#272)
- Home, sign-in, and Settings share the Mac's dither background. You can switch it off in Appearance. Update cards show one action when the update is ready. (#290, #292)

## 0.1.3 - 2026-11-29

Tag: `win-v0.1.3`. Staged on this date; signing and publication are pending.

- Remy no longer lets a tap alone approve a payment on this PC. Other approvals still work as before.

## 0.1.2 - 2026-11-28

Tag: `win-v0.1.2`.

- Home and the installer use the new Remy look. Turn off **Listen for Hey Remy** in Home or the tray to stop Remy listening.

## 0.1.1 - 2026-11-28

Tag: `win-v0.1.1` (reconstructed). The original installer was built at `b8643db` with the version bumped to 0.1.1 in two uncommitted files. The tag preserves that exact source tree; the installer was not rebuilt.

- First published Windows beta. Install for your Windows account, join your home with an invite or another device, and start a voice request with “Hey Remy.”
