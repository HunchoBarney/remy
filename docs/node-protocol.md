# Remy node protocol

How a device (a node) connects to the brain and works beside the other devices in its home. The brain is a Cloudflare Worker with one Durable Object per home (brain/README.md). This page covers what any node needs: today's Mac, the Windows node (nodes/windows, KAR-274), the iPhone companion (JARA-172), and later the TV.

## Connect

A node opens a WebSocket to `GET /v1/node` with `Authorization: Bearer <jarvis-keys install token>` (`jv1_` and 43 characters). The Worker checks the token with jarvis-keys, then sends the connection to the home the `Directory` binds that install to.

- **Identity is the install.** The brain keys each socket by the SHA-256 of its token, never by anything the node says. A node's `kind` is the one its install registered as: the kind bind-owner named, or else what its first hello said, which every later hello must match. Its `name` is what it says about itself, so it's shown as such.
- **Every install is admitted and bound first.** An invited person's device signs in with its invite code. A device already in a home can add another with a device link (below). A device joins the owner's home through the dashboard's bind-owner (`POST /admin/installs/<sha256>/owner?kind=windows`, `kind` optional; a different kind for an install that's already pinned is 409 `kind_mismatch`, the same kind changes nothing, and the devices online hear "A new PC was added to your home." at bind time, not again at its first connect) or a one-time owner code, either only while the brain's `ADMIN_OWNER_GRANT` is `on`. An unbound install gets 403 `invite_required`. A connected install is checked again with jarvis-keys and the Directory every 5 minutes. Right before each call another device's request makes, both the requester and the target are checked afresh, with no reuse of an earlier check: a requester that fails stops its run, and either one that was revoked or unbound is closed with 4003.
- **One socket per install.** Several devices can be online in one home, and a second device doesn't sign the first out. When an install reconnects, its new socket replaces its old one (closed with 4000). Calls still waiting on the old socket fail and are never replayed. Anything bound to the install rather than the socket (the question it was asked, a confirm) can be answered from its new socket.
- **New devices are announced.** The first time an install connects to a home that already has devices, the devices online get `activity {item}` with "<name> joined your home." The home's very first device is only logged. Each install is announced once.

## Device links

A device that is signed in to a home adds another device to it. The device being added never needs the dashboard or an invite.

1. **Mint.** The signed-in device sends `devices.link {id}` and gets `devices.link {id, code, url, app_url, expires_at}`. `code` is 6 characters from `23456789ABCDEFGHJKMNPQRSTVWXYZ` (no 0, O, 1, I, L or U). `url` is the brain's `/link/<code>` page, which shows the code and an Open Remy button, and `app_url` is `remy://link?code=<code>`. A code works once, for 10 minutes. A device may mint 10 codes an hour, and a new code replaces its unused one. Errors: `no_account` (the device is in no home), `rate_limited` and `unavailable`. The brain lists `devices.link` in `features.types`.
2. **Redeem.** The new install sends the code to `POST /v1/account/redeem {code, device: {kind, name}}`, where an invite code would go, with its device proof and `approval_key` as for an invite. The code is read in any case, and spaces and dashes are ignored. The first redeem claims the code and answers 202 `{waiting: true, expires_at}`, plus `device_key: "registered"` when its key registered and `approval_key: "pending"` (or `"invalid"`) when it sent one. Nothing is bound or admitted yet. The same install redeems again every few seconds. It gets 202 until the join is allowed and then 200 `{account}`, admitted with the home's grant. Another install redeeming a claimed, used or expired code gets 410 `used_up`. An install already in another home gets 409 `already_bound`.
3. **Allow.** Every socket of the device that minted the code gets `devices.join {join, device: {id, kind?, name}, expires_at, approval?}`. A device that was offline is asked when it next connects. Its `devices.join.answer {id, join, allow, endorse?}` decides, and only that device's answer counts. It must come from a tap on that device: never voice, never the agent. The device answers `devices.join.cleared {id, join, outcome}` with `allowed`, `denied` or `expired` (nothing left to decide), and its other sockets get the same message without `id`. An allowed install is bound to the home beside the others and pinned to the kind it said. The home's devices get "A new <kind> was added to your home." and the new list.
4. **Endorse (D-1, behind `APPROVAL_KEYS=on`, off by default).** When the minting device holds a trusted approval key and the new install sent one, `devices.join` carries `approval: {nonce, expires, key_sha256, fingerprint}`. The Allow then sends `endorse: {nonce, signature}`, signed with the minting device's approval key (so a person says yes with Touch ID, Face ID or Hello) over `remy-approval-endorse-v1\n<nonce>\n<minting install sha256>\n<new install sha256>\n<key_sha256>`. A good endorsement trusts the new key and the answer adds `approval_key: "trusted"`. Without one, the device still links, but its key stays pending and is never trusted on first use.

