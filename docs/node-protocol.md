# Remy node protocol

How a device (a node) connects to the brain and works beside the other devices in its home. The brain is a Cloudflare Worker with one Durable Object per home (brain/README.md). This page covers what any node needs: today's Mac, the Windows node (nodes/windows, KAR-274), the iPhone companion (JARA-172), and later the TV.

## Connect

A node opens a WebSocket to `GET /v1/node` with `Authorization: Bearer <jarvis-keys install token>` (`jv1_` and 43 characters). The Worker checks the token with jarvis-keys, then sends the connection to the home the `Directory` binds that install to.

- **Identity is the install.** The brain keys each socket by the SHA-256 of its token, never by anything the node says.
- **Every install is admitted and bound first.** Nothing joins a home automatically. An invited person's Mac signs in with its invite code. A device joins the owner's home only through `admin.mjs bind-owner <sha256>` (or a one-time owner code), and only while the brain's `ADMIN_OWNER_GRANT` is `on`. For the Windows node, REMA-1 sends the SHA-256 hex of its token (never the token), and JARA-83 binds it. An unbound install gets 403 `invite_required`. A connected install is checked again with jarvis-keys and the Directory every 5 minutes, and before each call to it from another device's request; a revoked or unbound one is closed with 4003.
- **One socket per install.** Several devices can be online in one home at once, and a second device doesn't sign the first out. When an install reconnects, its new socket replaces its old one (which closes with 4000). Calls still waiting on the old socket fail and are never replayed.
- **New devices are announced.** The first time an install connects to a home that already has devices, the devices online get `activity {item}` with "<name> joined your home." The home's very first device is only logged.
- Invited accounts are still one Mac at a time (an invite code signs in one install). Several devices per home is for the owner's home in v1.

## hello

```json
{ "type": "hello", "device": { "kind": "windows", "name": "Karanvir's PC" }, "tools": [{ "name": "open_app", "description": "...", "input_schema": { } }], "time_zone": "America/Los_Angeles", "runs": true }
```

