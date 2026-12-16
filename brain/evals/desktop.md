# Desktop replay

This exercises the **debug Mac executable** with synthetic inputs, the actual `Home` worker, Agents SDK runner, and `keysClient` through a test service binding. It does not use the installed Remy app, A/V devices, a personal screen, the OS input driver, or a real account. A synthetic event is not a measurement of microphone or WebRTC latency. The fixture is not the signed-in `Remy Eval.app` or a replacement for native end-state tests.

On macOS 26 with Xcode 26, Python 3, Node 24 and Corepack, from the project root:

```sh
cd nodes/mac
python3 ThirdParty/WebRTC/fetch.py
swift build --build-tests --force-resolved-versions --disable-index-store -Xswiftc -gnone -j 3
swift test --skip-build --filter 'LiveDesktopTests|LiveLinkTests|VoiceRequestQueueTests|EndOfSpeechTests|AgentRunsTests|BrainLinkReceiptsTests'
cd ../../brain
corepack pnpm install --frozen-lockfile --ignore-scripts
node --experimental-transform-types --no-warnings --test test/live-desktop.test.ts test/live-workflow.test.ts
node --experimental-transform-types --no-warnings evals/replay-mac.ts 2
```

The last command runs two variants each of navigation, relayout, correction during planning, and permission revocation. `relative_ms` uses the parent process's monotonic `performance.now()` clock. It starts when the fixture sends a lead transcript and delegation, not at the start of real speech. `focus` is a simulated running-window activation. `input` is a bound dispatch to the fixture; `effect` is when the fixture independently hit-tests and updates its state. `answer` is the matching Mac reply after the controller and judge. `muted` records a track enable/disable decision, not the last audible sample. The scripted controller reads generated PNG pixels, waits 35 ms before returning a click, and answers other calls immediately. Its times are **not** inference benchmarks.

## Independent controllers

`desktopSession(async (body, signal) => output, deadlineMs)` in [desktop-session.ts](desktop-session.ts) starts one isolated fixture, returning `{send, events, close, lab, origin}`. Iterate `for await (const event of events)`; after `boot` the helper has already forwarded the hello and feature negotiation. Call `send` with the input objects below and `await close()` in `finally`. The helper forwards `wire` frames to Home and the relevant Home frames to the Mac. Keep iterating while a controller is thinking: new frames, speech and cancellation must still be able to arrive. The default timeout is 60 s, at most five minutes.

The callback receives a synthetic Responses **body**, not authorization headers or an install. It returns one Responses output item or an array; `computer(action)`, `say(text)` and `verdict(achieved)` in [live-session-fixture.ts](../test/live-session-fixture.ts) construct items. An ordinary decision sees `body.input`; a distinct verification call has `body.text.format.name === "remy_check"` and should return a JSON verdict based on visible evidence only. Handle `signal` cancellation, never send the expected answers, model-only hidden state or file paths, and keep private data out. No callback result can dispatch OS input. The test transport returns synthetic token counts and no actual service tier; report real provider model, served tier, usage, failures and timing separately if an authorized external controller supplies decisions. The checked-in runner makes no live calls.

Preserve the order of computer-call outputs. The Responses format needs an image on each one. Older or duplicate views can be 1×1 PNG placeholders, and the newest output can be a placeholder when a call failed or was cancelled. A 1×1 is never an observation: **do not** silently substitute an older image for a missing latest view. Check for failure notes, request a fresh view, and report missing observations separately. Only real window images can supply before/after evidence. For a visible transition a judge can return `verdict(false, true)` to trigger a bounded read-only recheck; an ordinary negative verdict is definitive.

On a requested visual edit a confirmed foreground app switch can supply a new scoped user image without a separate controller decision. A read-only transfer source can precede the current destination during entry. Never use the earlier image for coordinates. The checker may receive up to four labeled images: source, original destination, before the last input, and after it. Compare the proposed spoken reply to the evidence; the reply is not a fact. Test content, save state and spoken numbers separately, including negative controls. No file is proven persisted by a simulator acknowledgement.

