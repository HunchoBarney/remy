// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import { withMailDesk } from "@/bridge/mock-mail-desk"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openCompose, takeMailIntent } from "@/lib/mail"
import { unansweredAt } from "@/lib/mail-needs"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { mailSlot } from "./mail"
import { Route } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ go }: { go: (view: "inbox") => void }) => <button onClick={() => go("inbox")}>Open Inbox</button> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => <p>Today’s Inbox</p> }))

const cleanup: (() => void)[] = []
afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, "clientWidth"); cleanup.splice(0).forEach((fn) => fn()); takeMailIntent({ kind: "show" }); document.body.innerHTML = "" })

async function open(offered = true, work = new MockWork("live")) {
  const mock = new MockBrain()
  mock.setMode("live", "", "")
  const bridge = withMailDesk(mock, "busy", true)
  let say: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (message) => bridge.send(message), subscribe: (listener) => { say = listener; return bridge.subscribe((message) => listener(!offered && message.type === "features" ? { ...message, types: message.types.filter((type) => type !== "mail.v1") } : message)) } })
  client.start()
  const route = new Route(), el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(work)}><NextShell native={false} mail={mailSlot} route={route} /></WorkProvider></RemyProvider></TooltipProvider>))
  cleanup.push(() => { act(() => root.unmount()); client.dispose() })
  const until = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check() }, 3_000)
  const button = (name: string | RegExp) => [...document.querySelectorAll("button")].find((b) => { const said = b.getAttribute("aria-label") ?? b.textContent ?? ""; return typeof name === "string" ? said === name : name.test(said) })
  const press = (name: string | RegExp) => act(async () => { const found = button(name); if (!found) throw new Error("no button " + name); found.click() })
  return { el, route, client, button, press, until, say: (message: Inbound) => act(async () => say(message)) }
}
const folders = () => document.querySelector("nav[aria-label=Mail]")

it("reads his Gmail in the Mail area, with its folders in the sidebar the whole app shares", async () => {
  const { el, press, until, button } = await open()
  await until(() => expect(button(/^Mail$/)!.getAttribute("aria-description")).toMatch(/^\d+ new$/))
  await press("Mail")
  await until(() => { expect(folders()?.textContent).toContain("Sent"); expect(el.querySelectorAll("[aria-label=Conversations] [role=listitem]").length).toBeGreaterThan(3) })
  expect(button("Hide folders")).toBeUndefined()
  expect(el.textContent).not.toContain("Today’s Inbox")
  await press("Hide sidebar")
  await until(() => expect(el.querySelector("main [data-shell=mail]")!.textContent).toMatch(/^Inbox/))
  expect(button("Folders")).toBeUndefined()
  expect(button("Compose")).toBeDefined()
}, 15_000)

it("starts an email in Mail and a note in Notes on ⌘N, as their New buttons do", async () => {
  const { el, route, press, until, button } = await open()
  const keys = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true })) })
  await press("Mail")
  await until(() => expect(folders()!.querySelector("button")!.textContent).toBe("Compose"))
  await keys()
  await until(() => expect(document.querySelector("[role=dialog] [data-mail-writer]")).not.toBeNull())
  expect(route.read().area).toBe("mail")

  await act(async () => route.go({ area: "notes" }))
  await until(() => expect(button("New note")).toBeDefined())
  const title = () => el.querySelector<HTMLInputElement>('[aria-label="Note title"]')
  await until(() => expect(title()?.value).toBeTruthy())
  await keys()
  await until(() => expect(title()!.value).toBe(""))
}, 15_000)

it("counts one less waiting as soon as he answers", async () => {
  const { client, until, button, press } = await open()
  const count = () => Number(/\d+/.exec(button(/^Mail$/)!.getAttribute("aria-description") ?? "")?.[0] ?? 0)
  await until(() => expect(count()).toBeGreaterThan(1))
  const before = count(), desk = client.mail.desk!
  await press("Mail")
  const reply = () => Number(document.querySelector('[title="Needs you"]')?.getAttribute("aria-label")?.match(/\d+/)?.[0])
  await until(() => expect(reply()).toBe(before))
  const row = desk.waiting().find((one) => unansweredAt(one, Date.now(), desk.fallback()))!
  const thread = (await act(() => desk.thread(row.account, row.id)))!
  await act(async () => {
    const key = desk.answer(thread, "reply")!
    desk.composer(key, { text: "Yes." })
    const compose = desk.forReview(desk.snapshot().composers[key], key)
    const { ticket } = await desk.reviewReply(compose)
    desk.submit(key, { compose, ticket })
  })
  await until(() => { expect(count()).toBe(before - 1); expect(reply()).toBe(before - 1) })
}, 15_000)

it("keeps notices off a reply and its Send", async () => {
  const { client, until, press } = await open()
  await press("Mail")
  await until(() => expect(client.mail.desk?.waiting().length).toBeGreaterThan(0))
  const desk = client.mail.desk!, row = desk.waiting()[0]
  const thread = (await act(() => desk.thread(row.account, row.id)))!
  await act(async () => { desk.go({ account: row.account, id: row.id }); desk.composer(desk.answer(thread, "reply")!, { text: "Yes." }) })
  await until(() => {
    const send = [...document.querySelectorAll<HTMLElement>("[data-mail-writer] button")].find((one) => one.textContent?.startsWith("Send"))
    expect(send?.closest("[data-clear]")?.querySelector("textarea")?.value).toBe("Yes.")
  })
}, 15_000)

