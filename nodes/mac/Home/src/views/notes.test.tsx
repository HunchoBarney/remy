// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Memory } from "./memory"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setup() {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: message => sent.push(message), subscribe(fn) { receive = fn; return () => {} } })
  client.start()
  receive({ type: "connection", state: "online" })
  receive({ type: "memory", facts: [{ id: "fact-1", source: "saved", kind: "note", text: "Preserve the order ID", at: 1 }], learning: false })
  return { client, sent, receive }
}

it("distinguishes saved facts and offers a local copy without mutating Memory", async () => {
  const { client, sent } = setup()
  const container = document.createElement("div")
  const root = createRoot(container)
  const copy = vi.fn()
  const props = { onMakeNote: copy }
  try {
    await act(async () => root.render(<RemyProvider client={client}><Memory {...props} /></RemyProvider>))
    expect(container.textContent).toContain("Saved")
    const button = Array.from(container.querySelectorAll("button")).find(b => b.textContent.includes("Make a note"))
    await act(async () => button!.click())
    expect(copy).toHaveBeenCalledWith("Preserve the order ID")
    expect(sent.filter(m => m.type === "memory.update" || m.type === "memory.forget")).toEqual([])
  } finally {
    act(() => root.unmount())
    client.dispose()
  }
})

it("removes the previous person's facts and local session on sign-out", () => {
  const { client, receive } = setup()
  receive({ type: "settings", settings: { epoch: "a", account_key: "a", hotkey: "", apps: [] } })
  receive({ type: "snapshot.clear" })
  expect(client.state.facts).toEqual([])
  expect(client.state.settings?.account_key).toBeFalsy()
  client.dispose()
})

it("finds a saved link from Ask Remy locally without sending the lookup to Brain", async () => {
  const { client, sent } = setup()
  const find = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener("remy:find-note", find)
  try {
    client.setComposerDraft("Where is that Instagram inspiration link I saved?")
    const done = client.submitDraft()
    expect(find).toHaveBeenCalledOnce()
    expect((find.mock.calls[0][0] as CustomEvent).detail).toBe("instagram inspiration")
    expect(sent.some(m => m.type === "request")).toBe(false)
    await done
    expect(client.state.composerDraft).toBe("")
  } finally {
    window.removeEventListener("remy:find-note", find)
    client.dispose()
  }
})

it("does not acknowledge saving an excerpt from an unrelated Memory list", async () => {
  const { client, receive, sent } = setup()
  const result = client.write({ type: "memory.remember", text: "One line", session: "a" }, "remember", "memory")
  const id = (sent.at(-1) as { id: string }).id
  receive({ type: "memory", id, facts: [], learning: false })
  expect(client.state.writing.remember).toBe(true)
  receive({ type: "memory", id, facts: [], learning: false, remembered: "fact-2" })
  expect((await result)?.remembered).toBe("fact-2")
  client.dispose()
})

it("ignores a delayed remember receipt from before a Home reset, even with the same fact id", async () => {
  const { client, receive, sent } = setup()
  const home = (id: string) => receive({ type: "settings", settings: { epoch: id, account_key: id, hotkey: "", apps: [] } })
  home("a")
  const pending = client.write({ type: "memory.remember", text: "Previous home", session: "a" }, "remember", "memory")
  const id = (sent.at(-1) as { id: string }).id
  receive({ type: "snapshot.clear" })
  home("b")
  const fact = { id: "fact-1", source: "saved", kind: "note", text: "Current home", at: 1 } as const
  receive({ type: "memory", facts: [fact], learning: false })
  receive({ type: "memory", id, facts: [{ ...fact, text: "Previous home" }], learning: false, remembered: fact.id })
  expect(await pending).toBeUndefined()
  expect(client.state.facts).toEqual([fact])
  expect(client.state.writing.remember).toBe(false)
  client.dispose()
})
