import type {
  CodeChanges, CodeClient, CodeCommand, CodeFolder, CodeKept, CodePullRequest, CodeSnapshot, CodeStep, CodeTerminalEvent, CodeThread,
} from "@/bridge/code"

export const harnessScenarios = [
  "harness: new task", "harness: streaming six", "harness: many tasks", "harness: starting", "harness: waiting", "harness: question", "harness: approval",
  "harness: to commit", "harness: to open", "harness: github signed out", "harness: sign-out unconfirmed", "harness: checks failing", "harness: fixing", "harness: ready to merge", "harness: merged",
  "harness: tests failed", "harness: failed", "harness: missing folder", "harness: unmerged work", "harness: loading", "harness: history", "harness: huge diff", "harness: long",
  "harness: refused folder", "harness: parent folder", "harness: empty", "harness: offline", "harness: disconnected mid-action", "harness: signed out", "harness: read-only", "harness: earlier version",
] as const
export type HarnessScenario = typeof harnessScenarios[number]

const commit = (seed: string) => seed.repeat(40).slice(0, 40)
const project: CodeFolder["project"] = {
  projectId: "store", root: "/Projects/Store", name: "Store", branch: "main", head: commit("5a70bf36"), defaultBranch: "main",
  remote: { host: "github.com", owner: "example", name: "store", url: "https://github.com/example/store" },
  linkedWorktree: false, dirty: { staged: 0, unstaged: 3, untracked: 1 }, submodules: 0, lfs: "none", hooks: ["pre-commit"], warnings: [],
}
export const store: CodeFolder = {
  id: "store", name: "Store", path: "/Projects/Store", branch: "main", mode: "edit", project,
  setup: { install: "pnpm install", test: "pnpm test", suggestedInstall: "pnpm install", suggestedTest: "pnpm test" },
}
const atlas: CodeFolder = {
  id: "atlas", name: "Atlas", path: "/Projects/Atlas", branch: "main", mode: "ask",
  project: { ...project!, projectId: "atlas", name: "Atlas", root: "/Projects/Atlas", hooks: [], dirty: { staged: 0, unstaged: 0, untracked: 0 } },
  setup: { suggestedInstall: "npm ci", suggestedTest: "npm test" },
}

const cartDiff = `diff --git a/src/cart.ts b/src/cart.ts
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -12,4 +12,5 @@ import { add } from "./add"
 export function total(items: Item[]) {
-  const sum = items.map(price)
-  return sum.reduce(add)
+  if (!items.length) return 0
+  const prices = items.map(price)
+  return prices.reduce(add)
 }
`
const testDiff = `diff --git a/tests/cart.test.ts b/tests/cart.test.ts
new file mode 100644
--- /dev/null
+++ b/tests/cart.test.ts
@@ -0,0 +1,5 @@
+import { total } from "../src/cart"
+
+test("empty cart", () => {
+  expect(total([])).toBe(0)
+})
`
/** One part of a file with this many changed lines. */
export function hugeDiff(lines: number, from = 0) {
  const body = Array.from({ length: lines }, (_, i) => `${"+- "[(from + i) % 3]}  { id: ${from + i}, name: "Item ${from + i}", price: ${(from + i) % 97}.99 },`).join("\n")
  return from ? `${body}\n` : `diff --git a/data/catalog.ts b/data/catalog.ts\n--- a/data/catalog.ts\n+++ b/data/catalog.ts\n@@ -1,${lines} +1,${lines} @@\n${body}\n`
}

