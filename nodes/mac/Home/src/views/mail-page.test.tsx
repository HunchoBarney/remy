// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import { withMailDesk } from "@/bridge/mock-mail-desk"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { GmailCheck } from "@/components/gmail-check"
import { toInbox } from "@/components/mail/actions"
import type { MailRow } from "@/lib/mail"
import { composeOf, withTyped } from "@/lib/mail-compose"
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

test.each([["Gmail didn't answer", "Retry"], ["Gmail signed Remy out", "Reconnect"]])("offers the right mailbox repair for %s", async (error, action) => {
  let fail = true
  const { client, of } = await open((message) => message.type === "mail.accounts" && fail ? {
    ...message, accounts: message.accounts.map((box, i) => i ? { key: box.key, labels: [], error } : box),
  } : message)
  const repair = () => document.querySelector<HTMLButtonElement>(`nav[aria-label="Mail"] button[title="${error}"]`)
  await see(() => expect(repair()?.textContent).toBe(action))
  const desk = client.mail.desk!
  const [first, second] = desk.snapshot().accounts!
  expect(desk.address(second.key)).toBeTruthy()
  act(() => desk.pick(first.key))
  const reads = of("mail.accounts").length
  const lists = of("mail.list").length
  fail = false
  act(() => repair()!.click())
  if (action === "Retry") {
    await see(() => expect(repair()).toBeNull())
    expect(of("mail.accounts")).toHaveLength(reads + 1)
    expect(of("apps.connect")).toHaveLength(0)
    expect(of("mail.list").slice(lists).some((m) => m.accounts?.includes(second.key))).toBe(false)
    expect(desk.snapshot().mailbox).toBe(first.key)
  } else {
    expect(of("apps.connect")).toMatchObject([{ slug: "gmail" }])
    expect(of("mail.accounts")).toHaveLength(reads)
  }
  act(() => client.dispose())
})

test("retries one failed mailbox even when its Inbox loaded", async () => {
  let fail = true
  const { client, of } = await open((message) => message.type === "mail.accounts" && fail ? {
    ...message, accounts: message.accounts.map(({ key }) => ({ key, labels: [], error: "Busy" })),
  } : message, "one")
  await see(() => {
    expect(client.mail.desk?.snapshot().list.rows.length).toBeTruthy()
    expect(page.textContent).toContain("Busy")
    expect(named("Retry")).toBeTruthy()
  })
  const desk = client.mail.desk!
  const [box] = desk.snapshot().accounts!
  expect(desk.writable(box.key)).toBe(false)
  const before = of("mail.accounts").length
  fail = false
  act(() => named("Retry")!.click())
  await see(() => expect(desk.writable(box.key)).toBe(true))
  expect(of("mail.accounts")).toHaveLength(before + 1)
  expect(of("apps.connect")).toHaveLength(0)
  expect(named("Retry")).toBeUndefined()
  act(() => client.dispose())
})

test.each([0, 1])("retries a mailbox refresh without signing in again with %i accounts left", async (left) => {
  let fail = true
  const { client, of } = await open((message) => message.type === "mail.accounts" && fail
    ? { ...message, accounts: message.accounts.slice(0, left) } : message)
  await see(() => expect(page.textContent).toContain("Couldn’t refresh all mailboxes"))
  expect(named("Connect Gmail")).toBeUndefined()
  const desk = client.mail.desk!
  expect(desk.snapshot().accounts).toHaveLength(left)
  expect(named("Retry")).toBeTruthy()
  fail = false
  act(() => named("Retry")!.click())
  await see(() => expect(desk.snapshot().accounts?.length).toBeGreaterThan(left))
  expect(desk.snapshot().accountsError).toBeUndefined()
  expect(of("apps.connect")).toHaveLength(0)
  act(() => client.dispose())
})

