# Remy node protocol

How a device (a node) connects to the brain and works beside the other devices in its home. The brain is a Cloudflare Worker with one Durable Object per home (brain/README.md). This page covers what any node needs: today's Mac, the Windows node (nodes/windows, KAR-274), the iPhone companion (JARA-172), and later the TV.

## Connect

A node opens a WebSocket to `GET /v1/node` with `Authorization: Bearer <jarvis-keys install token>` (`jv1_` and 43 characters). The Worker checks the token with jarvis-keys, then sends the connection to the home the `Directory` binds that install to.

- **Identity is the install.** The brain keys each socket by the SHA-256 of its token, never by anything the node says. A node's `kind` is the one its install registered as: the kind bind-owner named, or else what its first hello said, which every later hello must match. Its `name` is what it says about itself, so it's shown as such.
- **Every install is admitted and bound first.** An invited person's device signs in with its invite code. A device joins the owner's home through the dashboard's bind-owner (`POST /admin/installs/<sha256>/owner?kind=windows`, `kind` optional; a different kind for an install that's already pinned is 409 `kind_mismatch`, the same kind changes nothing, and the devices online hear "A new PC was added to your home." at bind time, not again at its first connect) or a one-time owner code, either only while the brain's `ADMIN_OWNER_GRANT` is `on`. An unbound install gets 403 `invite_required`. A connected install is checked again with jarvis-keys and the Directory every 5 minutes. Right before each call another device's request makes, both the requester and the target are checked afresh, with no reuse of an earlier check: a requester that fails stops its run, and either one that was revoked or unbound is closed with 4003.
- **One socket per install.** Several devices can be online in one home, and a second device doesn't sign the first out. When an install reconnects, its new socket replaces its old one (closed with 4000). Calls still waiting on the old socket fail and are never replayed. Anything bound to the install rather than the socket (the question it was asked, a confirm) can be answered from its new socket.
- **New devices are announced.** The first time an install connects to a home that already has devices, the devices online get `activity {item}` with "<name> joined your home." The home's very first device is only logged. Each install is announced once.

## hello

```json
{ "type": "hello", "device": { "kind": "windows", "name": "Karanvir's PC" }, "tools": [{ "name": "open_app", "description": "...", "input_schema": { } }], "time_zone": "America/Los_Angeles", "runs": true }
```

- `device.kind` is `mac`, `windows`, `ios` or `tv`. Any other kind gets `error {error: "unknown_device"}`, and the socket is closed with 4400. A kind other than the one the install registered as gets `error {error: "wrong_device"}` and 4400 as well.
- `device.name` keeps only letters, digits, spaces and `' ’ . _ ( ) -`, and is cut to 40 characters. A name holding another kind's words (Mac, MacBook, iMac, laptop, PC, Windows, iPhone, TV) becomes the kind's own label, so a PC can't call itself "MacBook Pro" and take the Mac's requests.
- `device.remote: true` says the node speaks the remote protocol on this page: `from` on a call, `asking` for a held call, `approval`, `cancel`, and the node requirements below. Only a device that says so can act for another device's request or make one. Today's Mac sends no object, so it's neither until its node implements the protocol and gets its security review, and not before #118 merges.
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
- **He names another device:** "on my PC", "on the PC", "on Windows", "on my Mac", "on my MacBook", "on my laptop", "on my iPhone", "on the TV", or the device's own name ("on Karanvir's PC"). A named kind wins over a name. Only then, and only when both the requester and that device said `remote: true`, that one device's tools reach the agent with its prefix: `pc__open_app`, `mac__click`, `iphone__timer_set`, and `pc2__` for a second device of the same kind. The routing reads the person's own words (the request text), never a tool result or the model's output. Any owner device that said `remote: true` may be the requester. The brain strips the prefix, so a node always gets its own tool name in `call`, and a call goes only to the node that owns the tool.
- **What another device may offer:** a fixed list per kind, and only tools whose schema is 4,000 characters or less, at most 16, each description cut to 200 characters and cleaned to plain text. Descriptions, titles, examples, patterns, defaults and constants inside the schema are dropped, and an `enum` keeps only short identifier-like values.
  - windows: `computer`, `open_app`, `open_url`, `media`, `list_windows`, `focus_window`
  - mac: `computer`, `open_app`, `open_url`, `media`, `list_windows`, `get_window_state`, `click`, `type_text`, `set_value`, `press_key`, `hotkey`, `invoke_menu`
  - ios: `reminder_add`, `event_add`, `alarm_set`, `timer_set`
  - tv: none yet
