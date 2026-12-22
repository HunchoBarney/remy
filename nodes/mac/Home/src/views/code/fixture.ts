import type { CodeClient, CodeCommand, CodeFolder, CodeSnapshot, CodeThread } from "@/bridge/code"

export const scenarios = ["approval", "question", "running", "completed", "handoff", "empty", "offline", "failed", "rejected", "missing", "signedOut", "limit", "long", "starting", "claude", "refused"] as const
type Scenario = typeof scenarios[number]

const patch = `diff --git a/src/cart.ts b/src/cart.ts
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -12,4 +12,5 @@
 export function total(items: Item[]) {
-  const sum = items.map(price)
-  return sum.reduce(add)
+  if (!items.length) return 0
+  const prices = items.map(price)
+  return prices.reduce(add)
 }
diff --git a/tests/cart.ts b/tests/cart.ts
--- a/tests/cart.ts
+++ b/tests/cart.ts
@@ -1,1 +1,5 @@
 import { total } from "../src/cart"
+
+test("empty cart", () => {
+  expect(total([])).toBe(0)
+})
`

const store: CodeFolder = { id: "store", name: "Store", path: "/Projects/Store", branch: "main", mode: "edit" }
const atlas: CodeFolder = { id: "atlas", name: "Atlas", path: "/Projects/Atlas", branch: "main", mode: "ask" }
const task: CodeThread = {
  id: "cart", turnId: "turn-1", folderId: store.id, branch: "fix/empty-cart", title: "Empty cart total", status: "waiting",
  steps: [
    { kind: "user", text: "Fix the empty cart total. Run the cart tests and leave me the diff." },
    { kind: "tool", text: "Read src/cart.ts\nexport function total(items: Item[]) {\n  const sum = items.map(price)\n  return sum.reduce(add)\n}" },
    { kind: "assistant", text: "An empty list throws inside reduce. I added a zero total for empty carts and a regression test." },
    { kind: "tool", text: "Edited src/cart.ts, tests/cart.ts" },
  ],
  approval: { id: "cart-1", kind: "command", detail: "Allow this command once. It will run outside the sandbox, with your files and network access.\n/Projects/Store\nnpm ci --ignore-scripts\nNetwork access to download test dependencies" },
  diff: patch, context: "Checkout review · Keep the footer visible when the cart is empty.",
}