test("shows the original From and pauses Send and Discard when a draft’s mailbox stops responding", async () => {
  let paused = false
  const { client } = await open((message) => message.type === "mail.accounts" && paused
    ? { ...message, accounts: message.accounts.map((box, i) => i ? box : { ...box, error: "Busy" }) } : message)
  await see(() => expect(client.mail.desk?.snapshot().accounts?.length).toBeGreaterThan(1))
  const desk = client.mail.desk!
  const [from] = desk.snapshot().accounts!
  act(() => { desk.write({ account: from.key, to: "ana@example.com", text: "Lunch?" }) })
  await see(() => expect(document.querySelector("[data-mail-writer] select")).toBeTruthy())
  paused = true
  await act(async () => { await desk.accounts(true) })
  const writer = document.querySelector<HTMLElement>("[data-mail-writer]")!
  expect(writer.textContent).toContain(from.address)
  expect(writer.textContent).toContain("Saving paused")
  expect(writer.querySelector("select")).toBeNull()
  expect(writer.querySelector<HTMLButtonElement>('[aria-label="Discard"]')?.disabled).toBe(true)
  expect([...writer.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Send"))?.disabled).toBe(true)
  act(() => client.dispose())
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

async function openRecipients(text = "How is noon?", setup = () => open(undefined, "empty")) {
  const { client, of } = await setup()
  await see(() => {
    expect(client.mail.desk?.snapshot().accounts).toBeTruthy()
    expect(client.state.apps.some(app => app.slug === "gmail" && app.status === "connected")).toBe(true)
  })
  const desk = client.mail.desk!
  const east = "alex.east@example.com", west = "alex.west@example.com"
  const display = { app: "gmail", id: "display", handle: "participant@example.com" }
  const refresh = (...emails: string[]) => act(() => client.contacts.set({
    mac: emails.map(email => ({ id: email, name: "Alex", organization: "", emails: [email], phones: [] })),
    work: [{ ...display, name: display.handle, title: "Lunch", at: 1 }],
    names: [{ ...display, name: "Alex" }],
  }))
  act(() => { desk.write({ subject: "Lunch", text }) })
  await see(() => expect(document.querySelector("[data-mail-writer]")).toBeTruthy())
  const writer = document.querySelector<HTMLElement>("[data-mail-writer]")!
  const field = writer.querySelector<HTMLInputElement>("input[role=combobox]")!
  const composer = () => desk.snapshot().composers[writer.dataset.mailWriter!]
  const preview = () => composeOf(composer())
  const type = (text: string) => act(() => {
    field.blur()
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const key = (key: string) => act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })) })
  const selected = () => writer.querySelector('[role=option][aria-selected=true]')?.textContent

  const paste = (text: string) => act(() => {
    field.focus()
    const event = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", { value: { getData: () => text } })
    field.dispatchEvent(event)
  })
  return { client, of, east, west, display, refresh, writer, field, composer, preview, type, key, selected, paste }
}

test("a refresh cannot substitute a different single match or decide between two Alexes", async () => {
  const { refresh, east, west, type, field, selected, key, preview } = await openRecipients()
  refresh(east)
  type("Alex")
  expect(selected()).toContain(east)
  refresh(west)
  expect(selected()).toBeUndefined()
  key("Enter")
  expect(preview().to).toEqual([])

  refresh(east, west)
  type("Ale")
  act(() => field.blur())
  refresh(west)
  act(() => field.focus())
  expect(selected()).toBeUndefined()
  key("Tab")
  expect(preview().to).toEqual([])

  type("Alex")
  refresh(west)
  expect(selected()).toContain(west)
  key("Tab")
  expect(preview().to).toEqual([west])
}, 20_000)

test("a disappeared keyboard choice never falls back to a shorter typed address", async () => {
  const { refresh, type, field, selected, key, preview, writer, composer, of } = await openRecipients("")
  const address = "alex@example.com"
  const longer = address + ".au"
  refresh(longer)
  type(address)
  key("ArrowDown")
  expect(selected()).toContain(longer)
  refresh()
  expect(writer.textContent).toContain("Edit or clear this address")
  key("Enter")
  key("Tab")
  act(() => field.blur())
  expect(field.value).toBe(address)
  expect(preview().to).toEqual([])
  expect(withTyped(composer()).to).toEqual([])
  act(() => { writer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })) })
  expect(document.activeElement).toBe(field)
  expect(preview().to).toEqual([])
  expect(of("mail.send")).toEqual([])

  refresh(longer)
  expect(selected()).toBeUndefined()
  key("ArrowDown")
  key("Enter")
  expect(preview().to).toEqual([longer])
}, 20_000)

