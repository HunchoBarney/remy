// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { CodeFile, CodePullRequest, CodeSnapshot, CodeThread } from "@/bridge/code"
import { Changes } from "./changes-pane"
import { diffRows } from "./diff-view"
import { changes, held, mountCode, pullRequest, store, task, type Mounted } from "./harness-mount"
import { hugeDiff } from "./harness-fixture"
import { NextStepBar } from "./next-step"
import { nextStep, taskState } from "./parts"
import { PullRequest } from "./pull-request-pane"
import { TaskMenu } from "./task-menu"
import { Tests } from "./tests-pane"

let v: Mounted
afterEach(() => v?.unmount())
const show = vi.fn()
const parts = { Changes, PullRequest, Tests, TaskMenu, NextStepBar: (props: { client: Mounted["client"]; threadId: string }) => <NextStepBar {...props} show={show} /> }
const mount = (part: keyof typeof parts, thread: Partial<CodeThread> = {}, state: Partial<CodeSnapshot> = {}) => {
  const Part = parts[part]
  return v = mountCode(client => <Part client={client} threadId="cart" />, { threads: [{ ...task, ...thread }], ...state })
}
const committed = { ...changes, uncommitted: 0, ahead: 1 }
const pushed = { ...committed, pushed: true }
const pr = (patch: Partial<CodePullRequest> = {}): CodePullRequest => ({ ...pullRequest, ...patch })
const failing = { state: "failing" as const, items: [{ name: "test", state: "failing" }] }

it("has one next step at each point", () => {
  const step = (thread: Partial<CodeThread>, github: CodeSnapshot["github"] = { state: "connected" }, folder = store) =>
    nextStep({ ...task, ...thread }, folder, github)?.label
  expect(step({ status: "running" })).toBeUndefined()
  expect(step({})).toBe("Commit")
  expect(step({ changes: committed })).toBe("Open pull request")
  expect(step({ changes: committed }, { state: "signedOut" })).toBe("Connect GitHub")
  expect(step({ changes: committed }, { state: "unavailable" })).toBe("Push")
  expect(step({ changes: committed }, undefined, { ...store, project: { ...store.project!, remote: null } })).toBeUndefined()
  expect(step({ changes: committed, pullRequest: pr() })).toBe("Push")
  expect(step({ changes: pushed, pullRequest: pr({ checks: failing }) })).toBe("Fix failures automatically")
  expect(step({ changes: pushed, pullRequest: pr({ checks: failing }), watching: { autoFix: true } })).toBeUndefined()
  expect(step({ changes: pushed, pullRequest: pr({ unresolved: 2 }) })).toBe("Read review")
  expect(step({ changes: pushed, pullRequest: pr({ checks: { state: "pending", items: [] } }) })).toBeUndefined()
  expect(step({ changes: pushed, pullRequest: pr() })).toBe("Merge")
  expect(step({ changes: pushed, pullRequest: pr({ mergeable: "conflicts" }) })).toBeUndefined()
  expect(step({ changes: pushed, pullRequest: pr({ state: "merged" }) })).toBe("Clean up")
  expect(step({ workspaceMissing: true })).toBe("Restore")
})

it("says why a task waits", () => {
  expect(taskState({ ...task, status: "starting", waitingFor: { position: 2, why: "memory" } })).toMatchObject({ label: "Waiting", why: "This Mac is low on memory · 2nd in line" })
  expect(taskState({ ...task, status: "completed", mode: "ask" })).toEqual({ label: "Done", tone: "read", why: "Read-only" })
  expect(taskState({ ...task, status: "starting", waitingFor: { position: 11, why: "limit" } }).why).toBe("Other tasks are running · 11th in line")
})

it("shows only icons where the bar is narrow, still with their names, but keeps the words of a failure", () => {
  const chips = () => [...v.el.querySelectorAll<HTMLElement>("[data-pane]")].map(chip => {
    const seen = chip.cloneNode(true) as HTMLElement
    seen.querySelectorAll("[class*=':sr-only']").forEach(words => words.remove())
    return [chip.title, chip.textContent, seen.textContent]
  })
  mount("NextStepBar", { changes: pushed, tests: { runId: "r", state: "passed" }, pullRequest: pr() })
  expect(chips()).toEqual([
    ["Changes · 3 files", expect.stringContaining("3 files"), ""], ["Tests passed", "Tests passed", ""],
    ["Pull request #128 · Checks passed", "#128 · Checks passed", ""], ["Terminal", "Terminal", ""],
  ])
  v.unmount()
  mount("NextStepBar", { changes: pushed, tests: { runId: "r", state: "failed" }, pullRequest: pr({ checks: failing }) })
  expect(chips().slice(1, 3)).toEqual([
    ["Tests failed", "Tests failed", "Tests failed"], ["Pull request #128 · Checks failed", "#128 · Checks failed", "Checks failed"],
  ])
})