export const changes: CodeChanges = {
  branch: "remy/empty-cart-total-hqzt", base: commit("5a70bf36"), head: commit("91c2ade4"), ahead: 0, pushed: false, uncommitted: 3, more: false,
  files: [
    { path: "src/cart.ts", status: "modified", additions: 3, deletions: 2, binary: false },
    { path: "tests/cart.test.ts", status: "added", additions: 5, deletions: 0, binary: false },
    { path: "docs/empty-cart.png", status: "added", binary: true },
  ],
}
export const pullRequest: CodePullRequest = {
  number: 128, url: "https://github.com/example/store/pull/128", title: "Show $0.00 for an empty cart", state: "open",
  head: changes.branch, headCommit: commit("91c2ade4"), base: "main", mergeable: "yes", review: "approved", unresolved: 0,
  checks: { state: "passing", items: [{ name: "build", state: "passing", url: "https://github.com/example/store/actions/1" }, { name: "test", state: "passing" }] },
}
const steps: CodeStep[] = [
  { kind: "user", text: "Fix the empty cart total. Add a test." },
  { kind: "tool", text: "Read src/cart.ts\nexport function total(items: Item[]) {\n  const sum = items.map(price)\n  return sum.reduce(add)\n}" },
  { kind: "tool", text: "rg -n total src\nsrc/cart.ts:12:export function total(items: Item[]) {" },
  { kind: "tool", text: "Edited src/cart.ts" },
  { kind: "tool", text: "Edited tests/cart.test.ts" },
  { kind: "assistant", text: "`total` failed on an empty list because `reduce` had no starting value. It now returns zero, and there is a test for it.\n\n```ts\nif (!items.length) return 0\n```" },
]
const minutes = (ago: number) => new Date(Date.now() - ago * 60_000).toISOString()
export const task: CodeThread = {
  id: "cart", turnId: "turn-1", folderId: "store", branch: changes.branch, title: "Fix the empty cart total", status: "completed", loaded: true,
  model: "gpt-5.5-codex", effort: "high", mode: "edit", base: "main", path: "/Remy/worktrees/cart", createdAt: minutes(30), updatedAt: minutes(2),
  steps, changes, size: { files: 3, additions: 8, deletions: 2 },
}
const committed: CodeChanges = { ...changes, ahead: 1, uncommitted: 0 }
const pushed: CodeChanges = { ...committed, pushed: true }
const words = "The checkout page reads the total before the cart has loaded, so I am moving the read behind the same guard and checking each caller. ".split(" ")

type MatchesScenario = (...names: string[]) => boolean