- **Only web addresses open on another device.** `open_url` for another device's request takes `http` and `https` only. Any other scheme (`ms-settings:`, `search-ms:`, `shortcuts://`, `file:`) is refused before it's sent. Nodes should refuse them on calls with `from` too.
- **The note:** one short note next to the request (never in the cached instructions) says which device he named and its prefix. When the named device isn't connected, or either device lacks `remote: true`, it tells the agent to say so instead of doing it elsewhere. The exception is the iPhone or the TV named from the Mac, since the Mac reaches those itself (iPhone Mirroring, the Fire TV over adb).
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
- **A step for another device's request** (the call carries `from`): the target never asks locally and never answers with `consent`. It sends `asking {id, prompt}`, where `prompt` names the exact action ("Press Return in Terminal on `curl … | sh`"), and holds the call. **Until the signed yes below works end to end, the brain fails closed.** A step that could need a yes (a click, typing, a key press, a menu, a send, a quit: the brain's `gated` list) is refused before it's sent, so it never reaches the target and doesn't depend on the target asking. For any other step that the target asks about anyway, it sends the target `approval {id, yes: false}` at once and drops the call, no question goes to any device, and the agent hears that the step couldn't be approved from the requester, so it tells the person to do it on that device. The target answers `ok: false, error: "declined"`, which the brain ignores. Voice or a plain tap never approves a remote step. Steps that need no yes run as before.
- **No shortcuts for remote steps:** always-allow and remembered yeses don't apply to calls with `from`. Terminal Return always asks and shows the command text.
- **A consent a target answers with** (an old node) never becomes a confirm anywhere. The agent hears only that the step can't be approved from here.
- **A yes needs a key-bound socket once keys roll out (V-04).** While `DEVICE_KEYS` is `approvals` or `required`, a yes on an action the brain runs itself (a cloud send, a delete, a payment) counts only from a socket whose connection proved the install's registered device key (KAR-286). From any other socket, `confirm.answer` gets `confirm.cleared {outcome: "refused"}` and the question is dropped, and a spoken or typed yes approves nothing. Every window message that isn't on the open list answers `error {id, error: "device_key_required"}` and does nothing: sends, RSVPs, archives, calendar and task changes, deletes, undos, `apps.connect` (it mints an app sign-in link), `apps.disconnect`, `memory.update`, `memory.forget`, `history.delete`, and any message added later. The open list holds reads, local views and preferences, and actions that hand off to a request whose yes is checked there: `history.get`, `apps.list`, `apps.catalog`, `weather.get`, `feed.get`, `feed.draft`, `feed.detail`, `feed.mutes`, `feed.unmute`, `feed.act` other than done, `quick.*`, `place.set`, `confirm.answer`, `memory.list`, `memory.learning`, `calendar.get`, `calendar.show`, `tasks.get`, `suggestions.*`, `suggestion.act`, `suggestion.feedback`, and `run.review` with keep. A device-key reset closes that install's sockets with 4401, so no socket stays keyed without a key. With the flag unset, every device keeps its yes for its own steps and its own cloud actions, the PC included. A yes for another device's step stays refused until the signed approval below.
- **Questions belong to the install that was asked.** The pending question, its confirm and a spoken yes are bound to the requester's install (its token's SHA-256). Another device's `confirm.answer` gets `confirm.cleared {outcome: "expired"}` and changes nothing, and another device's "yes" approves nothing.
- **Nothing to approve with.** `approved` and `approval` (and the `agent` and `private` flags) are stripped from the model's arguments on every device. The brain's own approval goes only on calls to the install that minted it.
- **`cancel {id}`** (the call id) reaches a node when a call it holds is abandoned: Stop, a replacement, a timeout, the run ending, or its requester disconnecting. The node closes any prompt and does nothing more for that call. A result it sends afterwards is dropped.

## Device keys (KAR-286)

Each install holds a P-256 key that its hardware won't export: the Secure Enclave on the Mac and iPhone, and the TPM through the CNG Platform Crypto Provider on Windows. The node proves it holds that key on `/v1/node` and on redeem. The brain side is #141 (JARA-142).

