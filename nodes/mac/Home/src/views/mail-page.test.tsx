// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import { withMailDesk } from "@/bridge/mock-mail-desk"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { toInbox } from "@/components/mail/actions"
import { CHECK_REPLY } from "@/lib/mail"
import { setMailRoom } from "@/lib/mail-folders"
import { RemyProvider } from "@/state"
import { MailPage } from "@/views/mail"
import "@/components/mail/writer-card"

delete (Element.prototype as Partial<Element>).animate

let root: Root | undefined
let page: HTMLElement

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 })
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 })
})
afterEach(async () => {
  await act(async () => root?.unmount())
  document.body.replaceChildren()
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth")
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight")
})

/** Mail on the invented mailboxes. `change` alters what the brain says on its way in. */
async function open(change = (message: Inbound) => message, scene: Parameters<typeof withMailDesk>[1] = "busy", pass = (_: Inbound, say: () => void) => say()) {
  page = document.body.appendChild(document.createElement("div"))
  page.dataset.shell = ""
  const mock = new MockBrain()
  mock.setMode("live", "", "")
  const desk = withMailDesk(mock, scene, true)
  const sent: Outbound[] = []
  const client = new RemyClient({ subscribe: (listener) => desk.subscribe((message) => pass(message, () => listener(change(message)))), send: (message) => { sent.push(message); desk.send(message) } })
  client.start()
  root = createRoot(page)
  await act(async () => root!.render(<RemyProvider client={client}><TooltipProvider><MailPage /></TooltipProvider></RemyProvider>))
  return { client, of: (type: string) => sent.filter((message) => message.type === type) as (Outbound & Record<string, any>)[] }
}
const see = (check: () => void) => vi.waitFor(async () => { await act(async () => { await new Promise((done) => setTimeout(done, 20)) }); check() }, 5_000)
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].find((one) => one.textContent === name || one.getAttribute("aria-label") === name || one.getAttribute("title") === name)

test("From stays with the mailbox holding Gmail's files even on a standalone card", async () => {
  const { client } = await open()
  await see(() => expect(client.mail.desk?.snapshot().accounts).toHaveLength(2))
  const desk = client.mail.desk!
  act(() => { desk.write({ to: "ana@example.com", subject: "Lease", text: "Attached" }) })
  const selector = "[data-mail-writer] select[id$='-from']"
  await see(() => expect(document.querySelector(selector)).toBeTruthy())
  const [writer] = Object.values(desk.snapshot().composers)
  const address = desk.snapshot().accounts!.find((one) => one.key === writer.account)!.address!
  act(() => desk.composer(writer.key, { draft: "d1", opened: "v1", kept: [] }))
  await see(() => expect(document.querySelector(selector)).toBeNull())
  expect(document.querySelector("[data-mail-writer]")?.textContent).toContain(address)
})

test("⌘Enter sends to the address still being typed, and never without one that isn't finished", async () => {
  const { client, of } = await open()
  await see(() => expect(client.mail.desk?.snapshot().accounts).toBeTruthy())
  act(() => { client.mail.desk!.write({ to: "ana@example.com", subject: "Lease", text: "Attached is the lease." }) })
  await see(() => expect(document.querySelector("[data-mail-writer]")).toBeTruthy())
  const field = document.querySelector<HTMLInputElement>("[data-mail-writer] input[role=combobox]")!
  const type = (text: string) => act(async () => {
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const send = () => act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })) })
  await type("sam@exam")
  await send()
  expect(of("mail.send")).toHaveLength(0)
  expect(document.activeElement).toBe(field)
  await type("sam@example.com")
  await send()
  await see(() => expect(of("mail.send").map(({ compose }) => compose.to)).toEqual([["ana@example.com", "sam@example.com"]]))
}, 20_000)

