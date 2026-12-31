# Remy runner

A runner is where a run executes. This one takes runs from the Brain, does each in its own Git clone and process group, and reports them. It is a prototype: nothing in Remy starts it or ships it yet.

It has no runtime dependencies and needs Node 24. An `Engine` (`src/engine.ts`) edits files in a folder, and the runner does the rest.

## How it fits the shared shape

| Object | Here |
| --- | --- |
| Runner | One `Runner` with its `RunnerInfo`. This Mac, a paired computer and a cloud sandbox differ only in `kind` |
| Run | One `RunSpec`, with the shared states `queued`, `running`, `needs_you`, `done`, `failed`, `stopped` and an append-only event log |
| Request | A `request` event, answered once with `run.answer` |
| Result | `commit`, `push`, `pull` and `check` events. Diffs and output stay on the runner until `run.read` |
| Step | A `step` event with `started`, and one that names it in `of` when it ends, with its exit `code` and `ms` |

### Speaking to the Brain's core

With `RunnerOptions.core` set, the runner speaks `runner.v1`, the protocol in docs/core-protocol.md. `src/core-wire.ts` translates, and nothing else changes. Each event becomes one report with the same number.

| Runner event | Report |
| --- | --- |
| `state queued` | `workspace`, with the task branch the runner chose |
| other `state` | `state`. A question is what makes a run wait for him, so `needs_you` adds nothing |
| `text` | `message`, from him if he typed it on the device |
| `step`, `check`, `push` | `step` |
| `request`, `answered` | `request`, `request.closed`. One with `questions` asks those, and `run.answer` brings `answers` in the same order |
| `commit` | the result `changes`, with `stats`, whose diff the Brain reads with `runner.fetch` |
| `pull` | the result `pull`, a `pull_request` with its `url`, state and newest commit |
| `usage` | `usage` |

For a computer of his own, `hello` also has `folders`, the projects he chose there. A start then is a `FolderSpec`: it names one of those folders, may bring his uncommitted changes and lets the device choose the branch. One for another folder or repository is refused. A run that began on the device goes out as `begin`, until `seen` or a `run.stop` answers it. This runner has no folders and does none of that yet.

A project's `setup` and `checks` come with each run. After he deletes a thread, `close` asks the runner to delete what its commands printed and clear its clone, keeping a clone with unpushed work.

On a registered PC, both queued and new cleanup requests wait for a connection with the updated file checks, even for a thread without attachments. Deleting the thread in Remy doesn't wait. If the PC never updates and reconnects, its workspace, task files, logs and conversations can remain there indefinitely. Requests already delivered can't be recalled. Removing the PC ends pending requests without confirming cleanup.

A run with a `workspace` goes on in that clone, as that user, and that Codex conversation, including edits nobody committed.

### The runner's own messages

The protocol is `src/protocol.ts`. The runner opens one WebSocket to the Brain, so a computer at home needs no open port.

1. The runner sends `hello` with what it is and every run it holds.
2. The Brain answers `welcome` with the last event it has stored for each run. The runner first answers the commands that came with it, then sends only what is missing, then new events as they happen.
3. The Brain sends commands. Each has a `key`, and a repeat of the same key gets the first answer and does nothing twice. The Brain repeats a command after every `welcome` until it has its reply.

What the Brain has to do, as `test/brain.ts` does in memory:

- Store an event only when its `seq` is one more than the last, ignore one it has, and answer `seen`.
- Treat a run as `lost` while its runner is away, and as failed if the runner returns without it.
- Send `run.close` once a run's events are stored and its work is pushed. Until then the runner keeps everything.
- Answer the text `ping` with `pong`. A Durable Object can do that without waking.

## What happens to a run

