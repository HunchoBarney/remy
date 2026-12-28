// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MailDesk } from "@/bridge/mail"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { MailOut, MailThread } from "@/lib/mail"
import { RemyProvider } from "@/state"
import Reader from "./reader"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }))

it("the Drafts reader keeps one failed reply through compact, full, Undo and reopen", () => reader("before"))

it.each(["after", "missing", "changed", "removed", "during read", "retry"])("renders one recovery after Undo of an abbreviated retry: %s", reader)

it("a cold plain failure opens the current words for review before a new Send", () => reader("cold plain"))

async function reader(order: string) {
  const at = Date.now(), account = "work", key = "stuck-key", draft = "d1"
  const place = { account, id: "a" }
  const compose = { account, key, draft, thread: "a", opened: "v1", shown: ["a1"], to: ["ana@example.com"], subject: "Lunch", text: "Friday" }
  const full: MailOut = { account, key, at, subject: compose.subject, to: compose.to, thread: "a", state: "failed", compose, error: "Refused" }
  const partial: MailOut = { ...full, more: true, compose: undefined }
  const message = { at, from: { name: "Ana", email: "ana@example.com" }, to: [], cc: [], files: [], snippet: "Lunch" }
  const thread: MailThread = { ...place, subject: "Lunch", labels: ["DRAFT"], seen: ["a1"], messages: [
    { ...message, id: "a1", labels: ["INBOX"], text: "When?" },
    { ...message, id: "v1", labels: ["DRAFT"], draft, text: compose.text },
  ] }
  const open = async (initial = full) => {
    const sent: (Outbound & Record<string, any>)[] = []
    let receive!: (frame: Inbound) => void
    const client = new RemyClient({ send: (frame) => { sent.push(frame as never) }, subscribe: (fn) => { receive = fn; return () => {} } })
    client.start()
    receive({ type: "connection", state: "online" })
    receive({ type: "settings", settings: { epoch: "e", account_key: "a", hotkey: "", apps: [] } } as Inbound)
    receive({ type: "features", types: ["mail.v1", "mail.one_draft", "gmail.reply.once"] })
    receive({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: account, account: "me@example.com", status: "connected" }] }] })
    const desk = client.mail.start(MailDesk)
    const last = (type: string) => sent.filter((one) => one.type === type).at(-1)!.id
    const push = async (frame: Inbound) => act(async () => { receive(frame) })
    const refresh = async (row = full) => {
      void desk.loadOutbox()
      await push({ type: "mail.outbox", id: last("mail.outbox"), items: [row] })
    }
    await refresh(initial)
    desk.go(place, true)
    await push({ type: "mail.thread", id: last("mail.thread"), thread })
    const el = document.body.appendChild(document.createElement("div"))
    const root = createRoot(el)
    await act(async () => root.render(<RemyProvider client={client}><TooltipProvider><Reader narrow={false} onLabel={() => {}} /></TooltipProvider></RemyProvider>))
    const one = (compact = false) => {
      const buttons = [...el.querySelectorAll("button")].filter((button) => button.textContent === "Send again")
      expect(buttons).toHaveLength(1)
      expect(el.querySelector("[data-mail-writer]")).toBeNull()
      expect(desk.snapshot().composers).toEqual({})
      expect([...el.querySelectorAll("button")].some((button) => button.textContent?.startsWith("Draft") && button.textContent !== "Draft reply")).toBe(false)
      if (compact) expect(desk.snapshot().outbox).toMatchObject([{ key, account, at, state: "failed", error: full.error, more: true }])
      else expect(desk.snapshot().outbox).toEqual([full])
      expect(sent.filter(({ type }) => type === "mail.commit" || type === "mail.outbox.clear" || type === "mail.unsend")).toEqual([])
      return buttons[0]
    }
    return { el, one, last, push, refresh, sent, desk, close: () => { act(() => root.unmount()); el.remove(); client.dispose() } }
  }
  localStorage.clear()
  if (order === "cold plain") {
    const plain = { ...compose, draft: undefined, opened: undefined, base: undefined }
    thread.messages = thread.messages.slice(0, 1)
    thread.labels = ["INBOX"]
    const initial = await open({ ...full, compose: plain })
    const button = (view: typeof initial, name: string) => [...view.el.querySelectorAll("button")].find((one) => one.textContent === name)!
    try {
      await act(async () => button(initial, "Send again").click())
      await initial.push({ type: "mail.outbox", items: [partial] })
      await initial.push({ type: "mail.ready", id: initial.last("mail.prepare"), permit: "old" })
      await initial.push({ type: "error", id: initial.last("mail.outbox.item"), error: "Unavailable" })
      expect(initial.desk.snapshot().outbox).toMatchObject([{ key, more: true, state: "failed" }])
      expect(initial.sent.some(({ type }) => type === "mail.commit")).toBe(false)
    } finally { initial.close() }
    const cold = await open(partial)
    try {
      expect(button(cold, "Send again")).toBeUndefined()
      await act(async () => button(cold, "Review reply").click())
      const current = { ...plain, text: "Monday instead" }
      await cold.push({ type: "mail.outbox.item", id: cold.last("mail.outbox.item"), item: { ...full, compose: current } })
      expect(cold.el.textContent).toContain(current.text)
      expect(cold.sent.some(({ type }) => type === "mail.prepare" || type === "mail.outbox.clear" || type === "mail.commit")).toBe(false)
      await act(async () => button(cold, "Send again").click())
      await cold.push({ type: "mail.ready", id: cold.last("mail.prepare"), permit: "reviewed" })
      expect(cold.sent.filter(({ type }) => type === "mail.commit")).toMatchObject([{ compose: current, permit: "reviewed" }])
    } finally { cold.close(); localStorage.clear() }
    return
  }
  const first = await open()
  try {
    await act(async () => first.one().click())
    const id = first.last("mail.prepare")
    const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick(): void }
    expect(undo.label).toBe("Undo")
    await first.push({ type: "mail.outbox", items: [partial] })
    const before = order === "before", reading = order === "during read"
    if (before) await first.push({ type: "mail.outbox", items: [structuredClone(full)] })
    if (reading) await first.push({ type: "mail.ready", id, permit: "checking" })
    await act(async () => undo.onClick())
    first.one(!before)
    if (reading) await first.push({ type: "mail.outbox.item", id: first.last("mail.outbox.item"), item: full })
    else await first.push({ type: "mail.ready", id, permit: "cancelled" })
    if (order === "after") await first.push({ type: "mail.outbox", items: [structuredClone(full)] })
    if (["changed", "removed", "missing", "retry"].includes(order)) {
      await first.refresh(partial)
      await act(async () => first.one(true).click())
      const read = first.last("mail.outbox.item")
      expect(first.last("mail.prepare")).toBe(id)
      if (order === "removed") await first.push({ type: "mail.outbox", items: [] })
      if (order === "missing") await first.push({ type: "error", id: read, error: "Couldn’t check this message" })
      else await first.push({ type: "mail.outbox.item", id: read, item: order === "changed" ? { ...full, compose: { ...compose, text: "Monday" } } : full })
      if (order === "retry") {
        const fresh = first.last("mail.prepare")
        expect(fresh).not.toBe(id)
        await first.push({ type: "mail.ready", id: fresh, permit: "fresh" })
        expect(first.sent.filter(({ type }) => type === "mail.commit")).toMatchObject([{ compose, permit: "fresh" }])
        return
      }
      expect(first.last("mail.prepare")).toBe(id)
      if (order === "removed") {
        expect(first.desk.snapshot().outbox).toEqual([])
        expect(first.sent.some(({ type }) => type === "mail.commit" || type === "mail.unsend" || type === "mail.outbox.clear")).toBe(false)
        return
      }
      if (order === "missing") first.one(true)
      if (order === "changed") {
        expect(first.desk.snapshot().outbox).toEqual([{ ...full, compose: { ...compose, text: "Monday" } }])
        expect(first.desk.snapshot().composers).toEqual({})
      }
    }
    if (before || order === "after") first.one()
    if (order !== "missing") {
      await first.refresh()
      first.one()
    }
  } finally { first.close() }
  const next = await open(order === "missing" ? { ...partial, draft } : full)
  try {
    const retry = next.one(order === "missing")
    if (order === "missing") {
      await act(async () => retry.click())
      await next.push({ type: "mail.outbox.item", id: next.last("mail.outbox.item"), item: full })
      expect(next.sent.some(({ type }) => type === "mail.prepare")).toBe(false)
      next.one()
    }
    await next.refresh()
    next.one()
  } finally { next.close(); localStorage.clear() }
}