test("the inbox Home last had shows while Mail reads it, can't be changed, and a press opens the real conversation once it's here", async () => {
  let held = true
  const late: (() => void)[] = [], rows: { account: string; id: string; messages: string[] }[] = []
  const { client, of } = await open(undefined, "busy", (message, say) => {
    if (message.type !== "mail.page" || !held) return say()
    rows.push(...message.page?.rows ?? [])
    late.push(say)
  })
  await see(() => expect(rows.length).toBeTruthy())
  const [{ account, id, messages }] = rows
  await act(async () => {
    client.state = { ...client.state, mail: [{ kind: "waiting", mail_kind: "personal", matters: false, id: `gmail:${account}:${messages.at(-1)}`, app: "gmail", title: "Kept from Home", at: Date.now() - 60_000, from: { name: "Ana Ruiz" }, connection_key: account }] }
    client.mail.desk!.open({ label: "INBOX" })
  })
  const list = () => document.querySelector('[aria-label="Reading your inbox"]')
  await see(() => expect(list()?.textContent).toContain("Kept from Home"))
  expect(list()!.querySelectorAll("button")).toHaveLength(1)
  await act(async () => list()!.querySelector("button")!.click())
  expect(client.mail.desk!.snapshot().open).toBeUndefined()
  expect(of("mail.change")).toHaveLength(0)
  held = false
  await act(async () => { late.splice(0).forEach((say) => say()) })
  await see(() => expect(client.mail.desk!.snapshot().open).toMatchObject({ account, id }))
  expect(list()).toBeNull()
}, 20_000)

test.each([false, true])("a press on a row from the inbox Home last had waits for that row's own mailbox, unless he opens something else meanwhile (%s)", async (moved) => {
  let held = true
  const late: { account: string; say: () => void }[] = [], rows: { account: string; id: string; messages: string[] }[] = []
  const { client } = await open(undefined, "busy", (message, say) => {
    if (message.type !== "mail.page" || !held) return say()
    rows.push(...message.page?.rows ?? [])
    late.push({ account: message.page!.account, say })
  })
  await see(() => expect(new Set(rows.map((row) => row.account)).size).toBe(2))
  const { account, id, messages } = rows.at(-1)!
  await act(async () => {
    client.state = { ...client.state, mail: [{ kind: "waiting", mail_kind: "personal", matters: false, id: `gmail:${account}:${messages.at(-1)}`, app: "gmail", title: "Kept from Home", at: Date.now() - 60_000, from: { name: "Ana Ruiz" }, connection_key: account }] }
    client.mail.desk!.open({ label: "INBOX" })
  })
  const list = () => document.querySelector('[aria-label="Reading your inbox"]')
  await see(() => expect(list()?.textContent).toContain("Kept from Home"))
  await act(async () => list()!.querySelector("button")!.click())
  held = false
  await act(async () => { late.filter((page) => page.account !== account).forEach(({ say }) => say()) })
  expect(list()).toBeNull()
  expect(client.mail.desk!.snapshot().open).toBeUndefined()
  if (moved) {
    await act(async () => client.mail.desk!.go(client.mail.desk!.snapshot().list.rows[0]))
    await act(async () => client.mail.desk!.go())
  }
  await act(async () => { late.filter((page) => page.account === account).forEach(({ say }) => say()) })
  await see(() => expect(client.mail.desk!.snapshot().list.rows.some((row) => row.account === account)).toBe(true))
  if (moved) expect(client.mail.desk!.snapshot().open).toBeUndefined()
  else await see(() => expect(client.mail.desk!.snapshot().open).toMatchObject({ account, id }))
}, 20_000)

test("a sorted folder with nothing in its first pages still lets him go further back", async () => {
  const { client, of } = await open((message) => message.type === "mail.page" && message.page ? { ...message, page: { ...message.page, rows: [], next: "older" } } : message)
  await see(() => expect(client.mail.desk?.snapshot().accounts).toBeTruthy())
  act(() => client.mail.desk!.open({ label: "INBOX" }, undefined, "reply"))
  await see(() => expect(named("Older")).toBeTruthy())
  expect(page.textContent!.match(/Nothing needs you/g)).toHaveLength(1)
  const before = of("mail.list").length
  await act(async () => named("Older")!.click())
  await see(() => expect(of("mail.list").length).toBeGreaterThan(before))
}, 20_000)

