# Code server helper contract (protocol 1)

This is the only interface between Swift (`nodes/mac/RemyCode`, owned by JARA-369) and the Code server helper (`nodes/mac/CodeServer`, owned by JARA-392). The helper is a Node process that wraps the vendored T3 Code server in `vendor/t3code`. Changes are additive only. Anything that changes the meaning of an existing field needs a new protocol number and both owners' agreement.

## Transport

- The helper's stdin and stdout carry UTF-8 JSONL: one JSON object per line, with each line at most 1 MiB. The helper rejects a longer request line with `invalid`. It never writes a longer line: it truncates text fields, and the `truncated:true` field marks that it did.
- Stdout carries protocol messages only. Stderr carries bounded diagnostics, which Swift logs locally and never forwards. No token, credential or prompt text is ever written to stderr.
- There is one helper process per signed-in account. Swift (U5) spawns it with the account's base directory and the allowed workspace roots:
  `remy-code-server --base-dir <dir> --allowed-root <path> [--allowed-root <path> ...]`
- Inside the helper, the adapter starts the T3 server on `127.0.0.1` with an ephemeral port and a one-time `--bootstrap-fd` token. The port, the token and T3's RPC never reach Swift.

### Messages

- Request (Swift → helper): `{"id":Int,"method":String,"params":{...}}`
- Reply (helper → Swift): `{"id":Int,"result":{...}}` or `{"id":Int,"error":{"code":Code,"message":String}}`
- Event (helper → Swift, no id): `{"event":String,"params":{...}}`
- `Code` is one of `invalid | unavailable | stale | authRequired | limitReached | unsupported | busy`.
  - An unknown method replies `unsupported`.
  - Swift ignores unknown events and unknown fields, and so does the helper.
  - `message` is short, human-readable and free of secrets.
- Every request gets exactly one reply. Replies can arrive out of order.

## Lifecycle

- `hello {protocol:1}` → `{protocol:1, version:String, upstream:"t3code v0.1.17 7d83e0c", auth:AuthState}`
  - This must be the first request. Any other request before it replies `invalid`.
  - Swift refuses a helper that reports a different protocol number.
- `shutdown {}` → `{stopped:Bool}`
  - The helper replies `stopped:true` only when all three of these have happened:
    1. Every active turn was interrupted and then force-stopped, and T3 confirmed each one. Each of those turns has already emitted `turn.finished {outcome:"stopped"}`.
    2. The T3 server child process has exited.
    3. The helper is about to exit with code 0.
  - Swift counts Stop as confirmed only when it has `stopped:true` and has also observed the helper process exit. Anything else is unconfirmed, and Swift keeps the sessions.
- If stdin reaches EOF, the helper does what `shutdown` does and exits without a reply.
- `idle.exit {}` (event): the helper is exiting on its own after `--idle-exit-seconds` (default 120, 0 = never) with no request in flight, no running turn and no pending approval. It then does what `shutdown` does and exits with code 0. Swift may treat this exit as clean and respawn the helper on its next request. After sending `idle.exit`, the helper starts no new work: any request it reads before exiting is answered with error `unavailable`, never processed.

## Turns

`turnId` is created by the helper. `threadId` is T3's thread id, which Swift stores in its index for resume.

- `turn.start {cwd:String, prompt:String, threadId:String?, mode:"readOnly"|"workspaceWrite"}` → `{turnId}`
  - The runtime mode is always `approval-required`, with an explicit Codex `sandboxPolicy` for `mode`:
    - `readOnly` → `read-only`, with approval policy `never`: no command asks and none leaves the sandbox
    - `workspaceWrite` → `workspace-write`, scoped to `cwd`, with approval policy `on-request`: only a command that leaves the sandbox asks, and an allowed one runs outside it
  - The helper never uses `full-access`, `auto` or `auto-accept-edits`, and it never sets a full-access override.
  - `cwd` is Remy's isolated working copy, already validated by Swift. The helper also refuses any `cwd` outside the `--allowed-root` directories with `invalid`.
  - A second `turn.start` on a thread that already has a running turn replies `busy`.
  - A `threadId` that T3 doesn't know replies `stale`.