**The home's devices.** `devices.list {id}` answers `devices {id, devices}`, and every device gets `devices {devices}` whenever one connects, disconnects, is linked or is removed. Each entry is `{id, kind?, name, linked_at, online, seen_at?, this?}`. `id` is the install token's SHA-256, `name` is what the device last said, `seen_at` is when an offline device was last online, and `this: true` marks the receiving device. `device.remove {id, device}` takes another device out of the home: it's revoked at jarvis-keys, unbound, its device and approval keys are forgotten, and its sockets close with 4003. The sender gets the new list. Errors: `this_device` (a device can't remove itself), `not_found` and `unavailable`. A `status` for a step on a device also carries `device_id`, and so does each entry of a chat turn's `actions` (`{summary, device_id?}` in `history`) that a device ran.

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

- `status {id, started_at, label?, slot?, state, device, device_id?, step, stuck?}` and `activity` for a run go to the device that asked and to the device it acts on. A step on another device names that device, and so does the run's log ("Opening Chrome on the PC"). `device` is the kind's prefix (`mac`, `pc`, `iphone`, `tv`), and `device_id` is the acting install's SHA-256, as in `devices`.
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
- **A yes needs a key-bound socket once keys roll out (V-04).** While `DEVICE_KEYS` is `approvals` or `required`, a yes on an action the brain runs itself (a cloud send, a delete, a payment) counts only from a socket whose connection proved the install's registered device key (KAR-286). From any other socket, `confirm.answer` gets `confirm.cleared {outcome: "refused"}` and the question is dropped, and a spoken or typed yes approves nothing. Every window message that isn't on the open list answers `error {id, error: "device_key_required"}` and does nothing: sends, RSVPs, archives, calendar and task changes, deletes, undos, `apps.connect` (it mints an app sign-in link), `devices.link`, `devices.join.answer`, `device.remove`, `apps.disconnect`, `memory.update`, `memory.forget`, `history.delete`, and any message added later. The open list holds reads, local views and preferences, and actions that hand off to a request whose yes is checked there: `history.get`, `apps.list`, `apps.catalog`, `weather.get`, `feed.get`, `feed.draft`, `feed.detail`, `feed.mutes`, `feed.unmute`, `feed.act` other than done, `quick.*`, `place.set`, `confirm.answer`, `memory.list`, `memory.learning`, `calendar.get`, `calendar.show`, `tasks.get`, `devices.list`, `suggestions.*`, `suggestion.act`, `suggestion.feedback`, and `run.review` with keep. A device-key reset closes that install's sockets with 4401, so no socket stays keyed without a key. With the flag unset, every device keeps its yes for its own steps and its own cloud actions, the PC included. A yes for another device's step stays refused until the signed approval below.
- **Questions belong to the install that was asked.** The pending question, its confirm and a spoken yes are bound to the requester's install (its token's SHA-256). Another device's `confirm.answer` gets `confirm.cleared {outcome: "expired"}` and changes nothing, and another device's "yes" approves nothing.
- **Nothing to approve with.** `approved` and `approval` (and the `agent` and `private` flags) are stripped from the model's arguments on every device. The brain's own approval goes only on calls to the install that minted it.
- **`cancel {id}`** (the call id) reaches a node when a call it holds is abandoned: Stop, a replacement, a timeout, the run ending, or its requester disconnecting. The node closes any prompt and does nothing more for that call. A result it sends afterwards is dropped.

## Device keys (KAR-286)

Each install holds a P-256 key that its hardware won't export: the Secure Enclave on the Mac and iPhone, and the TPM through the CNG Platform Crypto Provider on Windows. The node proves it holds that key on `/v1/node` and on redeem. The brain side is #141 (JARA-142).