test("a conversation dropped on Inbox comes out of Trash or Spam", async () => {
  const { client, of } = await open()
  await see(() => expect(named("Inbox")).toBeTruthy())
  const row = client.mail.desk!.snapshot().list.rows[0]
  act(() => toInbox(client.mail.desk!, [{ ...row, id: "bin", labels: ["TRASH"] }, { ...row, id: "spam", labels: ["SPAM"] }, { ...row, id: "kept", labels: [] }]))
  await see(() => expect(of("mail.change").map(({ change }) => change)).toEqual(["untrash", "not_spam", "inbox"]))
}, 20_000)

test("a summary goes when a new message arrives, so he can ask again", async () => {
  let more = false
  const { client, of } = await open((message) => {
    if (message.type !== "mail.thread" || !more) return message
    const last = message.thread.messages.at(-1)!
    return { ...message, thread: { ...message.thread, messages: [...message.thread.messages, { ...last, id: "new", at: last.at + 1_000 }] } }
  })
  const desk = () => client.mail.desk!
  await see(() => expect(desk()?.snapshot().list.rows.length).toBeTruthy())
  const row = desk().snapshot().list.rows.find(({ id }) => id !== "t-hire")!
  act(() => desk().go(row))
  await see(() => expect(named("Summarize")).toBeTruthy())
  await act(async () => named("Summarize")!.click())
  await see(() => expect(document.querySelector('section[aria-label="Summary"]')).toBeTruthy())
  expect(of("mail.help")).toHaveLength(1)
  more = true
  act(() => { void desk().thread(row.account, row.id, true) })
  await see(() => expect(document.querySelector('section[aria-label="Summary"]')).toBeNull())
  expect(named("Summarize")).toBeTruthy()
}, 20_000)

test("someone he renamed goes by that name in the list, beside it and in the conversation", async () => {
  const { client } = await open(undefined, "judged")
  const desk = () => client.mail.desk!
  await see(() => expect(desk()?.snapshot().list.rows.length).toBeTruthy())
  const row = desk().waiting().find((row) => row.people.length === 1 && row.people[0].name && !row.people[0].you)!
  const [{ name, email }] = row.people
  await see(() => expect(page.textContent).toContain(name))
  const first = name.split(" ")[0]
  act(() => desk().go(undefined))
  expect(page.textContent).toContain("You haven’t answered")
  act(() => client.contacts.keep([{ id: "con", name: "Zelda Quill", emails: [{ value: email.toUpperCase() }], phones: [] }]))
  const listed = [...page.querySelectorAll('[role="listitem"] button[aria-label]')].map((button) => button.getAttribute("aria-label")!)
  expect(listed.filter((label) => label.includes("Zelda Quill"))).not.toHaveLength(0)
  expect(listed.filter((label) => label.includes(name))).toEqual([])
  const beside = [...page.querySelectorAll("section[aria-label]")].map((part) => part.textContent).join(" ")
  expect(beside).toContain("Zelda Quill")
  expect(beside).not.toContain(name)
  const words = [...page.querySelectorAll("p")].find((line) => line.textContent!.startsWith("You haven’t answered"))!.textContent
  expect(words).toContain("Zelda")
  expect(words).not.toContain(first)
  act(() => desk().go(row))
  await see(() => expect(page.querySelector("article")?.getAttribute("aria-label")).toMatch(/^Zelda Quill,/))
  expect(page.querySelector("article header")!.textContent).toContain(email)
}, 20_000)

test("the first email opens by itself without being read, and stays shut once he closes it", async () => {
  const { client, of } = await open()
  const desk = () => client.mail.desk!
  await see(() => expect(page.querySelector("[data-mail-reader] article")).toBeTruthy())
  const { open: opened, list } = desk().snapshot()
  expect(opened).toMatchObject({ id: list.rows[0].id, auto: true })
  desk().go(list.rows.find((row) => row.unread)!, undefined, true)
  await see(() => expect(page.querySelector("[data-mail-reader] article")).toBeTruthy())
  await act(async () => { await new Promise((done) => setTimeout(done, 1_500)) })
  expect(of("mail.change")).toEqual([])
  await act(async () => { page.querySelector("[data-mail-reader]")!.dispatchEvent(new Event("pointerdown", { bubbles: true })) })
  await see(() => expect(of("mail.change").map(({ change }) => change)).toEqual(["read"]))
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  await see(() => expect(page.querySelector('section[aria-label="Drafts"]')).toBeTruthy())
  act(() => desk().refresh())
  await act(async () => { await new Promise((done) => setTimeout(done, 300)) })
  expect(desk().snapshot().open).toBeUndefined()
}, 20_000)

