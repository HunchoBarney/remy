# Remy for Windows beta

You need 64-bit Windows 10 version 2004 (build 19041) or Windows 11, and an enabled TPM 2.0 for sign-in. Download `RemySetup-<version>.exe` from the link your tester coordinator sent and compare its SHA-256 with the checksum they supplied before opening it:

```powershell
Get-FileHash -Algorithm SHA256 "$HOME\Downloads\RemySetup-<version>.exe"
```

This beta is unsigned, so Windows may warn that it can't verify the publisher. Remy.exe itself is unsigned during the beta too, so a SmartScreen warning or a NotSigned status on it is expected. The installer's published SHA-256 is what you check. Stop if the hash doesn't match or you don't recognize the source. Setup installs for your Windows user only and does not need administrator access.

1. Finish setup and open **Remy** from Start. Enter your invite or owner code. If you're already signed in to Remy on another device, select **Link another device** there and use the code it shows instead. Compare the four groups of the security code on both screens before tapping **Allow** on the other device. If they differ, don't approve.
2. To try voice, open **Windows microphone settings** from Remy and allow microphone access for desktop apps. Say “Hey Remy” and wait for its listening indicator. Start with something harmless, such as “Open Notepad on my PC.” Consequential actions that ask for confirmation still need a person at the PC; a spoken yes won't answer a remote prompt.
3. Closing the window leaves Remy in the system tray. Use **Quit Remy** from the tray to stop it, or turn off **Open Remy when I sign in to Windows** to keep it from starting automatically.

To keep this PC from answering “Hey Remy,” turn off **Listen for Hey Remy** in Remy's window or tray menu. The tray shows **Not listening**. This also disables **Talk to Remy** and closes any active voice session. Remy remembers the setting for your Windows user on this PC, including when it opens at sign-in.

**Sign out / start over** forgets this PC's sign-in and requires a new code. To uninstall, open **Settings → Apps → Installed apps → Remy → Uninstall**. This removes the app, its sign-in tokens and the startup entry. The local log directory and the non-secret device identifier are kept. If Remy offers an update, **Download** opens the download page. Remy doesn't download or run the installer.

When reporting a problem, include your Windows version, the Remy version shown in the window, and what happened. Don't include an invite code or install token. If Windows says this PC's security key is missing, choose **Start over** and sign in with a fresh code.