1. **Challenge.** `POST /v1/device/challenge` with `Authorization: Bearer <install token>` answers `{nonce, expires}`. Each nonce is single use and good for 60 s, and a nonce is valid only at the brain that issued it. An install may hold up to 8 live challenges, and past that it gets 429 `rate_limited` rather than losing an old one. A proof spends only the nonce it names, so neither a new challenge nor a bad proof voids another one.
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

## Push (iOS)

The iPhone app (an install registered as `ios`, tool prefix `iphone`; a hello that says `ios` isn't enough) gets an APNs notification for what it would have missed while its socket was closed (src/push.ts).

- **Register.** After hello the app sends `push.register {token, env: "sandbox" | "production"}`: its APNs device token in hex (64–200 characters) and the APNs environment that issued it. The brain answers `push.registered {env, key}`, where `key` is a fresh 256-bit AES-GCM key in base64url without padding, or `error {error: "bad_push_token"}`. Any other kind of device gets `error {error: "push_refused"}`. Once DEVICE_KEYS is `approvals` or `required`, a socket that hasn't proved its device key gets `error {error: "device_key_required"}`. The token is kept in the home under the install's SHA-256, never under anything the node says, and a new register replaces the old one and rotates the key. A revoked or unbound install loses its token and key, when its socket is signed out with 4003 and before any push to it: each push first asks jarvis-keys and the Directory, and pushes nothing while either can't answer.
- **What's pushed.** Only for a request the iPhone made, and only while that install has no socket open: an open socket gets the message itself. Apple never sees what a push says:
  - `aps` is `{alert: {title: "Remy", body: "Remy needs your OK"}, category: "REMY_CONFIRM", "mutable-content": 1, sound: "default"}` for a confirm, and body "Remy answered" with category `REMY_REPLY` for a reply.
  - Beside it go the id in plain text (`confirm: id` with `expires_at`, or `request: id`) and `remy: {v: 1, iv, data}`: `iv` is 12 random bytes and `data` the AES-GCM ciphertext with its tag appended, both base64url, under the install's key, with the install's SHA-256 (UTF-8) as additional data. The plaintext is JSON `{title, body}`: "Remy needs your yes" and the prompt cut to 180 characters, or "Remy" and the reply cut to 180. The app's notification service extension opens it.
  - `apns-collapse-id` is the id, and a confirm's `apns-expiration` is its expiry. A quiet or private reply, a stopped run's, and the reply that comes with a confirm aren't pushed.
  - A confirm for a run that read his iPhone (a private run) seals only "A step needs your yes. Open Remy to see it.", since its prompt can hold codes and messages the lock screen would show.
- **An iPhone's run outlives its socket.** A run the iPhone asked for keeps going when its socket closes (the app went to the background), so its reply can be pushed, for at most 10 minutes with none of the install's sockets open; then it's stopped. A bare `stop` (or a "no" for a question it holds) from any of the install's sockets stops it. A sign-out (4003) stops every run the install asked for, one whose socket is already gone too, and a run from any other device stops whenever its socket closes.
- **Answering from a notification.** A tap usually opens a new socket. When a socket of the install the waiting confirm was put to says hello, and the confirm hasn't expired, it gets that same `confirm` again (same id, prompt, kind, app and expires_at), so the app can show the details. `confirm.answer {id, yes}` counts from any socket of the install the confirm went to, and from no other install or device. Before acting on it the brain asks jarvis-keys afresh: a revoked install is signed out (4003), and nothing is done while jarvis-keys can't answer.
- An install gets at most 10 pushes a minute and 60 an hour; past that a push is skipped (`push_skipped {reason: "rate"}`). `push.register` counts against the window's rate limit.
- APNs' 410, or 400 `BadDeviceToken`, drops the token. The brain logs `push_sent`, `push_failed {status, reason}` and `push_skipped {reason: "unconfigured"}`, never the token, either key or the alert.
- A deployed Worker's fetch reaches APNs over HTTP/2 through Cloudflare's proxy. `wrangler dev` speaks only HTTP/1.1, so pushes fail locally.

## Close codes

| Code | Meaning |
|---|---|
| 4000 | Replaced by a newer connection of the same install |
| 4003 | Signed out: the install was revoked, removed by another of the home's devices, or is no longer bound to this home |
| 4401 | Re-verify: the install's device key was reset; connect again with a fresh proof |
| 4400 | The hello named a device kind the brain doesn't know, or not the kind its install registered as |
| 1013 | Too many hellos (rate limit, #108) |
