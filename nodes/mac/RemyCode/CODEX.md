# Local Codex adapter

**Offline integration only. Keep live runs disabled.** The Swift package has no sign-in implementation, account lookup, key fallback, Worker route or unattended mode. A real executable and a valid token **would send** the prompt, code and tool results to the provider and could use plan credits. Nothing here verifies entitlement, consent, overage settings or commercial eligibility.

## Native caller contract

- Use one `CodexClient` per turn. The caller must verify the official native executable's provenance and absolute path, selected folder identity and project trust. A matching `--version` is compatibility evidence, **not** a signature. Don't accept an executable, home directory, credentials, approval arguments or opaque provider thread identifier from web content.
- Supply a dedicated, owner-only (`0700`) `home` outside working copies, distinct for each account. This is both `HOME` and `CODEX_HOME`; Codex can persist local history there. Never point it at a real home or `~/.codex`. Revalidate the account and workspace before resuming the stored `threadID`. The server must echo that ID, cwd, plan provider, manual reviewer, approval policy and sandbox before the prompt is sent.
- Only after independent authorization, supply a short-lived, scoped access token from a native Remy registration (`remy`), **never** a refresh token or API key. See [Sign in with ChatGPT / Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server). The version probe receives no token. Only the app-server child gets `ACCESS_TOKEN`, not argv, JSON-RPC, React or a file. No inherited API-key environment. The adapter requests no shell inheritance, disables login shells, hooks, plugins, shell snapshots and app integrations, clears MCP configuration, and refuses common project configuration files. The fake process verifies launch policy, **not** real child-tool isolation. Verify the effective setup, system configuration, shell, MCP, hook and helper behavior on the target OS before enabling anything.
- `readOnly` and `workspaceWrite` both permit in-sandbox commands. Neither means “ask before each command” or “only read this folder”. Workspace writes and checks can happen without prompting. A command approval may run **outside the sandbox** with file and network access. A patch approval can also escape the sandbox. Require a fresh, native, one-shot confirmation of the complete action, cwd, reason and `scope`. Never render output as trusted controls or parse approvals out of text. Path checks are not isolation against races or hostile repositories.
- Answer only an outstanding local `CodexApproval.id` on its own client. `true` from `answer` means the reply was written, not that a command ran. `resolved` retires the button. The client accepts or declines once, never persists policy changes, and rejects additional grants, network approvals, stdin writes, unsupported methods, or missing patch details. A patch uses matching structured changes, not command output. `.diff` replaces the previous unified turn diff; verify disk state independently. Output is untrusted and may be sensitive. The adapter discards stderr, reasoning and raw errors and rejects an exact token echo in a JSON field. This is not a general redactor.
- Keep consuming the stream outside the web view. Explicitly await `stop()` before abandoning a session or releasing a folder lock. If the turn ID is known, Stop requests `turn/interrupt`; cleanup closes stdin and escalates through TERM and KILL for the owned process group. Success verifies the process and its group are gone, **not** that detached descendants, external effects or edits were undone. Treat `false`/`stopUnconfirmed` as unresolved. EOF alone is a crash, not success. On interruption, crash, auth or quota failure, reconcile local changes before any new user-authorized turn; never replay automatically. Reauthorize outside the adapter and use a fresh client to resume.
- Bounded transport: 5 s version probe, 30 s startup, 4 MiB JSONL frame, 32 MiB total incoming bytes. Nonblocking writes fail closed on backpressure or partial delivery. No automatic paid fallback, provider retries or turn replay.

## Offline verification and schemas

`swift test` requires a Swift 6 toolchain and `/usr/bin/python3` for the synthetic executable only. No real Codex install or provider credentials are needed. The fake server checks outbound request keys and required fields against the pinned schema, exercises partial JSONL, string and numeric approval IDs, stale actions, error recovery, resume, and cooperative and forced Stop. It does not validate full protocol conformance or prove native macOS behavior.

The [official Codex 0.179.0](https://github.com/openai/codex/tree/rust-v0.179.0) Linux x64 executable generated the stable schemas offline. `Schemas/extract.py` selects the methods used here and all their referenced definitions, retaining generated fields. It also includes response definitions. Refresh the compatibility check, schema and fixtures together. Reproduce from this package directory (npm download only; no sign-in or server session):

```sh
set -eu
tmp=$(mktemp -d)
(cd "$tmp" && npm pack --ignore-scripts @openai/codex@0.179.0-linux-x64 && tar xzf openai-codex-0.179.0-linux-x64.tgz)
mkdir "$tmp/home"
bin="$tmp/package/vendor/x86_64-unknown-linux-musl/bin/codex"
env -i HOME="$tmp/home" CODEX_HOME="$tmp/home" PATH=/usr/bin:/bin \
  "$bin" app-server generate-json-schema --out "$tmp/schema"
python3 Schemas/extract.py "$tmp/schema/codex_app_server_protocol.schemas.json" | cmp - Schemas/codex-0.179.0.json
```

Source bundle SHA-256: `bf079d645b8caa20fcecc7ba21bb3699b7522e1c4d814016744014193728f46d`. The executable isn't bundled. Schema excerpt: OpenAI Codex, Copyright 2025 OpenAI, [Apache License 2.0](Schemas/LICENSE). The upstream [notice](https://github.com/openai/codex/blob/rust-v0.179.0/NOTICE) also credits Ratatui; this excerpt contains no terminal UI.
