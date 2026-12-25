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