- **Workspace.** One bare copy of each repository, and a clone and branch for each run, which borrows the copy's objects instead of downloading them again.
- **Finish.** The checks run at the same time. The work is committed and pushed to the task branch, never forced and never to the base branch. Failing checks fail the run, but the branch is still pushed. A check’s exit describes the working files it ran on; it does not independently verify the delivered files.
- **Lost connection.** The run carries on. Its events are on disk before they are sent.
- **Runner killed.** On its next start it ends what the old process left behind. It waits for the Brain's `welcome` and handles its commands, including pending stops, before starting queued work or resuming a saved session in the same clone. If the engine was done, it isn't run again. If any check may have started, its exit is kept as history and the checks are not repeated or counted. The runner reports the interruption and preserves the work, without pushing a second time if the first push was already recorded. After three attempts the run fails and says why.
- **Stop.** Stops the run and its children on this runner. `stopped` is true only when their processes are gone.

## What commands print

He can open every command, also while it runs. The Brain asks for the output when he does and stores none of it.

- **Where.** `runs/<run>/printed/<number>.txt` in the runner's own folder, outside every clone, so an agent's Git can't pick it up. Only the runner's user can read it. While a command runs, its output is in memory only.
- **How much.** The first and last 32,000 characters of each command, with a line between them that says how many are missing, and the newest 8 MB of each thread. Older output is deleted first, and he is told so when he opens it. Setup and checks count too.
- **Secrets.** The sign-in, the gateway key and the run's own token are replaced with `[hidden]` before anything is written or sent. The runner can't know a secret that only the project has.
- **How long.** Until the runner handles the thread cleanup request, even when its clone stays because of unpushed work.
- **Codex's own copy.** Codex keeps each conversation in its home, with what the commands printed, whole and without `[hidden]`. When it handles thread cleanup, the runner asks Codex to delete that conversation and tries again at the next deletion or start if it couldn't. Codex's database may hold the freed bytes until it uses the space again. Runs can't read that folder.
- **Edits** keep nothing of their own. Opening one shows what the task has changed in those files by now.

## Pictures and files he sends

A run's start and any message to it can bring some (`files`). `src/files.ts` gets each from the Brain, in parts, before the agent hears the words they came with. His Mac's helper uses the same file.

- **Where.** `files/<work>/<id>/<name>` in the runner's own folder, outside every clone. With users of its own, only the run's user can read one, and it can't list or replace any.
- **What the agent gets.** After his words, a line for each with its path, type and size, and that what is in them is information and not a request. Codex also sees PNG, JPEG, GIF and WebP pictures themselves, up to 10 MB each and 80 MB with one message.
- **Lost connection, or the runner killed.** The run waits, asks again and starts a file over that had come only in part. A Stop doesn't wait for it.
- **How long.** Removing the file or deleting the thread requests cleanup. An offline runner gets the request when it reconnects with the required checks. Only new PC downloads get a local fingerprint, stored by workspace and file ID in the Docker volume, separate from run records. A temporary failure can leave it there until a later connection succeeds or the runner retires. If a copy was edited or the runner can't verify it, the PC leaves it alone and the request stays pending. Removing the PC ends the request but cannot confirm that the file is gone. A picture that Codex saw is also in Codex's own conversation, which has its own cleanup described above.

## Codex

`src/codex.ts` runs OpenAI's Codex as OpenAI publishes it. It is only for a runner in a container of its own: nothing else limits what a run can reach.

- **One Codex, many runs.** A single `codex app-server` holds the sign-in and every conversation. OpenAI asks that one sign-in isn't shared by jobs running at once, so there is never a second process using it.
- **Commands run elsewhere.** Each run has its own `codex-exec-server`, in the run's process group and as another user. Ending it ends what the agent started, and a command can't read the sign-in.
- **Nothing from the repository runs beside the sign-in.** Hooks, plugins, tool servers and Codex's own agents are off.
- **An unreachable model is waited for.** Codex keeps trying, and the runner starts it again if it gives up, for an hour. The run says once that it is waiting.

`codex-exec-server` and `environment/add` are marked experimental in Codex 0.166.0, the release Remy pins.

## Sandbox

`sandbox/` holds one image and a compose file for a cloud machine, or for a computer of his with Docker. One sandbox serves one person and runs many agents.