- Events for a turn. Every event carries `turnId`, and they arrive in causal order:
  - `turn.thread {threadId}`, sent once before any other event for the turn.
  - `turn.delta {text, id}`: assistant text, passed on up to four times a second while it is written. `id` names the message it belongs to: a turn can have several, and one can go on after another has begun.
  - `turn.correction {id, text}`: what that message says in the end, when it isn't what was passed on. It replaces the message's whole text. An empty `text` takes the message away: Codex wrote it anew under another `id`.
  - `turn.step {text}`: a short step label.
  - `turn.output {text}`: bounded command output.
  - `turn.approval {approvalId, kind, command:String?, changes:String?, cwd:String, reason:String?}`
    - `kind` is one of `"command"|"fileRead"|"fileChange"|"permission"|"mcpElicitation"|"question"|"other"`.
    - `"question"` is a provider question for the user. Its text is in `reason`, and Swift can only decline it for now.
    - A `readOnly` turn sends only questions. Any other request is declined by the helper before Swift hears of it.
    - `"other"` is any request kind added upstream later, and Swift can only decline it.
  - `turn.resolved {approvalId}`: the provider withdrew or settled the request.
  - `turn.diff {diff}`: a turn's unified diff. This helper never sends it, since T3 and Codex run no Git of their own in a working copy, but Swift still accepts it: at most once, at the end of a completed turn, capped at 512 KiB, with `truncated:true` marking a cut diff. Swift's Compare computes the on-disk patch from the working copy.
  - `turn.finished {outcome}`, where `outcome` is one of `"completed"|"stopped"|"failed"|"authenticationRequired"|"limitReached"|"crashed"|"unsupported"`. This is always the last event for a turn and is sent exactly once.
- `turn.answer {turnId, approvalId, allow:Bool}` → `{accepted:Bool}`
  - Swift sends this only after its own native one-shot sheet. The helper never answers by itself.
  - `allow:true` becomes T3's one-shot `accept`, never `acceptForSession` or `acceptAlways`. `allow:false` becomes `decline`.
  - `allow:true` on a `question` or `other` request replies `unsupported`.
  - An unknown or already resolved `approvalId` replies `{accepted:false}`.
- `turn.stop {turnId}` → `{stopped:Bool}`
  - The reply comes after T3 confirms the interrupt and then `forceStopThread`, and after `turn.finished {outcome:"stopped"}` has been emitted.
  - `false` means unconfirmed, never success.
  - Stopping an already finished turn replies `{stopped:true}`.

## Threads

- `thread.forget {threadId}` → `{forgotten:Bool}`
  - This deletes T3's stored thread, its transcript and its checkpoints in this account's base directory. It is what Remy's Forget does.
  - It replies `busy` while a turn is running on that thread.
  - An unknown thread replies `{forgotten:true}`.

## Auth

This section is for U6. Tokens never cross this pipe.

- `AuthState = {state:"connected"|"signedOut"|"unavailable", account:String?}`
  - `account` is a display label only, never a token or an id usable elsewhere.
- `auth.status {}` → `AuthState`
- `auth.connect {}` → `{url:String}`
  - The helper starts T3's managed Sign in with ChatGPT flow (PKCE, loopback callback).
  - Swift opens the returned `https://auth.openai.com/...` URL in the person's browser.
  - T3's loopback callback completes the sign-in.
  - While a sign-in waits for the person, another `auth.connect` replies its same `url`. After one failed, was declined or expired, it starts a new one.
  - Once the person has finished in the browser it replies `stale`: there is no page to open, and the `auth` event follows.
  - `auth.connect`'s `url` is `https://auth.openai.com/...` with no userinfo and no port, and carries no identity or token hint (no `id_token_hint`, no `login_hint`, nothing derived from a stored token). Reconnect is the same as first sign-in; anything needed to resume stays inside the helper and never crosses stdio.
- `auth.disconnect {}` → `AuthState`. It revokes and deletes the managed credentials for this account.
- An `auth {AuthState}` event follows any change.
- There is no API-key, device-code, `account/login/start` or borrowed `~/.codex` path.

## Limits and safety

- At most 64 requests in flight. More reply `busy`.
- At most one running turn per thread.
- No path, provider or credential ever comes from the web page. Swift composes every request.
- Approval decisions come only from Swift's native sheet. The helper has no auto-approval path.