- `device.kind` is `mac`, `windows`, `ios` or `tv`. Any other kind gets `error {error: "unknown_device"}`, and the socket is closed with 4400.
- `device.name` is the person's name for it. Control and format characters are stripped, and it's cut to 40 characters.
- A hello with no `device`, or with the string `"mac"` (today's Mac), means `{kind: "mac", name: "Mac"}`, so the shipped Mac works unchanged.
- `runs: true`: the node gets `run`, `label` and `slot` on each call, so it can draw one cursor colour per run.
- The brain answers `ready`, then pushes `features`, `quick`, `place` and `weather`. A node that has no use for them can ignore them.

## Messages

| Direction | Message |
|---|---|
| node → brain | `hello`, `request {id, text}`, `result {id, ok, text?, image?, error?}`, `asking {id, prompt?}`, `stop {run?}` |
| brain → node | `ready`, `call {id, tool, args, run?, label?, slot?}`, `cancel {id}`, `status {...}`, `activity {item}`, `reply {id, text, state, ms, quiet?}`, `ended {id}` |

- `image` is a base64 PNG with no `data:` prefix.
- **A result counts only from the socket the call went to.** A `result` or `asking` for a call id that went to another socket is dropped and logged as `result_refused`.
- A call times out after 30 s unless the node sends `asking` for it.

## Tools and routing

- **One device online:** nothing changes. The Mac gets today's agent tools and instructions.
- **Several devices online:** the device that sent the request keeps its tools under their own names, so the cached instructions and tool names don't change. Each other device's hello tools reach the agent with its prefix: `pc__open_app`, `pc__computer`, and `mac__…` or `tv__…` when that device isn't the requester. A second device of the same kind gets `pc2__`. The brain strips the prefix, so a node always gets its own tool name in `call`, and a call goes only to the node that owns the tool.
- **Keep it small:** the agent sees at most 16 tools per extra device, each description cut to 200 characters, and each schema exactly as the node sent it, so keep schemas small. Tool names must match `[A-Za-z0-9_-]{1,48}`.
- **Default device:** the one that sent the request. The person names another with "on my PC", "on the PC", "on Windows", "on my Mac", "on my MacBook", "on my laptop", "on my iPhone", "on my phone", "on the TV", or the device's own name ("on Karanvir's PC"). The brain puts one short note next to the request ("He named the PC: do this on the PC with pc__ tools only"), never in the cached instructions. When the named device isn't connected, the note tells the agent to say so instead of doing it elsewhere. The exception is the iPhone or TV asked for from the Mac: the Mac can still reach those itself (iPhone Mirroring, the Fire TV over adb).
- **The computer tool:** a node that offers screenshots and clicks names a tool `computer` with input `{action: {type: "screenshot"|"click"|"double_click"|"type"|"keypress"|"scroll"|"move"|"drag", x?, y?, button?, text?, keys?, scroll_x?, scroll_y?, path?}}`, the Mac's action shape, and returns a screenshot as `image`.
- **Billing:** every model call is billed to the requester's install. Spend caps are per home.

The Windows node's v1 tools: `computer`, `open_app {name}`, `open_url {url}`, `media {key}`, `list_windows` and `focus_window {id?, title?}`.

## Status, activity and reply

- `status {id, started_at, label?, slot?, state, device, step, stuck?}` and `activity` for a run go to the device that asked and to each device the run acts on. A step on another device names it, and the run's log does too ("Opening Chrome on the PC"). `device` is the kind's prefix (`mac`, `pc`, `iphone`, `tv`).
- `reply` goes to the requester only.
- Colour slots 0–7 are unique across the home, so two devices' cursors never clash. A run's call to a device that said `runs: true` carries `run`, `label` and `slot`. The tier's run limit is per home.
- A request from a node without `runs` stops only the runs that node asked for. `stop` with no run stops every run the sender asked for or that acts on it. `stop {run}` stops that run.
- A run that's replaced sends `ended {id}` to the requester and to each device it acted on.

## Consent (v1)

A consequential step (send, pay, delete, quit) needs a yes that the device doing it sees itself (KAR-246).

- **The Mac** works as before: it answers with `consent` (and #118's run-bound `consent_token`), Remy asks, and the yes is spoken or tapped on the Mac.
- **Any other device asks for its own yes.** It never answers with `consent`. It asks the person on its own screen (a tap), holds the call, and sends `asking {id}`. That gives the call 5 minutes instead of 30 s, and the requester's status shows "Waiting for your yes on the PC". Then the node sends the normal `result`: `ok: true` after a yes, or `ok: false, error: "declined"` after a no.
- **No cross-device yes.** A `consent` from a device that didn't make the request is never put to the person. It makes no confirm card, and the agent hears only that the device wants a yes on the device itself. A "yes" said on the Mac while the PC holds a call is answered with "Say yes on the PC itself." A "no" or "cancel" on the Mac stops the run.
- **Nothing to approve with.** `approved` and `approval` (and the `agent` and `private` flags) go only on calls to the requester's own socket. They're stripped from the model's arguments and never sent to another device.
- **`cancel {id}`** (the call id) reaches a node when a call it holds is abandoned: the run stopped, was replaced or ended, the call timed out, or its requester disconnected. The node closes its prompt and does nothing more for that call. A result it sends afterwards is dropped.
- **`asking.prompt`** is never relayed or shown by the brain, so the node shows the question only in its own UI.

Node requirements from the security review (JARA-116), owned by the Windows node:
- The PC's own agent can never give the yes. The node refuses every input action aimed at its consent prompt, and every click and key while the prompt has focus (JARA-164 F1 on the Mac).
- Keep the install token in the OS credential store.
- The node gets its own security review before the Dec 22 demo.

## Close codes

| Code | Meaning |
|---|---|
| 4000 | Replaced by a newer connection of the same install |
| 4003 | Signed out: the install was revoked, or is no longer bound to this home |
| 4400 | The hello named a device kind the brain doesn't know |
| 1013 | Too many hellos (rate limit, #108) |
