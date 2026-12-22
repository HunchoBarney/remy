# Remy runner

A runner is where a run executes. This one takes runs from the Brain, does each in its own Git worktree and process group, and reports them. It is a prototype: nothing in Remy starts it, connects to it or ships it.

It has no runtime dependencies and needs Node 24. An `Engine` (`src/engine.ts`) edits files in a folder, and the runner does the rest.

## How it fits the shared shape

| Object | Here |
| --- | --- |
| Runner | One `Runner` with its `RunnerInfo`. This Mac, a paired computer and a cloud sandbox differ only in `kind` |
| Run | One `RunSpec`, with the shared states `queued`, `running`, `needs_you`, `done`, `failed`, `stopped` and an append-only event log |
| Request | A `request` event, answered once with `run.answer` |
| Result | `commit`, `push` and `check` events. Diffs and output stay on the runner until `run.read` |

The names follow `brain/src/core-contract.ts` (remy#491). A home can store these events as its own:

| Runner event | Core event |
| --- | --- |
| `state {state, reason?}` | `run` |
| `text {text}` | `message` from the agent |
| `step {title, …}`, `check {name, ok, ms}` | `step` |
| `request`, `answered` | `request`, kept as a Request |
| `commit {files, added, removed}`, `push` | `result` with `stats`, and the thread's `workspace.branch` |
| `usage {input, cached, output}` | the Run's `usage` |

The protocol is `src/protocol.ts`. The runner opens one WebSocket to the Brain, so a computer at home needs no open port.

1. The runner sends `hello` with what it is and every run it holds.
2. The Brain answers `welcome` with the last event it has stored for each run. The runner sends only what is missing, then new events as they happen.
3. The Brain sends commands. Each has a `key`, and a repeat of the same key gets the first answer and does nothing twice. The Brain repeats a command after every `welcome` until it has its reply.

What the Brain has to do, as `test/brain.ts` does in memory:

- Store an event only when its `seq` is one more than the last, ignore one it has, and answer `seen`.
- Treat a run missing from `hello` as lost, and say so.
- Send `run.close` once a run's events are stored and its work is pushed. Until then the runner keeps everything.
- Answer the text `ping` with `pong`. A Durable Object can do that without waking.

## What happens to a run

- **Workspace.** One bare copy of each repository, and one worktree and branch for each run. Runs at the same time share the copy.
- **Finish.** The checks run at the same time. The work is committed and pushed to the task branch, never forced and never to the base branch. Failing checks fail the run, but the branch is still pushed.
- **Lost connection.** The run carries on. Its events are on disk before they are sent.
- **Runner killed.** On its next start it ends what the old process left behind, then carries on in the same worktree with the engine's saved session. After three attempts the run fails and says why.
- **Stop.** Stops the run and its children on this runner. `stopped` is true only when their processes are gone.

## Codex

`src/codex.ts` runs OpenAI's Codex as OpenAI publishes it. It is only for a runner in a container of its own: nothing else limits what a run can reach.

- **One Codex, many runs.** A single `codex app-server` holds the sign-in and every conversation. OpenAI asks that one sign-in isn't shared by jobs running at once, so there is never a second process using it.
- **Commands run elsewhere.** Each run has its own `codex-exec-server`, in the run's process group and as another user. Ending it ends what the agent started, and a command can't read the sign-in.
- **Nothing from the repository runs beside the sign-in.** Hooks, plugins, tool servers and Codex's own agents are off.
- **An unreachable model is waited for.** Codex keeps trying, and the run says once that it is waiting.

`codex-exec-server` and `environment/add` are marked experimental in Codex 0.166.0, the release Remy pins.

## Limits

- On Linux a stop finds processes that left the run's process group. On macOS and Windows it can't, so a program that detaches itself there can outlive a stop unseen. Run it in a Linux container on those computers.
- Without a container, a run has the full access of the account the runner uses.
- The environment is passed in whole (`RunnerOptions.env`). The runner's own is never handed on.

## Test

```sh
npm ci
npm run typecheck
npm test
```

The tests use a real WebSocket, real Git repositories and real processes, with a stand-in Brain (`test/brain.ts`) and a scripted engine in place of a model (`test/scripted.ts`). With `CODEX_DIR` set to an unpacked Codex package they also run the real Codex against a stand-in for OpenAI's API (`test/model.ts`), with no account.