it("commits everything, or only the files he leaves ticked, and keeps his message if it fails", async () => {
  mount("Changes")
  expect(v.text()).toContain("pre-commit")
  await act(async () => { v.el.querySelector<HTMLElement>("[aria-label='Commit docs/empty-cart.png']")!.click() })
  await v.type("Commit message", "Zero for an empty cart")
  v.on("commit", () => { throw new Error("Not committed.") })
  await v.click("Commit 2 files")
  expect(v.field("Commit message").value).toBe("Zero for an empty cart")
  await act(async () => { v.el.querySelector<HTMLElement>("[aria-label='Commit docs/empty-cart.png']")!.click() })
  v.on("commit", () => v.change({ changes: committed }))
  await v.click("Commit 3 files")
  expect(v.asked()).toEqual([
    { type: "commit", threadId: "cart", message: "Zero for an empty cart", paths: ["src/cart.ts", "tests/cart.test.ts"] },
    { type: "commit", threadId: "cart", message: "Zero for an empty cart" },
  ])
  expect(v.field("Commit message")).toBeNull()
})

it("only compares a task from before the harness", async () => {
  mount("NextStepBar", { readOnly: true, changes: undefined })
  expect(v.send).not.toHaveBeenCalled()
  expect(v.find("Terminal")).toBeUndefined()
  v.unmount()
  mount("Changes", { readOnly: true, changes: undefined })
  v.on("review", () => { throw new Error("Can’t verify the project or working copy.") })
  await v.click("Compare working copy")
  expect(v.text()).toContain("Can’t verify")
  v.on("review", () => v.change({ baseline: "5a70bf36", diff: "" }))
  await v.click("Compare working copy")
  expect(v.text()).toContain("No changes")
  expect(v.asked()).toEqual([{ type: "review", threadId: "cart" }, { type: "review", threadId: "cart" }])
})

it("reads a file's diff when opened and a very large one in parts, drawing only what is near", async () => {
  const file: CodeFile = { path: "data/catalog.ts", status: "modified", additions: 1, deletions: 1, binary: false }
  mount("Changes", { changes: { ...changes, files: [file] } })
  v.on("diff", ({ offset = 0 }) => v.change({ diffs: { [file.path]: { diff: hugeDiff(9_000) + (offset ? hugeDiff(9_000, 9_000) : ""), next: offset ? undefined : 9_000 } } }))
  expect(v.send.mock.calls.some(([c]) => c.type === "diff")).toBe(false)
  const seen = vi.fn()
  vi.stubGlobal("IntersectionObserver", class { observe = seen; disconnect() {} })
  try {
    await act(async () => { v.el.querySelector<HTMLElement>("li button")!.click() })
    expect(v.el.querySelectorAll(".diff-row")).toHaveLength(200)
    expect(v.el.querySelectorAll("[data-diff-chunk]")).toHaveLength(46)
    await v.click("Show more")
    expect(v.send.mock.lastCall![0]).toEqual({ type: "diff", threadId: "cart", path: file.path, offset: 9_000 })
    expect(v.el.querySelectorAll("[data-diff-chunk]")).toHaveLength(91)
    expect(v.find("Show more")).toBeUndefined()
  } finally { vi.unstubAllGlobals() }
})

it("reads a diff again from its start when the file changed before the next part, and says so", async () => {
  mount("Changes", { diffs: { "src/cart.ts": { diff: "@@ -1 +1 @@\n+old part", next: 40 } } })
  const offsets: (number | undefined)[] = []
  v.on("diff", ({ offset }) => {
    offsets.push(offset)
    if (offset) throw new Error("This task changed. Review it again.")
    v.change({ diffs: { "src/cart.ts": { diff: "@@ -1 +1 @@\n+new part" } } })
  })
  await act(async () => { v.el.querySelector<HTMLElement>("li [aria-expanded]")!.click() })
  await v.click("Show more")
  expect(offsets).toEqual([40, undefined])
  expect(v.el.querySelector(".diff-add")?.textContent).toContain("new part")
  expect(v.text()).toContain("This file changed, so it’s shown from the top again")
  expect(v.el.querySelector("[role=alert]")).toBeNull()
})