test.each(["Enter", "Tab"])("%s accepts a pasted name after an address only while its single match holds", async (accept) => {
  const { refresh, east, west, field, selected, key, preview, of, paste } = await openRecipients()

  refresh(east)
  paste("sam@example.com, Alex")
  expect(field.value).toBe("Alex")
  expect(selected()).toContain(east)
  refresh(west)
  expect(selected()).toBeUndefined()
  key(accept)
  expect(preview().to).toEqual(["sam@example.com"])

  refresh(east)
  paste("lee@example.com, Alex")
  refresh(east)
  expect(selected()).toContain(east)
  key(accept)
  expect(preview().to).toEqual(["sam@example.com", "lee@example.com", east])
  expect(of("mail.send")).toEqual([])
}, 20_000)

test.each(["Enter", "Tab"])("%s rechecks a pending name when only a delayed Mail page changes", async (accept) => {
  let target: string | undefined
  const pending: (() => void)[] = []
  let rows: MailRow[] = []
  const setup = () => open(message => message.type === "mail.page" && message.page && message.id === target
    ? { ...message, page: { ...message.page, rows } } : message, "empty", (message, say) => {
    if (message.type === "mail.page" && message.id === target) pending.push(say)
    else say()
  })
  const { client, paste, preview, field, writer, selected, east, west, key, of } = await openRecipients("Lunch?", setup)
  await vi.waitFor(() => expect(client.state.feedCurrent).toBe(true))
  const desk = client.mail.desk!
  const accounts = desk.snapshot().accounts!
  const account = accounts[0].key
  const contacts = client.contacts.people(client.state.apps).all
  const page = async (...emails: string[]) => {
    rows = emails.map((email, index) => ({
      account, id: "lunch-" + index, people: [{ name: "Alex", email }], subject: "Lunch", snippet: "Noon?",
      at: Date.now(), labels: ["INBOX"], messages: ["time-" + index], unread: false, starred: false,
    }))
    const before = of("mail.list").length
    act(() => desk.retry(account))
    const request = of("mail.list").slice(before).find(message => message.view.label === "INBOX" && message.accounts?.[0] === account)
    expect(request).toBeDefined()
    target = request!.id
    await see(() => expect(pending).toHaveLength(1))
  }
  const deliver = () => act(async () => { pending.shift()!() })

  await page(east)
  await deliver()
  await page(east)
  paste("sam@example.com, Alex")
  expect(selected()).toContain(east)
  await deliver()
  expect(selected()).toContain(east)
  await page(east, west)
  await deliver()
  expect(document.activeElement).toBe(field)
  expect(desk.snapshot().accounts).toBe(accounts)
  expect(client.contacts.people(client.state.apps).all).toBe(contacts)
  expect(writer.querySelectorAll("[role=option]")).toHaveLength(2)
  expect(selected()).toBeUndefined()
  key(accept)
  expect(preview().to).toEqual(["sam@example.com"])

  key("ArrowDown")
  expect(selected()).toContain(east)
  await page(west)
  await deliver()
  expect(writer.textContent).not.toContain(east)
  expect(selected()).toBeUndefined()
  key(accept)
  expect(preview().to).toEqual(["sam@example.com"])
  key("ArrowDown")
  key(accept)
  expect(preview().to).toEqual(["sam@example.com", west])
  expect(of("mail.send")).toEqual([])
}, 20_000)