test("with room for one pane, nothing opens over the list by itself", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 600 })
  const { client } = await open()
  await see(() => expect(page.querySelectorAll("[data-mail-list] [data-key]").length).toBeGreaterThan(5))
  await act(async () => { await new Promise((done) => setTimeout(done, 300)) })
  expect(client.mail.desk!.snapshot().open).toBeUndefined()
  expect(page.querySelector("[data-mail-reader]")).toBeNull()
}, 20_000)

test("who hasn't answered him has a place of its own, and Escape is the way back to the list", async () => {
  const { client } = await open()
  await see(() => expect(page.querySelector('button[title="No reply yet"]')).toBeTruthy())
  await act(async () => page.querySelector<HTMLElement>('button[title="No reply yet"]')!.click())
  const listed = () => page.querySelector("[data-mail-aside]")
  await see(() => expect(listed()!.querySelectorAll("button").length).toBeGreaterThan(0))
  expect(page.querySelector<HTMLElement>("[data-mail-list]")!.hidden).toBe(true)
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })) })
  expect(client.mail.desk!.snapshot().cursor).toBeUndefined()
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  await see(() => expect(page.querySelector<HTMLElement>("[data-mail-list]")!.hidden).toBe(false))
}, 20_000)

const key = (name: string) => act(async () => { const at = document.activeElement; (at && at !== document.body ? at : window).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })) })
const pass = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)) })
/** Mail with an unread conversation that opened by itself, of `messages` or more. */
async function opened(messages = 1, change?: (message: Inbound) => Inbound) {
  const { client, of } = await open(change)
  await see(() => expect(page.querySelector("[data-mail-reader] article")).toBeTruthy())
  const desk = client.mail.desk!
  const row = desk.snapshot().list.rows.find((one, i, rows) => one.unread && one.messages.length >= messages && rows[i + 1]?.unread)!
  act(() => desk.go(row, undefined, true))
  await see(() => expect(desk.threadOf(row).thread).toBeTruthy())
  await pass(400)
  return { desk, row, of, changes: () => of("mail.change").flatMap(({ threads, change }) => threads.map((id: string) => [id, change])) }
}