it("keeps the part it has when the rest can't be read at all", async () => {
  mount("Changes", { diffs: { "src/cart.ts": { diff: "@@ -1 +1 @@\n+first part", next: 40 } } })
  v.on("diff", () => { throw new Error("No reply.") })
  await act(async () => { v.el.querySelector<HTMLElement>("li [aria-expanded]")!.click() })
  await v.click("Show more")
  expect(v.el.querySelector(".diff-add")?.textContent).toContain("first part")
  expect(v.el.querySelector("[role=alert]")?.textContent).toContain("No reply.")
  expect(v.text()).not.toContain("from the top again")
})

it("numbers changed lines from both sides", () => {
  const rows = diffRows("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3,2 +3,2 @@ f()\n same\n--- gone\n+++ here\n\\ No newline at end of file\n")
  expect(rows).toEqual([
    { kind: "hunk", text: "f()" }, { kind: "same", text: "same", before: 3, after: 3 }, { kind: "del", text: "-- gone", before: 4 },
    { kind: "add", text: "++ here", after: 4 }, { kind: "note", text: "No newline at end of file" },
  ])
})

it("shows a diff that couldn't be read, and tries again", async () => {
  mount("Changes")
  v.on("diff", () => { throw new Error("No reply.") })
  await act(async () => { v.el.querySelector<HTMLElement>("li [aria-expanded]")!.click() })
  expect(v.text()).toContain("No reply.")
  v.on("diff", () => v.change({ diffs: { "src/cart.ts": { diff: "@@ -1 +1 @@\n-old\n+new" } } }))
  await v.click("Try again")
  expect(v.el.querySelector(".diff-add")?.textContent).toContain("new")
})

it("reads changes again when a turn ends, not while it runs", async () => {
  mount("NextStepBar", { status: "running", turnId: "t1", changes: undefined })
  const reads = () => v.send.mock.calls.filter(([c]) => c.type === "changes").length
  expect(reads()).toBe(0)
  await act(async () => v.change({ status: "completed" }))
  expect(reads()).toBe(1)
  await act(async () => v.change({ steps: [] }))
  expect(reads()).toBe(1)
})

it("pushes before opening the pull request, with his title and words, and stops if the push fails", async () => {
  mount("PullRequest", { changes: committed })
  await act(async () => {})
  const [title, body] = [v.el.querySelector<HTMLInputElement>("form input")!, v.el.querySelector<HTMLTextAreaElement>("form textarea")!]
  expect(title.value).toBe(task.title)
  expect(body.value).toContain("It now returns zero")
  title.setAttribute("aria-label", "Title")
  await v.type("Title", "Empty cart shows $0.00")
  v.on("push", () => { throw new Error("GitHub refused the push.") })
  await v.click("Open pull request")
  expect(v.asked().map(c => c.type)).toEqual(["push"])
  v.on("push", () => v.change({ changes: pushed }))
  v.on("openPullRequest", () => v.change({ pullRequest: pr() }))
  await v.click("Open pull request")
  expect(v.asked().slice(1)).toEqual([
    { type: "push", threadId: "cart" },
    { type: "openPullRequest", threadId: "cart", title: "Empty cart shows $0.00", body: body.value },
    { type: "watch", threadId: "cart", autoFix: false },
  ])
})

it("says a pull request's title is too long before pushing, and keeps his words", async () => {
  mount("PullRequest", { changes: committed })
  await act(async () => {})
  const [title, body] = [v.el.querySelector<HTMLInputElement>("form input")!, v.el.querySelector<HTMLTextAreaElement>("form textarea")!]
  title.setAttribute("aria-label", "Title")
  body.setAttribute("aria-label", "Description")
  await v.type("Title", "a".repeat(1_030))
  await v.type("Description", "Mine")
  await v.click("Open pull request")
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("The title is about 6 characters too long. Shorten it and try again.")
  expect([title.value.length, body.value]).toEqual([1_030, "Mine"])
  await v.type("Title", "a".repeat(1_024))
  await v.click("Open pull request")
  expect(v.asked().map(c => c.type)).toEqual(["push", "openPullRequest"])
  expect(v.text()).not.toContain("too long")
})

it("says why a commit didn't go in the pane he made it from, once", async () => {
  mount("Changes")
  await v.type("Commit message", "a".repeat(16_385))
  await v.click("Commit 3 files")
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("The commit message is about 1 character too long.")
  expect(v.field("Commit message").value).toHaveLength(16_385)
})