function harnessThreads(is: MatchesScenario) {
  let selected: CodeThread = task
  if (is("starting")) selected = { ...task, status: "starting", changes: undefined, size: undefined, path: undefined, steps: steps.slice(0, 1), setup: [
    { stage: "worktree", status: "done" }, { stage: "uncommitted", status: "done" }, { stage: "install", status: "running" }] }
  if (is("waiting")) selected = { ...task, status: "starting", waitingFor: { position: 2, why: "memory" }, changes: undefined, size: undefined, steps: steps.slice(0, 1) }
  if (is("question")) selected = { ...task, status: "waiting", changes: undefined, approval: { id: "q1", kind: "question", detail: "What should an empty cart show?" }, questions: [
    { id: "show", header: "Empty cart", question: "What should an empty cart show?", multiple: false, freeText: true,
      options: [{ label: "$0.00", description: "The same place as any other total" }, { label: "A dash", description: "Reads as nothing to pay" }] },
    { id: "where", header: "Where", question: "Where should it change?", multiple: true, freeText: false,
      options: [{ label: "Cart", description: "" }, { label: "Checkout", description: "" }, { label: "Receipt email", description: "" }] }] }
  if (is("approval")) selected = { ...task, status: "waiting", changes: undefined, queue: [{ turnId: "later-1", text: "Then update the receipt email the same way" }],
    approval: { id: "a1", kind: "command", detail: "npm view currency.js version\n\nRuns outside the sandbox, with your files and network access." } }
  if (is("to open", "github signed out", "sign-out unconfirmed")) selected = { ...task, changes: committed }
  if (is("checks failing")) selected = { ...task, changes: pushed, watching: { autoFix: false }, comments: [
    { id: "c1", author: "sam", body: "Can this use `formatMoney` instead?", path: "src/cart.ts", line: 14, url: "https://github.com/example/store/pull/128#c1", resolved: false, at: minutes(12) },
    { id: "c2", author: "alex", body: "Nice test.", url: "https://github.com/example/store/pull/128#c2", resolved: true, at: minutes(40) }],
    pullRequest: { ...pullRequest, unresolved: 1, review: "changesRequested", checks: { state: "failing", items: [{ name: "build", state: "passing" }, { name: "test", state: "failing", url: "https://github.com/example/store/actions/2" }, { name: "deploy preview", state: "pending" }] } } }
  if (is("fixing")) selected = { ...task, status: "running", changes: pushed, watching: { autoFix: true }, fixing: { turnId: "turn-1", reason: "The test check failed" },
    pullRequest: { ...pullRequest, checks: { state: "failing", items: [{ name: "test", state: "failing" }] } } }
  if (is("ready to merge", "disconnected mid-action")) selected = { ...task, changes: pushed, pullRequest, comments: [], watching: { autoFix: true }, tests: { runId: "r1", state: "passed", command: "pnpm test cart", ms: 4200, scopeUsed: "affected", why: "Only the tests that import the 2 files this task changed.", output: "8 passed" } }
  if (is("merged")) selected = { ...task, changes: pushed, comments: [], pullRequest: { ...pullRequest, state: "merged" } }
  if (is("tests failed")) selected = { ...task, tests: { runId: "r1", state: "failed", command: "pnpm test cart", ms: 6100, scopeUsed: "affected", why: "Two files changed, and one test file covers them",
    output: "✓ adds two items\n✗ empty cart\n  expected 0, received NaN\n\n1 failed · 7 passed" } }
  if (is("failed")) selected = { ...task, status: "failed", error: "Codex stopped unexpectedly. The work so far is kept.", setup: [{ stage: "worktree", status: "done" }, { stage: "install", status: "failed", detail: "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile" }] }
  if (is("missing folder")) selected = { ...task, workspaceMissing: true, changes: undefined }
  if (is("unmerged work")) selected = { ...task, changes: committed }
  if (is("loading")) selected = { ...task, loaded: false, steps: [], changes: undefined }
  if (is("history")) selected = { ...task, more: true }
  if (is("huge diff")) selected = { ...task, size: { files: 260, additions: 40_000, deletions: 20_000 }, changes: { ...changes, uncommitted: 260, files: [
    { path: "data/catalog.ts", status: "modified", additions: 40_000, deletions: 20_000, binary: false },
    ...Array.from({ length: 259 }, (_, i) => ({ path: `src/generated/part-${i}.ts`, status: "modified" as const, additions: i, deletions: i % 7, binary: false }))] } }
  if (is("long")) selected = { ...task, title: "FixCheckoutAndRetainEveryLineItemIncludingDiscounts".repeat(4), branch: "remy/".repeat(30), changes: { ...changes, branch: "remy/".repeat(30), files: [
    { path: `packages/${"deeply/nested/".repeat(8)}AVeryLongComponentNameThatKeepsGoingUntilItCannotFit.test.tsx`, status: "renamed", oldPath: "packages/short.tsx", additions: 1200, deletions: 980, binary: false }, ...changes.files] },
    steps: [...steps, { kind: "tool", text: `pnpm vitest ${"--very-long-flag ".repeat(30)}\n${"output".repeat(400)}` }, { kind: "assistant", text: "A long answer. ".repeat(260) }], queue: [{ turnId: "later-1", text: "And then ".repeat(40) }] }
  if (is("read-only")) selected = { ...task, mode: "ask", size: undefined, changes: { ...changes, files: [], uncommitted: 0 },
    steps: [...steps.slice(0, 3), { kind: "assistant", text: "`total` fails on an empty list because `reduce` has no starting value. Giving it `0` fixes that." }] }
  if (is("earlier version")) selected = { ...task, readOnly: true, changes: undefined, size: undefined, title: "Task from before" }

  const streams: CodeThread[] = ["Fix the empty cart total", "Tidy the receipt email", "Speed up search", "Add gift cards", "Upgrade the test runner", "Sort the order history"].map((title, i) => ({
    ...task, id: `stream-${i}`, turnId: `stream-turn-${i}`, title, status: "running", changes: undefined, size: undefined, steps: [{ kind: "user", text: title }],
  }))
  const many: CodeThread[] = Array.from({ length: 40 }, (_, i) => ({ ...task, id: `many-${i}`, title: `${["Fix", "Add", "Tidy", "Test"][i % 4]} order screen ${i + 1}`, folderId: i % 3 ? "store" : "atlas",
    status: (["completed", "running", "failed", "interrupted", "waiting", "completed"] as const)[i % 6], approval: i % 6 === 4 ? { id: `many-${i}`, kind: "command" as const, detail: "npm view react version" } : undefined }))
  const children: CodeThread[] = [["Read the checkout code", "completed"], ["Write the tests", "running"], ["Check the receipt email", "waiting"]].map(([title, status], i) => ({
    ...task, id: `child-${i}`, parentId: "cart", title, status: status as CodeThread["status"], changes: undefined, size: undefined,
    ...(status === "waiting" && { approval: { id: "child-q", kind: "command" as const, detail: "npm view mjml version" } }) }))
  return { selected, streams, many, children }
}