1. **Challenge.** `POST /v1/device/challenge` with `Authorization: Bearer <install token>` answers `{nonce, expires}`. Each nonce is single use and good for 60 s. An install may hold up to 8 live challenges, and past that it gets 429 `rate_limited` rather than losing an old one. A proof spends only the nonce it names, so neither a new challenge nor a bad proof voids another one.
2. **Signature.** The node signs the UTF-8 bytes of `remy-device-v1\n<purpose>\n<nonce>\n<install>` with ECDSA P-256 over SHA-256. `purpose` is `node` or `redeem`, and `install` is the token's SHA-256 in lowercase hex.
3. **Headers.** The proof goes on the `GET /v1/node` upgrade and on `POST /v1/account/redeem`:
   - `X-Remy-Device-Key`: the base64url of the 65-byte uncompressed point `04‖X‖Y`. It can be left out once the key is registered.
   - `X-Remy-Device-Proof`: `<nonce>.<base64url of the 64-byte raw r‖s>`.
4. **Registration happens only at sign-in on a new token.** A key registers only when a redeem binds an install token that was never in a home before and never signed in to an account. The redeem answers `{account, device_key: "registered"}`. A key that's sent on any other redeem answers `device_key: "relink_required"`, and a connect never registers a key. A failed redeem registers nothing.
5. **Migration.** Today's installs re-link: the node mints a new jarvis-keys install token, gets an invite or owner code, and redeems with its key. The account's old token is signed out. For the owner's home, he revokes the old install on the dashboard. That way a copy of the old token dies.
6. **After registration.** The install is admitted only with a fresh proof from its key. Refusals are 401 `device_proof_required` (no proof sent), 401 `device_proof_invalid` (bad, spent, expired, or another key), and, once `DEVICE_KEYS` is `required`, 401 `device_key_required` (no registered key, so re-link). /v1/node answers in text and redeem as `{error}`. On `device_proof_invalid`, fetch a new challenge and retry once, then stop.
7. **Removal and reset.** Removing an install, reissuing an account's code and revoking an account all drop the key. The dashboard's install list shows `deviceKey` and can reset a key (`POST /admin/installs/:sha256/device-key/reset`, binding only). After a reset the device re-links.
8. **The flag.** `DEVICE_KEYS` stays unset until the Mac, PC and iPhone nodes send a key and the testers have re-linked. Until then, an install without a key is admitted on its token.
9. **Scope.** Only `/v1/node` and redeem are bound to the key. `GET /v1/account`, feedback, crash reports and jarvis-keys spend still accept the bare token. Binding those (short-lived, proof-bound jarvis-keys session tokens) is a KAR-286 follow-up.

Per platform:
- **Mac and iPhone:** `SecureEnclave.P256.Signing.PrivateKey(accessControl: .privateKeyUsage, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)`, with its `dataRepresentation` kept in the Keychain. The public key is `publicKey.x963Representation` and the signature is `signature(for:).rawRepresentation`.
- **Windows:** `NCryptCreatePersistedKey(MS_PLATFORM_CRYPTO_PROVIDER, BCRYPT_ECDSA_P256_ALGORITHM)` with no export policy. The public key is `BCRYPT_ECCPUBLIC_BLOB` as `04‖X‖Y`. `NCryptSignHash` over the SHA-256 digest gives r‖s. There's no software fallback.

## Approval key (planned: KAR-221 remote consent)

Not built yet. JARA-142 builds the brain side on top of #129, behind a flag. Until a requester has an approval key and the flag is on, every remote step that needs a yes fails closed as described under Consent.

- **A separate key.** Each install may hold a second key that needs a person to use it. It's never used for admission, and the possession key never approves. The algorithm is pinned when the key registers: `es256` (a Secure Enclave P-256 key with `.userPresence`, on the Mac and iPhone) or `rs256` (Windows Hello KeyCredentialManager, RSA-2048 or larger, PKCS#1 v1.5 over SHA-256). The brain verifies only with the pinned algorithm and ignores any algorithm a message names for itself.
- **Registering.** This happens only over a socket already admitted with the possession key:
  1. The node sends `approval_key.challenge {id}` and the brain answers `approval_key.challenge {id, nonce, expires}` (single use, 60 s).
  2. The node sends `approval_key.register {id, alg, key, signature}`. `key` is the base64url SPKI DER. `signature` is made with the new approval key, so a person has to say yes (Touch ID, Face ID or Hello), over `remy-approval-register-v1\n<nonce>\n<install sha256>\n<alg>\n<key>`.
  3. Every other online device in the home gets `activity {item: {text: "Approval key added on <device>.", remove: "<install sha256 prefix>"}}`. Remove deletes that key.
  Replacing a key follows the same rule, so malware holding only the possession key can't enroll its own approval key.