it("shows checks and open comments, and turns on fixing", async () => {
  mount("PullRequest", { changes: pushed, watching: { autoFix: false }, pullRequest: pr({ checks: failing, unresolved: 1 }), comments: [
    { id: "1", author: "sam", body: "Use formatMoney", path: "src/cart.ts", line: 14, url: "javascript:alert(1)", resolved: false, at: "2026-12-21T00:00:00Z" },
    { id: "2", author: "alex", body: "Settled", url: "https://github.com/x", resolved: true, at: "2026-12-21T00:00:00Z" }] })
  expect(v.text()).toContain("Checks failed")
  expect(v.text()).toContain("cart.ts:14")
  expect(v.text()).not.toContain("Settled")
  expect([...v.el.querySelectorAll("a")].every(a => a.href.startsWith("https://"))).toBe(true)
  await act(async () => { v.el.querySelector<HTMLElement>("[role=switch]")!.click() })
  expect(v.asked()).toEqual([{ type: "watch", threadId: "cart", autoFix: true }])
  await v.click("Show 1 resolved comment")
  expect(v.text()).toContain("Settled")
})

it("reads the comments again when the pull request changes or another takes its place, and not otherwise", async () => {
  mount("PullRequest", { changes: pushed, watching: { autoFix: false }, comments: [], pullRequest: pr({ updatedAt: "2026-12-21T10:00:00Z" }) })
  const reads = () => v.send.mock.calls.filter(([command]) => command.type === "comments").length
  expect(reads()).toBe(1)
  await act(async () => v.change({ pullRequest: pr({ updatedAt: "2026-12-21T10:05:00Z" }) }))
  expect(reads()).toBe(2)
  await act(async () => v.change({ pullRequest: pr({ updatedAt: "2026-12-21T10:05:00Z", url: "https://github.com/example/store/pull/129" }) }))
  expect(reads()).toBe(3)
  await act(async () => v.change({ comments: [], pullRequest: pr({ updatedAt: "2026-12-21T10:05:00Z", url: "https://github.com/example/store/pull/129" }) }))
  expect(reads()).toBe(3)
})

it("reads the comments once more when a reply arrives while they are being read", async () => {
  mount("PullRequest", { changes: pushed, watching: { autoFix: false }, comments: [], pullRequest: pr({ updatedAt: "2026-12-21T10:00:00Z" }) })
  const reads = () => v.send.mock.calls.filter(([command]) => command.type === "comments").length
  const slow = held()
  v.on("comments", () => slow.promise)
  await act(async () => v.change({ pullRequest: pr({ updatedAt: "2026-12-21T10:05:00Z" }) }))
  await act(async () => v.change({ pullRequest: pr({ updatedAt: "2026-12-21T10:06:00Z" }) }))
  await act(async () => v.change({ pullRequest: pr({ updatedAt: "2026-12-21T10:07:00Z" }) }))
  expect(reads()).toBe(2)
  await act(async () => slow.resolve())
  expect(reads()).toBe(3)
})

it("merges after one confirm that names the pull request and its commit", async () => {
  mount("NextStepBar", { changes: pushed, pullRequest: pr() })
  await v.click("Merge")
  expect(v.asked()).toEqual([])
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("Merge #128 into main?")
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("91c2ade")
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find(b => b.textContent === "Merge")!.click() })
  expect(v.asked()).toEqual([{ type: "merge", threadId: "cart", number: 128, url: pullRequest.url, base: "main", expectedHead: pullRequest.headCommit }])
})

