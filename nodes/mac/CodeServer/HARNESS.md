# Code harness contract

What Code needs to be a full coding agent: tasks in their own worktree and branch of the person's real repository, many at once, with child agents, tests, commits and pull requests. It adds to [CONTRACT.md](CONTRACT.md) (protocol 1) and changes nothing there. The first part is helper ↔ Swift, the second Swift ↔ page.

# Helper ↔ Swift

## Harness (feature `harness`)

Off unless Swift starts the helper with `--worktrees <dir>`. `hello` then adds `features:["harness"]` to its result; without it every method here replies `unsupported` and the added `turn.start` fields reply `invalid`. Swift also passes `--user-home <dir>`, the person's real home, which the helper reads only to find tools and Git's name, email, ignore rules and LFS setup. It never reads `~/.codex`, `~/.claude`, the values in a shell profile, or any credential there. Only one such helper works in a `--base-dir` at a time: one started while an earlier one is still ending answers nothing, `hello` included, until that one and its T3 are gone. If its input ends first, it exits.

Ids: `threadId` is T3's thread id, `projectId` the helper's stable id for a repository. `commandId` is a string Swift makes once per person action. Repeating one never does the action twice; it returns the first reply, also after the helper restarted, so when the link breaks before a reply Swift repeats the call once with the same id. Only successes are remembered: an `error` means nothing happened, and a new try uses a new id.

An error here may add `reason` (a stable word the app can phrase) and `detail` (one plain sentence, no secrets) beside `code` and `message`.

### Projects