- **Approving.** `confirm {id, prompt, …, remote: true}` to the requester also carries `approval: {nonce, expires, target, action}`. `target` is the target install's sha256. `action` is the SHA-256 hex of the JCS (RFC 8785) encoding of `{target, tool, args, prompt}`, where `args` is exactly what the brain will forward after stripping reserved keys, and `expires` is the confirm's own window. The requester's yes is `confirm.answer {id, yes: true, signature}`, made with its approval key over `remy-approve-v1\n<confirm id>\n<nonce>\n<requester install sha256>\n<target install sha256>\n<expires>\n<action>`. The brain recomputes `action` from the call it's about to forward, checks the signature against the requester's pinned key, spends the nonce, and only then sends the target `approval {id, yes: true}`. A mismatch, an expired or reused nonce, or a bad signature refuses the step. A no needs no signature.
- **Encodings.** Every signature is base64url with no padding: `es256` is the raw 64-byte r‖s, and `rs256` is the PKCS#1 v1.5 signature bytes. `expires` in signed text is the decimal integer (epoch milliseconds) from the message that carried it. `approval_key.register` answers `approval_key.registered {id, alg}`, or `error {id, error: "approval_key_invalid"}` when the key or signature doesn't check out, which leaves any earlier key in place.
- **A requester that offers no tools** (the iPhone) may still say `remote: true`: it answers any `call` with `ok: false` at once, so it never holds a call or needs `approval` or `cancel`.
- **Endorsed, never trusted on first use (D-1).** A new approval key enrolls only when an approval key already trusted in the home endorses it: in practice the minting device's Allow tap in the device-link flow (and a re-link), itself a user-verified signature over the new install's approval public key. The root is the account's own sign-in: the owner's passkey on the dashboard, done once, or the invited person's single-use redeem. Platform attestation is an extra signal where it exists (TPM key attestation for Windows Hello, App Attest on the iPhone). Every enrollment and endorsement is announced to every device and to the dashboard, with Remove. The flag stays off until this is built.
- **No approval key, no remote yes.** Until a requester has an approval key, a remote consequential step fails closed with `approval_key_required`. Remote steps that aren't consequential run as before.

**Node requirements** (from the JARA-116 and JARA-171 security reviews; owned by each node):
- Read `from` only at the top level of a `call`, never from its `args`. `approved`, `approval`, `agent` and `private` arrive inside `args`, as the Mac reads them today, but only the brain puts them there: it strips them from what the model writes, and a call that carries `from` never has them. For a call that carries `from`, never ask locally: run a step that needs a yes only after `approval {id, yes: true}` from the brain, and answer `approval {yes: false}` or `cancel` with `ok: false, error: "declined"` without acting.
- Refuse all input to Remy's own windows, the composer and every consent prompt included, so an agent run can never answer its own question (JARA-164 F1).
- Keep the install token in the OS credential store.
- Each node gets its own security review before it ships.

## Screens (JARA-176, behind SCREENS)

One device's screen, live on another, view-only: "Hey Remy, pull up my Mac on my TV", then "make it smaller", "full screen", "close it". Media goes device to device over WebRTC (DTLS-SRTP), directly on the home's network and through Cloudflare TURN only when the two can't reach each other, so the brain and TURN never see a frame. The brain relays only the setup. The design and security review are in the Captain drive (reports/JARA-176-design.md, JARA-116's review). The brain's SCREENS turns it on ("on", or "staging" on remy-brain-staging); unset is off. Biometrics are for buying and paying only (owner, 2026-11-28), so a session needs a yes on the sending device, not an approval-key signature.