function harnessState(is: MatchesScenario) {
  const { selected, streams, many, children } = harnessThreads(is)
  const listeners = new Set<() => void>()
  let state: CodeSnapshot = {
    harness: true, revision: 1, modes: ["ask", "edit"], codex: is("signed out") ? "signedOut" : "ready", codexAccount: is("signed out") ? undefined : "ChatGPT Plus",
    claude: "unavailable", offline: is("offline"), github: is("sign-out unconfirmed") ? { state: "signedOut", detail: "GitHub didn’t confirm that Remy signed out. Remove Remy in GitHub’s settings.", unconfirmed: true, unconfirmedId: "sign-out-1" } :
      { state: is("github signed out") ? "signedOut" : "connected", login: "alex-example" },
    models: [
      { id: "gpt-5.5-codex", name: "GPT-5.5 Codex", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "gpt-5.5-mini", name: "GPT-5.5 Mini", efforts: ["low", "medium"], defaultEffort: "low" }],
    defaultModel: "gpt-5.5-codex",
    folders: is("empty") ? [] : is("refused folder") ? [atlas, { ...store, id: "bare", name: "Store.git", path: "/Projects/Store.git", project: undefined, setup: undefined, problem: { reason: "bareRepository", detail: "This is a bare repository." } }]
      : is("parent folder") ? [atlas, { id: "code", name: "Code", path: "/Projects/Code", branch: "", mode: "ask", problem: { reason: "notRepository", detail: "Not a repository.", repositories: ["/Projects/Code/store", "/Projects/Code/atlas", "/Projects/Code/tools/deploy"] } }]
      : [atlas, store],
    threads: is("empty", "refused folder", "parent folder") ? [] : is("streaming six") ? streams : is("many tasks") ? [...many, { ...task, status: "running" }, ...children] : is("new task", "signed out") ? [{ ...task, id: "receipt", title: "Receipt layout" }] : [selected],
  }
  const push = (update: Partial<CodeSnapshot>) => {
    state = { ...state, ...update, revision: state.revision + 1 }
    listeners.forEach(fn => fn())
  }
  const change = (threadId: string, patch: Partial<CodeThread> | ((thread: CodeThread) => Partial<CodeThread>)) =>
    push({ threads: state.threads.map(t => t.id === threadId ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t) })
  /** Writes one answer a word at a time, with a command now and then. */
  const stream = (threadId: string, turnId: string, length: number, every = 90) => {
    let n = 0
    const timer = setInterval(() => {
      const thread = state.threads.find(t => t.id === threadId)
      if (thread?.turnId !== turnId || thread.status !== "running" || !listeners.size) return clearInterval(timer)
      const last = thread.steps.at(-1)!
      if (n++ >= length) {
        clearInterval(timer)
        return change(threadId, { status: "completed", changes, size: task.size })
      }
      const next: CodeStep[] = n % 40 === 0 ? [...thread.steps, { kind: "tool", text: `rg -n total src/part-${n}\nsrc/cart.ts:${n}: total` }] :
        last.kind === "assistant" ? [...thread.steps.slice(0, -1), { ...last, text: `${last.text} ${words[n % words.length]}` }] : [...thread.steps, { kind: "assistant", text: words[n % words.length] }]
      change(threadId, { steps: next })
    }, every)
  }
  if (is("streaming six")) later(50, () => streams.forEach(t => stream(t.id, t.turnId!, 100_000, 60)))

  return { get state() { return state }, listeners, change, push, stream }
}

const later = (ms: number, act: () => void) => { setTimeout(act, ms) }
const wait = (ms: number) => new Promise(done => { setTimeout(done, ms) })
const terminal = (detail: CodeTerminalEvent) => { window.dispatchEvent(new CustomEvent("remy:code-terminal", { detail })) }