for (const action of ["blur", "duplicate", "same paste", "changed paste", "backspace", "reopen", "cancel", "erase", "cross paste", "dismiss"]) test(`reviewing a held PDF after a reread: ${action}`, async () => {
  let newer = false
  let release: (() => void) | undefined
  const { client, of } = await open((message) => {
    if (message.type === "mail.thread") return { ...message, thread: { ...message.thread, seen: newer ? ["m1", "m2"] : ["m1"] } }
    if (message.type === "mail.draft" && !newer) {
      newer = true
      return { type: "error", id: message.id, error: CHECK_REPLY }
    }
    return message
  }, "busy", (message, say) => {
    if (message.type === "mail.draft" && !newer) release = say
    else say()
  })
  await see(() => expect(page.querySelector("[data-mail-reader] article")).toBeTruthy())
  const desk = client.mail.desk!
  const row = desk.snapshot().list.rows.find((one) => one.unread && one.messages.length >= 2)!
  act(() => desk.go(row))
  await see(() => expect(desk.threadOf(row).thread).toBeTruthy())
  let reply = ""
  act(() => {
    reply = desk.answer(desk.threadOf(row).thread!, "reply")!
    desk.composer(reply, { text: "Friday", draft: "d1", opened: "r1", files: [{ id: "f", name: "A.pdf", mime: "application/pdf", key: "A", size: 5 }] })
  })
  await see(() => expect(named("Cc Bcc")).toBeTruthy())
  act(() => named("Cc Bcc")!.click())
  const cancelled = action === "cancel" || action === "erase"
  const held = action === "backspace" || action === "reopen" || cancelled || action === "cross paste" || action === "dismiss"
  const fields = page.querySelectorAll<HTMLInputElement>("[data-mail-writer] input[role=combobox]")
  const field = fields[held ? 2 : 1]
  const type = (text: string, field = fields[held ? 2 : 1]) => act(async () => {
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await type("first@example.com")
  act(() => field.blur())
  await see(() => expect(release).toBeTruthy())
  if (!held) await type(action === "duplicate" ? "second@example.com second@example.com" : "second@example.com")
  act(() => release!())
  await see(() => expect(desk.threadOf(row).thread?.seen).toEqual(["m1", "m2"]))
  if (held) {
    if (action === "cross paste") {
      const address = desk.snapshot().composers[reply].to[0]
      act(() => {
        fields[1].focus()
        const event = new Event("paste", { bubbles: true, cancelable: true })
        Object.defineProperty(event, "clipboardData", { value: { getData: () => address } })
        fields[1].dispatchEvent(event)
        expect(event.defaultPrevented).toBe(true)
      })
      expect(desk.snapshot().composers[reply].cc).toEqual([address])
    } else if (action === "dismiss") {
      const dismiss = page.querySelector<HTMLButtonElement>("[data-mail-writer] button[aria-label=Dismiss]")!
      act(() => dismiss.click())
      expect(desk.snapshot().composers[reply].trouble).toBeUndefined()
    } else if (cancelled) {
      await type(action === "erase" ? "uncommitted@example.com" : "x", fields[1])
      await type("", fields[1])
      expect(desk.snapshot().composers[reply].cc).toEqual([])
    } else act(() => {
      if (action === "reopen") {
        desk.close(reply)
        expect(desk.answer(desk.threadOf(row).thread!, "reply")).toBe(reply)
      } else {
        fields[1].focus()
        fields[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }))
      }
    })
    expect(desk.snapshot().composers[reply].bcc).toEqual(["first@example.com"])
  } else {
    expect(document.activeElement).toBe(field)
    if (action === "blur" || action === "duplicate") act(() => field.blur())
    else act(() => {
      field.select()
      const event = new Event("paste", { bubbles: true, cancelable: true })
      Object.defineProperty(event, "clipboardData", { value: { getData: () => action === "same paste" ? "second@example.com" : "third@example.com" } })
      field.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    })
    expect(desk.snapshot().composers[reply].cc).toEqual(["first@example.com", action === "changed paste" ? "third@example.com" : "second@example.com"])
  }
  if (action !== "changed paste") {
    await pass(1_700)
    expect(of("mail.draft.save")).toHaveLength(1)
    expect(desk.snapshot().composers[reply].trouble).toBe(action === "dismiss" ? undefined : CHECK_REPLY)
    if (action === "dismiss") {
      await type("reviewed@example.com", fields[1])
      act(() => fields[1].blur())
    } else if (held) act(() => desk.composer(reply, { text: "Saturday", touched: true }))
    else {
      await type("third@example.com")
      act(() => field.blur())
    }
  }
  await see(() => expect(of("mail.draft.save")).toHaveLength(2))
  expect(of("mail.draft.save")[1].compose.shown).toEqual(["m1", "m2"])
  expect(of("mail.send")).toEqual([])
}, 20_000)