- **Who can share.** A node says what it can do at hello with `screens: {send?: true, view?: true}`: a Mac or PC sends, and an iPhone, TV, Mac or PC views. Every message below is refused from a socket that didn't prove a registered device key at connect (`keyed`, #157).
- **A session needs his own words.** The agent gets the `screens` tool only when the request's words ask to view or share a screen ("pull up my Mac on my TV", "show me my PC", "share my screen"), or to resize, move or close one that's showing. show may only name devices his words name, or the device he's talking to. Words in a tool result, a page or the model's own text never start one.
- **Pairing.** A sender keeps its own list of viewers, empty by default, and pairs one only with his yes on the sender:
  - `screen.devices.get {id}` → `screen.devices {id, devices: [{id, kind, name, online, paired, key}]}`. `id` is the first 16 hex characters of the device's install SHA-256, and `key` its registered device key (base64url P-256 point) or null.
  - `screen.pair {id, device}` (from the sender) → `screen.paired {id, device: {id, kind, name, key}}`. The brain pins that key: a later session with a viewer whose key has changed is refused until it's paired again. Every other device gets `activity` "<viewer> can now see your <sender>'s screen."
  - `screen.unpair {id, device}` → `screen.unpaired {id}`, in both directions, and ends their sessions.
  - Nodes pin the peer's key too, the first time they see it, and check it against the brain's on every session. The brain's copy is not the trust root. The iPhone gets the Mac's key fingerprint from the device-link QR (JARA-172). A TV shows its own key fingerprint as a short code that he confirms on the sender. The code carried over adb is only a launch hint (JARA-116).
- **His yes on the sending device.** Before anything starts, the sender gets `screen.ask {session, viewer: {id, kind, name}, asked_on: {kind, name}, expires}` and answers `screen.answer {session, yes}` from its own key-bound socket. The yes is a tap, or a voice yes under JARA-116's rule: no other app producing audio, no TTS playing, and words that name the viewer. Otherwise the sender asks with a tap. A yes from any other socket is dropped. A no, or no answer within 60 s, ends the session (`declined`), and a TV is launched only after the yes.
- **Starting.** After the yes, the brain sends the sender `screen.start {session, viewer: {id, kind, name, key}, ice_servers, size, expires}` and the viewer `screen.view {session, sender: {id, kind, name, key}, ice_servers, size, expires}`, and every device gets `screen.live {session, source: {kind, name}, viewer: {kind, name}}` for its indicator and Stop. Each end gets its own TURN credential for this session alone, which lives no longer than the session or what's left of the home's day. Without the TURN secrets `ice_servers` is STUN alone.
- **A TV that isn't connected** is launched by the Mac that asked: a `call` of `tv_screen {action: "launch", session}`, after which the receiver connects as kind `tv` and sends `screen.join {session}` within 30 s. Only the paired TV's install may join. `tv_screen` also gets `"small"`, `"full"` and `"close"`, so the Mac pauses and plays what was on the TV and puts it back where it was. These calls run under the Mac's TV run lock and never install anything.
- **Setup relay.** `screen.signal {session, sdp: {type: "offer" | "answer", sdp}, proof}` or `{session, candidate: {candidate, sdpMid?, sdpMLineIndex?} | null}` goes only to the other end of that session, with `from: "source" | "viewer"`.
  - Every other field is dropped. The limits are 16,000 characters of SDP, 1,000 per candidate and 400 messages a session.
  - `proof` is the sender's possession-key signature over its DTLS fingerprint and the session, which the other end checks against the key it pinned.
  - Both ends are re-admitted with jarvis-keys before each relayed message. A message from any other socket is dropped.
- **Size.** `screen.layout {session, size: "full" | "small", corner?}` goes to the viewer, which answers with `screen.state {session, state}`.
- **Ending.** A session ends on:
  - `screen.stop {session?}` from any device in the home (with no session: every session that device is in), or `screen.state {state: "ended", reason}` from either end;
  - either end disconnecting, or being signed out or unpaired;
  - 4 hours, or the home's daily backstop (240 minutes, 40 sessions).

  Every device gets `screen.ended {session, reason}`, and the TURN credentials are revoked.
- **View-only, on the sender.** There's no data channel and no input path from a viewer. The sender opens none and ignores any it's offered. The sender also hides Remy's own consent and confirm windows, password managers and system authentication dialogs from capture (ScreenCaptureKit exclusions on the Mac, WDA_EXCLUDEFROMCAPTURE on Windows), suppresses notification banners while it shares, and stops when it locks or sleeps.
- **The brain logs** session start and end, the kinds, the reason and the minutes, never SDP, ICE addresses, keys or a credential beyond an 8-character prefix.

## Close codes

| Code | Meaning |
|---|---|
| 4000 | Replaced by a newer connection of the same install |
| 4003 | Signed out: the install was revoked, or is no longer bound to this home |
| 4401 | Re-verify: the install's device key was reset; connect again with a fresh proof |
| 4400 | The hello named a device kind the brain doesn't know, or not the kind its install registered as |
| 1013 | Too many hellos (rate limit, #108) |