- `project.open {path}` → `Project`. Swift sends a path the person chose in the Mac's own picker, and again for each saved project after every helper start. Nothing in the folder changes. Until a project is open, its path is refused.
  - `Project = {projectId, root, name, branch:String?, head:String?, defaultBranch:String?, remote:{host,owner,name,url}?, linkedWorktree:Bool, dirty:{staged:Int, unstaged:Int, untracked:Int}, submodules:Int, lfs:"none"|"ready"|"missingTool", hooks:[String], setup:Setup, warnings:[{reason, detail}]}`
  - Warnings: `lfsMissing`, `filters` (the project's settings send some files through a program other than Git LFS; tasks see those files as Git stores them), `unfinishedMerge`.
  - A folder inside a repository opens that repository's root. Linked worktrees, detached HEAD, submodules, LFS, hooks, symlinks, sparse checkouts, partial clones, SHA-256 and any setting VS Code or gh writes are accepted.
  - Refusals (`invalid`): `notFound`, `notFolder`, `noPermission`, `notRepository` (with `repositories:[path]` when it holds some), `noCommits`, `bareRepository`, `unreadableRepository`, `gitMissing`.
- `project.branches {projectId, query?}` → `{branches:[{name, remote:Bool, current:Bool, default:Bool}]}`, at most 200.
- `project.setup.set {projectId, install:String?, test:String?}` → `Setup`. `Setup = {install:String?, test:String?, suggestedInstall:String?, suggestedTest:String?}`. Saving a command approves exactly that text for that project; Swift sends it only after the person confirms it. A suggestion made from the repository's own files never runs until it is saved. Null clears.
- `tools.list {}` → `{tools:[{name, path:String?}]}` for git, git-lfs, gh, node, npm, pnpm, yarn, bun, python3, uv, cargo, go, swift, ruby.

### Tasks

`turn.start` takes more fields:

- `workspace {projectId, base:String?, startFromOrigin:Bool?, includeUncommitted:Bool?}` starts a task in its own worktree and branch of the person's repository. `cwd` is then left out. `base` defaults to the checked-out commit. `startFromOrigin` first brings that one branch of the remote up to date (`origin/<base>`, or the default branch); when the remote can't be reached the task starts from the last fetched copy and `turn.setup` says so in `detail`. With `includeUncommitted` nothing is fetched. `includeUncommitted` copies staged, unstaged and untracked (not ignored) changes in; the person's own folder, index and stash are only read. What his own Git ignores stays behind too, `uncommittedFiltered` refuses a change to a file that needs a program tasks don't run, and `uncommittedSubmodule` a submodule or other repository inside his that he added, removed or replaced. A submodule he staged at another commit comes along; when that commit isn't on this Mac, `detail` says it stayed at the old one. When his folder moves to another commit meanwhile, that stage of `turn.setup` fails and so does the task. The branch is `remy/<title>-<4 letters>`.
- With `workspace` the reply is `{turnId, threadId}`.
- A task that is stopped or fails before the agent has begun leaves nothing behind, unless its folder holds something that wasn't put there: then it stays as a stopped task.
- A task whose folder is made later is made in the project it was started in, also when another one stands in his folder by then. If that project is gone, or his uncommitted changes weren't copied yet, the next `turn.message` is refused with `notFound` and what waits stays.
- A helper that ends while it makes a task's folder, by a crash or because Remy quits, keeps the task and its first message. The next one lists the task as `queued` with that message in `queue`, then makes another folder and branch for it and starts, with the same ids. The half-made folder is undone, unless it may hold more than Git put there, Git may still be writing in it, or the person locked, moved or replaced it: then it is left exactly as it is, and every later start looks again whether it can go. His uncommitted changes come from the copy already taken; if there was none yet, they are taken then, and `turn.setup` says so in `detail`.
- A follow-up sends `threadId` without `cwd`; the helper knows its folder.
- `title:String?`, `model:String?`, `effort:String?`, `commandId:String?`. An unknown model or effort replies `invalid`.
- Past the machine's limit a turn waits rather than failing: `turn.queued {turnId, position, why:"memory"|"limit"}`, with `position` from 1, and `position:0` without `why` once it starts. The limit is one turn for each 2 GB of memory (2 to 12) unless the helper starts with `--max-running <n>`, and a turn waiting for an answer doesn't count. `turn.stop` works on a waiting turn; a new task that never started then leaves nothing behind.

More turn events, each with `turnId`:

- `turn.step` and `turn.output` add `id`, the same as in `thread.read`: an output's is its step's followed by `:output`.
- No `turn.diff`: T3 and Codex run no Git of their own in a task's folder. What a task changed comes from Changes below.
- `turn.workspace {threadId, path, branch, base, baseCommit}` once the worktree exists.
- `turn.setup {stage:"worktree"|"uncommitted"|"install", status:"running"|"done"|"skipped"|"failed", detail:String?}`. A failed install doesn't stop the task: the agent is told. `install` comes after `turn.workspace`, runs the saved command in Codex's sandbox with the network on, and only before the agent's first turn: later its scripts could be the agent's. Downloads are kept for the project's next task, apart from his own. It sees none of his registry sign-ins, so private packages fail.
- `turn.approval` with `kind:"question"` adds `questions:[{id, header, question, options:[{label, description}], multiple:Bool, freeText:Bool}]`.
- `turn.child {threadId, parentThreadId, title, status:"queued"|"running"|"waiting"|"completed"|"failed"|"stopped"}` whenever a child agent of this thread changes. A child's own turns, and queued and auto-fix turns when they begin, send the ordinary turn events with their own `turnId`, starting with `turn.thread`.

Requests:

- `turn.answer {turnId, approvalId, answers:{<questionId>:[String]}}` answers a question, every part of it at once. `allow:false` still declines it.
- `turn.message {threadId, text, delivery:"steer"|"queue", commandId}` → `{turnId, threadId}`. `steer` reaches the running turn and returns its id. `queue` runs after it and returns a new turn, whose events follow like any other's. With nothing running both start a turn: `steer` ahead of a queue that is held, `queue` behind it. `turn.start` on a task does what `steer` does there, and is `busy` while a turn runs. A `steer` that a waiting turn gets joins its text; one that comes just too late becomes a turn of its own, whose id is returned. One the agent hadn't read when the turn ended runs next as a turn of its own, once, ahead of the queue. So does any message Codex never took because Remy, the helper, T3 or Codex closed or crashed, also the one a turn began with. After a restart the first `thread.list` shows the task with that turn's id and the message in `queue`; without a restart the turn begins by itself with `turn.thread`. A repeated `commandId` returns the first reply, or that turn when there was none. A message he stopped, or into a turn he stopped, never runs, and `turn.stop` with the id of any turn it had before also stops it in the turn it has now. When T3 crashes twice on the same message, it waits first in the held queue.
- The queue goes on by itself after a turn that completed. After one that was stopped or failed it is held, until he sends something or takes it back. That is so too for a task he stopped before it began: with messages behind the first it stays in the list, and gets its folder when he goes on.
- `turn.revoke {commandIds:[String]}` → `{stopped:Bool}` stops what `turn.start` and `turn.message` began with these commands, for a Stop when their reply never came. One the helper never got is noted, and refused with `stale`, `reason:"revoked"`, should it still come. Sent before the first `thread.list` after a restart, nothing of them runs.
- `turn.unqueue {turnId}` → `{removed:Bool}`, for a message no turn has begun with.
- `turn.stop` also stops the agents the turn started, and holds the queue. A message sent before `turn.stop` or `thread.stop` has replied is answered at once, and its turn begins once that stop is done.
- `models.list {}` → `{models:[{id, name, efforts:[String], defaultEffort:String?}], defaultModel:String?}`.
- `thread.list {projectId?}` → `{threads:[Thread], more:Bool}`, newest first, at most 1,000. A thread waiting on an approval sends its `turn.approval` again after this reply on a fresh helper. `Thread = {threadId, projectId, title, status, branch, base, path:String?, parentThreadId:String?, model, effort:String?, mode, createdAt, updatedAt, workspaceMissing:Bool, turnId:String?, watching:{autoFix:Bool}?, commandId:String?}`. `commandId` is the one of the `turn.start` that made the task. `turnId` is its running or waiting turn, and `queue:[{turnId, text}]?` its messages the agent doesn't have yet, a waiting turn's first. What waited when the helper ended goes on by itself after the first `thread.list` reply, with the turn ids it had, although `turn.finished` said `stopped` for them; a turn that was cut off isn't repeated. `status` is `"idle"|"queued"|"running"|"waiting"|"completed"|"failed"|"stopped"`. Times are ISO 8601.
- `thread.read {threadId, before:String?, limit:Int?}` → `{items:[Item], more:Bool}`, oldest first within the page. `Item = {id, at, kind:"user"|"assistant"|"step"|"output"|"notice", text, truncated:Bool?}`.
- `thread.stop {threadId}` → `{stopped:Bool, unconfirmed:[threadId]}` stops its turn, its queue and every child. A child takes neither this nor `turn.message`: `unsupported` with `reason:"child"`.
- `thread.forget` on a task also needs its worktree gone: it replies `busy` with `reason:"workspaceKept"` until `workspace.remove` removed it.

### Changes

- `changes.status {threadId}` → `{branch, base, head, ahead:Int, pushed:Bool, uncommitted:Int, files:[{path, oldPath:String?, status:"added"|"modified"|"deleted"|"renamed", additions:Int?, deletions:Int?, binary:Bool}], more:Bool}`: everything the task changed since its base.
- `changes.diff {threadId, path?, offset?}` → `{diff, next:Int?}`. A large diff comes in parts of at most 512 KiB, never refused.
- `changes.commit {threadId, message, paths:[String]?, commandId}` → `{commit, files:Int, skippedHooks:[String]}`. Refusals: `noIdentity`, `nothingToCommit`, `conflicts`, `filtered` (a file needs a program tasks don't run). The project's Git hooks are files the agent can edit, so they never run outside the sandbox.
- `changes.push {threadId, commandId}` → `{branch, commit}`. Only the task's own branch, never forced. Refusals: `noRemote`, `nothingToPush`, `diverged`, `unsupportedHost` (only GitHub, or a remote on this computer), `lfsPush` (the task changed Git LFS files), `workflowPermission`, `protectedBranch`, `secretFound`, `pushRefused`, `github` (`authRequired`) and `offline` (`unavailable`).
- `workspace.remove {threadId, discard:Bool?}` → `{removed:Bool, branchDeleted:Bool, kept:{reason:"uncommitted"|"unmerged"|"running", detail}?}`. Without `discard`, anything not committed and reachable from another branch or a remote is kept. The branch is deleted only when its commits are reachable elsewhere, even with `discard`.
- `workspace.restore {threadId}` → `{path, branch, detail:String?}` puts back a worktree whose folder is gone, from its branch. Refusals: `folderInTheWay`, `branchInUse`, `branchGone`, `notFound`.

- Event `changes.updated {threadId, files, additions, deletions}` after a turn, commit or restore, so a list can show each task's size without asking.

### Terminal

The person's own shell in the task's worktree. It is his, not the agent's: it runs outside the sandbox with his normal shell, and no agent can read it or type into it.

- `terminal.open {threadId, cols, rows, terminalId:String?}` → `{terminalId, history, running:Bool}`. Without `terminalId` a new one starts; with it the same one reattaches.
- `terminal.write {terminalId, data}`, `terminal.resize {terminalId, cols, rows}`, `terminal.close {terminalId}` → `{}`.
- Events `terminal.output {terminalId, data}` and `terminal.exited {terminalId, exitCode:Int?}`.

### Tests

- `checks.run {threadId, scope:"affected"|"all", commandId}` → `{runId}`, then `checks.output {runId, text}` and `checks.finished {runId, threadId, outcome:"passed"|"failed"|"stopped"|"noCommand", exitCode:Int?, command, ms, scopeUsed:"affected"|"all", why}`. Runs the saved command in the task's sandbox, without network, one at a time in each task (`busy`, `reason:"testing"`). `affected` runs only the tests that import the changed files when the command comes down to Vitest or Jest and only source files changed; otherwise, or when no test imports them, everything runs, and `why` says so in one sentence. A pass with `scopeUsed:"affected"` isn't a pass of everything, so show `why` with it. `command` is what really ran. While tests run, `workspace.remove` keeps the folder with `running`.
- `checks.stop {runId}` → `{stopped:Bool}`. Every run gets one `checks.finished`: a run the helper died in is `stopped`, told after the first `thread.list` reply, and a repeated `commandId` is told again how its run ended.

### GitHub

- `github.token {host, repository, token:String?, expiresAt:String?, login:String?, error:String?, detail:String?}` → `{}`. Swift gives the helper a short-lived token for one repository (`owner/name`), held in memory only and never written to disk, a log, a prompt or an agent's environment. A null token forgets it; `error` and `detail` say why there is none.
- Event `github.needed {host, repository, reason:"missing"|"expiring"|"refused", needs:["workflows"|"rerun"]?}`: Swift fetches one and sends `github.token`. At most one is outstanding per host and repository. `needs` widens that one token: `workflows` only when a push touches `.github/workflows`, `rerun` to run failed jobs again.
- `github.changed {host, repository, number:Int?, head:String?}` → `{}`: Swift passes on the Brain's hint and the helper re-reads that pull request if it is watched. After a reconnect Swift sends it once per repository without `number` or `head`.
- Without a usable token these reply `authRequired` with `reason:"github"`.
- `pr.open {threadId, title, body, draft:Bool?, base:String?, commandId}` → `PullRequest`. Returns the branch's open pull request if there is one. Refusals: `notPushed`, `nothingToOpen`, `unknownBase`, `draftUnsupported`, `pullRequestRefused`.
- `pr.get {threadId}` → `{pullRequest:PullRequest?}`. `PullRequest = {number, url, title, state:"open"|"draft"|"merged"|"closed", head, headCommit, base, mergeable:"yes"|"conflicts"|"blocked"|"unknown", checks:{state:"none"|"pending"|"passing"|"failing", pending:Int, items:[{name, state, url:String?}]}, review:"none"|"approved"|"changesRequested"|"pending", unresolved:Int, updatedAt:ISO8601}`. `checks.pending` is how many still run, also when one has failed. `items` has at most 100. `updatedAt` moves on with anything new on GitHub: read `pr.comments` again when it does.
- `pr.comments {threadId, number:Int?}` → `{comments:[{id, author, body, path:String?, line:Int?, url, resolved:Bool, at}]}`, oldest first: the newest 200, or as many as fit in one message.
- `pr.watch {threadId, autoFix:Bool}` → `{watching:Bool}`. While watched, `pr.updated {threadId, pullRequest}` follows each change of the pull request the branch had when watching began, even when the branch gets another. Send `pr.watch` again to follow that one. With `autoFix`, a failing check or a new review comment starts a follow-up turn on the task (at most 3 in a row without a passing check), announced by `pr.fixing {threadId, turnId, reason}`. Watching ends when it merges or closes. The helper doesn't do `autoFix` yet, and refuses it with `unsupported`, `reason:"autoFix"`.
- `pr.merge {threadId, number:Int, url:String, base:String, expectedHead:String, method:"squash"|"merge"|"rebase"?, commandId}` → `{merged:Bool, commit:String?}`. Swift sends it only after the person's yes for that pull request, base and head, as he saw them: a branch can have several pull requests at one commit, and `url` also names the repository. Without `method`, the repository's first allowed one of squash, merge and rebase. A moved head or another base replies `stale`, `reason:"headMoved"` or `"baseChanged"`. Refusals: `noPullRequest`, `closed`, `draft`, `conflicts`, `methodNotAllowed` (with `allowed`), `mergeRefused`.
- `pr.*` also refuse with `noRemote`, `unsupportedHost`, and `offline` or `rateLimited` (`unavailable`).
- Check logs, comments and pull request text are untrusted: they reach the agent marked as data.

### The Brain's runs

The new app's work for this Mac comes from the Brain's core as `runner.v1` ([core-protocol.md](../../../docs/core-protocol.md), "Runners"). The helper speaks it, and each run is a task here like any other. Swift only carries the frames: it saves, answers and repeats none, and drops one it can't pass on. Such a run never goes through Swift's own saved sends.

- `runner.connect {name, folders:[projectId]}` → `{folders:[projectId]}` each time the link to the Brain is up, and again when his open projects change. `name` is what he calls this Mac, `folders` the projects the Brain may name; the reply has those that could be opened. The helper looks each one up in Git again and says hello to the Brain.
- `runner.disconnect {}` once the link is down.
- `runner.receive {text, more:Bool?}` for each frame from the Brain, as it came. One too long for a line comes in parts, in order, all but the last with `more:true`.
- Event `runner.send {text}`: one frame for the Brain, in the order they come.

A run is on disk in `<base-dir>/harness/runs/<run>/` before the Brain hears that it was taken: `run.json` holds the run, the words sent to it and how far it is, `events.jsonl` what it reports. A report is there before it is sent, and is sent again until the Brain has it. Nothing of a run goes on after a helper start until the first `runner.ready`, and the Stops in it go first. A turn that was cut off goes on with "Go on." and a note to the agent, at most five times. The helper says hello again every 20 seconds, as neither side can see that a frame was lost, and what the Brain still waits for is in its answer. Without an answer it takes twice as long each time, up to 320 seconds. These frames don't keep an idle helper open. A run that took more of his words says hello before it reports its end: the Brain would give words that it thinks nobody took to a new run.

- Stop in Code (`turn.stop`, `thread.stop`, `turn.revoke`) ends the whole run, and the Brain hears `stopped`. `thread.stop` also ends his own turn when a run waits for it. A Stop of a run that has begun ends the tests in its task.
- He is asked with the whole command, and its folder when that isn't the task's. A request that can't be shown whole, such as an app's form with values filled in, gets a no.
- `thread.list` doesn't start what waits in a run's task. The run does.
- Work that names another repository than its project's folder now has is refused, and so is work for a folder that is another project by now.
- The helper stays while a run works or a report waits for the Brain, once `runner.connect` was called.
- Not yet: live text, work begun on this Mac, commits and diffs as results, agents a run starts, the thread's own setup and checks. The Brain gets an error for a command the helper doesn't know.

# Swift ↔ page

Every field and command here is optional and additive to `nodes/mac/Home/src/bridge/code.ts`. The page shows harness controls only when `snapshot.harness` is true.

- `CodeSnapshot` adds `harness?: boolean`, `models?: {id, name, efforts: string[], defaultEffort?: string}[]`, `defaultModel?: string`, `github?: {state: "connected" | "signedOut" | "unavailable", login?: string, detail?: string}`.
- `CodeFolder` adds `project?: Project` (above, without `setup`), `setup?: Setup`, `problem?: {reason: string, detail: string, repositories?: string[]}`.
- `CodeThread` adds `parentId?`, `createdAt?`, `updatedAt?`, `model?`, `effort?`, `mode?`, `base?`, `path?`, `loaded?: boolean` (its conversation has been read), `more?: boolean` (older items exist), `waitingFor?: {position: number, why: "memory" | "limit"}`, `queue?: {turnId, text}[]`, `setup?: {stage, status, detail?}[]`, `questions?: Question[]`, `changes?: Changes` (the `changes.status` reply), `diffs?: Record<path, {diff: string, next?: number}>`, `pullRequest?: PullRequest`, `comments?: Comment[]`, `watching?: {autoFix: boolean}`, `fixing?: {turnId, reason}`, `tests?: {runId, state: "running" | "passed" | "failed" | "stopped" | "noCommand", command?, output?, ms?, scopeUsed?, why?}`, `size?: {files: number, additions: number, deletions: number}`, `terminals?: {id: string, running: boolean}[]`, `workspaceMissing?: boolean`, `kept?: {reason: "uncommitted" | "unmerged" | "running", detail: string}` (a refused `removeWorkspace`, cleared by the next `removeWorkspace`, `message` or `commit`), `busy?: string` (the action under way, such as `commit`).
- `send` adds `base?`, `startFromOrigin?`, `includeUncommitted?`, `model?`, `effort?`, `mode?`.
- New commands: `message {threadId, text, delivery}`, `unqueue {threadId, turnId}`, `answerQuestion {threadId, approvalId, answers}`, `open {threadId}`, `older {threadId}`, `changes {threadId}`, `diff {threadId, path?, offset?}`, `test {threadId, scope}`, `stopTest {threadId}`, `commit {threadId, message, paths?}`, `push {threadId}`, `openPullRequest {threadId, title, body, draft?}`, `pullRequest {threadId}`, `comments {threadId}`, `watch {threadId, autoFix}`, `merge {threadId, number, url, base, expectedHead, method?}`, `removeWorkspace {threadId, discard?}`, `restoreWorkspace {threadId}`, `saveSetup {folderId, install?, test?}`, `branches {folderId, query?}` (answers in `CodeFolder.branches`), `removeFolder {folderId}`, `openRepository {folderId, path}` (only a path in that folder's `problem.repositories`; a refused folder stays, with its `problem`, until removed or replaced), `connectGitHub`, `terminalOpen {threadId, cols, rows, terminalId?}`, `terminalWrite {terminalId, data}`, `terminalResize {terminalId, cols, rows}`, `terminalClose {terminalId}`. Terminal output arrives as `remy:code-terminal` window events `{terminalId, data?, exitCode?}`, not in the snapshot.
- `diffs[path].diff` is everything read so far (Swift appends) and `next` the offset of the next part. `CodeFolder.branches?` is `{name, remote, current, default}[]`. A queued task or child has status `starting` plus `waitingFor`. A question is `approval` with `kind: "question"` and its `id` as `approvalId`. `mode` on `send` is the page's `ask` or `edit`. A step may carry `id?`, from `thread.read`. `merge` sends the shown pull request's `number`, `url` and `base`, and its `headCommit` as `expectedHead`.
- The reply to every command except `refresh` has the shape of `remy:code-update` below plus `rejection?`; `refresh` returns the full snapshot. `CodeThread` adds `readOnly?: boolean` for tasks from before the harness: they open and `review` works, but `send`, `message` and `forget` are refused.
- Smaller updates: the window event `remy:code-update` with `{since, revision, threads?: [{id, stepsFrom?, steps?, ...changed fields, null clears}], removed?: threadId[], ...other changed snapshot fields}`. `stepsFrom: n` keeps the first n steps and appends these. The page applies it when `since` ≤ its revision ≤ `revision`, otherwise it sends one `refresh`. Full `remy:code` snapshots keep working.
- With the harness on, a command is stale only when the thread or folder it names changed underneath it (its `turnId`, approval or `expectedHead`), never because another task streamed. Swift mints each `commandId`.
- What asks first, once, in the page's own confirm and never a second native sheet: saving a setup command, discarding unmerged work, merging. A command leaving the sandbox keeps its approval. Commit, push and opening a pull request on the task's own branch don't ask.