for (const text of ["lee@", "lee@example.com"]) test(`the recipient field stays visible across settlement without committing the input: ${text}`, async () => {
  const { desk, row, of } = await opened(2)
  act(() => desk.go(row))
  await pass(500)
  let reply = ""
  act(() => {
    reply = desk.answer(desk.threadOf(row).thread!, "reply")!
    desk.composer(reply, { text: "Noon works", pressed: "same" })
  })
  await see(() => expect(named("Cc Bcc")).toBeTruthy())
  act(() => named("Cc Bcc")!.click())
  const bcc = () => page.querySelectorAll<HTMLInputElement>("[data-mail-writer] input[role=combobox]")[2]
  await act(async () => {
    const field = bcc()
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(document.activeElement).toBe(bcc())
  act(() => desk.writing.went(reply))
  expect(bcc()?.value).toBe(text)
  expect(document.activeElement).toBe(bcc())
  expect(Object.values(desk.snapshot().composers)).toMatchObject([{ bcc: [], typing: { bcc: text } }])
  expect(of("mail.send")).toHaveLength(0)
}, 20_000)

test("keys that aren't about the email that opened by itself leave it unread, and one that is counts as turning to it", async () => {
  const { desk, row, changes } = await opened()
  for (const name of ["?", "c"]) {
    await key(name)
    await see(() => expect(document.querySelector("[role=dialog]")).toBeTruthy())
    await key("Escape")
    await see(() => expect(document.querySelector("[role=dialog]")).toBeNull())
  }
  for (const name of ["z", "x", "x", "/"]) await key(name)
  await pass(500)
  expect(document.activeElement).toBe(page.querySelector("[data-mail-search]"))
  expect(desk.snapshot().open).toMatchObject({ id: row.id, auto: true })
  expect(changes()).toEqual([])
  ;(document.activeElement as HTMLElement).blur()
  await key("s")
  await see(() => expect(changes().map(([, change]) => change).sort()).toEqual([row.starred ? "unstar" : "star", "read"].sort()))
}, 20_000)

test("taking the email that opened by itself out of the list leaves the next one unread", async () => {
  const { desk, row, changes } = await opened()
  const { rows } = desk.snapshot().list
  const next = rows[rows.indexOf(row) + 1]
  await act(async () => page.querySelector<HTMLElement>(`[data-key="${row.account}:${row.id}"] [aria-label="Trash"]`)!.click())
  await pass(700)
  expect(desk.snapshot().open).toMatchObject({ id: next.id, auto: true })
  expect(changes()).toEqual([[row.id, "trash"]])
}, 20_000)

test("R under an email that opened by itself goes on with the reply he had begun, so his words aren't taken for keys", async () => {
  const { desk, row, changes } = await opened(2)
  act(() => desk.go(row))
  await pass(500)
  let reply = ""
  act(() => { reply = desk.answer(desk.threadOf(row).thread!, "reply")!; desk.composer(reply, { text: "Half a reply", touched: true }) })
  act(() => desk.go(undefined))
  await act(async () => (document.activeElement as HTMLElement | null)?.blur())
  act(() => desk.go(row, undefined, true))
  await see(() => expect(page.querySelector("[data-mail-writer] textarea")).toBeTruthy())
  const words = page.querySelector<HTMLTextAreaElement>("[data-mail-writer] textarea")!
  expect(document.activeElement).not.toBe(words)
  await key("r")
  expect(document.activeElement).toBe(words)
  expect(words.selectionStart).toBe("Half a reply".length)
  const before = changes()
  for (const name of "He") await key(name)
  await pass(300)
  expect(changes()).toEqual(before)
  expect(desk.snapshot().open).toMatchObject({ id: row.id })
}, 20_000)

/** Mail with an email open by itself, in a page whose width the test sets. */
async function resized(run: (mail: Awaited<ReturnType<typeof opened>>, narrow: () => Promise<void>) => Promise<void>) {
  let width = 1200
  const measured = new Set<() => void>()
  const Real = globalThis.ResizeObserver
  globalThis.ResizeObserver = class { constructor(private run: () => void) {} observe() { measured.add(this.run) } unobserve() {} disconnect() { measured.delete(this.run) } } as never
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width })
  try {
    await run(await opened(), async () => {
      width = 600
      await act(async () => measured.forEach((run) => run()))
      expect(page.querySelector("[data-mail-list]")).toBeNull()
      await pass(500)
    })
  } finally { globalThis.ResizeObserver = Real }
}

test("with less room the email that opened by itself stays in sight, still unread, and / is the way to search", async () => {
  await resized(async ({ desk, row, changes }, narrow) => {
    await narrow()
    expect(page.querySelector("[data-mail-reader]")).toBeTruthy()
    expect(desk.snapshot().open).toMatchObject({ id: row.id, auto: true })
    await key("/")
    expect(desk.snapshot().open).toBeUndefined()
    expect(document.activeElement).toBe(page.querySelector("[data-mail-search]"))
    for (const name of "sale") await key(name)
    await pass(300)
    expect(changes()).toEqual([])
  })
}, 20_000)

test("with less room, what he had picked in the list isn't what a key takes away once the list is out of sight", async () => {
  await resized(async ({ desk, row, changes }, narrow) => {
    const { rows } = desk.snapshot().list
    const at = rows.indexOf(row)
    act(() => desk.select(rows.slice(at + 1, at + 3).map((one) => `${one.account}:${one.id}`)))
    await narrow()
    await key("#")
    await pass(300)
    expect(changes().filter(([, change]) => change === "trash")).toEqual([[row.id, "trash"]])
  })
}, 20_000)

