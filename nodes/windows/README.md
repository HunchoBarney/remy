# Remy for Windows

Remy's Windows node. It dials out to the brain's `GET /v1/node`, says `hello` with six tools, and runs the brain's calls on this PC with a coloured, labelled agent cursor per run, so "Hey Remy, on my PC open Chrome and search X" said to the Mac happens here. Voice stays on the Mac for v1.

One process does everything: the brain link (asyncio), the tools (Win32 `SendInput`, UI Automation through pywinauto, Pillow for the screen), and the cursor overlay, consent prompt and tray icon (Qt). There is no local IPC of any kind, so there is no port, pipe or file another program could use to drive it.

## Run it on this PC

Needs [uv](https://docs.astral.sh/uv/) (`winget install astral-sh.uv`); uv fetches Python 3.12 and the locked dependencies.

```powershell
cd nodes\windows
.\run.ps1 -FakeDemo                                   # a 20-second scripted session against the local fake brain
.\run.ps1 -Brain wss://<brain host>/v1/node           # the real thing
```

The first real run registers this PC's install token with jarvis-keys and keeps it in Credential Manager. `uv run python -m remy_windows token-hash` prints its SHA-256, which the owner binds to his home (`admin.mjs bind-owner <sha256>`); until then the brain answers 403 `invite_required` and the tray says "Waiting to be added to your home". `--name` changes the device name, which defaults to "Karanvir's PC".

**Don't point it at the production brain until the multi-device brain (KAR-275) is live there.** Today's production home serves one node, so a bound PC connecting would sign the Mac out. Use the staging brain.

The tray icon shows the connection (green connected, grey connecting or offline, amber waiting to be added, red removed) and has **Stop Remy on this PC**, which sends `stop` and ends every call here, and **Quit Remy**. Only one node runs per Windows session. Logs are in `%LOCALAPPDATA%\Remy\logs\node.log`.

## Tools

| Tool | Args | What it does |
|---|---|---|
| `computer` | `{action: {type, x?, y?, button?, text?, keys?, scroll_x?, scroll_y?, path?}}` | The Mac's action shape. `screenshot` returns the primary display at its logical resolution (base64 PNG); `click`, `double_click`, `type`, `keypress`, `scroll`, `move` and `drag` take that screenshot's pixels; `wait` waits a second. |
| `open_app` | `{name}` | Matches the Start menu (desktop and Store apps), launches it and returns when a window appears, or after 10 s with ok "Launched X, window not seen yet." |
| `open_url` | `{url}` | Opens the page in the default browser. |
| `media` | `{key}` | `play_pause`, `next`, `previous`, `volume_up`, `volume_down` or `mute`. |
| `list_windows` | `{}` | Lines of `id<TAB>app<TAB>title`, front to back. |
| `focus_window` | `{id?, title?}` | Brings a window to the front. |

Input is real `SendInput`, so the pointer moves to where Remy clicks; Windows has no background route like the Mac's cua-driver. Keys and characters go one at a time a few milliseconds apart: Windows 11 Notepad and other apps that read key state as they handle each message lose modifiers and repeat characters when a chord or a word arrives in one batch.

## Agent cursor

Each run gets cua-driver's arrow (the same artwork and palette nodes/mac uses: slot 0–7 is blue, lime, pink, red, amber, mint, violet, cyan) with its label in a pill. It glides to each target before the input is sent, pulses on a click, and fades 8 s after the run's last action or when the run ends. The windows are click-through (`WS_EX_TRANSPARENT`), never take focus, and are layered, so the screenshots sent to the brain don't include them while screen recorders do.

## Security model (for JARA-116's review)

**Auth to the brain.** `wss://` only (plain `ws://` is accepted for 127.0.0.1 alone, for the fake brain). TLS is Windows' own validation through truststore, with no option to turn it off. The token goes in the `Authorization` header, never the URL, and the node follows no HTTP redirect, since websockets would resend that header to the other origin. A loopback brain URL gets a throwaway token, so the real one never goes to a local server. Close 4400 (the install is registered as another kind of device) is fatal: the node stops and the tray says so. Close 4000 means another copy of this install took over (another node using the same token), so the node doesn't fight it: it tries once more 5 minutes later, then waits, and the tray says "Remy is running somewhere else on this PC" with a Reconnect. A second copy on the same Windows user exits at start (a named mutex). Close 4003 (revoked) stops retrying for 10 minutes; 403 `invite_required` retries every minute; drops reconnect with backoff. Calls are never replayed: a dropped socket ends every call in flight and closes its prompts.

**Token storage.** `remy_windows/token.py`. Registration is the Mac's: `POST https://jarvis-keys.gokayakusa.workers.dev/v1/installs {device}` with a random device id. Both live only in Credential Manager as generic credentials (`Remy/install-token`, `Remy/device-id`), persisted for this user on this PC, never in a file, config or environment variable. Nothing prints or logs the token; `token-hash` prints only its SHA-256. Logs hold tool names, outcomes, durations and connection states (no arguments, typed text, window titles or screenshots), and the log formatter scrubs anything token-shaped, tracebacks included.

**Local IPC.** None. Node, tools, overlay, prompt and tray are one process; the tray's Stop and Quit call into the node in-process.

**Input-control consent.** `remy_windows/policy.py` and `tools.py`, mirroring nodes/mac's `CuaPolicy`, `Consequence` and `TypedPayloadDeny`:

1. **Guarded windows refuse.** No click, scroll, move or drag lands on, and no key or text goes to, any of Remy's own windows (matched by process, so the consent prompt, the tray menu, the "working from" badge and anything added later alike), UAC, SmartScreen, Windows credential prompts (including legacy dialogs with a password box), the lock screen, Windows' own input tools (On-Screen Keyboard, touch keyboard, Voice Access, Narrator, speech recognition) or a password manager, as an app or a browser tab. `focus_window` refuses them, `open_app` never starts the input tools, and screenshots black them out.
2. **The consent prompt only takes the person's hands.** It drops every input message whose source Windows reports as injected (`GetCurrentInputMessageSource`), so neither the node's `SendInput` nor any other program can press Yes. Yes and Not now are labels, not buttons, so UI Automation's Invoke does nothing on them (`tests/test_desktop.py` tries it). The prompt never takes focus on its own, so keys typed into another window can't answer it; Y and N work only after the person clicks into it, and never on key repeat. It ignores everything for 0.7 s after it appears, and only one question is on screen at a time, so a click aimed at what was there before can't answer it. It is left out of screen captures (`WDA_EXCLUDEFROMCAPTURE`), so the question never reaches the brain in a screenshot.
3. **The never list refuses** whatever anyone says, checked against the app the Start menu actually matched ("assist" finds Quick Assist and refuses) and against typed text: wiping the PC, emptying the Recycle Bin, remote-access tools (AnyDesk, TeamViewer, Quick Assist…), gift cards, wire transfers, and command-shaped typed payloads in any window (`cmd`, `powershell`, `pwsh`, `rm -rf`, `iwr … | iex`, encoded PowerShell, and `format`/`del`/`reg` in a terminal). Remy never types into a password box.
4. **Consequential steps ask:** a press, or Enter or Space on a focused control, whose UI Automation name is Send, Reply, Post, Delete, Pay, Buy, Sign out, Allow, Restart and the rest, and a generic Yes or OK whose dialog says so; Alt+S, Shift+Delete, Ctrl+Enter anywhere and Enter in a compose field; paste (Ctrl+V, Shift+Insert, Win+V); and any Enter-like chord (Enter, Shift+Enter, Ctrl+M, Ctrl+J, keypad Enter, and F5/F8 in script hosts) where it runs something: consoles, terminals, REPLs, PuTTY, IDEs and PowerShell ISE, every Explorer window (address bar, desktop, the Run box in any language), Start search and launchers. The question shows the whole command line, read through UI Automation from the last shell prompt with wrapped rows joined, and the payload check covers all of it; the yes is bound to a hash of that line, and Enter is refused if the line differs when it's pressed. IDE run and debug keys (F5, F8, F9, F10 with any modifier, such as Ctrl+F5 and Shift+F10) and Run or Debug buttons in IDEs and script hosts ask too.
   Opening a file counts as pressing Enter: a double-click, Enter on a selected item, or a context menu's Open or Run as administrator in Explorer, on the desktop or in a file dialog asks before opening anything that runs (.bat .cmd .ps1 .vbs .js .jse .wsf .hta .exe .msi .scr .lnk .url .appref-ms .reg .cpl and the like). The file is judged by its real path from the shell, never its display name (Explorer shows x.bat as "x" and invoice.pdf.exe as "invoice.pdf"), and an item the shell can't name, as in a file dialog, asks. Saving or renaming a file to one of those extensions asks. `open_app` takes only a Start menu name, never a path. Paste from a menu item, and a letter pressed in an open menu, ask; the shortcuts that start Narrator, the on-screen keyboard, voice typing and speech recognition (Win+Ctrl+Enter, Win+Ctrl+O, Win+H, Win+Ctrl+S) are refused. `open_url`, and a link typed or entered in a browser's address bar, skip the question only for exact Google search and YouTube paths; anything else asks, naming the host in punycode, and a link with `\` or `@`, control characters or a scheme other than http and https refuses. A press with no name goes ahead, as on the Mac. The node never sees the person's spoken words and treats screen text as data, so nothing exempts a step from asking.
5. **A yes presses only what it was asked about.** While any question is open, and from a yes until its glide and press are done, every other input is held. The last desktop job, right before the input is sent, runs the guards again and checks the window, the control under the point or in focus, and the command line are still the ones the yes was for; if not, it answers "The screen changed before Remy acted".
6. **Asking for this PC's own request.** The node shows the prompt and sends `asking {id}` (no prompt text) to extend the call's timeout, then answers `result` ok after a yes or `{ok: false, error: "declined"}` after a no or after 290 s.
7. **Asking for another device's request** (the call carries `from`; the hello's `device.remote: true` opts in). Nothing is asked on the PC. The node sends `asking {id, prompt}` naming the exact action (for Terminal Return, "Press Enter in Windows Terminal to run “git status”?"), the brain asks on the requesting device, and only a top-level `approval {id, yes: true}` for a call held in that question runs it; anything else declines. Nothing carries over between calls. A Terminal Return whose command line can't be read whole is refused rather than asked about without the command, and opening a file that runs or an IDE's run or debug is refused for another device's request outright: only a yes on this PC approves those. While such a run acts, the PC shows "Remy is working from Mac" at the top of the screen, with a Stop. Until the requester's signed yes exists (KAR-292), the brain answers every such `asking` with `approval {id, yes: false}`, so remote steps that need a yes are declined.
8. **Stop.** `cancel {id}`, `ended {id}` and Stop (tray, badge, or `stop` from any device) drop the call at once: a prompt closes, input not yet sent never is, and typing stops between characters.
9. **Nothing in a call carries a yes.** `from`, `approved`, `approval`, `agent` and `private` are stripped from the arguments at every depth before anything reads them. A `confirm` the brain relays here for a step on another device (`remote: true`) is declined at once, because approving one from the PC needs Windows Hello (KAR-292).

