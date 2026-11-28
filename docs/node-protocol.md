# Remy node protocol

How a device (a node) connects to the brain and works beside the other devices in its home. The brain is a Cloudflare Worker with one Durable Object per home (brain/README.md). This page covers what any node needs: today's Mac, the Windows node (nodes/windows, KAR-274), the iPhone companion (JARA-172), and later the TV.

## Connect

A node opens a WebSocket to `GET /v1/node` with `Authorization: Bearer <jarvis-keys install token>` (`jv1_` and 43 characters). The Worker checks the token with jarvis-keys, then sends the connection to the home the `Directory` binds that install to.

- **Identity is the install.** The brain keys each socket by the SHA-256 of its token, never by anything the node says. A node's `kind` and `name` are what it says about itself, so they're shown as such.
- **Every install is admitted and bound first.** An invited person's device signs in with its invite code. A device joins the owner's home through `admin.mjs bind-owner <sha256>` or a one-time owner code, either only while the brain's `ADMIN_OWNER_GRANT` is `on`. An unbound install gets 403 `invite_required`. A connected install is checked again with jarvis-keys and the Directory every 5 minutes, and afresh right before each call another device's request makes to it. A revoked or unbound one is closed with 4003.
- **One socket per install.** Several devices can be online in one home, and a second device doesn't sign the first out. When an install reconnects, its new socket replaces its old one (closed with 4000). Calls still waiting on the old socket fail and are never replayed. Anything bound to the install rather than the socket (the question it was asked, a confirm) can be answered from its new socket.
- **New devices are announced.** The first time an install connects to a home that already has devices, the devices online get `activity {item}` with "<name> joined your home." The home's very first device is only logged. Each install is announced once.

## hello

```json
{ "type": "hello", "device": { "kind": "windows", "name": "Karanvir's PC" }, "tools": [{ "name": "open_app", "description": "...", "input_schema": { } }], "time_zone": "America/Los_Angeles", "runs": true }
```

