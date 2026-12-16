# Remy for Windows

Remy's Windows node. It dials out to the brain's `GET /v1/node`, says `hello` with six tools, and runs the brain's calls on this PC with a coloured, labelled agent cursor per run, so "Hey Remy, on my PC open Chrome and search X" said to the Mac happens here. The PC also has its own voice: say "Hey Remy" to the PC (see [Voice](#voice)).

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

In **Appearance**, **Dither background** turns the effect on or off for this Windows user. It defaults to on. Home draws one stationary band behind the inline page headers. Status and update cards are solid, and approval dialogs use a short still behind the header only. Windows reuses the Mac Home app's two pinned `dither-still` PNGs instead of animating, so a window in the tray has no dither timer or rendering work.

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

Ordinary local pointer actions use a 70 ms glide with 30 ms for drawing. Remote work, approved presses and drags keep the longer 350 ms preview. Every path rechecks the target before input. A screenshot still needs an explicit `computer` call. After Windows masks protected regions, PNG encoding can overlap the next step; a frame overtaken by Remy's own input is discarded, not recaptured automatically. Windows doesn't advertise `desktop.live.v1` or accept ticketed input.

## Security model (for JARA-116's review)

**Auth to the brain.** `wss://` only (plain `ws://` is accepted for 127.0.0.1 alone, for the fake brain). TLS is Windows' own validation through truststore, with no option to turn it off. The token goes in the `Authorization` header, never the URL, and the node follows no HTTP redirect, since websockets would resend that header to the other origin. A loopback brain URL gets a throwaway token, so the real one never goes to a local server. Close 4400 (the install is registered as another kind of device) is fatal: the node stops and the tray says so. Close 4000 means another copy of this install took over (another node using the same token), so the node doesn't fight it: it tries once more 5 minutes later, then waits, and the tray says "Remy is running somewhere else on this PC" with a Reconnect. A second copy on the same Windows user exits at start (a named mutex). Close 4003 (revoked) stops retrying for 10 minutes; 403 `invite_required` retries every minute; drops reconnect with backoff. Calls are never replayed: a dropped socket ends every call in flight and closes its prompts.

**Token storage.** `remy_windows/token.py`. Registration is the Mac's: `POST https://jarvis-keys.gokayakusa.workers.dev/v1/installs {device}` with a random device id. Both live only in Credential Manager as generic credentials (`Remy/install-token`, `Remy/device-id`), persisted for this user on this PC, never in a file, config or environment variable. Nothing prints or logs the token; `token-hash` prints only its SHA-256. Logs hold tool names, outcomes, durations and connection states (no arguments, typed text, window titles or screenshots), and the log formatter scrubs anything token-shaped, tracebacks included.