it("won't merge a commit that arrived while the confirm was open", async () => {
  mount("NextStepBar", { changes: pushed, pullRequest: pr() })
  await v.click("Merge")
  const yes = [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find(b => b.textContent === "Merge")!
  await act(async () => { v.change({ pullRequest: pr({ headCommit: "f".repeat(40) }) }); yes.click() })
  expect(v.asked()).toEqual([])
})

it.each([["base", { base: "release" }], ["number", { number: 129 }], ["address", { url: "https://github.com/example/shop/pull/128" }]])("won't merge when the pull request's %s changed while the confirm was open", async (_, patch) => {
  mount("NextStepBar", { changes: pushed, pullRequest: pr() })
  await v.click("Merge")
  const yes = [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find(b => b.textContent === "Merge")!
  await act(async () => { v.change({ pullRequest: pr(patch) }); yes.click() })
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("The pull request changed while this was open.")
})

it("shows where a pull request goes now when GitHub had moved it, and asks again for that", async () => {
  mount("PullRequest", { changes: pushed, comments: [], watching: { autoFix: false }, pullRequest: pr() })
  const reason = "This pull request now goes to release. Check it, then merge again."
  v.on("merge", ({ base }) => {
    if (base === "release") return
    v.change({ pullRequest: pr({ base: "release" }) })
    throw new Error(reason)
  })
  const confirm = () => act(async () => { [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find(b => b.textContent === "Merge")!.click() })
  await v.click("Merge")
  await confirm()
  expect(v.text()).toContain(reason)
  expect(v.text()).toContain("into release")
  expect(v.asked()).toHaveLength(1)
  await v.click("Merge")
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("Merge #128 into release?")
  await confirm()
  expect(v.asked().at(-1)).toEqual({ type: "merge", threadId: "cart", number: 128, url: pullRequest.url, base: "release", expectedHead: pullRequest.headCommit })
  expect(v.text()).not.toContain(reason)
})

it("says a merge wasn't confirmed when the Mac drops mid-way, and doesn't repeat it", async () => {
  mount("NextStepBar", { changes: pushed, pullRequest: pr() })
  const reply = held()
  v.on("merge", () => reply.promise)
  await v.click("Merge")
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find(b => b.textContent === "Merge")!.click() })
  expect(v.text()).toContain("Working…")
  await act(async () => { v.push({ offline: true }); reply.reject(new Error("No reply. Refresh to check the result.")) })
  expect(v.text()).toContain("No reply. Refresh to check the result.")
  expect(v.button("Merge").disabled).toBe(true)
  await act(async () => v.push({ offline: false }))
  expect(v.asked()).toHaveLength(1)
})

it("connects GitHub first, and says when it can't", async () => {
  mount("PullRequest", { changes: committed }, { github: { state: "signedOut" } })
  await v.click("Connect GitHub")
  expect(v.asked()).toEqual([{ type: "connectGitHub" }])
  expect(v.text()).toContain("Finish connecting in your browser.")
  await act(async () => v.push({ github: { state: "unavailable", detail: "Remy’s GitHub sign-in isn’t set up yet." } }))
  expect(v.text()).toContain("isn’t set up yet")
})

it("offers “I removed it on GitHub” only beside a sign-out GitHub never confirmed", async () => {
  const detail = "GitHub didn’t confirm that Remy signed out."
  mount("PullRequest", { changes: committed }, { github: { state: "signedOut", detail } })
  expect(v.find("I removed it on GitHub")).toBeUndefined()
  await act(async () => v.push({ github: { state: "signedOut", detail, unconfirmed: true, unconfirmedId: "first" } }))
  expect(v.text()).toContain(detail)
  v.on("gitHubRemoved", () => { throw new Error("Remy couldn’t reach GitHub. Try again.") })
  await v.click("I removed it on GitHub")
  expect(v.asked()).toEqual([{ type: "gitHubRemoved", unconfirmedId: "first" }])
  expect(v.text()).toContain("Remy couldn’t reach GitHub. Try again.")
  v.on("gitHubRemoved", () => v.push({ github: { state: "signedOut" } }))
  await v.click("I removed it on GitHub")
  expect(v.find("I removed it on GitHub")).toBeUndefined()
  expect(v.text()).not.toContain("Remy couldn’t reach GitHub")
})

it("names the sign-out warning he saw, when another has taken its place", async () => {
  const warn = (unconfirmedId: string) => ({ github: { state: "signedOut" as const, unconfirmed: true, unconfirmedId } })
  mount("PullRequest", { changes: committed }, warn("first"))
  const first = v.button("I removed it on GitHub")
  await act(async () => v.push(warn("second")))
  await act(async () => first.click())
  expect(v.asked()).toEqual([])
  await v.click("I removed it on GitHub")
  expect(v.asked()).toEqual([{ type: "gitHubRemoved", unconfirmedId: "second" }])
})

it("shows that warning over a pull request it already has", () => {
  mount("PullRequest", { changes: pushed, comments: [], pullRequest: pr() }, { github: { state: "signedOut", unconfirmed: true, unconfirmedId: "first" } })
  expect(v.text()).toContain("GitHub hasn’t confirmed the sign-out.")
  expect(v.button("I removed it on GitHub").disabled).toBe(false)
  expect(v.text()).toContain(pullRequest.title)
})

it("says why not every test ran beside a pass of only what changed", async () => {
  const why = "Only the tests that import the 2 files this task changed."
  mount("Tests", { tests: { runId: "r", state: "passed", ms: 4200, scopeUsed: "affected", why } })
  expect(v.el.querySelector("[role=status]")?.textContent).toBe(`Tests passed · 4.2 s · What changed · ${why}`)
  v.unmount()
  mount("NextStepBar", { changes: pushed, tests: { runId: "r", state: "passed", scopeUsed: "affected", why } })
  expect(v.find("Tests passed · What changed")).toBeDefined()
  await act(async () => v.change({ tests: { runId: "r", state: "passed", scopeUsed: "all" } }))
  expect(v.find("Tests passed")).toBeDefined()
})

it("runs what changed or everything, shows output as it comes, and stops", async () => {
  mount("Tests")
  await v.click("Test everything")
  await v.click("Test what changed")
  expect(v.asked()).toEqual([{ type: "test", threadId: "cart", scope: "all" }, { type: "test", threadId: "cart", scope: "affected" }])
  await act(async () => v.change({ tests: { runId: "r", state: "running", command: "pnpm test", output: "✓ one" } }))
  expect(v.text()).toContain("✓ one")
  await v.click("Stop")
  expect(v.asked().at(-1)).toEqual({ type: "stopTest", threadId: "cart" })
  await act(async () => v.change({ tests: { runId: "r", state: "failed", ms: 6100, scopeUsed: "all", why: "The lockfile changed" } }))
  expect(v.text()).toContain("Tests failed · 6.1 s · Everything")
  expect(v.text()).toContain("The lockfile changed")
})

it("offers to set up tests when there is no command", async () => {
  mount("Tests", {}, { folders: [{ ...store, setup: { suggestedTest: "npm test" } }] })
  expect(v.find("Test everything")).toBeUndefined()
  await v.click("Set up tests")
  expect(v.field("Test").value).toBe("npm test")
})

it("runs tests once a command is saved, whatever the last run found", async () => {
  mount("Tests", { tests: { runId: "r", state: "noCommand" } }, { folders: [{ ...store, setup: { test: "npm test" } }] })
  expect(v.find("Set up tests")).toBeUndefined()
  expect(v.text()).toContain("Not tested yet")
  await v.click("Test everything")
  expect(v.asked()).toEqual([{ type: "test", threadId: "cart", scope: "all" }])
})

it("opens another pull request after one is closed", async () => {
  mount("PullRequest", { changes: pushed, comments: [], pullRequest: pr({ state: "closed" }) })
  expect(v.text()).toContain("Closed · into main")
  await v.click("Open pull request")
  expect(v.asked()).toMatchObject([{ type: "openPullRequest", threadId: "cart", title: task.title }])
})

it("keeps work that isn't merged, says what would be lost, and discards only on a second yes", async () => {
  mount("TaskMenu", { changes: committed })
  v.on("removeWorkspace", ({ discard }) => v.change(discard ? { workspaceMissing: true, kept: undefined } : { kept: { reason: "unmerged", detail: "1 commit isn’t anywhere else." } }))
  await v.menu("Task options")
  await v.click("Remove folder")
  expect(v.text()).toContain("1 commit isn’t anywhere else.")
  expect(v.asked()).toEqual([{ type: "removeWorkspace", threadId: "cart" }])
  await v.click("Keep it")
  expect(v.asked()).toHaveLength(1)
  await v.menu("Task options")
  await v.click("Remove folder")
  await v.click("Discard work")
  expect(v.asked().at(-1)).toEqual({ type: "removeWorkspace", threadId: "cart", discard: true })
  await v.menu("Task options")
  await v.click("Restore folder")
  expect(v.asked().at(-1)).toEqual({ type: "restoreWorkspace", threadId: "cart" })
})

it("forgets a task only once its folder is gone", async () => {
  mount("TaskMenu")
  v.on("removeWorkspace", () => { throw new Error("No reply.") })
  await v.menu("Task options")
  await v.click("Forget task…")
  await v.click("Forget")
  expect(v.asked().map(c => c.type)).toEqual(["removeWorkspace"])
  v.on("removeWorkspace", () => v.change({ workspaceMissing: true }))
  await v.menu("Task options")
  await v.click("Forget task…")
  await v.click("Forget")
  expect(v.asked().map(c => c.type)).toEqual(["removeWorkspace", "removeWorkspace", "forget"])
})
