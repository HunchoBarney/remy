# Code server helper client

**Offline integration only. Live runs stay off.** Remy's Code turns run on the Code server helper (`nodes/mac/CodeServer`, wrapping the vendored T3 Code server). RemyCode is the Swift side of that link. The only interface is [CONTRACT.md](../CodeServer/CONTRACT.md), protocol 1. Nothing here signs in, reads credentials or reaches a provider; the helper does that, and only after the person connects ChatGPT.

## What RemyCode does

- `CodeHelper(executable:baseDirectory:allowedRoots:)` spawns `remy-code-server --base-dir <dir> --allowed-root <copies>` in its own process group, with only `HOME=<base dir>`, a fixed `PATH` and `LANG`. One helper per signed-in account. The allowed root is that account's working-copies directory (`CodeSessions.copies(in:account:)`). Stdin and stdout carry JSONL lines of at most 1 MiB; a longer line, malformed JSON or a malformed approval ends the link. Stderr is discarded here.
- `start()` sends `hello` and refuses any protocol other than 1. `CodeSessions(directory:account:helper:hello:…)` then runs each turn through `helper.runner()`. Events that arrive before `turn.start`'s reply are kept, in order, for that turn.
- Approvals are answered only after Remy's own native one-shot sheet. `allow:true` is refused locally for `question` and unknown request kinds, which can only be declined.
- Forget deletes the helper's stored thread (`thread.forget`) before Remy's own index entry; if the helper can't confirm, nothing is forgotten.
- Sign-in: `connect()` returns the page to open, accepted only as `https://auth.openai.com/…` with no user, no port and no `id_token_hint` or `login_hint`. `authStatus()`, `disconnect()` and the `authUpdates` stream report a state and a display label, never a token. `CodeSessions` shows `connected` as ready, `signedOut` as signed out. There is no API key, device code, `account/login/start` or borrowed `~/.codex`.

## Lifecycle

- The app builds `CodeSessions(directory:account:link:…)` on a `HelperLink`, and only when the bundled `remy-code-server` exists. Without it, Codex stays unavailable and nothing is spawned.
- No helper runs until the Code surface opens (the page sends `wake`) or work needs it (a turn, Forget, sign-in or sign-out). Loading Home and `refresh` never start one, because `hello` starts T3. Codex reads unavailable until the first hello.
- `idle.exit` is a clean exit: the helper turns away new requests with `unavailable`, exits 0 and is dropped without a signal or an error. The next need starts a fresh helper. A `turn.start` turned away by an idle exit runs once more on the next helper. Nothing polls the helper.
- One `stale` on a resumed start fails that turn only; the thread keeps its helper thread id for the next resume.

## Stop

- `turn.stop` counts only when the helper answers `stopped:true`; a timeout or `false` is unconfirmed.
- A Stop sent while `turn.start` awaits its reply waits for that reply, then sends `turn.stop` for the new turn. A start whose outcome is unknown (no reply within 60 s, a broken link, a malformed reply) ends the helper. The turn then ends `crashed` only once the group is confirmed gone, otherwise `stopUnconfirmed`, and its Stop confirms only that exit.
- A close is confirmed only when every turn stopped **and** `shutdown` answered `stopped:true` **and** the helper's process is then seen to exit. Anything else leaves the sessions kept, answering refresh and Stop only, and the host offers Try Again.
- If the link breaks, the helper's process group gets TERM then KILL. Open turns end `crashed` only once the group is confirmed gone, otherwise `stopUnconfirmed`.

## Offline verification

`swift test` runs `CodeHelperTests` against an in-memory helper that plays the contract (ordering, approvals, Forget, sign-in URL checks, refusals, confirmations), plus a `/bin/sh` stand-in that checks the real launch line, environment and the 1 MiB line limit. No Node, T3 server, Codex install or credentials are needed. This proves the Swift side of the contract, not the helper's behaviour or native macOS isolation.
