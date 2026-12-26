# Code server helper

`remy-code-server` is the helper Remy's Mac app (`nodes/mac/RemyCode`) talks to for Code. It speaks the JSONL protocol in [CONTRACT.md](CONTRACT.md) on stdin and stdout, and runs the vendored T3 Code server (`vendor/t3code`, MIT) behind it on `127.0.0.1`. This directory is the adapter between the two: TypeScript compiled against T3's own RPC contracts (`@t3tools/contracts` with effect's `RpcClient`), so an upstream change that breaks a call breaks the build.

## Layout

- `src/main.ts`: stdio wiring, signals, and the entry point.
- `src/adapter.ts`: requests, the in-flight limit, idle exit, task queues and the bridge to the Brain's runs.
- `src/turnEngine.ts`: the T3 lifecycle, starting and following turns, approvals, Stop and Forget.
- `src/auth.ts`: Codex sign-in, sign-out and provider status.
- `src/workingThreads.ts`: which of T3's threads are working, from its thread list.
- `src/turns.ts`: one turn, from T3's thread stream to `turn.*` events.
- `src/t3server.ts`: starts and stops the T3 child (ephemeral loopback port, one-time bootstrap token on fd 3).
- `src/t3client.ts`: the typed RPC socket.
- `src/harness/`: the coding harness in [HARNESS.md](HARNESS.md), off without `--worktrees`. `harness.ts` is its front door, `projects.ts` inspects repositories, `openProjects.ts` remembers open projects and plans tasks, `worktree.ts` makes and undoes a task's worktree, `state.ts` remembers tasks and commands across restarts, `git.ts` runs Git, and `tools.ts` finds the person's own tools without his shell.
- `src/core/`: the runs that the Brain's core gives this Mac, in [HARNESS.md](HARNESS.md) under "The Brain's runs". `journal.ts` is a run on disk, `run.ts` records its turn events and approvals, `runs.ts` drives the runs, and `runLink.ts` takes commands and sends reports. `host.ts` is what a run asks of the helper, `files.ts` has the pictures and files he sent, and `diffs.ts` hands out long diffs in parts. The wire itself is `runner/src/core-wire.ts` and the files' store `runner/src/files.ts`, shared with the PC runner and bundled in.
- `src/signInLink.ts`: the only sign-in page Swift may open. `src/within.ts`: waiting for something no longer than so long.
- `src/jsonl.ts`, `src/params.ts`, `src/paths.ts`, `src/args.ts`, `src/diagnostics.ts`, `src/protocol.ts`: framing, the 1 MiB limit, reading a request's parameters, `--allowed-root` checks, options, bounded stderr and the protocol's constants.
- `test/`: unit tests, end-to-end tests, the idle measurement, `fake-codex/`, and `codex-turn.mjs`, which the build runs on the staged Codex.

## Build and test

You need Node 26.14.0. The vendored server must be installed and bundled first:

```sh
cd vendor/t3code
npx -y pnpm@12.26.0 install --frozen-lockfile --ignore-scripts --filter 't3...' --filter '@t3tools/scripts'
cd apps/server && PATH=$PWD/node_modules/.bin:$PATH vp pack   # writes dist/bin.mjs

cd nodes/mac/CodeServer
npm ci
npm run typecheck   # tsc against the vendored contracts
npm run build       # dist/remy-code-server-adapter.mjs, one ESM file
npm test            # node --test: unit tests and the end-to-end suite
node test/measure-idle.mjs 30   # idle RSS and CPU of the whole process tree
node test/smoke-helper.mjs <staged-helper>/remy-code-server   # the staged helper, spawned as Swift spawns it
```

CI (`.github/workflows/code-server.yml`) runs the `adapter` job on ubuntu-24.04 and macos-26: the vendor install, `vp pack`, then `npm ci`, `npm run typecheck`, `npm run build` and `npm test` here. The `helper` job stages this bundle beside the executable with `--adapter` and runs `test/smoke-helper.mjs` against it.

The bundle includes the adapter, effect and the contracts it uses; nothing else is loaded at runtime. `npm run build -- <path>` writes it somewhere else.

## Running it

Swift spawns the shipped helper once per signed-in account:

```
remy-code-server --base-dir <dir> --allowed-root <path> [--allowed-root <path> ...]
```

The shipped executable runs the adapter: with patch 0015, `remy-code-server <args>` imports `remy-code-server-adapter.mjs` from the folder of the real executable (symlinks resolved), and the adapter reads its arguments after the internal `--remy-adapter` marker. It starts T3 as the same executable, `process.execPath --remy-t3` followed by T3's own arguments; without `--remy-t3` the executable never serves T3. In the Mac app the folder is `Contents/Resources/CodeServer`, and `Contents/MacOS/remy-code-server` is a symlink to it, so `Bundle.main.url(forAuxiliaryExecutable:)` finds it. Run directly, the adapter takes the same arguments:

```
node dist/remy-code-server-adapter.mjs --base-dir <dir> --allowed-root <path> \
  [--server-entry <path>] [--idle-exit-seconds <n>]
```

- `--server-entry`: how to start T3. A `.mjs` or `.js` file runs with this Node (in development, `vendor/t3code/apps/server/dist/bin.mjs`). Anything else is run as a helper executable, with `--remy-t3`. The default is `process.execPath --remy-t3`, the helper's own executable.
- `--idle-exit-seconds`: defaults to 120. 0 turns idle exit off.
- `--worktrees <dir>`: turns the coding harness on and says where tasks get their worktrees. The app doesn't pass it yet.
- `--user-home <dir>`: the person's real home, read only to find his tools.
- `--max-running <n>`: how many of the harness's turns run at once. The default is one for each 2 GB of memory, from 2 to 12.

**Codex.** The helper ships the Codex release T3 pins (0.166.0), as OpenAI publishes it, in `codex/` beside the real executable. `scripts/build-code-server.sh` fetches the package for the build machine's platform and checks it against the SHA-256 in T3's `CodexInstallation.ts`, refusing to build if T3's pin has moved. The adapter puts `codex/bin` first on T3's `PATH`, so T3 resolves it as a local Codex: nothing is downloaded at run time, T3's managed install and update checks never run, and the person's own `codex` is never on that `PATH`. Codex itself only runs when a task or sign-in needs it; T3 checks its version once and caches the result. Before starting T3, the adapter runs the bundled `codex --version` once in a scratch home (`warmCodex`, up to 30 s): macOS scans a newly signed binary on its first launch (the first hardened hello on the Mac took 7.7 s), which can outlast T3's 5 s probe. A Codex T3 cannot find reads `unavailable` in `hello` and `auth`, never `signedOut`. Licences (`nodes/mac/ThirdParty/Codex/`):

- Codex: Apache-2.0 with its NOTICE.
- Its bundled ripgrep: MIT or Unlicense. It links PCRE2, under BSD-3-Clause with the PCRE2 exception.
- `codex-code-mode-host`: embeds V8 (BSD-3-Clause) and ICU (Unicode-3.0).

**Bundled Codex.** Only the package files that sign-in and read-only turns run are staged, each checked against a SHA-256 taken from the verified archive:

- `bin/codex` is the app server itself.
- `bin/codex-code-mode-host` stays because T3 accepts a native `codex` on `PATH` only with this host beside it (`CodexInstallation.localKind`). Without it, `hello` reads `unavailable`. Codex also runs it for code mode, which a model's catalog entry can turn on.
- `codex-path/rg` stays because Codex puts `codex-path` first on its commands' `PATH`, and a Mac has no `rg` of its own.
- `codex-package.json` is the package's manifest.
- `bin/codex-exec-server` stays out. It serves remote and deferred executors; local turns run their commands in `codex` itself.
- `codex-resources/voice` stays out. It is Codex's own voice input, which Remy does not use.
- `codex-resources/bwrap` is staged only on a Linux build (CI): Codex's sandbox there is bubblewrap, while a Mac uses Seatbelt.

Codex's own install check (`app-server-daemon/src/prepare_install.rs`) asks for the same four files. After staging, `test/codex-turn.mjs` runs Remy's two kinds of turn on the staged `codex app-server` against a local stand-in for the Responses API, with no account and no network:

1. Read-only + checks (`readOnly`, `never`), with any prompt allowed. It reads a note and runs the bundled `rg`. A plain write and a write that asks to leave the sandbox are both refused, and nothing is asked.
2. Edit (patch 0009's `workspaceWrite`, `on-request`), with any prompt declined. A write in the working copy goes through and a write outside it is refused. A write that asks to leave the sandbox prompts first.

Each refusal must come from the sandbox itself; a sandbox that cannot start fails the check. The build fails if a turn needs a dropped file or a sandbox lets through what patch 0009 keeps in.

T3 gets `--mode desktop --host 127.0.0.1 --port <free> --no-browser --base-dir <dir> --bootstrap-fd 3`. Its stdin is a pipe that the adapter holds open and never writes, and its environment has `REMY_EXIT_ON_STDIN_CLOSE=1`. With U2's patch, T3 exits on that end of input, so a SIGKILLed adapter takes T3 down with it. The adapter sets that variable only on T3's environment and never reads or needs it itself. T3's environment also drops any inherited `CODEX_HOME`, because T3's agent-session scanner would follow it; the managed Codex home comes from `REMY_CODEX_HOME` or its default. The adapter exchanges the bootstrap token for an access token and a socket ticket, then holds one RPC socket. The port, the tokens and T3's RPC never reach stdout. T3's own stdout and stderr go to the helper's stderr: only its warnings and errors, with known tokens masked, each line capped at 2 KiB and 256 KiB in total. The adapter never logs prompts or credentials.

## Behaviour notes

- **Lazy start.** Nothing starts until a request needs T3. `hello` needs it, because its reply carries the real `AuthState`. A helper that never receives a request starts nothing and exits at the idle deadline (tested).
- **Idle exit.** With no request in flight, no running turn, no other thread T3 is working on and no sign-in in progress, a single timer is armed for `--idle-exit-seconds`. A pending approval counts as a running turn. A sign-in counts from the moment `auth.connect` returns its URL until T3's `provider.auth.subscribe` stream leaves `starting`/`waiting`/`verifying` (succeeded, failed, cancelled) or 10 minutes pass, because T3's loopback callback dies with T3. Any request disarms the timer; it is re-armed when the helper goes idle again. When it fires, the helper writes `{"event":"idle.exit","params":{}}`, does what `shutdown` does (T3 exits) and exits with code 0, as CONTRACT.md specifies. Any request read after `idle.exit` is answered `unavailable` with its id and never processed, including `hello` and `shutdown`. Apart from the idle deadline, there are no other timers or polling loops: everything else is driven by T3's streams. Bounded timeouts exist only while work is in progress (T3 startup, Stop, the sign-in URL and the sign-in hold's 10-minute cap).
- **Turns.** `turn.start` creates one T3 project per working copy (keyed by its real path) and launches a thread or continues the given one. It always uses runtime mode `approval-required`. `mode` travels on the run as the model option `remySandbox` (U2's patch 0009 maps it to Codex's sandbox). Events follow the run whose user message the adapter created:
  - assistant messages become `turn.delta`;
  - reasoning summaries, commands and file edits become `turn.step`;
  - finished command output becomes `turn.output` (last 64 KiB);
  - T3 runtime requests become `turn.approval` and `turn.resolved`. In a `readOnly` turn, which never asks, the adapter declines any request but a question itself, and Swift never sees it;
  - `turn.finished` is always last.
  
  A `threadId` whose project is not the given `cwd` replies `invalid`. If T3 reports the account signed out, `turn.start` replies `authRequired`.
- **Git.** T3 and Codex find a Git of the helper's first on `PATH`. It gives its version and otherwise answers that there is no repository, because the agent can edit what is in a working copy or a task's worktree, settings included. The agent's own commands run in the sandbox and get the usual `PATH` (`REMY_AGENT_PATH`, patch 0017), and T3 keeps the `PATH` it was given (patch 0021). Codex plugins are off (patch 0022), because Codex updates them with a Git it finds without `PATH`. The helper doesn't start T3 if another Git would be found first. So a turn has no `turn.diff`: Swift's Compare, or the harness's Changes, shows what it changed.
- **Approvals.** `allow:true` dispatches `runtime-request.respond` with `decision:"accept"`, and `allow:false` with `"decline"`. The adapter never sends `acceptForSession` or `acceptAlways`, and the tests check what Codex received. Declining a `question` dismisses it.
- **Stop.** `run.interrupt`, a wait of up to 15 s for T3 to end the run, then `orchestration.forceStopThread`. `stopped:true` only after T3 accepted the force stop and `turn.finished {outcome:"stopped"}` was written. Once `turn.stop` is accepted, every `turn.answer` for that turn replies `{accepted:false}`, as for a resolved approval, and is never sent to T3, even before T3 confirms the stop. `shutdown`, end of stdin, SIGTERM and idle exit stop every active turn this way and then stop T3: SIGTERM to its process group, SIGKILL after 10 s, and a final SIGKILL to the group for anything it left behind.
- **Other runs.** `src/workingThreads.ts` follows T3's thread list, so the adapter knows of every thread T3 is working on, including one no request started. The built-in policy names no T3 tool (patch 0018), so a task cannot start any today. If one runs, it holds off idle exit, and `turn.stop` ends it after the turn itself: `stopped:true` then also means T3 reports none of them working, even for a turn that had already finished. A run under another running turn is left to that turn. Before a tool is named, CONTRACT.md needs a way to report these runs to Swift.
- **Auth.** `auth.status` and `hello` map T3's `codex` provider: `authenticated` becomes `connected` (with the account email as the label), `unauthenticated` becomes `signedOut`, and anything else becomes `unavailable`. `auth.connect` starts T3's managed Sign in with ChatGPT and returns only a URL starting `https://auth.openai.com/`, with no userinfo, no port and no `login_hint` or `id_token_hint`. Any other URL replies `unavailable`, never crosses stdout, and T3's flow is cancelled. `auth.disconnect` is T3's managed logout. `auth` events follow T3's provider status stream.

## Tests

`test/adapter.e2e.test.mjs` drives the bundled adapter over stdio as Swift would. It runs against the real T3 server (`dist/bin.mjs`) with `test/fake-codex/codex` first on `PATH`. That fake is a `codex app-server` stand-in that replays T3's recorded Codex transcripts from `vendor/t3code/apps/server/testkit/fixtures` (`tool_call_read_only_on_request`, `turn_interrupt`). It also performs the fixture's one approved file write.

T3 runs in managed (Sign in with ChatGPT) mode. Each test seeds synthetic managed credentials into its scratch base dir, using T3's own settings and secret store with obviously fake values. Production code has no auth bypass. Every test has its own scratch `HOME`, base dir and git working copy, so nothing reads or writes the real `~/.codex` or `~/.claude`. Outbound network is closed for the whole tree (`NODE_USE_ENV_PROXY` pointing at a dead port, loopback excepted), so the synthetic token never leaves the machine.

Covered:
- hello first, protocol check, unknown method, malformed and over-1 MiB lines, cwd outside the allowed roots, a bad mode, a stale thread;
- a full approval turn, with ordering checked;
- one turn per thread (`busy`), and `busy` from Forget during a turn;
- a second turn on the same thread, declined;
- Stop with `turn.finished` before the reply;
- Forget and Forget of an unknown thread;
- 70 simultaneous requests (6 `busy`);
- sign-in without network, disconnect plus the `auth` event, `authRequired`;
- `test/signin.test.mjs`, against a stubbed T3 client: no idle exit while a sign-in is in progress, release on succeeded, failed, cancelled or the cap, and `unavailable` for a URL with userinfo, a port, a hint, plain http or another host;
- `turn.stop` followed at once by `turn.answer {allow:true}`: the answer is `{accepted:false}` and Codex never receives `accept`;
- `shutdown` (every process in the tree gone, exit 0), shutdown during a pending approval, end of stdin;
- `test/child-runs.e2e.test.mjs`: a task is given no T3 tools as shipped; with some allowed, only those work, the runs they start keep the task's sandbox, and Stop and idle exit account for them;
- idle exit with and without T3 running, a request after `idle.exit` refused with its id, and a pending approval blocking idle exit;
- a SIGKILLed helper taking the whole tree down within 10 s;
- T3 started without an inherited `CODEX_HOME` and with `REMY_EXIT_ON_STDIN_CLOSE=1`, which the adapter itself does not have (Linux, from `/proc/<pid>/environ`; the unit test covers the same rule everywhere);
- `workspaceWrite` reaching Codex as `sandboxPolicy:{type:"workspaceWrite", writableRoots:[], networkAccess:false, excludeSlashTmp:true, excludeTmpdirEnvVar:true}` with `approvalPolicy:"on-request"`, and `readOnly` as `{type:"readOnly"}` with `approvalPolicy:"never"`.

`test/core.e2e.test.mjs` gives the bundled adapter its runs from the Brain's real core (`brain/src/core`), through a stand-in for Swift that only passes frames on and can lose them. It needs brain's and runner's packages (`pnpm install --frozen-lockfile` in `brain`, `npm ci` in `runner`) and is skipped without them. CI installs both.

The fake Codex gives every replayed turn a fresh turn id, since T3 refuses a turn id it has already seen on its shared app-server.

## Measured idle footprint

From `node test/measure-idle.mjs` on a 4-core Linux x64 cloud machine with Node 26.14.0: two runs, 20–30 s windows after a 5 s settle, ps RSS plus /proc CPU time for the helper and all descendants. These are not Mac numbers; rerun the script on the Mac for those.

| State | Processes | RSS | CPU |
| --- | --- | --- | --- |
| Spawned, no request | adapter | 101–115 MiB | 0–0.5% |
| After `hello` | adapter 108–113, T3 273–365, T3's process proxy 62–65 MiB | 448–538 MiB | 0.7–3.4% |
| After a turn | the above plus Codex (here the fake, 62–64 MiB) | 532 MiB | 3.2–3.6% |
| After idle exit or `shutdown` | none | 0 | 0 |

Rerun on the U2-patched server (two runs, 30 s windows): spawned 100 MiB at 0.5%; after `hello` 444–445 MiB at 3.2–3.4% (adapter 110, T3 271–272, proxy 62–63 MiB), with `hello` in 5.1–5.3 s; after a turn 531–532 MiB at 3.0–3.3%; after exit 0. The patches do not change the footprint.

Almost all idle CPU is T3's own (up to 3.4%); the adapter uses 0–0.6%. `hello` takes about 5 s, most of it T3's startup and first provider check. The default 120 s idle exit returns everything to zero.

## From U2 (vendor)

- **Sandbox per turn.** Patch 0009 reads `remySandbox` under `approval-required` only: `workspaceWrite` becomes `sandboxPolicy:{type:"workspaceWrite", writableRoots:[], networkAccess:false, excludeSlashTmp:true, excludeTmpdirEnvVar:true}` with `approvalPolicy:"on-request"`, so Codex asks only before a command leaves the sandbox. Anything else, including a missing option, is read-only with `approvalPolicy:"never"`, so nothing is asked and nothing leaves the sandbox. Under `untrusted`, Codex would ask before every command and run an allowed one outside the sandbox. The end-to-end test checks the frames the fake Codex received.
- **Parent watch.** Patch 0010 makes T3 exit on stdin EOF when `REMY_EXIT_ON_STDIN_CLOSE=1`, and adds the `--remy-adapter` entry that loads `remy-code-server-adapter.mjs` from beside the executable. Patch 0015 makes that entry the default for the single executable and puts T3 behind `--remy-t3`.
