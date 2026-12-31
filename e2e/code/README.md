# Code engine for the test rig

Runs Remy's real Mac Code stack on Linux. Only the model, ChatGPT and the macOS panels are stand-ins:

    your test -> index.mjs -> bridge (Swift, nodes/mac/RemyCode) -> adapter (nodes/mac/CodeServer) -> T3 server (vendor/t3code) -> fake Codex

## Set up

    node e2e/code/setup.mjs

Needs Ubuntu 24.04 x64 and Node 24. It downloads Swift (only if `swift` isn't on PATH), Node 26.14.0 and pnpm, each checked against a pinned hash, then builds the T3 server, the adapter and the bridge. Run it again after changing any of them; unchanged steps are skipped. Everything lands in `REMY_RIG_CACHE`, or `e2e/code/.cache` when that is unset. Delete the folder to start over. Logs are in its `logs/`.

## Use

```js
import { makeRepo, startCode } from "./e2e/code/index.mjs";

const repo = makeRepo(join(scratch, "notes"), "app");
const code = await startCode({
  dir: join(scratch, "code"), account: randomUUID(), signedIn: true,
  onSnapshot: (snapshot) => {}, pickFolder: () => repo.path, confirm: (detail) => true, onOpen: (url) => {}, log: (entry) => {},
});
const state = await code.perform({ command: { type: "wake" }, revision: 0 });
```

- `perform(request)` takes what the page posts, `{ command, revision, turnId? }`, and resolves to the snapshot, with `rejection` when Code refused. It rejects with "Unavailable" for a request Code can't read, as the Mac does.
- When `startCode` resolves, the page should get `remy:code-ready`. Each `onSnapshot` is a `remy:code` event.
- `signedIn: true` seeds synthetic credentials in a new `dir`; an existing `dir` keeps its own state.
- `signIn()` finishes the page `onOpen` got, as a browser would, and returns what the browser was shown. `signIn({ deny: true })` declines it.
- `kill("helper" | "t3" | "bridge" | "codex")` ends that part without warning.
- `close()` quits as the app does and returns `{ confirmed, leftRunning }`. Start again with the same `dir` and `account` for a restart. After `kill("bridge")`, call `close()` before starting again.
- `codexFrames()`, `processes()` and `paths` are for checks. `paths.helperLog` has the helper's own complaints.
- Extra options: `editing` offers the Edit mode the app keeps off, `idleExitSeconds` replaces the helper's 120, `slowSeconds` replaces 60 for "slowly", `email` names the account.

`harness: true` opens the coding harness instead (nodes/mac/CodeServer/HARNESS.md), as `defaults write <bundle id> code.harness -bool true` does in the app: tasks get their own worktree in `paths.worktrees`, `onUpdate` gets each `remy:code-update` and `onTerminal` each `remy:code-terminal`. `githubToken` connects GitHub as `rig-person`, and `github.mjs` is a local Git server that takes only that token. `maxRunning` limits how many tasks run at once.

In the whole rig, use `startRig({ code: { signedIn: true, harness: true } })` or `node rig.mjs --code --code-signed-in --code-harness`. `npm run test:code` runs the journeys of both modes. A journey marked `todo` says which side still lacks what.

`makeRepo(path, kind)` makes a small TypeScript project with history, a feature branch and a bare `origin` beside it. Kinds: `app`, `worktree`, `detached`, `husky`, `lfs`, `filter`, `vscode-merge-base`, `submodule`, `symlink`, `gh`, `dirty`.

## What the fake Codex does

It always lists the folder, reads a file (one the prompt names, if any) and answers from what it found. Words in the prompt add to that:

| Words | Effect |
| --- | --- |
| slowly | the answer takes about 60 s |
| ask me | asks to run a command outside the sandbox (Edit mode only; read-only turns can't ask) |
| question | asks the person a question |
| fail, usage limit | the turn ends with that error |
| crash | the process dies |
| npm install | makes a `node_modules` with linked commands (Edit mode only) |
| delegate | tries to start a helper agent with T3's own tools |
| add, change, edit, fix, create, write, update... | really edits the named file (Edit mode only) |

The empty-port request makes a real fixture edit; the Create journey runs the config from that task's worktree and rejects the original and a comment-only edit. For the harness's affected-tests journey, the installed Vitest stand-in runs the selected note fixture tests with Node and reports their real exit status. It refuses other commands rather than reporting that they passed.

Every frame goes to `paths.codexLog`, one JSON object per line.

## Test

    node --test e2e/code/test/*.test.mjs

The helper tree has no way out: a loopback proxy (`openai.mjs`) answers for auth.openai.com and api.openai.com and refuses the rest. When `CodeHost.open` changes, change `bridge/Sources/code-bridge/Wiring.swift` with it.