export function createHarnessFixture(scenario: HarnessScenario = "harness: new task") {
  if (!import.meta.env.DEV) throw new Error("Development fixture only")
  const is = (...names: string[]) => names.some(name => scenario === `harness: ${name}`)
  const fixture = harnessState(is)
  const { listeners, change, push, stream } = fixture
  let id = 1
  const kept: CodeKept = { drafts: {}, ...(is("new task", "signed out") && { target: { folderId: "store" } }) }
  const send = async (cmd: CodeCommand): Promise<void> => {
    await wait(120)
    if (cmd.type === "refresh") return push({ offline: false })
    if (cmd.type === "wake") return
    if (fixture.state.offline) throw new Error("Refresh Code first.")
    if (is("disconnected mid-action") && ["merge", "commit", "push", "test", "message"].includes(cmd.type)) {
      await wait(500)
      push({ offline: true })
      throw new Error("No reply. Refresh to check the result.")
    }
    switch (cmd.type) {
      case "chooseFolder": return push({ folders: [...fixture.state.folders, { ...atlas, id: `project-${++id}`, name: `Project ${id}`, path: `/Projects/Project ${id}` }] })
      case "openRepository": return push({ folders: [...fixture.state.folders.filter(f => f.id !== cmd.folderId), { ...store, id: cmd.path, name: cmd.path.split("/").at(-1)!, path: cmd.path }] })
      case "removeFolder": return push({ folders: fixture.state.folders.filter(f => f.id !== cmd.folderId), threads: fixture.state.threads.filter(t => t.folderId !== cmd.folderId) })
      case "branches": return push({ folders: fixture.state.folders.map(f => f.id === cmd.folderId ? { ...f, branches: [
        { name: "main", remote: false, current: true, default: true }, { name: "release/2.4", remote: false, current: false, default: false }, { name: "origin/redesign", remote: true, current: false, default: false }] } : f) })
      case "saveSetup": return push({ folders: fixture.state.folders.map(f => f.id === cmd.folderId ? { ...f, setup: { ...f.setup, install: cmd.install, test: cmd.test } } : f) })
      case "connect": return later(1500, () => push({ codex: "ready", codexAccount: "ChatGPT Plus" }))
      case "disconnect": return push({ codex: "signedOut", codexAccount: undefined })
      case "gitHubRemoved": return push({ github: { state: "signedOut" } })
      case "connectGitHub": return later(1500, () => push({ github: { state: "connected", login: "alex-example" } }))
      case "terminalWrite": return terminal({ terminalId: cmd.terminalId, data: cmd.data.replace(/\r/g, "\r\nstore % ") })
      case "terminalClose": return push({ threads: fixture.state.threads.map(t => ({ ...t, terminals: t.terminals?.filter(x => x.id !== cmd.terminalId) })) })
      case "terminalResize": case "mode": return
      case "send": {
        const next: CodeThread = { ...task, id: `task-${++id}`, turnId: `turn-${id}`, folderId: cmd.folderId, title: cmd.text.slice(0, 60), status: "starting", changes: undefined, size: undefined,
          mode: cmd.mode, model: cmd.model, effort: cmd.effort, steps: [{ kind: "user", text: cmd.text }], setup: [{ stage: "worktree", status: "running" }] }
        push({ threads: [...fixture.state.threads, next] })
        return later(1200, () => { change(next.id, { status: "running", setup: [{ stage: "worktree", status: "done" }] }); stream(next.id, next.turnId!, 120) })
      }
    }
    if (!("threadId" in cmd)) return
    const thread = fixture.state.threads.find(t => t.id === cmd.threadId)
    if (!thread) throw new Error("This task changed. Review it again.")
    const active = ["starting", "running", "waiting", "stopping"].includes(thread.status)
    const work = async (busy: string, patch: Partial<CodeThread>) => {
      change(cmd.threadId!, { busy })
      await wait(700)
      change(cmd.threadId!, { busy: undefined, ...patch })
    }
    switch (cmd.type) {
      case "message":
        if (active && cmd.delivery === "queue") return change(thread.id, t => ({ queue: [...t.queue ?? [], { turnId: `later-${++id}`, text: cmd.text }] }))
        change(thread.id, t => ({ steps: [...t.steps, { kind: "user", text: cmd.text }], ...(!active && { status: "running", turnId: `turn-${++id}` }) }))
        return active ? undefined : stream(thread.id, `turn-${id}`, 80)
      case "unqueue": return change(thread.id, t => ({ queue: t.queue?.filter(q => q.turnId !== cmd.turnId) }))
      case "answer": case "answerQuestion":
        change(thread.id, { status: "running", approval: undefined, questions: undefined })
        return stream(thread.id, thread.turnId!, 60)
      case "stop":
        change(thread.id, { status: "stopping", approval: undefined })
        return later(600, () => change(thread.id, { status: "interrupted", changes }))
      case "open": if (is("loading")) await wait(4000); return change(thread.id, { loaded: true, steps, more: true })
      case "older": return change(thread.id, t => ({ more: false, steps: [...Array.from({ length: 30 }, (_, i): CodeStep => ({ id: `old-${i}`, kind: i % 2 ? "assistant" : "user", text: `Earlier message ${i + 1}` })), ...t.steps] }))
      case "review": return change(thread.id, { baseline: "5a70bf36", diff: cartDiff })
      case "changes": return thread.changes ? undefined : change(thread.id, { changes })
      case "diff": {
        const path = cmd.path ?? ""
        if (path === "data/catalog.ts") return change(thread.id, t => ({ diffs: { ...t.diffs, [path]: { diff: (cmd.offset ? t.diffs?.[path]?.diff ?? "" : "") + hugeDiff(10_000, cmd.offset ?? 0), next: (cmd.offset ?? 0) >= 50_000 ? undefined : (cmd.offset ?? 0) + 10_000 } } }))
        return change(thread.id, t => ({ diffs: { ...t.diffs, [path]: { diff: path.startsWith("tests") ? testDiff : cartDiff } } }))
      }
      case "test":
        change(thread.id, { tests: { runId: `run-${++id}`, state: "running", command: "pnpm test", output: "✓ adds two items\n", scopeUsed: cmd.scope } })
        return later(1800, () => change(thread.id, t => t.tests?.state === "running" ? { tests: { ...t.tests, state: "passed", ms: 1800, output: "✓ adds two items\n✓ empty cart\n\n8 passed" } } : {}))
      case "stopTest": return change(thread.id, t => ({ tests: t.tests && { ...t.tests, state: "stopped" } }))
      case "commit": return work("commit", { changes: { ...thread.changes!, ahead: 1, uncommitted: 0, pushed: false } })
      case "push": return work("push", { changes: { ...thread.changes!, pushed: true } })
      case "openPullRequest": return work("openPullRequest", { comments: [], pullRequest: { ...pullRequest, title: cmd.title, state: cmd.draft ? "draft" : "open", review: "none", checks: { state: "pending", items: [{ name: "test", state: "pending" }] } } })
      case "watch": return change(thread.id, { watching: { autoFix: cmd.autoFix } })
      case "merge": return work("merge", { pullRequest: { ...thread.pullRequest!, state: "merged" } })
      case "removeWorkspace":
        if (!cmd.discard && thread.pullRequest?.state !== "merged" && (thread.changes?.ahead || thread.changes?.uncommitted))
          return change(thread.id, { kept: { reason: thread.changes.uncommitted ? "uncommitted" : "unmerged", detail: thread.changes.uncommitted ? "3 files were changed and never committed." : "1 commit isn’t on any other branch or on GitHub: “Fix the empty cart total”." } })
        return change(thread.id, { workspaceMissing: true, kept: undefined, changes: undefined })
      case "restoreWorkspace": return work("restoreWorkspace", { workspaceMissing: false, changes: committed })
      case "forget": return push({ threads: fixture.state.threads.filter(t => t.id !== thread.id) })
      case "terminalOpen": {
        const terminalId = cmd.terminalId ?? `shell-${++id}`
        if (!cmd.terminalId) change(thread.id, t => ({ terminals: [...t.terminals ?? [], { id: terminalId, running: true }] }))
        return terminal({ terminalId, data: "\u001bcstore % " })
      }
    }
  }
  return {
    kept, getSnapshot: () => fixture.state, send, push,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    consumeOpen: () => { if (fixture.state.open) push({ open: undefined }) },
  } satisfies CodeClient & { push: typeof push }
}
