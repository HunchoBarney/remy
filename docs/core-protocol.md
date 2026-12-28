# The core: shared threads, runs, issues and agents

One record of everything Remy, the bots and coding work do, kept in the home's Durable Object and shown by every client. The types are in [brain/src/core-contract.ts](../brain/src/core-contract.ts), which has no imports, so a client can use the file as it is. The connection itself is described in [node-protocol.md](node-protocol.md).

## Negotiation

A client adds `core.v1` to `capabilities` in its `hello`. The brain answers with `core.v1` in `features.types` when its `CORE` variable is `on`, or `owner` in the owner's home. A client uses these messages only after it sees that. Remy 0.2.0 doesn't ask, so it gets no `core.*` frame and everything it already uses works as before. The home makes the core's tables the first time a client uses it.

A socket that must prove a device key to approve (`DEVICE_KEYS`) must prove it here too, and gets `error {error: "device_key_required"}` otherwise.

## Objects

| Kind | What it is |
|---|---|
| `project` | A name, its GitHub repos and where it lives on each runner. `folder` is that runner's own id, never a path |
| `agent` | Remy (`remy`) or a bot: instructions, tools, connections, model, schedule. A coding bot is an agent with a project |
| `thread` | One conversation, with or without a project and workspace. `state` and `active` come from its runs |
| `run` | One agent working in a thread: `queued`, `running`, `needs_you`, `done`, `failed` or `stopped`. `parent`, `root` and `depth` place it under the run that started it |
| `issue` | Its `id` is its key (`REMY-12`) and never changes. With no project it is a personal to-do (`TODO-3`) |
| `request` | One approval or question. Answered once, from any device |
| `result` | A draft, diff, pull request, file, call, note or shortlist a run made |
| `runner` | Where runs execute: the Brain, a Mac, a PC, later the cloud |
| `instruction` | One thing he told several runs of a project at once, and what became of it at each: `waiting`, `taken`, or `missed` or `unconfirmed` with a `reason` |
| `contact` | Someone he saved in Remy: name, job title, company, emails, phones, birthday, address and notes. People from Mac Contacts, mail and meetings are never copied here by themselves |
| `plan` | One goal of a project, split into pieces for several agents: `drafting`, `ready`, `failed`, `started` or `done`. Each piece has its agent, its runner and the pieces it waits for |
| `file` | A picture or file he sent, by name, type and size. `parent` is the thread or plan it was sent to. See [Files](#files) |

A thread or an issue also has a **log** of events, named by its id. The project's files, full diffs and what commands print stay on the runner.

## Messages

| Client sends | Brain answers |
|---|---|
| `core.get {id, query}` | `core {id, revision, changes?, events?, …}` |
| `core.change {id, key, command}` | `core {id, revision, changes, events, made?, unconfirmed?, imported?, imported_threads?}` |
| `core.watch {id, logs, talk?, aim?}` | `core {id, revision, heads}` |
| `core.fetch {id, result, offset?}` | `core {id, revision, text, next?}`: a part of a `full` result, read from its runner now |
| `core.fetch {id, run, step?, offset?}` | `core {id, revision, text, next?}`: what a `full` step printed or changed. Without `step`, what all commands of the run printed |
| `core.fetch {id, file, offset?}` | `core {id, revision, data, next?}`: a part of a file he sent, as base64 |

Any of them can answer `error {id, error, code, current?}`. `error` is a sentence to show. `code` is `invalid`, `not_found`, `conflict`, `limit` or `refused`, and a conflict carries the newer copy.

The brain also sends, with no `id`:

- `core.changed {revision, changes, events}` to every client after any change. Objects always arrive. Events arrive only for the logs a window watches. Changes within 50 ms of each other travel in one frame, with the newest copy of each object.
- `core.live {log, run, step?, text?, from?}` for what a run is doing this moment. It is never stored: `step` is one short line for lists, and `text` adds words to the message being written until its `message` event replaces them. `from` is where in that message they begin: whatever a window had from there on goes, and a part that begins after what it has is passed over. Without `from` they go at the end. After `core.watch` a window gets all there is of each message being written in those logs, so one that opens halfway misses nothing. His own `message` ends none. A run whose next model call has to wait for a place says `Waiting for its turn`, and a window hears that again after `open` and `sync`. A run whose thread a window watches goes first, as Chat does.

**What a step printed.** A `step` event has `full: true` when `core.fetch` can open it, also while it runs, and comes again under the same `step` when it ends, with `exit` for a command that ended by itself. The second one leaves out what the first said.

- The brain asks the computer that ran it each time and stores nothing of the answer. When that computer is offline, the error names it.
- What is gone for good says `gone: true` in a line of JSON, and `not_found` as the `code` of an error. A client offers to try again only for the rest.
- A client reads an open step again about once a second while it runs and once after it ended, and only while he looks at it.
- For all commands of a run, `text` has one line of JSON for each, newest first: `{step, text}`, or `{step, error, gone?}` when its computer can't show that one. `next` goes on with older ones.

**Notifications.** A device that also lists `core.alerts.v1` gets `core.alerts {open: [{id, thread?, agent?, text, at}]}` when it connects and each time a request is made, answered, withdrawn or expires. It is always everything that waits for him, and may be empty.

- Notify him once for each new `id`, also over a restart of the app, and take away the notification of an `id` that is gone. That is how an answer on one device clears the others.
- `text` names the bot, such as "Morning list needs your OK", and never what the request is about.
- Pressing it opens `thread`, or Needs you without one. There is no yes on it: he must see what he agrees to.

**Reminders.** A brain that keeps them says `core.reminders.v1` in `features.types`. A device that lists it beside `core.alerts.v1` also gets `reminders: [{id, issue, text, at}]` in `core.alerts`: every reminder of an open issue, past and to come, soonest first, each time one changes.

- The brain has no alarm. The device rings each at `at`, a fixed moment in any time zone, and keeps those to come itself, so they reach him with the app closed or offline.
- An `id` changes with its time, so tell him once for each, and take away those that leave the list. One that is past and wasn't told is told at once.
- Done is `issue.update` with `state: "done"`. Snooze is `issue.remind` with a new `at`. On a notification both send `was`, the time he answered. An `issue.update` with `was` requires an open issue still reminding him at that time, or it returns `conflict`.
- `text` is the issue's title, which he will see on a locked screen.

## Keeping a copy

1. On connect, send `core.get {op: "open"}`. It returns the agents, projects, runners, open requests, active runs, the 60 latest threads, the pinned ones and those of started plans, up to 200 open issues the last 10 instructions, and every plan that isn't done with the last 10 that are and those of pinned threads. `more: true` means `list` has older ones.
2. For each change, keep the copy with the higher `revision`. `{kind, gone, revision}` means it was deleted.
3. After a reconnect, first send `core.get {op: "sync", revision}`. `reset: true` means open again. The revision to send is the last one that came with `open`, `sync` or `core.changed`. Don't count the one in the answer to `core.change`: it may be ahead of changes from elsewhere that you haven't received.
4. To show a thread, send `core.watch` with its id, then `core.get {op: "read", kind: "thread", id}`, which returns its runs, open requests, results and last page of events in one answer.
5. A log's `seq` goes up by one. Drop an event you already have unless its `body.edited` revision is newer (absent means zero). Re-read an open issue after reconnecting: changing a comment does not advance the log. If you see a gap, ask for `{op: "events", log, after}`.

## Talking

A window that also takes speech (docs/node-protocol.md, "Talking in the app") says where his words go with `talk` in `core.watch`: the thread he is looking at, an `about` for a new thread on what he has open, or null for a new thread. Left out, they go to Chat. The page says it again as the microphone opens and closes, and the Mac sends null itself when a talk starts before any open page has said. After a dropped connection his words can leave before the page says it again, so the Mac sends where he was looking when he said them ahead of them, unless the brain was last sent the same. `aim` names each time he moved there, so hearing of one twice doesn't take him out of a conversation he has begun there since. `brain/src/core/said.ts` does the rest.

- Which thread they go to is settled as they arrive, and so is what was waiting or going there: nothing that happens before they are handled changes what they mean. The same request sent again keeps its first answer and starts nothing.
- His words are sent as if typed there. A new thread is named `thr_said_` and the request's id, so the window that is talking can open it, and what he says next goes there too.
- **A spoken yes approves nothing.** While an approval waits in that thread, only a clear no gets past it, and it turns down only the approval that was there when he spoke, when nothing else waits. Anything else is answered with what to tap and goes nowhere, so it can't be taken as a yes. With work going and nothing waiting, words that begin with a yes aren't passed on either, and what does go to work on a device says that it was spoken and approves nothing. A question isn't answered by voice: his words go in the thread like any others.
- "Stop" stops what was going in that thread and what it started. He hears that it stopped, that it had already finished, or that it hasn't said so yet. "Stop everything" and "hang up" work as in Chat. Words that say only to stop, "Can you stop?" and "Stop it now, Remy" too, have a rate limit of their own, so the requests he made before don't get his "Stop" refused. A stop that names work in a thread counts as a request.
  A `stop` or `request.stop` for the spoken request stops the run that took his words, also when they reached a run that ended first and another took them over, after the Brain restarts, or once he was told that it goes on.
- The spoken `reply` is the last message of the run that took his words, a request that opened, or why it failed. After 45 seconds he hears that it goes on, and the answer is in the thread. Work that is queued again as a new run goes on too: he hears what that run says.
- Words that are canceled before they are handled, a "Stop" too, do nothing, and he hears that they were canceled, not that anything stopped.
- If his connection drops or the Brain restarts before he hears the `reply`, `request.resume`, `request.status`, `request.stop` or the same request sent again gets one with where that work stands by then. Words the Brain hadn't handled when it restarted get none. That his words were handled never counts as the work having finished or stopped.

## Changing things

- `key` names one press, at least 8 characters, such as a UUID. Send the same key again after a lost connection: you get `made` and `unconfirmed` as they were, with no `changes`, and nothing happens twice. `sync` brings the objects. Keys last 7 days, or 100 for what Home may send again from words it kept (`MADE` in `store.ts`).
- In an update's `set`, null clears a field and a field left out is kept. `expect` is the revision he was looking at; a newer copy refuses the change.
- For Start and Give it to, Home sends `thread.create` with `issue`, `agent`, `text` and `expect_issue: {title, body_revision, assignee, instructions}`. The description revision is the core revision that last wrote it (null for a legacy issue until the next description change); an unassigned issue has null assignee. Before first acceptance the brain checks the issue and selected bot against those values. It remembers only the usual answer, not the expectations. A lost answer replays by key; a brain that doesn't understand this shape refuses it, and Home never retries without it.
- `thread.create` with `text` starts the first run. For an issue someone is already working on it is refused with `conflict`, and `current` is that thread. `repo` is the repository he was shown, and it is refused with `conflict` when that isn't the first in the project any more. `thread.send` goes to the run in progress, or starts one.
  With `queue: true` it always starts a new one that waits for what is going.
- A question request has one or more `questions`. `request.answer {request, answers}` answers all of them at once, by question id. An approval takes `yes`.
- An approval to send an email has `mail`: `about` is the conversation it answers, `names` what that conversation calls the people it goes to, and `edit` the label in `details` of the words he may change. A yes with `text` sends exactly that in their place, and `details` then has it. `text` is refused with a no, and on a request without `mail.edit`. Gmail quotes a conversation's newest message in every reply, so the brain reads it again just before it sends: with a message there that it didn't have when he was asked, or when it can't be read, nothing is sent, `unsent` on the approved request says why, and the agent has to ask again.
- `run.stop` takes a run, a thread or `all: true`, and reaches every run underneath. For a thread that includes what is still queued behind them in the threads of its helpers. A run stopped on its own device also ends what is queued behind it in its thread. A run nothing has started ends at once, and says nothing about the thread's state while other work there has ended: that stays how the work before it went. Stopping just that run, which is taking back words that waited their turn, leaves a plan going on from the work before it too. Others get `stopping: true` and are listed in `unconfirmed` until whoever runs them confirms.
- `run.tell {project, runs, text}` says one thing to each of up to 24 runs, and to nothing else. A client offers it when `features.types` has `run.tell`. `made` is the `instruction`, which says what became of it at each run. A run that hasn't started, has ended, is stopping, waits for his answer, is on a phone call or belongs to another project misses it at once, and the others still get it.
  One on its way to a device is `waiting` until the device accepts it, and only then is it in the thread. If the run ends or is stopped first, the device may still have it, so it stays `waiting`. Once the run is over the brain sends the same command again, and the answer says which: accepted is `taken`, an `error` is `missed`. If the device was removed, or connects again without the run in `runner.hello`, it is `unconfirmed`, and only an acceptance can still change that. Until the device has answered or was removed, the thread can't move to another project. It never goes to a later run in the thread, starts nothing, and answers no request. Agents don't have this command.
- `plan.create {project, goal}` has Remy draft a plan in a thread of its own. Whatever runs in that thread can read and write the draft, and nothing else: it can't start work, change anything or ask for a yes. `plan.draft {plan, expect?, text?}` has it drafted again from the pieces it has. `plan.update {plan, expect?, pieces}` saves all of its pieces as he wants them, 12 at most, and stops what still writes it. A client offers this when `features.types` has `plan.start`. Agents don't have these commands.
  `plan.start {plan, expect}` starts exactly the copy with that revision, in one change. A newer copy refuses it with `conflict`, and a plan that has started stays as it is, so no second press, retry or restart starts anything twice. A piece that waits for none gets its thread (`thread.plan`) and is queued like any other run, so the limits below are the same. The pieces can't be changed after that.
  A piece is over when nothing is going in its thread any more. `done` doesn't mean merged: a later piece hears earlier messages, pull requests and branches as context only. Once all of its `after` are done it starts by itself. If one failed, was stopped (also when it finished after he pressed Stop) or is itself blocked, or if its agent or runner can't take it any more or the project is archived, it is `blocked` with a `reason`. Only `plan.go {plan, piece}` starts it then; going on in the failed piece's thread doesn't. A piece that was cut off because its device closed is the exception: once he goes on in its thread it is `going` again, and what it blocked waits for it again.

  For a coding piece with a direct coding successor, `start.report_checkout` asks the folder worker for `state: "done", checkout: {workspace, folder, head}`. `head` is the full Git commit of the clean task worktree or `null` for uncommitted changes. The Brain binds the completion to its run, runner and assigned workspace and folder. A Mac advertising `pins: true` gets a new workspace with `start.pinned: true` and that exact `base`, never a branch lookup, a copy of local edits or an automatic package install. It verifies the checkout before giving the original message to the engine, including a replay or continuation carrying that unread message. A Mac sends `state: "failed", pin_refused: true` on a pre-dispatch verification failure so even a resumed task with an existing workspace can be retried explicitly. This includes losing the worktree before dispatch of that unread original. On refusal, the piece blocks immediately. Queued follow-ups stay visible as unsent in the old thread, not copied to the retry or run on the refused workspace. Retry with `plan.go` to start a fresh pinned thread and resend follow-ups there. Ordinary engine failures do not set this flag. Multiple coding predecessors must agree on one folder and revision, with one exception below. Missing or incompatible revisions, other computers and checkout failures block the piece; `plan.go` retries without bypassing the pin. Brain-only dependencies need no checkout.
  For exactly two distinct commits, only a managed Mac advertising both `pins` and `plan_pairs` gets a pinned start with `pair: [{run, head}, {run, head}]` instead of `base`, in the task's dependency order. Both coding tasks must be done to combine them. Only after one actually failed and the other finished with a verified commit may Start anyway request just the successful commit. The work log and brief identify this as a partial run, name the missing task and give the sole starting revision. No pair is sent or inferred, including on retry. The brief quotes each producing run's output, not later conversation. The Mac checks its final receipts, original tasks and common starting commit before combining disjoint edits to existing regular files locally. The new workspace uses the resulting commit as its exact base. A launch step identifies that starting point and its parents; only command steps report actual commands and exits. Output still comes from the Mac on demand. Neither a launch nor a completed turn means tests passed. This does not enable new team drafts or publish anything.
- `pull.merge {thread, url}` asks him whether to merge a pull request of the thread's, and merges nothing. A client offers it on a pull request in `result` when the thread's `workspace` is on a runner with `merges`. `made` is a run with `merge: <url>`, which is no part of the thread's own work: no message reaches it, and the thread's state is that of its own work again afterwards, unless the merge failed. Its computer looks the pull request up and opens a request with the repository, branches, commit, changes, checks and review. Only `request.answer` with a yes to that one merges it, at that commit.
  The same `url` while one is going is that one. It is refused while other work is going there, while the computer is offline and where it may not merge. New work in the thread takes back a merge he hasn't said yes to. If anything he was shown changed or got worse, the run fails with the reason and he isn't asked again until he presses again. Agents don't have this command, and publishing never leads to it.
- Home sends `issue.comment {issue, text, post: {discussion, id}}`. `discussion` is zero for a native issue. An import keeps its creation revision in `discussion`; for older imports use the current issue revision until the next write pins it. After checking for an existing answer, the brain refuses a different discussion with `conflict`. The post UUID is distinct from the retry key and comes back as `body.post`, including in history. It correlates pending rows, not edits. Older clients can omit `post`; Home never retries without it.
- `issue.comment.update {issue, seq, comment, was, text}` (feature `issue.comment.update`, person only) replaces his own comment at that log sequence if its identity matches and it still says `was`. Use `body.comment` for `comment`, or `issue + ":" + seq` for older messages without one. New posts and imported comments of his get fresh IDs, even when an issue key is reused. Send `text: null` to remove the comment. The same sequence returns with a newer `body.edited` revision and either the new message or a `changed` marker without the old words. The issue and its other comments stay.
- `issue.remind {issue, at, was?}` reminds him of an open issue at `at`, or not at all with null. With `was`, it is refused with `conflict` when the reminder has another time by now. An issue has one reminder, in `remind_at`. Agents don't have this command; Remy has the tool `remind`. An agent that opens a closed issue again takes its reminder away.
- An issue due on a day with no time has `due_day` (`YYYY-MM-DD`), which stays that day wherever he is, with `due` as its end where it was set. A client sends both. A bot may give `due_day` alone, and a client that doesn't know it then shows no date. An update with only one of them clears the other.
- `issue.import` brings in up to 100 issues from another app in one change, all or none, and answers `imported: [{issue, new}]` in the order sent. An issue already here from the same `source` is left as it is, with whatever he changed since, so sending a batch again, today or next month, never makes a copy. One he deleted here comes in again.
  `parent` and `blocked_by` are the other app's ids: send those issues first, or earlier in the same batch. Issues keep their `key` unless something else here has it, their times and up to 200 comments. Importing starts no work. Keep each message under 1 MB.
- `thread.import` brings in up to 100 threads from another app, with up to 200 messages each and 1,000 in all, in one change, all or none. It answers `imported_threads: [{thread, new}]` in the order sent. They arrive archived, with their old times, and nothing starts. Agents don't have this command.
  Each message has the other app's `id`, and messages go oldest first: they are added in the order sent, so one that comes late goes after newer ones, with its own time. A thread already here from the same `source` gets only the messages it doesn't have, so a long thread comes in several sends, and sending any of them again adds nothing twice. Once anything was added to it here, such as his next message, it is left alone for good. One he deleted comes in again.
  `from: "me"` is only for words that are surely his: a run takes those as his requests. Anything else is `agent` or `other`, and a message without `from` is `other`. A title over 200 characters is cut, and a message over 32,000 becomes several. `project` and `issue` are ids here.
- `contact.create`, `contact.update` and `contact.delete` keep the contacts he saves in Remy. A client offers them when `features.types` has `core.contacts`, and reads them with `list {kind: "contact"}`, since `open` leaves them out. Changes and `sync` bring them like any other object. `photo` in a contact is a number that changes with its picture, and `read {kind: "contact"}` returns the picture as `body`, a data URL of up to 120,000 characters.
  Deleting one takes everything it held out of the home. `contact.restore {contact, was}` is Undo: the client sends back all of what it had, and it returns under the same id. `accounts` are the app accounts he added the person from, as `app:handle`. Nothing else joins a saved contact to someone in another app: not a name that is the same. Agents don't have these commands.
- `thread.delete {thread, helpers: true}` also deletes the threads its agents started, and theirs. `project.delete {project, everything: true}` deletes the project's threads, archived ones too, with its issues, plans and instructions. Its bots stay, paused and in no project. Without `everything`, a project with a thread, an issue or a bot in it is refused. `plan.delete {plan, everything: true}` deletes the thread the plan was written in and those of its pieces, with the threads their agents started; without it they stay. A client offers these, and `plan.rename {plan, expect?, title}`, when `features.types` has `core.delete`.
  Each is refused while a run is going in anything it would delete, and nothing can bring back what it deleted, so before sending the client asks him, or gives him time to undo it. The device gets `close` for each thread's place and keeps a copy that holds work found nowhere else.
- An issue is `ready` when it is in `todo` and everything in `blocked_by` is done or canceled. `list {kind: "issue", ready: true}` is what agents may take.

## Files

He can send agents pictures and files. A client offers it when `features.types` has `core.files.v1`. `brain/src/core/files.ts` alone decides where they are, for how long and how many.

**Sending.** The client names the file (`fil_` and a UUID) and sends it with `file.put {file, name, type, size, at, data}`, one part after another, each 480 KB but the last. `next` in the answer is how much the brain has, so where to go on, also after a lost connection. Then `files` on `thread.create`, `thread.send` or `plan.create` names them, and `text` may be empty. Each can be sent once.

**Limits.** 10 in one message, 10 MB for a picture (PNG, JPEG, GIF or WebP, by what is in it and not by its name), 25 MB for any other file, and 1 GB for a home. Files also stop at 9 GB of the 10 GB a home can hold, so they never take the room his messages need. At a limit the `limit` error says how much is left.

**Who gets them.**

- Remy and the bots on the Brain see pictures and read text up to 200 KB. For anything else the message is refused, and says that an agent on a computer can take it. What is in a file is marked as data for the model, never as his words. Text that doesn't fit a model call is left out, oldest first, and the model is told which.
- A computer gets a file only while a run that was given it is going there, and asks for it with `runner.read`. One whose `runner.hello` lacks `files` gets no such message, and he is told to update Remy there.
- In a plan, Remy says which piece gets which file. One that no piece of the first draft names goes to all. After that he decides, and a new draft gives back none that he took away.
- On a runner with users of its own, an agent can read only what was sent to its thread. On his Mac every agent works as him, so one that knew the path could open another thread's, like his other files there.
- No other home can read them, and no agent's tool can send one.

**What is kept, where and for how long.**

| Where | What | Until |
|---|---|---|
| His home in the Brain | The whole file, in its Durable Object | He removes it, or deletes the thread or goal it was sent to. An upload that no message took goes after a day |
| A computer whose agent got it | A copy outside the project, so it can't end up in a commit | The same. A computer that is offline deletes it when it connects again. A runner he removed from Remy deletes all of them once it hears that. A Mac he removed keeps them until its tasks are deleted there |
| The Mac he adds it on | What he hasn't sent yet, in Home's own storage | He sends it, takes it out or signs out |

- `file.delete {file}` removes one and leaves the thread. The message then says that a file was removed, without its name, and a thread that was named after it is called "Removed file".
- **What stays.** An agent may have copied a file into its work or written about it, and what it was told on that computer has the file's name. A picture that a model saw is also in the coding engine's own conversation on that computer, and goes with that. Neither is searched for when he removes the file.
- **Recovery.** Cloudflare can put a Durable Object back to any moment of the last 30 days, so what was deleted from the Brain can be recovered by whoever runs it for that long. Remy has no button for it.

## Runners

A device that executes runs, such as the Mac's coding helper, adds `runner.v1` to `capabilities` and uses the same socket. The brain keeps the record, decides what starts and when, and owns the queue. The device keeps the work, so nothing stops when the link drops.

Create and Bots need a supported device route. On Mac, `runner.hello.codex` is `managed` after the managed ChatGPT provider reports token sharing and a ready, non-retained model catalog. `refused`, `limited`, an omitted field, or a disconnected runner does not admit work. Only the named Mac gets the task; this is never authority to use the Brain's API. The helper checks the provider again before dispatch. The catalog cannot promise remaining usage or turn acceptance. A refused or limited turn leaves one block reason in this Remy account’s existing Mac helper state. A replacement helper withholds eligibility without exporting that saved reason. A fresh catalog, a timer or a parsed reset message cannot clear it. Check Usage in ChatGPT. Disconnect on that Mac, wait for confirmed sign-out, then sign in again before sending another message. No automatic retry.

A fresh start requires the chosen Mac’s current folder offer as well as its project link. If the repository is known, it must match. Reopen the folder on that Mac to try again. A bot’s project and runner are part of its consent; another connected device cannot take its work. On a provider refusal, disconnect ChatGPT on the affected Mac before signing in again. If a task’s model disappears, the helper holds its queued messages until a new model is explicitly chosen.

Roll out the Brain guard first. Earlier helpers cannot start new work until updated. Existing history and Stop stay available. Team drafting, server bots and other runners have no subscription route; ordinary personal Chat is unchanged.

| Runner sends | Meaning |
|---|---|
| `runner.hello {name, engines, parallel, folders, merges?, files?, codex?, receipts?, runs}` | On every connection, and when its folders, engines or managed route change. `merges: true`: it takes `merge`, which only counts from a Mac. `files: true`: it takes files and `forget`. `runs` lists every run it is working on or still has reports for, with `begun: <its thread>` while its `runner.begin` is unanswered |
| `runner.accept {command, waiting?, error?, missed?}` | It has the command saved, or can't do it |
| `runner.report {run, seq, reports}` | What happened, numbered from 1 in each run. `waiting {reason?}` says what a queued run waits for there. A `stopped` with `cut: true` was cut off because the device closed: it stays stopped until he goes on with it |
| `runner.begin {run, thread, parent?, title, reason?, by?, text?, folder?, access?, model?, effort?}` | A run began there: a child agent, a fix for a failing check, or one he started on the device (`by: "me"`) |
| `runner.live {run, step?, text?, from?}` | The current step, or words of the message being written and where in it they begin. The brain holds them in memory, and stores them only when the device goes offline, in case it never comes back. So the device sends all of that message again after `runner.ready`, but no words at all to a brain whose `runner.ready` lacks `live`: that one doesn't know `from`. Only what the agent says to him: never a file, a diff or what a command printed |
| `runner.part {fetch, text?, next?, error?, gone?}` | The answer to `runner.fetch`. `gone: true`: it never has that again |
| `runner.read {read, run, file, offset}` | Asks for the part of a file from `offset`, for a run that is going there. Asked again when no answer comes |

| Brain sends | Meaning |
|---|---|
| `runner.ready {runner, commands, acked, live, receipts?}` | Answers `runner.hello`. `live: true` says that it reads `from` in `runner.live` |
| `runner.command {command}` | `start`, `merge`, `message`, `answer`, `stop`, `close` or `forget`. `files` on `start` and `message` lists what he sent along: `{id, name, type, size}` |
| `runner.ack {run, seq}` | Reports up to `seq` are stored. 0 answers `runner.begin` |
| `runner.ask` | Send `runner.hello` again |
| `runner.fetch {fetch, run, key, offset}` | Someone is looking at a result now, or at the step reported under `key`. The key `printed` is what all commands of the run printed |
| `runner.file {read, data?, next?, error?}` | The answer to `runner.read`, as base64. An `error` means that the run doesn't get it, such as when he removed it |

What a runner must do:

1. **Save before sending.** Save a command's id before accepting it and a report before sending it. Give a command seen before the same answer again, and do nothing, also when its run has ended since.
2. **After `runner.ready`, in this order:** drop reports up to `acked`, accept each of `commands`, send each unanswered `runner.begin`, then the reports that are left. A Mac offering `receipts: true` also answers receipt checks before reporting. When its route is blocked, the Brain can ask about a held run’s outstanding message by run and command ID alone, without delivering the message again or stopping that run. Replace the pending command with that receipt check before asking. Even after reconnection or a route change, repeat only the check. Answer from the journal: normal acceptance if already taken (not proof of execution), otherwise an error with `missed: true` so nothing retries it. For a new folder, leave messages unanswered until its first launch. If an earlier turn completed but another message is paused on the Mac, its done report can carry `held: true`. This is a transient veto, never permission to run. On a managed Mac’s failure or held completion, do not promote ordinary in-flight words or queued “When done” messages to new work. Keep the words visible, mark undelivered messages and stop unstarted successors with a reason. Group messages keep their original-run receipt checks. For an existing task, a refusal before launch leaves the unstarted prompt and accepted words waiting on that Mac. A message (even an identical one), Run now, a schedule, an approval or a new command ID cannot resume held work. Show the local queue and allow withdrawal by turn. Only the person can request `thread.retry` on the idle thread with `review`, the lowercase SHA-256 of the UTF-8 JSON array of ordered, opaque waiting turn IDs. Do not send the words. This is a comparison, not authority. Admit through normal route and approval checks and only a Mac advertising `queue_review: true` on this connection. A Mac marks subsequent greetings on the same established link with `queue_continues: true`. Only those managed greetings preserve a pending review through approval and capacity waits; opening, replacing or losing the link expires it. A schedule never takes a retry’s place or grants it approval. If the first prompt is held before launch, report the actual task workspace, then failure with `held: true`, not a start. Require the same thread, Mac, project folder and workspace for Retry. Supply the comparison once on delivery to the original managed Mac, never in the stored order or helper journal. A lost delivery, changed queue or expired review requires another choice. Check again after model selection and start with just the reviewed work, preserving pin ancestry and all final dispatch checks. On a hold report why the new run did not start, keep separately accepted messages, and do not append another copy of a scheduled prompt. Send no report before `runner.ready`.
3. **List honestly.** An active run the brain knows and `runs` leaves out ends as failed. An active run the brain doesn't want gets a `stop`.
4. **Keep what was written.** When a run ends while its agent writes, for whatever reason, report what there is of that message as `text` before the state. Save it as it grows, so a device that lost its power still has it.
5. **Stop completely.** Report `stopped` only when the run's processes are gone. For a run it never heard of, report `stopped` and refuse that run from then on.
6. **Refuse late messages.** Accept a `message` for a run that ended with an `error`. After a normal completion the brain then starts a new run with it, unless the message has an `instruction`: that was for this run only. For a failed or held Mac run, answer from the journal as for a receipt check instead.
7. **Never reuse a request `key`.** If the step went away or the runner restarted, report `request.closed` and ask again under a new key. A yes covers exactly what `details` showed, once.

8. **Merge only what he agreed to.** `merge` is a run that asks first. His yes is for the commit in `details`: when the pull request has another one by then, or is worse than he was told, report `failed` with the reason, and don't ask again. Send a merge once: if its answer gets lost, only look whether it is merged, and say so when that can't be known. `merge` comes again only while the Brain has no report of that run; a runner that lost one it had reported on doesn't get it back, and the run fails.
9. **Clear up on `close`.** The thread was deleted, so remove its copy. Answer with an `error` and keep it if something in it exists nowhere else, such as a commit nobody pushed. A runner that keeps what commands printed deletes that either way, also from its engine's conversation. His Mac keeps none of its own: the output is in the engine's conversation there, which stays and goes with the copy.
10. **Keep files apart and let them go.** Accept a command with `files` first and get them after, before the agent hears the words. Keep them outside every clone, where no other thread's agent can read them on a runner with users of its own. `forget {files}` deletes them wherever they are, and `close` deletes those of its thread once the copy goes. The `run` in a `forget` is no run.

What the brain does:

- Puts each folder in `runner.hello` into a project the first time that device lists it: the project with the same `repo`, else a new one with the folder's name. One he takes out of a project isn't put back. A folder is in one project at a time, and a project has 50 at most. A `start` names a folder of the project that the device lists now, and never one known to have another repository than the one he sent the work for.
- Starts one run at a time in a thread and at most `parallel` on a device, oldest first. A run in `needs_you` gives up its place, so more than `parallel` can be going once he answers: the device decides which goes on first. A waiting run's `reason` says what for. Runs the device began count, but the device decides when those go: it may hold a helper back and say why in `reason`.
- A paused agent's queued runs wait until he resumes it.
- Checks each run when it hands it over, as the bot is then: it isn't paused or deleted, his yes was for what it is told and may use now, and bot schedules are on if a schedule started the run (`scheduled`). If his yes was for something else, the run stays `queued` and he is asked again under `<run>:start`. With schedules off it ends as `stopped` and says why. A `start` that was sent but not accepted, and that `runner.hello` doesn't list, is checked the same way before it is sent again. If it may not start any more, or isn't what would be sent now, that run gets a `stop`. Once the device reports `stopped`, the same work is queued as a new run, in the same place and with what he added. If the device reports that it finished instead, nothing is queued.
- What he says in a thread goes to the run at work there, never to one still waiting.
- While a device is away, its runs keep their last state and get `lost: true`.
- Stopping a run that is already `stopping` sends the stop again.
- He can start and continue coding on the device with no connection. That run arrives later as `runner.begin` with `by: "me"`, in a new thread or one that runs on that device. Work the brain has queued in the same thread waits until it ends. What he types to a run that is going comes as a `message` report with `from: "me"`.
- Any other run the device begins must be in that device's own work, at most 3 levels deep, never gets more `access` than its parent, and can't join a thread where another device is at work. Otherwise it gets a `stop`.
- `include_uncommitted` on a `start` copies his uncommitted changes into the new workspace. The runner refuses when `base` isn't what he has checked out.
- A run keeps the `repo` that was first in its project when he sent it, and `project.repos` on its `start` has that one first, whatever changed while it waited. If it has left the project since, the run fails and says so, unless the device has a folder of the project for it or the thread's workspace. `repo` on the `start` names it, or the workspace's when it has one, and is `null` when he sent the work for none. A device with folders refuses new work whose `folder` is missing, isn't in its list or has another repository, and any without `repo`, from a Brain that doesn't say.
- `project.repos` on a `start` carries each repository's `setup` and `checks`: commands to run in a new copy before the work, and to know that it is right.
- `context` on a `start` is the issue the work is for, with its description. Give it to the engine ahead of `text`, in the first run of a conversation and whenever it changed. What came from another app is marked as data in it.
- After a run ends, `result`, `workspace` and `usage` reports still count, so a pull request's checks stay current. Anything else is ignored.
- A `usage` report replaces the run's last one, so it always has totals and never what was added since. `session` names what the total is of: the engine's conversation when it counts that over more than one run of a thread, or the run when it counts each alone. Of runs with the same one, only the highest total counts. A runner's total without `session` could have earlier runs in it, so it isn't counted, and the run shows as one that didn't report.

### Adding a computer that only runs work

A PC or a cloud machine that isn't one of his signed-in devices gets a sign-in of its own (`brain/src/runner-gate.ts`). It opens `/v1/runner` and nothing else. Only `runner.*` messages pass, in both directions, so it can't read his chat, mail or any other part of his home. Off until `RUNNERS` is `on` as well as `CORE`.

1. **Code.** A device that proved its key, and was told `runners` in `features`, sends `runners.invite {id}` and gets `{type: "runners.invite", id, code, expires, command}`. `command` is what he types in PowerShell on a Windows PC: it runs `/pc` on the Brain, which says which Brain the code is for and runs `runner/pc/get.ps1` from GitHub's main branch. An error comes without one. The code is `XXXX-XXXX-XXXX`, works once and lasts ten minutes, and a new one replaces it. He may make ten an hour. Errors: `rate_limited`, `too_many` (20 computers).
2. **Join.** The computer makes a secret of 32 random bytes and sends `POST /v1/runner/join {code, name, kind: "pc" | "cloud", key, git?}`, where `key` is the SHA-256 of the secret in base64url, as lowercase hex. `git` is the same for a second secret, which only the gateway beside the runner holds. It gets `201 {runner}`. Asking again with the same code and key gets the same answer. Errors: `404 unknown_code`, `410 used_up`, `429 rate_limited`, `400 invalid`.
3. **Connect.** A WebSocket to `/v1/runner` with `Authorization: Bearer <runner>.<secret>`, then `runner.hello`. The text `ping` is answered `pong`. It closes with 4000 when a newer connection took its place, 4001 when he removed the computer, and 1013 when a message wasn't taken: connect again and send what wasn't acknowledged. A sign-in that was removed gets 401. The same request without a WebSocket gets 426 while the sign-in is good, so a computer can tell the two apart.
4. **Remove.** `runners.remove {id, runner}` gets `{type: "ok", id}`. It cuts the computer off at once and fails its runs.

All his devices see a notice in Activity when a computer is added. It is in the core's `runner` objects from then on, offline until it connects.

**Git.** The runner never holds a GitHub token, and neither does a run. The gateway beside it asks `POST /v1/runner/git {run, refused?}` with `Authorization: Bearer <runner>.<git secret>`, again before every push. It gets `{repo, branch, access, token, expiresAt}` from the GitHub App's token service ([github-app.md](github-app.md)). The run must be going on that runner, and its repository must be one of its project's. The branch is in the run's first `workspace` report and stays that one. It is never a branch that work starts from. The token is for Git only, and a run that may only read gets one that only reads. `refused: true` says that GitHub refused the last token. Otherwise the answer is `{detail}`, a sentence safe to show: 404 when Remy isn't running that, 403 when it isn't allowed, and 503 when it's worth asking again. Removing the computer revokes its tokens.

## Agents on the Brain

Runs with `runner: "brain"` are Remy and the bots (`brain/src/core/agents.ts`). They use Chat's model client, memory, connected apps, calendar and tasks (`brain/src/core/body.ts`).

- **What a bot may use** is its `tools`, then its `connections`: which apps, which account of each and whether it may change things (`grants.ts`). It is checked at every call, and again after a yes, so taking an account away works at once.
- **Approvals.** A change that Chat would ask about becomes a `request` with the exact action in `details`. A yes runs that action once, as shown. The agent isn't held up: it goes on, and the answer reaches it as news. If he writes in the thread instead, the open approval is canceled.
- **Durable.** Each step is stored before the next. After a restart a run goes on from its last step. A change that was cut off is never repeated: the agent is told it may have happened.
- **At once:** 16 runs. One that waits for him or its helpers gives up its place. What he waits on himself starts even when they are all taken: his Run now, and what he asks in a thread he has open in a window (`core.watch`).
- **Schedules** run only while the Brain's bot schedules are on (`BOT_SCHEDULES`), and then with no app open. While they are off a bot runs when he asks. One that is more than an hour late waits for its next time. `ask_first` puts "Run it now?" in Needs you. A schedule's runs share one thread. If he gives that thread to another agent, the schedule gets a new one.
- **Run now** (`agent.run`) starts one run of a bot in the thread its schedule uses, whether or not schedules are on. While one is queued, going or waiting for him, pressing again starts nothing. His press is the yes an `ask_first` bot needs, so it just runs; an `ask_always` one still asks. `made` is the thread. Only he can use it.
- **Deleting a bot** (`agent.delete`) stops its runs and every run under them, and cancels what it asked him, so no yes can act after it. The agent stays with `deleted: true`, for its name on its threads, and loses its schedule. It can't run, be changed or be picked, its threads take no more messages, its issues are unassigned and its name is free again. Remy can't be deleted.
- **`ask_always`** asks before every run, whoever starts it: a schedule, he himself or another agent. The run stays `queued` with a request whose `id` starts with `<run>:start` until he says yes, and a no ends it. His yes is for exactly what the request shows: if the work, or what the bot does or may use, changes first, that request is canceled and a new one takes its place. When such a change comes while a run is going, the run stops. What a bot hands to itself is part of the run he said yes to. A device can't begin a run for such a bot.
- **What a run reads of its thread** leaves out work that hasn't started: what waits behind it, what he turned down or stopped before it began, and what still needed his yes when its computer was removed. The store keeps, for each message, the run it is work for (`core_events.taker`), so equal words are told apart. Neither the conversation it opens with nor `look` shows a run those words, a title or preview made from them, their request or their run, and neither does it show them to a helper or to the same agent in another thread. The thread itself still shows him everything.
- **`read_only`** on an agent keeps it from changing anything, whatever its tools and connections. Work it starts is read only too.
- **`glance`** cuts what an agent sees of his to-dos and calendars to titles and times: open to-dos, and events from now until the end of tomorrow, 25 of each at most.
- **Bots from before the core** (`bots.*`) are copied in when a client first sends `open` (`brain/src/core/old-bots.ts`), with their instructions, daily time and pause. A copy can do no more than the old bot: it is `read_only`, only glances at Remy's own tasks and calendar, and has `ask_always` if the old one asked. `old_bot` is the bot a copy came from: its earlier runs stay in `bots.get`. A daily bot that had no time asks at 8:00. From then on the core runs their schedules. With `CORE` off the old ones run them again, as they were, and what was due on a day is done once, by either. When he gives a copy a new time, it runs at that time too, also on a day it already ran. New old bots, and what he changes in the old ones, come over when he makes the change or, if `CORE` was off, before anything runs once it is on again. Where he changed the same thing in both, the copy keeps his change, except that access he took from the old bot is taken from the copy too. A copy he deleted stays deleted.

## Phone calls

A call Remy makes for him (docs/phone.md) is a thread named `thr_call_` and the call's id, with one run on the Brain (`brain/src/phone/record.ts`). When a run asked for the call, that is its parent, which waits for it as for a helper and gets the result. A call that needs his yes, and anything the other side asks him, are requests. What the other side said arrives as `other` messages when the call ends, with a `call` result. Until then no agent can read what they ask him, because they may still say no, and then nothing they said is kept. The phone line stays in charge of the call: an answer or a stop anywhere in the app is passed to it, and the run ends when the call has. What he writes in the thread during a call is taken up by Remy after it.

## Shortlists

For help choosing something to buy on Amazon or a meal to order on DoorDash, an agent that may use the web has the `shortlist` tool (`brain/src/shortlist.ts`), on while `WEB_SEARCH_SOURCES` is. It makes one lookup and keeps a result of kind `shortlist` with the options in `shortlist`.

- An option, price or fact stays only when the search read the page it names. A fact with no `text`, or an option with no `price`, is one no page answered, and clients show that.
- `must` is only what he said it has to be or have. An option stays only when each of those has a fact on a read page that the lookup marked as showing it, so a blank or a no leaves it off. Preferences go in `want`, and their facts can be blank or say no.
- An option that isn't by itself what `want` asks for, in kind and amount, is left off, such as a single piece for a dinner. No price decides this, and a small thing he asked for stays.
- A `must` a card can't check (an amount, stock, delivery, hours, fees, or one past the fourth) is named back to Remy as not checked. A `want` over 160 characters looks nothing up and has Remy shorten it.
- The lookup's model makes both of the judgements above. The code acts on them and can't check them against what a page says.
- The Amazon store is his to name, for this request: in the message that started the run, in what he added or answered since, or in the run it helps. The last one he named counts, and one he ruled out doesn't. A message that answers Remy's question goes on with that request until it has its card. A request that names none falls back to the agent's instructions, then to what he had Remy remember when that is a single store. Otherwise the tool looks nothing up and has Remy ask.
- `price` counts only in that store's currency. Of Amazon's pages only that store's product pages count, all of an option's have to be about the same product, and every link to one is its plain address. `link` is that product, or a search for it when its page wasn't read.
- A meal counts only from a page whose address is its restaurant's own, so it has the menu's price. DoorDash, reviews and other delivery services are left out of the search. Clients offer the order as text to copy, and DoorDash's home page.
- Remy sees neither service's stock, delivery, hours or fees, and orders nothing, so no text on a card may state one, nor an amount outside `price`.
- A request with a street address, phone number or email in it is refused before the search.
- A call that a restart runs again finds the card it made. The lookup uses the run's model and counts in its `usage`. A later run in the thread starts with the last shortlist in it.

Home can display optional `shortlist_photos` on the result, separate from `shortlist` and the tool reply. There is no live producer today. Search supplies pages, not pictures. Only a trusted supplier with permission to display the image can attach it after verifying the exact variant or restaurant dish, not a page logo or representative image.

At most three photos: each has the option's exact `name`, HTTPS `page` URL and `from` (for meals), a `credit` (up to 160 characters) and `webp` (base64, at most 96 KiB decoded). No remote image URLs. Home requires one match and the same source for the price, cited facts and any direct product link. Without a match or if decoding fails, the item stays compact and linked.

## Work that starts other work

The tools are in `brain/src/tools/work.ts`. An agent gets them by its `tools`, checked at each call. Chat gets them, as Remy, when its window lists `core.v1` and may approve.

| Tool | Needs | Does |
|---|---|---|
| `look` | any of the below | Lists or reads threads, issues, bots, projects, devices and requests |
| `start_work` | `agents` or `code` | Starts up to 20 pieces at once, each in its own thread, with a bot, for an issue, or as coding on his computer (`code`) |
| `tell_work`, `stop_work` | `agents` or `code` | Steers or stops a thread and everything it started. What one agent tells another answers nothing that agent asked him, so its request stays open. Only a request to publish from a computer is taken back, as its work is about to change |
| `issues` | `issues` | The `issue.*` commands, except `issue.remind` and `issue.comment.update` |
| `remind` | being Remy | Reminds him of a to-do at a time, or no more |
| `manage` | `app` | The `agent.*`, `project.*`, `thread.update` and `thread.delete` commands |

- **Results come back by themselves.** When a helper ends, its last message and results reach the agent that started it, also after a restart. The agent isn't finished while a helper works. Chat doesn't wait: it says what it started.
- **Limits.** Three levels deep, 24 going and 200 started for one piece of work.
- **Reach.** An agent without `app` sees and steers only its own threads and the work it is part of, with what waits for him there. It reads issues only with `issues`, and other bots without their instructions. Writing to finished work starts it again, so the same rules hold as for `start_work`. No bot can start Remy. `agents` lets a bot start another bot, which works with its own tools and connections. Read-only work starts only read-only work.
- **What needs his yes.** Creating a bot, changing one beyond pausing it or its picture, commands a project will run on his computer, and every delete. In Chat that yes is a tap, never words. No tool answers a request.
- **Stop everything**, said in Chat, stops the work in every thread too.
- **Issues.** One run at a time works on an issue, and only once nothing blocks it. `todo` becomes `in_progress` when work starts. An open pull request makes it `in_review`; it is `done` when none is open or a draft and one was merged. When an issue closes, those it blocked become `ready`.
- **A `mail` link** hands that conversation to whoever works on the issue, whatever their connections. So an agent that can't use every connection can't link an email that isn't linked where it already is, or start on an issue that has one.

## Not yet

Words arrive as whole messages; `core.live` carries only the current step.