- `device.kind` is `mac`, `windows`, `ios` or `tv`. Any other kind gets `error {error: "unknown_device"}`, and the socket is closed with 4400.
- `device.name` keeps only letters, digits, spaces and `' ’ . _ ( ) -`, and is cut to 40 characters.
- A hello with no `device`, or with the string `"mac"` (today's Mac), means `{kind: "mac", name: "Mac"}`, so the shipped Mac works unchanged.
- `runs: true`: the node gets `run`, `label` and `slot` on each call, so it can draw one cursor colour per run.
- The brain answers `ready`, then pushes `features`, `quick`, `place` and `weather`. A node that has no use for them can ignore them.

## Messages

| Direction | Message |
|---|---|
| node → brain | `hello`, `request {id, text}`, `result {id, ok, text?, image?, error?}`, `asking {id, prompt?}`, `stop {run?}`, `confirm.answer {id, yes}` |
| brain → node | `ready`, `call {id, tool, args, run?, label?, slot?, from?}`, `approval {id, yes}`, `cancel {id}`, `status {...}`, `activity {item}`, `confirm {...}`, `confirm.cleared {id, outcome}`, `reply {id, text, state, ms, quiet?}`, `ended {id}` |

- `image` is a base64 PNG with no `data:` prefix.
- **A result counts only from the socket the call went to.** A `result` or `asking` for a call id that went to another socket is dropped and logged as `result_refused`.
- A call times out after 30 s, or 5 minutes after its first `asking`. Later `asking` messages for the same call don't extend it again.

## Tools and routing

- **One device online, or none named:** nothing changes. The requester gets today's tools and instructions, and the prompt carries no device note.
- **He names another device:** "on my PC", "on the PC", "on Windows", "on my Mac", "on my MacBook", "on my laptop", "on my iPhone", "on the TV", or the device's own name ("on Karanvir's PC"). Only then, that one device's tools reach the agent with its prefix: `pc__open_app`, `mac__click`, `iphone__timer_set`, and `pc2__` for a second device of the same kind. The routing reads the person's own words (the request text), never a tool result or the model's output. Any owner device may be the requester. The brain strips the prefix, so a node always gets its own tool name in `call`, and a call goes only to the node that owns the tool.
- **What another device may offer:** a fixed list per kind, and only tools whose schema is 4,000 characters or less, at most 16, each description cut to 200 characters and cleaned to plain text.
  - windows: `computer`, `open_app`, `open_url`, `media`, `list_windows`, `focus_window`
  - mac: `computer`, `open_app`, `open_url`, `media`, `list_windows`, `get_window_state`, `click`, `type_text`, `set_value`, `press_key`, `hotkey`, `invoke_menu`
  - ios: `reminder_add`, `event_add`, `alarm_set`, `timer_set`
  - tv: none yet
- **The note:** one short note next to the request (never in the cached instructions) says which device he named and its prefix. When the named device isn't connected, it tells the agent to say so instead of doing it elsewhere. The exception is the iPhone or the TV named from the Mac, since the Mac reaches those itself (iPhone Mirroring, the Fire TV over adb).
- **The computer tool:** a node that offers screenshots and clicks names a tool `computer` with input `{action: {type: "screenshot"|"click"|"double_click"|"type"|"keypress"|"scroll"|"move"|"drag", x?, y?, button?, text?, keys?, scroll_x?, scroll_y?, path?}}`, the Mac's action shape, and returns the screenshot as `image`.
- **Billing:** every model call is billed to the requester's install. Spend caps are per home.

## Status, activity and reply

- `status {id, started_at, label?, slot?, state, device, step, stuck?}` and `activity` for a run go to the device that asked and to the device it acts on. A step on another device names that device, and so does the run's log ("Opening Chrome on the PC"). `device` is the kind's prefix (`mac`, `pc`, `iphone`, `tv`).
- **A remote run is visible.** A call from another device's request carries `from` (the requester's label, such as `"Mac"`). While that run acts, the target shows "Remy is working from <from>". At the run's first step there, every other online device gets `activity {item: {id: "remote:<run>", text: "Remy is working on your PC from your Mac.", stop: "<run>"}}`, and its Stop is `stop {run}`, which sends `cancel` to the target at once.
- `reply` goes to the requester only.
- Colour slots 0–7 are unique across the home, so two devices' cursors never clash. A call to a device that said `runs: true` carries `run`, `label` and `slot`. The tier's run limit is per home.
- A request from a node without `runs` stops only the runs that node asked for. `stop` with no run stops every run the sender asked for or that acts on it. `stop {run}` stops that run from any device.
- A replaced run sends `ended {id}` to the requester and to each device it acted on. A run that finishes, fails or is stopped sends `ended {id}` to each device it acted on, since only the requester gets its `reply`.

## Consent

A consequential step (send, pay, delete, quit, Terminal Return) needs a person's yes (KAR-246).