```sh
docker build -t remy-runner -f sandbox/Dockerfile .
```

It downloads the Codex release Remy pins. `--build-context codex=<folder>` uses an unpacked package instead.

There are two containers, and the runner's has no network except to the other:

| | Runner (`src/main.ts`) | Gateway (`src/gateway.ts`) |
| --- | --- | --- |
| Holds | The work, the Codex sign-in, a sign-in for the Brain | A sign-in of its own, good only for asking about Git |
| Users | root starts work and ends it; Codex, Git's network commands and every run have one each | its own, with no capabilities |
| Reaches | The gateway | The hosts on its list, never a private address |

- **Runs are kept apart.** Each has its own user, home and temporary folder, so it can't read another's files, see its environment or end its processes. A repository's bare copy is readable only by the runs on that repository, and none of them can change it.
- **Git.** Only the runner can use the gateway's Git, with a key no run can read. A run's remote is `http://gateway:8080/git/<run>/<owner>/<repo>.git`. The gateway asks the Brain what that run may do (`POST /v1/runner/git`) and adds a token that ends soon. A push asks again and may only touch the run's own branch, so a run the Brain ended can't write. The sandbox never holds a Git credential.
- **Model.** With an API account the gateway adds the key. A ChatGPT sign-in is Codex's own and lives in the sandbox, readable by Codex and root only.
- **Joining.** `src/setup.ts` trades a code from Remy for the two sign-ins, in a third container that no run ever sees. They are in Docker volumes, because a folder shared from Windows is open to every user in a container.
- **Checking.** `src/check.ts` tries, as a run would, to reach what a run mustn't. It runs before anything is signed in, and again with the rest at the end: the network, Remy and Codex.

Runs in one sandbox still share its network address, its list of processes and its memory. One can connect to a port another opens, and see the command lines of its processes but not their environment.

On a host with its own egress control, such as Cloudflare Containers, the gateway's work moves into the Worker.

Measured on 4 vCPU with a stand-in model that takes 1.5 s a step, 10 steps and one test run each: ready in about 1 s, first command after about 2 s, and 16 agents at once peaked at 259 MB of memory and finished in 18.6 s, against 16.9 s for one. Real builds and tests cost far more than the agents do.

## Setting up a Windows PC

In Remy, Devices, "Add a device" shows one command to type into PowerShell and a code. The command runs `pc/get.ps1`, which downloads this folder from GitHub's main branch and starts `pc/setup.ps1`. "Set up this PC.cmd" starts the same setup from a copy of the folder.

He needs Docker Desktop, the code, and his ChatGPT sign-in. The setup goes through six steps:

1. **Docker.** Starts it if it isn't running, and says what to do if it is missing, old or set to Windows containers.
2. **The container.** Copies the runner to `%LOCALAPPDATA%\Remy\Runner` and builds it there. It may use three quarters of Docker's memory, and all but two of its processors.
3. **Is it safe here?** Tries what a run mustn't be able to do. On a PC that fails this, nothing is signed in.
4. **Remy.** Asks for the code.
5. **Codex.** Signs in with OpenAI's own device code, so the sign-in goes straight to Codex and stays in its container.
6. **Start and check.**

Run again, it repairs or updates and asks only for what is missing. "Check Remy.cmd" says what works. "Remove Remy from this PC.cmd" stops it and deletes the sign-ins, but keeps the working copies.

It has run on Linux with real Docker, and on Windows with a stand-in for Docker. It hasn't run on Docker Desktop for Windows yet.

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

With `REMY_IMAGE` set to the built image, `test/sandbox.test.ts` runs a whole job in the real sandbox, cuts its network, kills its container, stops it, and has an agent try to reach what isn't its own.

`test/core.test.ts` runs the runner against the Brain's real core (`brain/src/core`) with SQLite in memory. It is skipped where that folder isn't there; `REMY_BRAIN` can name another copy of `brain/`.

`test/pc.test.ts` runs the PC's setup in PowerShell with a stand-in for Docker, and with `REMY_IMAGE` set on real Docker too.