**Least privilege.** Runs as the signed-in user with no service, and refuses to start elevated ("Run as administrator"). Windows' UIPI keeps a non-elevated process's input out of elevated windows.

**Supply chain.** Every dependency is pinned in `uv.lock` with SHA-256 hashes and `run.ps1` installs with `uv sync --locked`. The project itself is never built (`tool.uv.package = false`), so no build backend is fetched outside the lock. Nothing binary is bundled in this folder. **Out of v1, required for January testers:** Authenticode signing, an installer and signed updates.

## Tests

```powershell
uv sync --locked
uv run pytest                              # protocol and security tests against the fake brain, no desktop input
$env:REMY_DESKTOP_TESTS = "1"; uv run pytest tests/test_desktop.py   # real desktop: moves the mouse onto Remy's own prompt only
```

`tests/test_review.py` has a test for each of JARA-170's W-01 to W-12, the reserved-argument stripping, the remote-consent flow (`from`, `asking`, `approval`, cancel, no reuse of a yes, Terminal Return naming the command, the "working from" badge) and the relayed-confirm decline. `tests/test_protocol.py` drives the node through `remy_windows/fake_brain.py`: the hello's shape and limits, call/result, asking then yes or no, cancel closing the prompt, ended, reconnect after 4000, drops, 4003, 403 `invite_required` and the tray's stop. `tests/test_security.py` covers the guarded-window refusals (consent prompt, UAC, credential dialogs, password managers), the terminal-Enter question, typed payloads, the URL allowlist, and the token never reaching logs or output. `tests/test_desktop.py` checks on the real desktop that injected clicks, keys and UI Automation Invoke can't answer the prompt, that the cursor is click-through, and the screenshot's size.

## Why this stack

Python, because the libraries the brief points at are Python: pywinauto for UI Automation, pywin32 for Credential Manager and the Start menu, plus Pillow and websockets. Input is about 100 lines of ctypes `SendInput`, small enough to review whole. trycua's computer-server isn't used as a server: it serves a remote agent over HTTP and WebSocket on a local port, which the no-ports rule excludes, and its Windows handler is pyautogui and pywinauto underneath, which this uses directly. From Cua it reuses the cursor artwork and session palette (MIT). Qt (PySide6, LGPL, used unmodified as a dependency) gives per-pixel transparent click-through windows, the tray and the prompt on one event loop.