For adapters implementing the client side, echo the active window's opaque grant-local `window_context` on a successful, verified foreground `open_app`. Only that app can satisfy the resulting scoped screenshot. Keep window identity independent of pure resizes, but always invalidate stale input bindings and old verification chains on any geometry change. The stale limits are three consecutive and eight total, not eight free retries. The controller stops at the limit rather than feeding another empty view to the model.

## Standalone NDJSON protocol

For a different worker, invoke `python3 -I -B nodes/mac/evals/replay-desktop.py` from the project root. **Do not pass a new flag to an older app.** The launcher verifies the debug-only marker, uses a disposable home, blocks network and confines writes to its temporary directory. One process per test. stdin and stdout use one JSON object per line. Append `"tag":"id"` to get an `ack` for receipt (not completion). Unknown events fail closed. EOF ends the replay.

Inputs:

- `{"type":"brain","frame":{...}}` for `ready`, `features`, `request.receipt`, `call`, `cancel`, `reply`, `status`, `run.stopped` or `ended`. No `scan.connect`. For a minimal peer, send `ready` with `reads_unsure:true`, then `features` with `types:["desktop.live.v1"]`.
- `{"type":"permissions","screen":true,"control":true}` is **synthetic**. Set either flag false to revoke. `{"type":"session","active":true,"lifetime_ms":180000}` starts the lease; set `active:false` to end. Neither permissions nor the feature echo alone starts it.
- `{"type":"window","app":"Fixture","pid":41,"window_id":51,"width":640,"height":320,"png":"..."}` sets the synthetic front window. Use base64 PNG without a prefix; longest edge ≤1280. Optional `front:false` stages an already-running app, `x`/`y` set geometry, `sensitive:true` excludes the window. Optional `field:"body",selection:[3,0],characters:10` supplies synthetic focus identity, UTF-16 range and length, not text. Omit these to test a missing Accessibility anchor. The next event with the same `window_id` replaces it.
- `{"type":"quiet","value":true}` sets the independent room-audio check (false initially). `{"type":"audio","level":0.16,"ms":80}` feeds the real input relay synthetic samples ending now. Send silence explicitly, e.g. `level:0,ms:800`. This injects buffered duration, not real-time playback.
- `{"type":"live","event":{"type":"session.input_transcript.delta","delta":"Select the blue tile.","start_ms":100,"end_ms":710}}`, then `{"type":"live","event":{"type":"session.delegation.created","delegation":{"target":"client","id":"d1"},"offset_ms":710}}`. Use increasing offsets on one session timeline. Output transcript deltas use `session.output_transcript.delta`. A transcript alone never starts a new request. `{"type":"typed","text":"Select the blue tile.","id":"d2"}` skips voice.
- On `input`, apply the action to **your own disposable state**, send the resulting `window`, then `{"type":"effect","id":"…","ok":true,"text":"Pressed."}`. `ok:false` with `unsure:true` models uncertainty; `consent` models a held input, never an automatic approval. Unanswered inputs time out as unknown after four seconds. Do not equate a dispatched input or `ok` with completion.
- `{"type":"stats"}`, `{"type":"stop","run":"d1"}` (omit `run` to stop all), `{"type":"disconnect"}`.

Outputs include `at_ms` on the Mac uptime clock. `boot` carries `protocol:"remy-desktop-replay-v1"` and `hello`; `wire.frame` carries the node's outgoing requests, results and stops. `session.active` shows the local grant. `sample` reports `pid`, `window_id` and whether `binding` was requested; no image. `focus` reports app, run and synthetic window identity. `input` reports `id`, `run`, `action`, `pid` and `window_id`; `cancelled.id` retires an unanswered input. `live.event` is a GPT-Live append; `playback.enabled` is a playout transition. `stats` includes active, working ids, samples and changes; `reply` maps back to the local request id. The fixture supports `computer` and focusing a staged `open_app`; other tools are refused. It does not run the full native approval UI, app integrations or real Accessibility and Screen Recording checks.
