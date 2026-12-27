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

it("the Drafts reader keeps one failed reply through compact, full, Undo and reopen", async () => {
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
  const open = async () => {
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
    const refresh = async () => {
      void desk.loadOutbox()
      await push({ type: "mail.outbox", id: last("mail.outbox"), items: [full] })
    }
    await refresh()
    desk.go(place, true)
    await push({ type: "mail.thread", id: last("mail.thread"), thread })
    const el = document.body.appendChild(document.createElement("div"))
    const root = createRoot(el)
    await act(async () => root.render(<RemyProvider client={client}><TooltipProvider><Reader narrow={false} onLabel={() => {}} /></TooltipProvider></RemyProvider>))
    const one = () => {
      const buttons = [...el.querySelectorAll("button")].filter((button) => button.textContent === "Send again")
      expect(buttons).toHaveLength(1)
      expect(el.querySelector("[data-mail-writer]")).toBeNull()
      expect(desk.snapshot().composers).toEqual({})
      expect(desk.snapshot().outbox).toEqual([full])
      expect(sent.filter(({ type }) => type === "mail.commit" || type === "mail.outbox.clear" || type === "mail.unsend")).toEqual([])
      return buttons[0]
    }
    return { one, last, push, refresh, close: () => { act(() => root.unmount()); el.remove(); client.dispose() } }
  }
  localStorage.clear()
  const first = await open()
  try {
    await act(async () => first.one().click())
    const id = first.last("mail.prepare")
    const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick(): void }
    expect(undo.label).toBe("Undo")
    await first.push({ type: "mail.outbox", items: [partial] })
    await first.push({ type: "mail.outbox", items: [structuredClone(full)] })
    await act(async () => undo.onClick())
    await first.push({ type: "mail.ready", id, permit: "cancelled" })
    first.one()
    await first.refresh()
    first.one()
  } finally { first.close() }
  const next = await open()
  try { next.one() } finally { next.close(); localStorage.clear() }
})
