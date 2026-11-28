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

The first real run registers this PC's install token with jarvis-keys and keeps it in Credential Manager. `uv run remy-node token-hash` prints its SHA-256, which the owner binds to his home (`admin.mjs bind-owner <sha256>`); until then the brain answers 403 `invite_required` and the tray says "Waiting to be added to your home". `--name` changes the device name, which defaults to "Karanvir's PC".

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

**Auth to the brain.** `wss://` only (plain `ws://` is accepted for 127.0.0.1 alone, for the fake brain). TLS is Windows' own validation through truststore, with no option to turn it off. The token goes in the `Authorization` header, never the URL. A loopback brain URL gets a throwaway token, so the real one never goes to a local server. Close 4003 (revoked) stops retrying for 10 minutes; 403 `invite_required` retries every minute; 4000 and drops reconnect with backoff. Calls are never replayed: a dropped socket ends every call in flight and closes its prompts.

**Token storage.** `remy_windows/token.py`. Registration is the Mac's: `POST https://jarvis-keys.gokayakusa.workers.dev/v1/installs {device}` with a random device id. Both live only in Credential Manager as generic credentials (`Remy/install-token`, `Remy/device-id`), persisted for this user on this PC, never in a file, config or environment variable. Nothing prints or logs the token; `token-hash` prints only its SHA-256. Logs hold tool names, outcomes, durations and connection states (no arguments, typed text, window titles or screenshots), and the log formatter scrubs anything token-shaped, tracebacks included.

**Local IPC.** None. Node, tools, overlay, prompt and tray are one process; the tray's Stop and Quit call into the node in-process.

**Input-control consent.** `remy_windows/policy.py` and `tools.py`, mirroring nodes/mac's `CuaPolicy`, `Consequence` and `TypedPayloadDeny`:

1. **Guarded windows refuse.** No click, scroll, move or drag lands on, and no key or text goes to, Remy's own windows (the consent prompt, the tray menu), UAC, SmartScreen, Windows credential prompts, the lock screen or a password manager (1Password, Bitwarden, KeePass, KeePassXC, LastPass, Dashlane, Keeper, RoboForm, Enpass, NordPass, Proton Pass). `focus_window` refuses them too. The check runs again on the desktop thread right before the input is sent, so a prompt that opens mid-call still can't be pressed.
2. **The consent prompt only takes the person's hands.** It drops every input message whose source Windows reports as injected (`GetCurrentInputMessageSource`), so neither the node's `SendInput` nor any other program can press Yes or type Y. It has no default button (Enter does nothing) and is left out of screen captures (`WDA_EXCLUDEFROMCAPTURE`), so the question never reaches the brain in a screenshot.
3. **The never list refuses** whatever anyone says: wiping the PC, emptying the Recycle Bin, remote-access tools (AnyDesk, TeamViewer, Quick Assist…), gift cards, wire transfers, and command-shaped typed payloads (`rm -rf`, `iwr … | iex`, encoded PowerShell, `format`/`del`/`reg` in a terminal). Remy never types into a password box.
4. **Consequential steps ask on this PC:** a press whose UI Automation name is Send, Reply, Post, Delete, Pay, Buy, Sign out, Allow, Restart and the rest; Ctrl+Enter anywhere and Enter in a compose field; Enter in PowerShell, cmd, Windows Terminal or the Run box; `open_url` to a host outside the allowlist (google.com, youtube.com, youtu.be and their subdomains; anything but http and https refuses). A press with no name goes ahead, as on the Mac. The node never sees the person's spoken words and treats screen text as data, so nothing exempts a step from asking.
5. **Asking.** The node sends `asking {id, prompt}`, shows the prompt (Yes / Not now, or Y / N), and answers `result` ok after a yes or `{ok: false, error: "declined"}` after a no or after 290 s. `cancel {id}` closes the prompt and sends nothing more; `ended {id}` does that for each call of the run.

**Least privilege.** Runs as the signed-in user with no elevation and no service. Windows' UIPI already keeps a non-elevated process's input out of elevated windows.

**Supply chain.** Every dependency is pinned in `uv.lock` with SHA-256 hashes and `run.ps1` installs with `uv sync --locked`. Nothing binary is bundled in this folder. **Out of v1, required for January testers:** Authenticode signing, an installer and signed updates.

## Tests

```powershell
uv sync --locked
uv run pytest                              # protocol and security tests against the fake brain, no desktop input
$env:REMY_DESKTOP_TESTS = "1"; uv run pytest tests/test_desktop.py   # real desktop: moves the mouse onto Remy's own prompt only
```

`tests/test_protocol.py` drives the node through `remy_windows/fake_brain.py`: the hello's shape and limits, call/result, asking then yes or no, cancel closing the prompt, ended, reconnect after 4000, drops, 4003, 403 `invite_required` and the tray's stop. `tests/test_security.py` covers the guarded-window refusals (consent prompt, UAC, credential dialogs, password managers), the terminal-Enter question, typed payloads, the URL allowlist, and the token never reaching logs or output. `tests/test_desktop.py` checks on the real desktop that injected clicks and keys can't answer the prompt, that the cursor is click-through, and the screenshot's size.

## Why this stack

Python, because the libraries the brief points at are Python: pywinauto for UI Automation, pywin32 for Credential Manager and the Start menu, plus Pillow and websockets. Input is about 100 lines of ctypes `SendInput`, small enough to review whole. trycua's computer-server isn't used as a server: it serves a remote agent over HTTP and WebSocket on a local port, which the no-ports rule excludes, and its Windows handler is pyautogui and pywinauto underneath, which this uses directly. From Cua it reuses the cursor artwork and session palette (MIT). Qt (PySide6, LGPL, used unmodified as a dependency) gives per-pixel transparent click-through windows, the tray and the prompt on one event loop.