**Device possession key (KAR-286, brain #141).** `remy_windows/devicekey.py`. A P-256 ECDSA key in this PC's TPM 2.0, created through NCrypt's Microsoft Platform Crypto Provider (`NCryptCreatePersistedKey(MS_PLATFORM_CRYPTO_PROVIDER, ECDSA_P256)`) under the name `Remy device key`, for the signed-in Windows user (no machine-key flag). It has export policy 0 and signing-only key usage, and no UI policy. Every open, property read, export and signature passes `NCRYPT_SILENT_FLAG`, so Windows never shows a prompt (this is not Windows Hello; the user-verified approval key is KAR-292). The private key never leaves the TPM: Windows keeps only a TPM-wrapped blob under the user's profile, which nothing but this TPM can load, and the node stores nothing else for it. Before using a key the node checks the provider reports `TPM-Version:2.0`, the key's algorithm group is ECDSA and its public blob is a P-256 `BCRYPT_ECCPUBLIC_BLOB`. There is no software fallback: without a TPM 2.0, sign-in fails with a message saying to turn on the TPM (PTT/fTPM) in firmware.
- *Proof.* For each `/v1/node` connect and each redeem, the node fetches a fresh single-use nonce from `POST /v1/device/challenge` and signs the UTF-8 bytes `remy-device-v1\n<node|redeem>\n<nonce>\n<install sha256>` with `NCryptSignHash` over their SHA-256, which gives raw r‖s. It sends `X-Remy-Device-Key` (base64url `04‖X‖Y`) and `X-Remy-Device-Proof` (`<nonce>.<base64url r‖s>`) on the upgrade or the POST. Nonces are never reused, and a proof for `node` can't serve as one for `redeem`.
- *Registration.* Only at sign-in: `python -m remy_windows redeem --brain wss://<brain>/v1/node` (or the sign-in screen, which calls `devicekey.redeem`) deletes any key under that name and creates a fresh one, then redeems the code with its proof. A key planted under the name before sign-in can never be the one that registers (JARA-170 D-01). The brain registers it only when the install token is new, and answers `device_key: "registered"`. `relink_required` means the token was used before, so the command says to re-link. A connect never creates or registers a key.
- *Connect.* With a key, every connect carries a proof. With no key yet (an install from before device keys), it connects on the token alone, which the brain allows only until `DEVICE_KEYS=required`. A brain refusing the proof with 401 `device_proof_invalid` gets one retry with a new challenge. After that, or after `device_proof_required` or `device_key_required`, the node stops reconnecting, and the tray says "This PC's security key is gone. Sign in to Remy again". A challenge refused with 401 (the token is revoked or unknown) is signed out, the same as close 4003: the tray says "This PC was removed from Remy" and the node waits 10 minutes before trying again. A challenge that fails with 429 or 5xx counts as offline and retries with backoff. Neither one falls back to a connect without a proof.
- *Losing the key* (TPM cleared, new PC, new Windows user, or the profile's key blob deleted). The key can't be recovered or moved, by design. `python -m remy_windows relink` forgets this PC's install token and any dead key, then registers a new token. Redeeming a new code with `redeem` then registers a new key. The brain signs the old token out at that redeem, and the owner can also remove it on the dashboard.
- *Logs and output.* Nothing logs or prints the public key, a nonce, a proof or a signature. `device-key` prints only the key's fingerprint in #172's format: SHA-256 of the `X-Remy-Device-Key` string, with its first 80 bits as base32 `XXXX-XXXX-XXXX-XXXX`. As a second line of defence, the log formatter also scrubs any base64url run of 80 characters or more.
- *Redirects.* The challenge and redeem requests follow no HTTP redirect, so neither the token nor a proof goes to another origin.

**Local IPC.** None. Node, tools, overlay, prompt and tray are one process; the tray's Stop and Quit call into the node in-process.

**Input-control consent.** `remy_windows/policy.py` and `tools.py`, mirroring nodes/mac's `CuaPolicy`, `Consequence` and `TypedPayloadDeny`:

1. **Guarded windows refuse.** No click, scroll, move or drag lands on, and no key or text goes to, any of Remy's own windows (matched by process, so the consent prompt, the tray menu, the "working from" badge and anything added later alike), UAC, SmartScreen, Windows credential prompts (including legacy dialogs with a password box), the lock screen, Windows' own input tools (On-Screen Keyboard, touch keyboard, Voice Access, Narrator, speech recognition) or a password manager, as an app or a browser tab. `focus_window` refuses them, `open_app` never starts the input tools, and screenshots black them out.
2. **The consent prompt only takes the person's hands.** It keeps only input whose source Windows reports as hardware (`GetCurrentInputMessageSource` is `IMO_HARDWARE`) and drops injected, posted, UIAccess and unknown-source input, so neither the node's `SendInput` nor any other program can press Yes. Yes and Not now are labels, not buttons, so UI Automation's Invoke does nothing on them (`tests/test_desktop.py` tries it). The prompt never takes focus on its own, so keys typed into another window can't answer it; Y and N work only after the person clicks into it, and never on key repeat. It ignores everything for 0.7 s after it appears, and only one question is on screen at a time, so a click aimed at what was there before can't answer it. It is left out of screen captures (`WDA_EXCLUDEFROMCAPTURE`), so the question never reaches the brain in a screenshot.
3. **The never list refuses** whatever anyone says, checked against the app the Start menu actually matched ("assist" finds Quick Assist and refuses) and against typed text: wiping the PC, emptying the Recycle Bin, remote-access tools (AnyDesk, TeamViewer, Quick Assist…), gift cards, wire transfers, and command-shaped typed payloads in any window (`cmd`, `powershell`, `pwsh`, `rm -rf`, `iwr … | iex`, encoded PowerShell, and `format`/`del`/`reg` in a terminal). Remy never types into a password box.
4. **Consequential steps ask, and anything the node can't recognise as harmless counts as consequential.** [CONSENT.md](CONSENT.md) lists every rule, what it does for a local and a remote call, and its tests. In short: a press on a consequential label (Send, Delete, Pay, Sign out, Allow and the rest, or a generic Yes or OK whose dialog says so); a press on something UI Automation can't name (no type, an empty, symbol-only or generic name, a browser's page rather than an element in it, a remote desktop, a VM or a game); keyboard sends and Shift+Delete; paste; Enter where a command runs (terminals, IDEs, Explorer, Start search, launchers), where the question shows what Remy typed there since its last Enter, since a shell's input line can't be read whole, and a command over 200 characters is refused; IDE run and debug keys and buttons; opening a file unless it's a folder or AssocQueryString says a known viewer opens its type (Photos, the media players, Edge, Acrobat or Chrome for PDF, Notepad for .txt), judged by its real path; saving or renaming to any other type, judged the way Windows saves the name; a single click on a file, which Explorer can set to open it; every menu or command-bar item but Copy, Cut, Paste, Rename, Properties, New folder, View, Sort by and Refresh while a file is selected, Open with, Send to and Share always, Open, Run and the other open verbs in any menu, any item of a menu class the node doesn't know, and menu accelerators; dragging a file anywhere, and any drag that ends on a file; and links other than exact Google search and YouTube paths. Only http and https links ever open, from `open_url` or the address bar. Screen text is data, and nothing the person says to Remy exempts a step from asking (see [Voice and consent](#voice-and-consent)).
5. **A yes presses only what it was asked about.** While any question is open, and from a yes until its glide and press are done, every other input is held. The last desktop job, right before the input is sent, runs the guards again and checks the window, the control under the point or in focus, and a terminal's whole text are still the ones the yes was for; if not, it answers "The screen changed before Remy acted".
6. **Asking for this PC's own request.** The node shows the prompt and sends `asking {id}` (no prompt text) to extend the call's timeout, then answers `result` ok after a yes or `{ok: false, error: "declined"}` after a no or after 290 s.
7. **Asking for another device's request** (the call carries `from`, which counts whether or not it's a string; the hello's `device.remote: true` opts in). Nothing is asked on the PC. A step only a yes on this PC may approve is refused outright: running a program or code (opening or saving a file that may run, a menu's Open or Run, a menu accelerator, an IDE's run), Enter where a command runs, and a press on something the node can't name. For any other consequential step the node sends `asking {id, prompt}` naming the exact action, refusing instead if the question is longer than the 300 characters the brain relays, the brain asks on the requesting device, and only a top-level `approval {id, yes: true}` for a call held in that question runs it; anything else declines. Nothing carries over between calls. While such a run acts, the PC shows "Remy is working from Mac" at the top of the screen, with a Stop. Until the requester's yes is forwarded, the brain answers every such `asking` with `approval {id, yes: false}`, so remote steps that need a yes are declined.
8. **Stop.** `cancel {id}` drops a call. `run.stopped {id}`, `ended {id}` and Stop (tray, badge, or `stop` from any device) cancel queued steps and refuse late calls for that run on this connection. Typing checks between characters, double-clicks between presses and drags between points; held buttons and modifiers are released. Already delivered input cannot be undone. Uncertain results carry both `completion: "unknown"` and `unsure: true` so the brain won't treat them as safe to retry.
9. **Nothing in a call carries a yes.** `from`, `approved`, `approval`, `agent` and `private` are stripped from the arguments at every depth before anything reads them. A `confirm` the brain relays here for a step this PC asked another device to take (`remote: true`) is shown on the same prompt, and only a hardware tap on Yes answers it, echoing its `action`; a payment needs Windows Hello and is declined, and a malformed or expired one is declined or closed (CONSENT.md, Relayed confirms).

**Least privilege.** Runs as the signed-in user with no service, and refuses to start elevated ("Run as administrator"). Windows' UIPI keeps a non-elevated process's input out of elevated windows.

**Supply chain.** Every dependency is pinned in `uv.lock` with SHA-256 hashes and `run.ps1` installs with `uv sync --locked`. The project itself is never built (`tool.uv.package = false`), so no build backend is fetched outside the lock. Nothing binary is bundled in this folder. Release installers can be signed as described below.

## Build a signed installer

Use the next patch version for every Windows build that goes to testers. Set the
version in `pyproject.toml` and `uv.lock`, then move the relevant notes from
**Unreleased** in [CHANGELOG.md](CHANGELOG.md) to a dated heading such as
`## 0.1.4 - YYYY-MM-DD`, with the planned tag `win-v0.1.4`. Commit those changes
before running the default beta build. It requires a clean checkout and refuses
an existing version tag locally or on `origin`, even if it points at this commit.

After a successful build, use the printed commands to create and push the annotated
tag with the installer SHA-256 before sharing it. The beta installer is
`dist/RemySetup-<version>.exe`; its PE resource carries the numeric file version
and a product-version string `beta:<full source commit>`. Never move a tag or
replace a shared installer with different bytes; use the next patch version instead.
Use `-Channel dev` for
local-only experiments. Dev builds are always unsigned and use `build-dev/`
and `dist/dev/RemyDevSetup-<version>.exe`. Do not install them over a tester's
copy of Remy or send them to the release publisher.

Once KAR-326 is ready, Karanvir needs a public-trust certificate profile and the **Artifact Signing Certificate Profile Signer** role. Install the [Microsoft Artifact Signing client tools](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations) and their prerequisites, put the matching Windows SDK `signtool.exe` on PATH, and sign in with `az login` in the owner session. SignTool uses Microsoft's dlib and Azure's credential chain, so the build never takes credentials. From `nodes/windows` in PowerShell, run:

```powershell
$env:REMY_SIGNING_ENDPOINT = 'https://<region>.codesigning.azure.net'
$env:REMY_SIGNING_ACCOUNT = '<account>'
$env:REMY_SIGNING_PROFILE = '<certificate-profile>'
$env:REMY_SIGNING_DLIB = 'C:\path\to\x64\Azure.CodeSigning.Dlib.dll'
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\packaging\build.ps1
```

SignTool signs `Remy.exe` before the bundle is checked and hashed. Inno then uses the same tool to sign Setup and its uninstaller so its temporary copies are signed as well. Each signature uses SHA-256 with an RFC 3161 timestamp and must pass `signtool verify /pa /v /tw`. With no profile set, the build logs `unsigned build` and skips signing.

Unsigned Remy installations still show the download page. A signed installation can offer **Restart to update** only after it checks a newer Ed25519-signed manifest, downloads and checks the installer's exact size and SHA-256, and verifies its Authenticode chain, publisher subject and file version. It rechecks before launching the per-user installer without elevation or a Windows restart. Update failures leave the download notice when Remy can run. Moving from the unsigned beta to the first signed build is a manual install.

## Voice

"Hey Remy" works on the PC the way it does on the Mac (nodes/mac `Voice.swift`, `WakeWordDetector.swift`, `LiveInputRelay.swift`, `LiveSession*.swift`), in `remy_windows/voice/`:

1. **Wake word** (`wake.py`). Vosk with the Mac's model and its two passes: a listener that knows only "hey remy" runs on all microphone audio; 0.3 s after its match a checker that also knows "hey <name>" for 1,308 first names (FreeBSD's `propernames`, the list macOS ships) plus "hey remedy" takes an early look and prepares Live; 1 s after, the checker decodes the 2.5 s before and 1 s after, and the wake counts when each word scores ≥ 0.6. It runs on its own thread at about 3 % of one core. Nothing heard leaves the PC until the wake is confirmed.
2. **Live** (`live.py`, `webrtc.py`). The confirmed wake opens a GPT-Live session through jarvis-keys `POST /v1/live/sessions` with this PC's install token (the token store the node already has; only the header carries it). WebRTC is aiortc with no ICE servers, the Live events ride the `oai-events` data channel, and Live never acts: its only route to an action is a client delegation.
3. **One breath** (`relay.py`). The microphone keeps a 4 s ring; on the wake, the relay plays the session's input from just after "Hey Remy", so "Hey Remy, open Notepad" needs no pause, then catches up by skipping quiet 10 ms frames.
4. **Hand-off** (`voice.py`, `run.py`). Each delegation becomes `request {id, text, via: "voice"}` on the node's own brain socket, with what the person said. The brain makes the PC the requester, so it acts here by default and sends `reply` here; `reply` goes back into the session as `session.commentary.append` (or `thinking` when quiet) for Live to say in its own voice. "On my Mac …" goes to the brain the same way and the brain routes it. "Not talking to you" closes the session. After 25 s with no word to or from Remy the session stops hearing the room (only the wake word listens), and it closes at 60 s, or at 25 s if it heard speech that wasn't for Remy. While a request is out it stays open, but closes after 120 s with no word from Remy or the brain, and no session lasts past 10 minutes. If the brain's socket drops, Remy says so instead of waiting for a reply that won't come.
5. **Echo cancellation and barge-in** (`audio.py`). Capture and playback are WASAPI shared-mode streams at 48 kHz (PortAudio). Every 10 ms of microphone audio goes through WebRTC's audio processing module (AEC3, noise suppression, high-pass, gain control; LiveKit's build) with every 10 ms Remy plays as its far end, so Remy doesn't hear its own voice or earcons. On top of that, whatever the microphone hears while Remy's voice plays, and for 300 ms after, reaches Live and the wake word as silence: Remy's own voice, or a command said over it, can't become a request or a wake. Barge-in in that window is a Vosk grammar on the PC that knows only "stop", "cancel" and "no". Stop and Cancel end the voice turn and stop its outstanding runs. No cuts playback, stops a single active voice goal when unambiguous, or passes on only “no” otherwise. It never names a new command.
6. **What shows.** While a session is open, a click-through pill above the taskbar says Listening, Working on it or Speaking, with a pulsing red dot and "mic on" whenever the microphone is streaming into Live. The tray tooltip and menu carry the same state, plus **Talk to Remy** and **Listen for "Hey Remy"** (unticked closes the microphone). Earcons: a rising chime on the wake, a falling one when the session closes, a low one on a problem; they play through the echo canceller. (The Mac has no earcons today, so these are the PC's own.)

The pill and every other voice window are in the node's process, so the guard that refuses agent input to Remy's own windows covers them. They have no text field and no button.

Live can delegate before or after the words arrive. With one active voice goal, the first non-echo words or a new delegation pause that goal's pending input and spoken answer on this PC. This isn't a Stop or a new request. A separate question releases the pause, rechecking the original target and approval rules before input. Words that receive no delegation can hold input for at most 600 ms. Unrelated runs don't wait on that pause. Saying the pending goal again while it's still running (“It's the red one that needs to be selected”), with no word it doesn't already have and no question, negation or repeat such as “again”, isn't sent as a second request: Live gets a quiet note and the goal continues once. Select, pick, choose, click, tap and press count as the same action here. A statement that the wanted target is a different one of the same kind (“The one I want is the blue tile.”) replaces the pending goal like a correction; an instruction such as “Select the blue tile.” or anything with “too”, “and” or a question is still sent as its own request. Input already partly delivered isn't replayed; an interrupted sequence reports an unknown outcome.

A clear delegated Stop ends the turn. A clear correction stops the old goal locally and tells the brain to stop it, even if the new target still needs more words. For example, “Actually, wh…” might be a separate question, while “Sorry, change the selection to…” identifies a change but not the target. The replacement submits at sentence end or after a short quiet interval (normally 220 ms, bounded by 600 ms from delegation). A second delegation without new words doesn't erase the pending target. Recognizably incomplete corrections ask for the missing target instead of taking a step. These are English speech cues, not a guaranteed turn boundary. Already submitted words are never replayed.

A correction can carry `revises` with the exact prior request ID for up to 15 seconds on the same socket, once, for context only. This never carries approval or grants screen access. The tray's global Stop also discards speech waiting to settle; a pending correction never resumes on a replacement connection. A bare delegated Stop with one outstanding goal ends that turn without creating a second task. The PC never initiates a launch or capture from transcript fragments.

### Voice and consent

**Consent on the PC stays tap-only.** JARA-116's rule is that a spoken yes ships only as an exact copy of the Mac's local voice yes (KAR-246, remy#118), with the Mac's N-09 fix. #118 isn't merged (JARA-164 asked for changes) and N-09 (anything that sounds like a voice, a video included, can say yes) has no fix on the Mac, so the PC doesn't take a spoken yes:

- The node's own prompt still answers only to the person's click, tap or Y/N key; nothing voice does can reach it.
- While that prompt is open, a bare spoken "yes" (or "send it", "go ahead"…) isn't sent to the brain. Live says to tap Yes on the screen. A spoken no or stop goes to the brain as usual and stops the run.
- When the PC asks, Live is told the PC is showing a question and asks the person to tap.

**Spoken words never skip a question.** Enter where it runs something asks even when the person just said "run git status": a video Remy opened, a call on speaker or anyone in the room can say a command too (JARA-170 V-01). A stricter rule may come back later (KAR-310).

**Privacy.** Logs hold event names, ids, character counts and timings, never a transcript or audio, and a test checks that. No audio is written to disk. The microphone audio reaches Live only while the pill shows the red dot.

### Set up voice

```powershell
uv run python -m remy_windows voice-fetch      # downloads the pinned Vosk model to %LOCALAPPDATA%\Remy\vosk (checks the zip's SHA-256)
.\run.ps1 -Brain wss://<brain host>/v1/node    # voice is on; --no-voice turns it off
```

Windows has to let desktop apps use the microphone: **Settings → Privacy & security → Microphone**, with *Microphone access* and *Let desktop apps access your microphone* on. When it's off, Windows hands Remy silence; the pill and tray say so.

**Model pin.** `model.py` pins the Mac's model (`vosk-model-small-en-us-0.15`, zip SHA-256 `30f26242…942498`), and every unpacked file is checked against `remy_windows/voice/vosk-model.sha256` each time it loads. The Python packages (vosk, aiortc, PyAV, livekit, sounddevice, numpy) are pinned with their hashes in `uv.lock`.

## Tests

```powershell
uv sync --locked
uv run pytest                              # protocol and security tests against the fake brain, no desktop input
$env:REMY_DESKTOP_TESTS = "1"; uv run pytest tests/test_desktop.py   # real desktop: moves the mouse onto Remy's own prompt only
$env:REMY_TPM_TESTS = "1"; uv run pytest tests/test_devicekey_tpm.py   # real TPM: creates and deletes its own test key only
```

`tests/test_review.py` has a test for each of JARA-170's W-01 to W-12, the reserved-argument stripping, the remote-consent flow (`from`, `asking`, `approval`, cancel, no reuse of a yes, Terminal Return refused, the "working from" badge) and the relayed-confirm decline. `tests/test_consent.py` covers the fail-closed rules: the unlabelled press, viewer-only file opens and saves, menus, the 200- and 300-character limits, a non-string `from`, and the http-and-https-only rule for links. `tests/test_confirm.py` covers relayed confirms: a tap answering with the action echoed, a payment declined, malformed, expired and unknown ones failing closed, and only hardware input reaching the prompt. `tests/test_protocol.py` drives the node through `remy_windows/fake_brain.py`: the hello's shape and limits, call/result, asking then yes or no, cancel closing the prompt, ended, reconnect after 4000, drops, 4003, 403 `invite_required` and the tray's stop. `tests/test_security.py` covers the guarded-window refusals (consent prompt, UAC, credential dialogs, password managers), the terminal-Enter question, typed payloads, the URL allowlist, and the token never reaching logs or output. `tests/test_desktop.py` checks on the real desktop that injected clicks, keys and UI Automation Invoke can't answer the prompt, that the cursor is click-through, and the screenshot's size. `tests/test_devicekey.py` runs the device key against a software stand-in for the TPM and a fake of #141's routes. It covers the signed bytes and header shapes, registration only at a redeem on a new token, a fresh key on every redeem, a 401 at challenge showing signed out, `relink_required`, a wrong code registering nothing, one retry for a refused proof, a fresh nonce for each connect, a lost key stopping in `relink_required`, no TPM failing with no fallback, no redirects, and logs free of key material. `tests/test_devicekey_tpm.py` (opt in) creates a key in the real TPM. It checks the key is persisted and has export pol... (line truncated to 2000 chars)

Voice tests need the model (`python -m remy_windows voice-fetch`) and no microphone. `tests/test_voice.py` speaks with Windows' own voices (David and Zira through System.Speech, made at test time, so no audio is checked in): "Hey Remy" with and without noise must wake once, and "Hey Jeremy", "Hey remedy", "Hey Ray" and ordinary talk must not; then the whole pipeline, from audio in the capture path through the wake word, the relay and a fake Live that listens to the input track, to `request` at the fake brain, a call, and the `reply` spoken back; another device by name; a spoken yes while the PC asks; a dismissal; the echo canceller removing a delayed echo of Remy's voice by more than 15 dB; and the model pin. The tests also cover speech over Remy's voice: it never reaches Live or the wake word, and only "stop" or "no" gets through; the 10-minute cap and the idle timeout; the brain dropping mid-request; and the broker refusing a redirect without resending the token. `tests/test_spoken_words.py` checks that a spoken command never skips the tap.

**Wake-word tests:** Point `REMY_TEST_VOSK_MODEL` at a separate pinned model directory. To fill it, set `REMY_VOSK_MODEL` to that same test path when running `uv run --locked python -m remy_windows voice-fetch`. Pytest never uses the app's model path; it skips wake cases if the test path isn't set.

**End to end on this PC** (real Live, the staging brain, small usage): `uv run python tests/e2e_voice.py --brain wss://<staging>/v1/node --input-wav <file> --model-dir <fixture-dir> [--seconds 50] [--playback <file>]` plays a WAV in place of the microphone (speakers stay real) and writes its log to a new temporary directory printed at startup. Use `--use-installed-model-and-logs` instead of `--model-dir` only when you explicitly want Remy's normal model and log paths. The staging connection still uses this PC's staging credentials. `REMY_KEYS_URL` points it at another jarvis-keys. These hooks live only in `tests/`, which the installer doesn't ship.

## Why this stack

Python, because the libraries the brief points at are Python: pywinauto for UI Automation, pywin32 for Credential Manager and the Start menu, plus Pillow and websockets. Input is about 100 lines of ctypes `SendInput`, small enough to review whole. trycua's computer-server isn't used as a server: it serves a remote agent over HTTP and WebSocket on a local port, which the no-ports rule excludes, and its Windows handler is pyautogui and pywinauto underneath, which this uses directly. From Cua it reuses the cursor artwork and session palette (MIT). Qt (PySide6, LGPL, used unmodified as a dependency) gives per-pixel transparent click-through windows, the tray and the prompt on one event loop.