test("choosing between two Alexes keeps the address, not its position in the suggestions", async () => {
  const { client, of, east, west, display, refresh, writer, field, preview, type, key, selected } = await openRecipients()
  refresh(east, west)
  expect(client.contacts.people(client.state.apps).named.some(person => person.name === "Alex" && person.emails.includes(display.handle))).toBe(true)
  type("Alex")
  expect(writer.querySelectorAll("[role=option]")).toHaveLength(2)
  expect(writer.textContent).toContain("Choose an address")
  expect(selected()).toBeUndefined()
  key("Enter")
  key("Tab")
  expect(field.value).toBe("Alex")
  expect(preview().to).toEqual([])

  key("ArrowUp")
  expect(selected()).toContain(west)
  refresh(east)
  key("Enter")
  expect(preview().to).toEqual([])
  refresh(east, west)
  key("ArrowDown")
  key("ArrowUp")
  expect(selected()).toContain(west)
  refresh("alex.central@example.com", east, west)
  expect(selected()).toContain(west)
  key("Enter")
  refresh(east)
  expect(writer.textContent).toContain(west)
  expect(preview().to).toEqual([west])

  refresh("alex@example.com.au")
  type("alex@example.com")
  key("Enter")
  expect(preview().to).toEqual([west, "alex@example.com"])
  expect(of("mail.send")).toEqual([])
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

test("an open search result shows and reads a reply from someone outside the search without replacing the draft", async () => {
  let arrived = false
  const { client, of } = await open((message) => {
    if (!arrived || message.type !== "mail.thread" || message.thread.id !== "t-lease") return message
    const last = message.thread.messages.at(-1)!
    const reply = { ...last, id: "new", at: last.at + 1_000, from: { name: "Jo", email: "jo@example.com" }, labels: ["INBOX", "UNREAD"], text: "The new lease is ready." }
    return { ...message, thread: { ...message.thread, messages: [...message.thread.messages, reply] } }
  })
  await see(() => expect(client.mail.desk?.snapshot().list.rows.length).toBeTruthy())
  const desk = client.mail.desk!
  act(() => desk.search("from:dana@parkside.example", true))
  await see(() => expect(desk.snapshot().list.rows[0]?.id).toBe("t-lease"))
  const row = desk.snapshot().list.rows[0]
  act(() => desk.go(row))
  await see(() => expect(desk.threadOf(row).thread).toBeTruthy())
  await pass(500)
  act(() => {
    const key = desk.answer(desk.threadOf(row).thread!, "reply")!
    desk.composer(key, { text: "Half a reply", touched: true })
  })
  const writer = () => page.querySelector<HTMLTextAreaElement>("[data-mail-writer] textarea")
  await see(() => expect(writer()?.value).toBe("Half a reply"))
  const before = of("mail.change").length
  arrived = true
  act(() => desk.refresh())
  await see(() => expect(page.querySelector("[data-mail-scroll]")?.textContent).toContain("The new lease is ready."))
  await pass(500)
  expect(of("mail.change").slice(before)).toMatchObject([{ account: row.account, threads: [row.id], change: "read" }])
  expect(desk.snapshot().open).toMatchObject({ account: row.account, id: row.id })
  expect(writer()?.value).toBe("Half a reply")
}, 20_000)

test("a search reply delivered while hidden waits for a full visible reading interval", async () => {
  let arrived = false
  let deliver: (() => void) | undefined
  const { client, of } = await open((message) => {
    if (!arrived || message.type !== "mail.thread" || message.thread.id !== "t-lease") return message
    const last = message.thread.messages.at(-1)!
    const reply = { ...last, id: "later", at: last.at + 1_000, from: { name: "Jo", email: "jo@example.com" }, labels: ["INBOX", "UNREAD"], text: "Updated dates." }
    return { ...message, thread: { ...message.thread, messages: [...message.thread.messages, reply] } }
  }, "busy", (message, say) => {
    if (arrived && message.type === "mail.thread" && message.thread.id === "t-lease") deliver = say
    else say()
  })
  await see(() => expect(client.mail.desk?.snapshot().list.rows.length).toBeTruthy())
  const desk = client.mail.desk!
  act(() => desk.search("from:dana@parkside.example", true))
  await see(() => expect(desk.snapshot().list.rows[0]?.id).toBe("t-lease"))
  const row = desk.snapshot().list.rows[0]
  act(() => desk.go(row))
  await see(() => expect(desk.threadOf(row).thread).toBeTruthy())
  await pass(500)
  const before = of("mail.change").length
  arrived = true
  act(() => desk.refresh())
  await see(() => expect(deliver).toBeTruthy())
  const visibility = vi.spyOn(document, "visibilityState", "get")
  const show = (visible: boolean) => act(() => {
    visibility.mockReturnValue(visible ? "visible" : "hidden")
    document.dispatchEvent(new Event("visibilitychange"))
  })
  try {
    show(false)
    await act(async () => deliver!())
    await see(() => expect(page.querySelector("[data-mail-scroll]")?.textContent).toContain("Updated dates."))
    await pass(400)
    expect(of("mail.change")).toHaveLength(before)
    show(true)
    await pass(100)
    show(false)
    await pass(400)
    expect(of("mail.change")).toHaveLength(before)
    show(true)
    await pass(400)
    expect(of("mail.change").slice(before)).toMatchObject([{ threads: [row.id], change: "read" }])
  } finally {
    visibility.mockRestore()
  }
}, 20_000)

test.each([
  ["partial", "page"], ["failed", "page"],
  ["partial", "thread"], ["failed", "thread"],
])("returning to unread search mail waits for the advertised reply after a %s catch-up (%s first)", async (outcome, first) => {
  let phase: "initial" | "stale" | "catch-up" | "complete" = "initial"
  const replies: (() => void)[] = []
  const pages: (() => void)[] = []
  const { client, of } = await open((message) => {
    if (phase === "initial") return message
    if (message.type === "mail.page" && message.page) {
      const rows = message.page.rows.map((row) => row.id === "t-lease" ? { ...row, messages: [...row.messages, "later"] } : row)
      return { ...message, page: { ...message.page, rows } }
    }
    if (message.type !== "mail.thread" || message.thread.id !== "t-lease") return message
    if (phase === "catch-up" && outcome === "failed") return { type: "error", id: message.id, error: "Busy" }
    if (phase !== "complete") return message
    const last = message.thread.messages.at(-1)!
    const reply = { ...last, id: "later", at: last.at + 1_000, text: "New terms attached." }
    return { ...message, thread: { ...message.thread, messages: [...message.thread.messages, reply] } }
  }, "busy", (message, say) => {
    if (phase !== "initial" && message.type === "mail.thread" && message.thread.id === "t-lease") replies.push(say)
    else if (phase !== "initial" && message.type === "mail.page" && message.page?.rows.some((row) => row.id === "t-lease")) pages.push(say)
    else say()
  })
  await see(() => expect(client.mail.desk?.snapshot().list.rows.length).toBeTruthy())
  const desk = client.mail.desk!
  act(() => desk.search("from:dana@parkside.example", true))
  await see(() => expect(desk.snapshot().list.rows[0]?.id).toBe("t-lease"))
  const row = desk.snapshot().list.rows[0]
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  try {
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      desk.go(row)
    })
    await see(() => expect(desk.threadOf(row).thread?.messages.at(-1)?.labels).toContain("UNREAD"))
    phase = "stale"
    visibility.mockReturnValue("visible")
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000)
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    } finally {
      clock.mockRestore()
    }
    const deliverRefresh = async () => {
      await see(() => {
        expect(pages).toHaveLength(1)
        expect(replies).toHaveLength(1)
      })
      const [early, late] = first === "thread" ? [replies, pages] : [pages, replies]
      await act(async () => early.shift()!())
      await pass(400)
      expect(of("mail.change")).toHaveLength(0)
      await act(async () => late.shift()!())
      expect(desk.snapshot().list.rows[0].messages).toContain("later")
    }
    await deliverRefresh()
    await see(() => expect(replies).toHaveLength(1))
    await pass(400)
    expect(of("mail.change")).toHaveLength(0)
    phase = "catch-up"
    await act(async () => replies.shift()!())
    await pass(400)
    expect(desk.threadOf(row).loading).toBe(false)
    expect(of("mail.change")).toHaveLength(0)
    phase = "complete"
    act(() => desk.refresh())
    await deliverRefresh()
    await see(() => expect(page.querySelector("[data-mail-scroll]")?.textContent).toContain("New terms attached."))
    await pass(100)
    expect(of("mail.change")).toHaveLength(0)
    await pass(300)
    expect(of("mail.change")).toMatchObject([{ threads: [row.id], change: "read" }])
  } finally {
    visibility.mockRestore()
  }
}, 20_000)