it("keeps what isn't email one press from Home, and brings Mail forward to write to someone", async () => {
  const { el, route, press, until } = await open()
  await until(() => expect(folders()).toBeNull())
  await press("Open Inbox")
  expect(route.read()).toEqual({ area: "home", page: "needs" })
  expect(el.textContent).toContain("Today’s Inbox")
  await act(async () => openCompose({ to: "ana@example.com" }))
  expect(route.read()).toEqual({ area: "mail" })
  await until(() => expect(document.querySelector("[role=dialog]")?.textContent).toContain("ana@example.com"))
})

it("finds a person from the search over everything, and opens their page", async () => {
  const { el, route, client, until } = await open()
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "m", name: "Zoë Marsh", organization: "", emails: ["zoe@example.com"], phones: [] }] }))
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })) })
  const options = () => [...document.querySelectorAll<HTMLElement>("[role=dialog] [role=option]")]
  const places = options().map((one) => one.textContent!.trim())
  expect(places.some((place) => place.startsWith("Mail"))).toBe(true)
  expect(places.some((place) => place.startsWith("Inbox"))).toBe(false)
  const input = document.querySelector<HTMLInputElement>("[role=dialog] input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "zoe")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const option = () => options().find((one) => one.textContent!.includes("Zoë Marsh"))
  await until(() => expect(option()).toBeDefined())
  await act(async () => option()!.click())
  expect(route.read()).toEqual({ area: "contacts" })
  await until(() => expect(el.querySelector("[aria-label='Contact details'] h2")?.textContent).toBe("Zoë Marsh"))
})

it("shows today's Inbox there until the brain offers Mail", async () => {
  const { el, route, press } = await open(false)
  await press("Mail")
  expect(route.read()).toEqual({ area: "mail" })
  expect(el.textContent).toContain("Today’s Inbox")
  expect(folders()).toBeNull()
})

it("makes an issue of an email in the project he picks, or gives it to a bot, who hears nothing until he writes", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 })
  const work = new MockWork("live"), run = vi.spyOn(work, "run")
  const { el, route, press, until, button } = await open(true, work)
  await press("Mail")
  await until(() => expect(el.querySelector("[data-mail-reader] article")).not.toBeNull())
  const subject = el.querySelector("[data-mail-reader] h2")!.textContent!
  const key = (node: Element, name: string) => act(async () => { (node as HTMLElement).focus(); node.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })) })
  const item = (name: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((one) => one.textContent!.trim().startsWith(name))!
  const pick = async (menu: string, name: string) => {
    await key(button("More for this conversation")!, "Enter")
    await until(() => expect(item(menu)).toBeDefined())
    await key(item(menu), "ArrowRight")
    await until(() => expect(item(name)).toBeDefined())
    await key(item(name), "Enter")
    await until(() => expect(document.querySelector("[role=menu]")).toBeNull())
  }
  const { agents, projects } = work.read(), bot = agents.find(({ id }) => id !== "remy")!
  await pick("Give to", bot.name)
  await until(() => expect(el.querySelector(`aside[aria-label="${bot.name}"] textarea`)).toBe(document.activeElement))
  const sent = () => run.mock.calls.map(([command]) => command)
  expect(sent().filter(({ type }) => type.startsWith("thread"))).toEqual([])
  const box = document.activeElement as HTMLTextAreaElement
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "File this"); box.dispatchEvent(new Event("input", { bubbles: true })) })
  await key(box, "Enter")
  await until(() => expect(sent()).toContainEqual(expect.objectContaining({ type: "thread.start", text: "File this", agent: bot.id, about: expect.objectContaining({ kind: "mail", label: subject }) })))

  await pick("Make issue", projects[0].name)
  await until(() => expect(route.read()).toMatchObject({ area: "code", page: "issues", id: expect.any(String) }))
  expect(sent()).toContainEqual(expect.objectContaining({ type: "issue.create", title: subject, patch: expect.objectContaining({ project: projects[0].id }) }))
}, 15_000)

it("keeps the words he is typing to Remy when an email opens by itself, until he turns to that email", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 })
  const { el, press, until, client } = await open()
  await until(() => expect(client.mail.desk).toBeTruthy())
  const desk = client.mail.desk!, real = desk.opens.bind(desk)
  desk.opens = () => ({})
  await press("Mail")
  await until(() => expect(desk.snapshot().list.rows.length).toBeGreaterThan(3))
  await press(/Ask Remy$/)
  const box = () => el.querySelector<HTMLTextAreaElement>('aside[aria-label="Remy"] textarea')!
  await until(() => expect(box()).not.toBeNull())
  const first = box()
  await act(async () => { first.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(first, "What is on my cal"); first.dispatchEvent(new Event("input", { bubbles: true })) })
  desk.opens = real
  act(() => desk.point(undefined))
  await until(() => expect(el.querySelector("[data-mail-reader] article")).not.toBeNull())
  expect(desk.snapshot().open).toMatchObject({ auto: true })
  expect(box()).toBe(first)
  expect(document.activeElement).toBe(first)
  expect(first.value).toBe("What is on my cal")
  const { subject } = desk.snapshot().list.rows[0]
  const named = () => el.querySelector('aside[aria-label="Remy"] p')!.textContent
  expect(named()).toBe("Mail")
  await act(async () => { el.querySelector("[data-mail-reader]")!.dispatchEvent(new Event("pointerdown", { bubbles: true })) })
  await until(() => expect(named()).toBe(subject))
  await press("Close")
  await until(() => expect(el.querySelector('aside[aria-label="Remy"]')).toBeNull())
  await press(/Ask Remy$/)
  await until(() => expect(named()).toBe(subject))
}, 15_000)