- **A step for the device's own request:** the device asks as it does today. The Mac answers with `consent` (and #118's run-bound `consent_token`), and the yes is spoken or tapped on the Mac. Any other device asks locally with a tap and may send `asking {id}` to extend the call's timeout, which the brain doesn't relay.
- **A step for another device's request** (the call carries `from`): the target never asks locally and never answers with `consent`. It sends `asking {id, prompt}`, where `prompt` names the exact action ("Press Return in Terminal on `curl … | sh`"), and holds the call. The brain shows it on the requesting install as `confirm {id, prompt: "On your PC: …", kind: "other", device, remote: true, expires_at}`. The prompt is cleaned to plain text, capped at 300 characters, and never shown to the model. Only `confirm.answer {id, yes}` from that same install counts, which means a tap. A spoken or typed yes gets "Tap Allow on the question", and a "no" or "cancel" stops the run. The brain then sends the target `approval {id, yes}`. On yes the target runs the step and sends its `result`. On no it answers `ok: false, error: "declined"`.
- **No shortcuts for remote steps:** always-allow and remembered yeses don't apply to calls with `from`. Terminal Return always asks and shows the command text.
- **A consent a target answers with** (an old node) never becomes a confirm anywhere. The agent hears only that the step can't be approved from here.
- **Questions belong to the install that was asked.** The pending question, its confirm and a spoken yes are bound to the requester's install (its token's SHA-256). Another device's `confirm.answer` gets `confirm.cleared {outcome: "expired"}` and changes nothing, and another device's "yes" approves nothing.
- **Nothing to approve with.** `approved` and `approval` (and the `agent` and `private` flags) are stripped from the model's arguments on every device. The brain's own approval goes only on calls to the install that minted it.
- **`cancel {id}`** (the call id) reaches a node when a call it holds is abandoned: Stop, a replacement, a timeout, the run ending, or its requester disconnecting. The node closes any prompt and does nothing more for that call. A result it sends afterwards is dropped.

**Node requirements** (from the JARA-116 and JARA-171 security reviews; owned by each node):
- Refuse all input to Remy's own windows, the composer and every consent prompt included, so an agent run can never answer its own question (JARA-164 F1).
- Keep the install token in the OS credential store.
- Each node gets its own security review before it ships.

## Push (iOS)

The iPhone app (`device.kind: "ios"`, tool prefix `iphone`) gets an APNs notification for what it would have missed while its socket was closed (src/push.ts).

- **Register.** After hello the app sends `push.register {token, env: "sandbox" | "production"}`: its APNs device token in hex (64–200 characters) and the APNs environment that issued it. The brain answers `push.registered {env}`, or `error {error: "bad_push_token"}`. Any other kind of device gets `error {error: "push_refused"}`. The token is kept in the home under the install's SHA-256, never under anything the node says, and a new register replaces the old one. A revoked or unbound install loses its token, when its socket is signed out with 4003 and before any push to it.
- **What's pushed.** Only for a request the iPhone made, and only while that install has no socket open: an open socket gets the message itself.
  - A `confirm`, the iPhone's own or one for a step on another device (`remote: true`): alert "Remy needs your yes" with the prompt cut to 180 characters, category `REMY_CONFIRM`, interruption level `time-sensitive`, and `{confirm: id, expires_at}` beside `aps`. `apns-expiration` is the confirm's expiry.
  - A `reply`: alert "Remy" with the reply cut to 180 characters, category `REMY_REPLY`, and `{request: id}`. A quiet or private reply, a stopped run's, and the reply that comes with a confirm aren't pushed.
  - A confirm for a run that read his iPhone (a private run) says only "A step needs your yes. Open Remy to see it.", since its prompt can hold codes and messages the lock screen would show.
- **An iPhone's run outlives its socket.** A run the iPhone asked for keeps going when its socket closes (the app went to the background), so its reply can be pushed. A sign-out (4003) still stops it, and a run from any other device stops whenever its socket closes.
- **Answering from a notification.** A tap usually opens a new socket. `confirm.answer {id, yes}` counts from any socket of the install the confirm went to, and from no other install or device.
- APNs' 410, or 400 `BadDeviceToken`, drops the token. The brain logs `push_sent`, `push_failed {status, reason}` and `push_skipped {reason: "unconfigured"}`, never the token, the key or the alert.
- A deployed Worker's fetch reaches APNs over HTTP/2 through Cloudflare's proxy. `wrangler dev` speaks only HTTP/1.1, so pushes fail locally.

## Close codes

| Code | Meaning |
|---|---|
| 4000 | Replaced by a newer connection of the same install |
| 4003 | Signed out: the install was revoked, or is no longer bound to this home |
| 4400 | The hello named a device kind the brain doesn't know |
| 1013 | Too many hellos (rate limit, #108) |
