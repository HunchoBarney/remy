# The core: shared threads, runs, issues and agents

One record of everything Remy, the bots and coding work do, kept in the home's Durable Object and shown by every client. The types are in [brain/src/core-contract.ts](../brain/src/core-contract.ts), which has no imports, so a client can use the file as it is. The connection itself is described in [node-protocol.md](node-protocol.md).

## Negotiation

A client adds `core.v1` to `capabilities` in its `hello`. The brain answers with `core.v1` in `features.types` when its `CORE` variable is `on`. A client uses these messages only after it sees that. Remy 0.2.0 doesn't ask, so it gets no `core.*` frame and everything it already uses works as before. The home makes the core's tables the first time a client uses it.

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
| `result` | A draft, diff, pull request, file, call or note a run made |
| `runner` | Where runs execute: the Brain, a Mac, a PC, later the cloud |

A thread or an issue also has a **log** of events, named by its id. Files, full diffs and terminal output stay on the runner.

## Messages

| Client sends | Brain answers |
|---|---|
| `core.get {id, query}` | `core {id, revision, changes?, events?, …}` |
| `core.change {id, key, command}` | `core {id, revision, changes, events, made?, unconfirmed?}` |
| `core.watch {id, logs}` | `core {id, revision, heads}` |

Any of them can answer `error {id, error, code, current?}`. `error` is a sentence to show. `code` is `invalid`, `not_found`, `conflict`, `limit` or `refused`, and a conflict carries the newer copy.

The brain also sends, with no `id`:

- `core.changed {revision, changes, events}` to every client after any change. Objects always arrive. Events arrive only for the logs a window watches. Changes within 50 ms of each other travel in one frame, with the newest copy of each object.
- `core.live {log, run, step?, text?}` for what a run is doing this moment. It is never stored: `step` is one short line for lists, and `text` adds words to the message being written until its `message` event replaces them.

## Keeping a copy

1. On connect, send `core.get {op: "open"}`. It returns the agents, projects, runners, open requests, active runs, the 60 latest threads and up to 200 open issues. `more: true` means `list` has older ones.
2. For each change, keep the copy with the higher `revision`. `{kind, gone, revision}` means it was deleted.
3. After a reconnect, first send `core.get {op: "sync", revision}`. `reset: true` means open again. The revision to send is the last one that came with `open`, `sync` or `core.changed`. Don't count the one in the answer to `core.change`: it may be ahead of changes from elsewhere that you haven't received.
4. To show a thread, send `core.watch` with its id, then `core.get {op: "read", kind: "thread", id}`, which returns its runs, open requests, results and last page of events in one answer.
5. A log's `seq` goes up by one. Drop an event you already have. If you see a gap, ask for `{op: "events", log, after}`.

## Changing things

- `key` names one press, at least 8 characters, such as a UUID. Send the same key again after a lost connection: you get `made` and `unconfirmed` as they were, with no `changes`, and nothing happens twice. `sync` brings the objects. Keys last 7 days.
- In an update's `set`, null clears a field and a field left out is kept. `expect` is the revision he was looking at; a newer copy refuses the change.
- `thread.create` with `text` starts the first run. `thread.send` goes to the run in progress, or starts one.
  With `queue: true` it always starts a new one that waits for what is going.
- A question request has one or more `questions`. `request.answer {request, answers}` answers all of them at once, by question id. An approval takes `yes`.
- `run.stop` takes a run, a thread or `all: true`, and reaches every run underneath. A run nothing has started ends at once. Others get `stopping: true` and are listed in `unconfirmed` until whoever runs them confirms.
- An issue is `ready` when it is in `todo` and everything in `blocked_by` is done or canceled. `list {kind: "issue", ready: true}` is what agents may take.

## Not yet

This is the record and its messages. Nothing executes a queued run yet: the Brain's agents, the runner protocol for the Mac and issue import come in the changes that follow. Until they land, leave `CORE` unset.