test("with less room, pressing the folder he is in brings its list back", async () => {
  await resized(async ({ desk, changes }, narrow) => {
    const inbox = () => [...page.querySelectorAll<HTMLElement>("button[aria-current=page]")].find((one) => one.title === "Inbox")!
    act(() => inbox().click())
    expect(desk.snapshot().open).toBeTruthy()
    await narrow()
    act(() => setMailRoom(true))
    act(() => inbox().click())
    expect(desk.snapshot().open).toBeUndefined()
    expect(page.querySelector("[data-mail-list]")).toBeTruthy()
    expect(changes()).toEqual([])
  })
}, 20_000)

test("/ with emails picked leaves the open one where it is", async () => {
  const { desk, row } = await opened()
  await key("x")
  await key("/")
  expect(desk.snapshot().open).toMatchObject({ id: row.id })
}, 20_000)

test("an email that opens by itself starts at its top, so going back to where he was can't count as reading it", async () => {
  const { desk, row, changes } = await opened()
  act(() => desk.go(undefined))
  desk.scroll.set(`read:${row.account}:${row.id}`, 400)
  act(() => desk.go(row, undefined, true))
  await pass(500)
  expect(page.querySelector("[data-mail-scroll]")!.scrollTop).toBe(0)
  expect(desk.snapshot().open).toMatchObject({ id: row.id, auto: true })
  expect(changes()).toEqual([])
}, 20_000)

test("beside a list that isn't Gmail's own, archiving opens nothing he can't see there, and no key acts on one", async () => {
  const { desk, changes } = await opened()
  await act(async () => page.querySelector<HTMLElement>('button[title="No reply yet"]')!.click())
  const row = desk.snapshot().list.rows[2]
  act(() => desk.go(row))
  await pass(500)
  await key("e")
  expect(desk.snapshot()).toMatchObject({ open: undefined, cursor: undefined, aside: "owed" })
  await pass(500)
  expect(changes().filter(([id]) => id !== row.id)).toEqual([])
  act(() => desk.go(desk.snapshot().list.rows[1]))
  await pass(500)
  await key("Escape")
  const before = changes()
  for (const name of ["#", "e", "s"]) await key(name)
  await pass(300)
  expect(changes()).toEqual(before)
}, 20_000)

test("pictures he let one sender show stay blocked in an email that opened by itself, until he asks", async () => {
  const { desk, row } = await opened(1, (message) => message.type !== "mail.thread" ? message : { ...message, thread: { ...message.thread, messages: message.thread.messages.map((one) => ({ ...one, html: '<p>Hello</p><img src="https://img.example.net/a.jpg" width="600" height="200">' })) } })
  const frame = () => page.querySelector("[data-mail-reader] article iframe")?.getAttribute("srcdoc") ?? ""
  desk.pictures.add(desk.threadOf(row).thread!.messages.at(-1)!.from.email.toLowerCase())
  act(() => desk.go(undefined))
  act(() => desk.go(row, undefined, true))
  await see(() => expect(frame()).toContain("Hello"))
  expect(frame()).not.toContain("https://img.example.net")
  act(() => desk.go(row))
  await see(() => expect(frame()).toContain("https://img.example.net"))
}, 20_000)

test("an email's menu is only there with something in it", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 600 })
  const { client } = await open()
  await see(() => expect(client.mail.desk?.snapshot().list.rows.length).toBeTruthy())
  const desk = client.mail.desk!
  const more = () => page.querySelector('[aria-label="More for this conversation"]')
  act(() => desk.go(desk.snapshot().list.rows[0]))
  await see(() => expect(more()).toBeTruthy())
  act(() => desk.open({ label: "SPAM" }))
  await see(() => expect(desk.snapshot().list.rows.length).toBeTruthy())
  act(() => desk.go(desk.snapshot().list.rows[0]))
  await see(() => expect(page.querySelector('[role=toolbar][aria-label="Conversation"]')).toBeTruthy())
  expect(more()).toBeNull()
}, 20_000)