test.each([false, true])("hidden deleted mail doesn't count as read, and the toolbar acts on the search match (Trash: %s)", async (trash) => {
  let match: MailRow | undefined
  const { client, of } = await open((message) => {
    if (!match) return message
    if (message.type === "mail.page" && message.page?.account === match.account) return { ...message, page: { ...message.page, rows: [match] } }
    if (message.type !== "mail.thread" || message.thread.id !== match.id) return message
    const first = { ...message.thread.messages[0], labels: ["INBOX"] }
    const reply = { ...first, id: "later", at: first.at + 1_000, text: "Newer read reply." }
    return { ...message, thread: { ...message.thread, labels: ["INBOX", "TRASH", "UNREAD"], messages: [first, reply] } }
  })
  const lease = () => client.mail.desk?.snapshot().list.rows.find((row) => row.id === "t-lease")
  await see(() => expect(lease()).toBeTruthy())
  const desk = client.mail.desk!
  const source = lease()!
  match = trash ? { ...source, messages: ["deleted"], labels: ["TRASH", "UNREAD"], unread: true } : { ...source, labels: ["INBOX"], unread: false }
  act(() => {
    if (trash) desk.open({ label: "TRASH" })
    desk.search("renewal", true)
  })
  await see(() => expect(lease()?.labels).toEqual(match!.labels))
  act(() => desk.go(source))
  act(() => desk.refresh())
  await see(() => expect(page.querySelector("[data-mail-scroll]")?.textContent).toContain("Newer read reply."))
  await pass(400)
  expect(of("mail.change")).toHaveLength(0)
  if (trash) {
    const read = page.querySelector<HTMLElement>(`[data-key="${source.account}:${source.id}"] button[aria-label="Mark read"]`)
    expect(read).toBeTruthy()
    act(() => read!.click())
    await see(() => {
      expect(of("mail.change")).toMatchObject([{ threads: [source.id], change: "read" }])
      expect(lease()?.unread).toBe(false)
    })
  }
  const label = trash ? "Move to Inbox" : "Archive"
  const button = page.querySelector<HTMLElement>(`[role=toolbar][aria-label="Conversation"] button[aria-label="${label}"]`)
  expect(button).toBeTruthy()
  act(() => button!.click())
  await see(() => expect(of("mail.change").map(({ threads, change }) => [threads, change])).toEqual(
    trash ? [[[source.id], "read"], [[source.id], "untrash"]] : [[[source.id], "archive"]],
  ))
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

const longLabel = "Finance/International renewals/契約 📎/Northwind-Industries-Holdings-International-2026"
const labelFixture = (message: Inbound): Inbound => message.type !== "mail.accounts" ? message : {
  ...message, accounts: message.accounts.map((box, i) => ({
    ...box, labelsFor: i ? "jo@example.org" : "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
    labels: [...box.labels, { id: "Label_shared", kind: "user" as const, name: longLabel }],
  })),
}
const pressLabel = async (name: string) => {
  await see(() => expect(named(name)).toBeTruthy())
  await act(async () => named(name)!.click())
}
const fillLabel = async (name: string, value: string) => {
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

test("a mixed selection waits for both mailboxes before offering a choice", async () => {
  let ready = false
  const { client, of } = await open((message) => {
    const reply = labelFixture(message)
    return reply.type === "mail.accounts" && !ready ? { ...reply, accounts: reply.accounts.slice(0, 1) } : reply
  })
  await see(() => {
    const state = client.mail.desk?.snapshot()
    expect(state?.accounts?.length).toBe(1)
    expect(new Set(state?.list.rows.map((row) => row.account)).size).toBe(2)
  })
  const desk = client.mail.desk!
  const first = desk.snapshot().accounts![0]
  const rows = desk.snapshot().list.rows
  const a = rows.find((row) => row.account === first.key)!
  const b = rows.find((row) => row.account !== first.key)!
  act(() => desk.select([a.account + ":" + a.id, b.account + ":" + b.id]))
  await key("l")
  await see(() => expect(named("Refresh mailboxes")).toBeTruthy())
  expect(document.querySelector('input[aria-label="Find a label"]')).toBeNull()
  expect(named(first.labelsFor!)).toBeUndefined()
  expect(of("mail.label")).toHaveLength(0)
  ready = true
  await pressLabel("Refresh mailboxes")
  await see(() => expect(named(first.labelsFor!)).toBeTruthy())
  await pressLabel("jo@example.org")
  await fillLabel("Find a label", "Trips")
  await pressLabel("Create “Trips”")
  await pressLabel("Create and apply")
  expect(of("mail.label")).toMatchObject([{ account: b.account, address: "jo@example.org", edit: { threads: [b.id] } }])
})

test("creating from a mixed selection reviews just one mailbox, and a partial result isn't success", async () => {
  const { client, of } = await open(labelFixture)
  await see(() => {
    const state = client.mail.desk?.snapshot()
    expect(state?.accounts?.length).toBe(2)
    expect(new Set(state?.list.rows.map((row) => row.account)).size).toBe(2)
  })
  const desk = client.mail.desk!
  const [box, other] = desk.snapshot().accounts!
  const rows = [box, other].map((item) => desk.snapshot().list.rows.find((row) => row.account === item.key)!)
  act(() => desk.select(rows.map((row) => row.account + ":" + row.id)))
  await key("l")
  await pressLabel(box.labelsFor!)
  await fillLabel("Find a label", "Trips")
  await pressLabel("Create “Trips”")
  expect(of("mail.label")).toHaveLength(0)
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("1 conversation")
  await pressLabel("Create and apply")
  expect(of("mail.label")).toMatchObject([{ account: box.key, address: box.labelsFor, edit: { kind: "create", name: "Trips", threads: [rows[0].id] } }])
  await act(async () => { desk.receive({ type: "mail.labelled", id: of("mail.label")[0].id, label: "Label_76", done: [] }) })
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Label created. Gmail confirmed 0 of 1 conversation")
  expect(of("mail.label")).toHaveLength(1)
})

test("deleting a label names the entire mailbox, cancel is harmless and a removed account cannot approve", async () => {
  const { desk, row, of } = await opened(1, labelFixture)
  await key("l")
  await pressLabel("Manage " + longLabel)
  await fillLabel("New label name", "Inbox")
  expect(named("Rename")?.hasAttribute("disabled")).toBe(true)
  await pressLabel("Delete…")
  const dialog = document.querySelector("[role=dialog]")!
  expect(dialog.textContent).toContain("from every message in this mailbox")
  expect(dialog.textContent).toContain(longLabel)
  await pressLabel("Cancel")
  await pressLabel("Manage " + longLabel)
  await pressLabel("Delete…")
  act(() => desk.removed("gmail", row.account))
  expect(named("Delete label")).toBeUndefined()
  expect(of("mail.label")).toHaveLength(0)
})

test("a passing profile outage cannot hide a confirmed partial create", async () => {
  let hold = false
  const { client, of } = await open(labelFixture, "busy", (message, say) => {
    if (!hold || message.type !== "mail.accounts") say()
  })
  await see(() => expect(client.mail.desk?.snapshot().accounts?.length).toBe(2))
  const desk = client.mail.desk!
  const box = desk.snapshot().accounts![0]
  await see(() => expect(desk.snapshot().list.rows.filter((row) => row.account === box.key).length).toBeGreaterThan(1))
  const rows = desk.snapshot().list.rows.filter((row) => row.account === box.key).slice(0, 2)
  hold = true
  const earlier = desk.accounts(true)
  const id = of("mail.accounts").at(-1)!.id
  act(() => desk.select(rows.map((row) => box.key + ":" + row.id)))
  await key("l")
  await see(() => expect(document.querySelector('input[aria-label="Find a label"]')).toBeTruthy())
  await fillLabel("Find a label", "Trips")
  await pressLabel("Create “Trips”")
  await pressLabel("Create and apply")
  await act(async () => {
    desk.receive({ type: "mail.accounts", id, accounts: [{ ...box, labelsFor: null }] })
    await earlier
  })
  expect(named("Saving…")).toBeTruthy()
  const sent = of("mail.label")
  expect(sent).toHaveLength(1)
  await act(async () => {
    desk.receive({ type: "mail.labelled", id: sent[0].id, label: "Label_76", done: [rows[0].id] })
  })
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Label created. Gmail confirmed 1 of 2 conversations")
  expect(of("mail.accounts").at(-1)!.id).not.toBe(id)
  expect(of("mail.label")).toHaveLength(1)
})

test("a partial removal stays visible as confirmed rows leave the label folder", async () => {
  const { client, of } = await open((message) => message.type === "mail.page" && message.page ? {
    ...message, page: { ...message.page, rows: message.page.rows.map((row) => ({ ...row, labels: [...row.labels, "Label_shared"] })) },
  } : labelFixture(message))
  await see(() => expect(client.mail.desk?.snapshot().accounts?.length).toBe(2))
  const desk = client.mail.desk!
  const box = desk.snapshot().accounts![0]
  await see(() => expect(desk.snapshot().list.rows.filter((row) => row.account === box.key).length).toBeGreaterThan(1))
  const rows = desk.snapshot().list.rows.filter((row) => row.account === box.key).slice(0, 2)
  act(() => {
    desk.open({ label: "Label_shared" }, box.key)
    desk.select(rows.map((row) => box.key + ":" + row.id))
  })
  await key("l")
  await pressLabel(longLabel)
  await pressLabel("Remove from selection")
  expect(of("mail.label")).toMatchObject([{ edit: { kind: "remove", label: "Label_shared" } }])
  await act(async () => { desk.receive({ type: "mail.labelled", id: of("mail.label")[0].id, label: "Label_shared", done: [rows[0].id] }) })
  expect(desk.snapshot().selected.size).toBe(1)
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Gmail confirmed 1 of 2 conversations")
})

test.each(["AW: Contract", ""])("the Gmail check shows the reviewed sender and draft subject: %s", async (subject) => {
  page = document.body.appendChild(document.createElement("div"))
  root = createRoot(page)
  const review = { ticket: "ticket", from: "alias@work.example", to: ["dana@acme.example"], subject, messages: [] }
  await act(async () => root!.render(<GmailCheck review={review} refresh={() => {}} />))
  const shown = page.querySelector('[aria-label="Gmail reply review"]')?.textContent
  expect(shown).toContain("From alias@work.example")
  expect(shown).toContain("Subject: " + (subject || "(no subject)"))
})