export function createCodeFixture(scenario: Scenario = "approval") {
  if (!import.meta.env.DEV) throw new Error("Development fixture only")
  const listeners = new Set<() => void>()
  let id = 1
  let selected = task
  if (["completed", "handoff", "missing", "signedOut", "limit", "starting", "claude"].includes(scenario)) selected = { ...task, status: "completed", approval: undefined,
    steps: [...task.steps, { kind: "tool", text: "npm test -- cart\n8 passed · 0 failed" }, { kind: "assistant", text: "All eight cart tests passed." }] }
  if (scenario === "question") selected = { ...task, approval: { id: "cart-q", kind: "question", detail: "Should the empty cart show $0.00 or a dash?" } }
  if (scenario === "running") selected = { ...task, status: "running", approval: undefined }
  if (scenario === "failed" || scenario === "rejected" || scenario === "offline")
    selected = { ...task, status: "failed", approval: undefined, error: "Connection lost before the tests finished." }
  if (scenario === "long") selected = { ...task, title: "FixCheckoutAndRetainEveryLineItemIncludingDiscounts".repeat(6),
    branch: "fix/".repeat(50), approval: { ...task.approval!, detail: "npm test -- " + "long-name".repeat(140) } }
  let state: CodeSnapshot = {
    revision: 1, modes: ["ask", "edit"],
    codex: scenario === "limit" || scenario === "missing" || scenario === "signedOut" || scenario === "starting" ? scenario : "ready",
    codexAccount: ["limit", "missing", "signedOut", "starting"].includes(scenario) ? undefined
      : scenario === "long" ? "alex.morgan+remy-work-projects@example.com · ChatGPT Business" : "ChatGPT Plus",
    claude: scenario === "claude" ? "ready" : "unavailable", offline: scenario === "offline",
    open: scenario === "handoff" ? { nonce: 1, draft: "Review the shipping estimate on the checkout page." } : undefined,
    folders: scenario === "empty" || scenario === "refused" ? [] : [atlas, store],
    threads: scenario === "empty" || scenario === "refused" ? [] : [
      { id: "maps", folderId: atlas.id, title: "Map keyboard shortcuts", branch: "main", status: "interrupted",
        steps: [{ kind: "user", text: "Check the keyboard shortcuts." }, { kind: "notice", text: "Stopped before tests ran." }] },
      { id: "receipt", folderId: store.id, title: "Receipt layout", branch: "fix/receipt", status: "completed",
        steps: [{ kind: "user", text: "Check receipt wrapping." }, { kind: "assistant", text: "The address wraps at 320 px." }] },
      selected,
    ],
  }
  const push = (update: Partial<CodeSnapshot>) => {
    state = { ...state, ...update, revision: state.revision + 1 }
    listeners.forEach(fn => fn())
  }
  const update = (thread: CodeThread) => push({ threads: state.threads.map(t => t.id === thread.id ? thread : t) })
  const send = async (cmd: CodeCommand) => {
    if (cmd.type === "refresh") return push({ offline: false })
    if (cmd.type === "wake") {
      if (state.codex === "starting") setTimeout(() => push({ codex: "ready", codexAccount: "ChatGPT Plus" }), 5000)
      return
    }
    if (scenario === "rejected") throw new Error("No reply from the Mac")
    if (cmd.type === "chooseFolder") {
      if (scenario === "refused") throw new Error("“Remy” isn’t on a branch right now. Switch it to a branch in Terminal or your Git app, then choose it again.")
      const name = `Project-${++id}`
      return push({ folders: [...state.folders, { ...atlas, id: name, name, path: `/Projects/${name}` }] })
    }
    if (cmd.type === "connect") {
      setTimeout(() => push({ codex: "ready", codexAccount: "ChatGPT Plus" }), 1800)
      return
    }
    if (cmd.type === "disconnect") return push({ codex: "signedOut", codexAccount: undefined })
    if (cmd.type === "mode") return push({ folders: state.folders.map(f => f.id === cmd.folderId ? { ...f, mode: cmd.mode } : f) })
    if (cmd.type === "stopAll") return push({ threads: state.threads.map(t =>
      ["starting", "running", "waiting", "stopping"].includes(t.status) ? { ...t, status: "interrupted" as const, approval: undefined } : t) })
    const thread = "threadId" in cmd ? state.threads.find(t => t.id === cmd.threadId) : undefined
    if (cmd.type === "send") {
      const turnId = `turn-${++id}`
      const started: CodeThread = {
        ...(thread ?? { id: `task-${id}`, folderId: cmd.folderId, title: cmd.text, branch: "main" }),
        turnId, status: "running", error: undefined, context: cmd.context, baseline: undefined, diff: undefined,
        steps: [...(thread?.steps ?? []), { kind: "user", text: cmd.text }],
      }
      if (thread) update(started)
      else push({ threads: [...state.threads, started] })
      setTimeout(() => {
        if (!state.threads.includes(started)) return
        update({ ...started, status: "waiting", steps: [...started.steps, { kind: "tool", text: "Read package.json" }],
          approval: { id: `approval-${turnId}`, kind: "command", detail: "npm ci --ignore-scripts" } })
      }, 1200)
      return
    }
    if (!thread) throw new Error("Thread expired")
    if (cmd.type === "review") return update({ ...thread, baseline: "5a70bf36", diff: thread.diff ?? "" })
    if (cmd.type === "forget") return push({ threads: state.threads.filter(t => t !== thread) })
    if (cmd.type === "openTerminal") return
    if (cmd.type === "stop") {
      const stopping = { ...thread, status: "stopping" as const, approval: undefined }
      update(stopping)
      setTimeout(() => {
        if (state.threads.includes(stopping)) update({ ...stopping, status: "interrupted" })
      }, 600)
      return
    }
    if (cmd.type !== "answer" || cmd.approvalId !== thread.approval?.id) throw new Error("Request expired")
    update({ ...thread, status: cmd.allow ? "completed" : "interrupted", approval: undefined,
      steps: [...thread.steps, { kind: "notice", text: cmd.allow ? "Command finished · exit 0" : "Command denied" }] })
  }
  return {
    getSnapshot: () => state, send, push,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    consumeOpen: () => push({ open: undefined }),
  } satisfies CodeClient & { push: typeof push }
}
