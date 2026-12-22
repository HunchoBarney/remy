// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CodeSnapshot, CodeThread, CodeUpdate } from "@/bridge/code"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  delete (window as { webkit?: unknown }).webkit
})

const task = (title: string, status: CodeThread["status"]): CodeThread =>
  ({ id: title, folderId: "store", title, branch: "main", status, turnId: "one", steps: [] })
let revision = 0
const snapshot = (...threads: CodeThread[]): CodeSnapshot =>
  ({ revision: ++revision, codex: "ready", claude: "missing", modes: ["ask"], folders: [], threads })

/** Runs Stop everything from ⌘K. `code` is the Mac's answer about coding tasks; without one, Code isn't on this Mac. */
async function stopEverything({ code, connection = "online", error, chat }: {
  code?: () => Promise<(CodeSnapshot | CodeUpdate) & { rejection?: string }>; connection?: "online" | "offline"; error?: string; /** What a request in Chat does once the Mac has passed Stop on. */ chat?: "ends" | "stays"
}) {
  const post = vi.fn((_: { command: { type: string } }) => code!())
  if (code) Object.assign(window, { webkit: { messageHandlers: { remyCode: { postMessage: post } } } })
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  act(() => receive({ type: "connection", state: connection }))
  const request = (state: "running" | "stopped") => act(() => receive({ type: "run", id: "chat", title: "Book a table", app: "", device: "Mac", state }))
  if (chat) request("running")
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })) })
  const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((row) => row.textContent === "Stop everything")!
  await act(async () => item.click())
  const stop = sent.find((m) => m.type === "stop") as { type: "stop"; id: string }
  expect(stop).not.toHaveProperty("run")
  await act(async () => receive(error ? { type: "error", id: stop.id, error } : { type: "ok", id: stop.id }))
  if (chat === "ends") {
    expect(toast).not.toHaveBeenCalled()
    request("stopped")
  }
  await vi.waitFor(() => expect(vi.mocked(toast).mock.calls.length + vi.mocked(toast.error).mock.calls.length).toBe(1), 6000)
  return post.mock.calls.map(([request]) => request.command.type)
}

it("stops coding tasks too before saying it stopped everything", async () => {
  expect(await stopEverything({ code: async () => snapshot(task("Cart", "interrupted")) })).toContain("stopAll")
  expect(toast).toHaveBeenCalledWith("Stopped everything Remy was doing")
})

it("names the coding task that didn't confirm instead of saying everything stopped", async () => {
  await stopEverything({ code: async () => ({ ...snapshot(task("Cart", "interrupted"), task("Receipts", "stopping")), rejection: "Action not confirmed. Check Code." }) })
  expect(toast).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledWith("The coding task “Receipts” may still be running. Open Code to check.")
})

const update = (...threads: CodeThread[]): CodeUpdate => ({ since: -1, revision: ++revision, harness: true, threads })

it("says everything stopped when the harness answers with only what changed", async () => {
  await stopEverything({ code: async () => update(task("Cart", "interrupted")) })
  expect(toast).toHaveBeenCalledWith("Stopped everything Remy was doing")
})

it("names a harness task that didn't confirm", async () => {
  await stopEverything({ code: async () => ({ ...update(task("Receipts", "stopping")), rejection: "Action not confirmed. Check Code." }) })
  expect(toast).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledWith("The coding task “Receipts” may still be running. Open Code to check.")
})

it("doesn't claim coding tasks stopped when the Mac gave no answer", async () => {
  await stopEverything({ code: () => Promise.reject(new Error("Unavailable")) })
  expect(toast).not.toHaveBeenCalled()
  expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/coding task.* may still be running/)
})

it("says when Remy's own work didn't confirm, though the coding tasks did", async () => {
  await stopEverything({ code: async () => snapshot(), error: "Failed" })
  expect(toast.error).toHaveBeenCalledWith("Remy didn’t confirm its own work stopped. Try again.")
})

it("doesn't claim Remy's own work stopped while it is offline", async () => {
  await stopEverything({ connection: "offline" })
  expect(toast.error).toHaveBeenCalledWith("Remy is offline, so it can’t confirm its own work stopped. Try again once it’s back.")
})

it("has nothing to say about coding where Code isn't on this Mac", async () => {
  await stopEverything({})
  expect(toast).toHaveBeenCalledWith("Stopped everything Remy was doing")
})

it("waits for what Chat is doing to end", async () => {
  await stopEverything({ chat: "ends" })
  expect(toast).toHaveBeenCalledWith("Stopped everything Remy was doing")
})

it("names what Chat is doing when it doesn't end", async () => {
  await stopEverything({ chat: "stays" })
  expect(toast).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledWith("Couldn’t confirm “Book a table” stopped.")
}, 10_000)
