# Remy patches to vendored T3 Code

`vendor/t3code` is upstream [pingdotgg/t3code](https://github.com/pingdotgg/t3code) at the tag in `vendor/t3code/UPSTREAM.md`, cut to the server's workspace closure, plus the patch series in `vendor/t3code-patches`, applied in file-name order. Nothing else in `vendor/t3code` may differ from upstream; CI (`code-server / vendor-check`) rebuilds the tree from the tag and the series and fails on any difference.

## Moving to a new upstream stable tag

```sh
node vendor/scripts/sync-t3code.mjs --tag vX.Y.Z
```

The script fetches the tag, cuts the same subset, and rebases the series from the old upstream commit onto the new one with git's three-way merge. It then rewrites `vendor/t3code` and the refreshed patch files. If a patch conflicts, it stops and leaves the rebase in a temporary directory to resolve. Only stable `vX.Y.Z` tags are accepted unless `--allow-prerelease` is passed.

To change a patch: make the change in a sync work tree (or in `vendor/t3code`), export it with `git format-patch --zero-commit --no-signature --no-stat`, put it in `vendor/t3code-patches` under the next number, describe it below, and run `--check`.

## Series

The series removes only what Remy's subscription rules (JARA-360) forbid, plus telemetry and the cloud relay. Other providers stay in the tree and are turned off by the built-in policy. `vendor/scripts/check-helper-bundle.mjs` fails CI if the built helper still carries the removed code. Upstream tests that covered removed code, or behaviour the built-in policy forbids, are removed in the same patch.

| Patch | What it changes | Why |
| --- | --- | --- |
| `0001` built-in policy | `ManagedPolicy` applies `apps/server/src/policy/remyPolicy.ts` and reads no policy file or dev override. Remote clients, Connect, telemetry, tunnels, linked environments and updates are off. The only driver is Codex, the runtime-mode ceiling and default are `approval-required`, and the browser, preview tunnel, guest sharing, workflows, the MCP gateway, device tools and keep-awake are locked off. | Other providers off by config; nothing on the machine can widen it. |
| `0002` Codex | Codex runs only as the managed Sign in with ChatGPT provider, in a private home (`REMY_CODEX_HOME`, default `~/.remy-code/codex`, never `~/.codex`). Codex's own `account/login/start` and CLI auth (`CodexCliAuth`), borrowed and shadow homes, updaters and reset-credit redemption are gone. | JARA-360: no Codex CLI login, no borrowed or shadow `~/.codex`. |
| `0003` Claude | The Claude agent-SDK driver and runner, `claudeResetCredits` and reads of Claude's login and `.credentials.json` are removed. The SDK import resolves to `apps/server/src/remy/agentSdkUnavailable.ts`. `ClaudeUsageDriver` keeps only the local transcript usage reader. | JARA-360: Claude only as the unmodified official CLI, never its credentials. |
| `0004` telemetry | `AnalyticsService` is a no-op. | No telemetry. |
| `0005` cloud relay | No build-time cloud config or relay URL, so the helper cannot link or tunnel to T3 Cloud. | No cloud relay. |
| `0006` model manifest | The server uses only the bundled model manifest and never fetches it from upstream's `main` branch. | Upstream cannot change the helper remotely. |
| `0007` remote-open targets | The server reports no remote-open targets, so it never spawns `tailscale`, probes sshd or reads the mDNS name when a client connects. | One local client; less work per connect. |
| `0008` brand | `apps/server/src/remy/brand.ts` is the one place the helper names itself: the Codex client name and originator, the ChatGPT `agent_name_hint`, the sign-in callback page, MCP server and client info, the MCP OAuth resource name and the systemd sleep inhibitor. Codex replay fixtures, recorded by upstream as "T3 Code", ignore the client name and title as they already ignore its version; `remy/brand.test.ts` checks that Codex gets "Remy" as its client name, title and originator. | Brand through one constants file. |
| `0009` Codex sandbox | An `approval-required` run's `remySandbox` model option sets its sandbox and approvals. `workspaceWrite` gets `workspaceWrite` limited to its working copy (no extra roots, no `/tmp` or `$TMPDIR` via `excludeSlashTmp` and `excludeTmpdirEnvVar`, no network) with `on-request`, so Codex asks only before a command leaves the sandbox. Any other value, or none, gets `readOnly` with `never`: nothing is asked and nothing leaves the sandbox. A restart load of an `approval-required` thread is read-only with `never`. In every other mode, or with an explicit sandbox or approval policy, upstream is unchanged. | CONTRACT.md's turn modes. Under `untrusted`, Codex asks before every command and runs an allowed one outside the sandbox (JARA-405-4). |
| `0010` entry | `remy-code-server --remy-adapter <args>` imports `remy-code-server-adapter.mjs` from beside the executable. With `REMY_EXIT_ON_STDIN_CLOSE=1` the server exits gracefully when its stdin closes, so it ends with the adapter even if the adapter is SIGKILLed. | The Mac app ships one executable; no orphaned servers. |
| `0011` policy test | `ManagedPolicy.test.ts` checks that the server's policy layer is the built-in one: source `remy:built-in`, the `approval-required` ceiling, desktop clients only, no Connect, Codex as the only driver. | A revert to reading a policy file fails a test. |
| `0012` Codex home test | `CodexHomeLayout.test.ts` checks that an empty home, `~/.codex` in any spelling `path.resolve` folds, or a blank `REMY_CODEX_HOME` resolves to `~/.remy-code/codex`, and that `REMY_CODEX_HOME` names the private home. | A revert to `~/.codex` fails a test. |
| `0013` permission requests | Codex's turn-time `item/permissions/requestApproval` is refused with an empty grant before anyone is asked, so no answer can widen a turn's sandbox, file access or network. | JARA-116 finding on remy#472 (KAR-555): an ordinary Allow could become a turn-wide grant. |
| `0014` sign-in URL | The ChatGPT authorization URL carries no `login_hint` or `id_token_hint`, on reauthorization or reconnect; anything needed to resume stays in the helper. | JARA-116 note on remy#472 and CONTRACT.md's no-token rule for `auth.connect`. |
| `0015` default entry | As a single executable, `remy-code-server <args>` runs the adapter beside it (no marker needed), and the adapter starts the same executable as T3 behind `--remy-t3`. T3's own hidden `__` re-executions still run T3. A missing adapter fails the require instead of falling back to T3's CLI. | Swift spawns the helper exactly as CONTRACT.md says (`remy-code-server --base-dir … --allowed-root …`), so CodeHost and CodeHelper stay unchanged. |
| `0016` memory | The single executable runs with `--max-semi-space-size=1` in its SEA `execArgv`, so V8 keeps a 1 MiB young generation instead of growing it to 64 MiB, of which an idle helper uses about 13 MiB. The flag lives only in the executable's own arguments, so Codex and the commands it runs never inherit it. | Keeps the helper light while Code is open: about 75 MiB less PSS at idle on Linux, with no measurable CPU cost. |
