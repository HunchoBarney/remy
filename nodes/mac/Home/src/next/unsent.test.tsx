// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { EditorView } from "@codemirror/view"
import { Notebook, type Note } from "@/bridge/notes"
import { RemyClient } from "@/bridge/client"
import { LocalCode } from "@/bridge/code"
import { forgetWords, Words, WORDS_KEY, WORDS_MAX_AGE_MS } from "@/bridge/words"
import type { Fact, FeedItem, Inbound, Outbound, Phone, PhoneCall } from "@/bridge/types"
import { CalendarProvider, useCalendar } from "@/components/calendar-provider"
import { CalendarRail } from "@/components/calendar-rail"
import { DetailHost } from "@/components/details"
import { HomeEventDetails } from "@/components/event-detail-parts"
import { EventDetailPanel } from "@/components/event-detail-panel"
import { PhoneCards } from "@/components/phone-cards"
import { NewEventButton, QuickEvent } from "@/components/quick-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail } from "@/lib/detail"
import { RemyProvider, useClient } from "@/state"
import { Composer } from "@/views/code/composer"
import { CodeWorkspace } from "@/views/code/workspace"
import { task, store } from "@/views/code/harness-fixture"
import { Memory } from "@/views/memory"
import { NoteDocument } from "@/views/note-document"
import { PhoneSettings } from "@/views/phone-settings"
import { CORE, CoreSource } from "@/work/core"
import { MockWork } from "@/work/mock"
import { emptyWork, type Request, type Work } from "@/work/model"
import { useWork, WorkProvider, WorkStore, type WorkSource } from "@/work/store"
vi.mock("@/lib/picture", () => ({ squarePicture: async () => "data:image/jpeg;base64,AAAA" }))
import { Ask } from "./ask"
import { Bots } from "./bots"
import { Create } from "./code/goal/page"
import { Issues } from "./code/issues"
import { newContact } from "./contact-edit"
import { projectChoice } from "./nav"
import { People } from "./person"
import { Route, usePlace } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}

let shut = () => {}
beforeEach(() => {
  Object.assign(window, { webkit: { messageHandlers: { remy: { postMessage: vi.fn() } } }, remyHomeKey: "home-a" })
})
afterEach(() => {
  shut()
  vi.useRealTimers()
  act(() => openDetail(null))
  document.body.innerHTML = ""
  projectChoice.set("")
  localStorage.clear()
  delete (window as { webkit?: unknown }).webkit
  delete window.remyHomeKey
})

/** Home's window as it opens: a page with nothing in memory but what this Mac kept. Opening another drops the one before. */
async function open(page: (route: Route) => ReactNode, start: (route: Route) => void = () => {}, source = new MockWork("live")) {
  shut()
  const route = new Route(), sent: Outbound[] = []
  start(route)
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  shut = () => { shut = () => {}; act(() => root.unmount()); el.remove(); client.dispose() }
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{page(route)}</WorkProvider></RemyProvider></TooltipProvider>))
  const field = (name: string) => document.querySelector<HTMLTextAreaElement>(`[aria-label="${name}"]`)
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)
  return {
    client, route, source, sent, field, button, settle,
    push: (message: Inbound) => act(() => receive(message)),
    type: (name: string, value: string) => act(async () => {
      const at = field(name)!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(at), "value")!.set!.call(at, value)
      at.dispatchEvent(new Event("input", { bubbles: true }))
    }),
    press: async (name: string) => { await act(async () => { button(name)!.click() }); await settle() },
    go: (place: Parameters<Route["go"]>[0]) => act(async () => { route.go(place) }),
  }
}

function ChatReply({ route }: { route: Route }) {
  const { id } = usePlace(route)
  return <Ask key={id} place={"thread:" + id} thread={id} />
}

async function reply(loading = false) {
  const source = new MockWork("empty")
  source.delay = 0
  const threads = ["one", "two"].map((id) => ({ id, agent: "remy", title: "Day trip", at: 1 }))
  const read = vi.spyOn(source, "read").mockReturnValue({ ...source.read(), loading, threads })
  let tell = () => {}
  source.subscribe = (listener) => { tell = listener; return () => {} }
  const run = vi.spyOn(source, "run").mockResolvedValue({})
  const page = await open((route) => <ChatReply route={route} />, (route) => route.open(threads[0]), source)
  const connected = () => act(async () => { read.mockReturnValue({ ...source.read(), loading: false }); tell() })
  const visit = (id: string) => page.go({ area: "home", page: "chat", id })
  return { ...page, run, visit, connected, text: () => page.field("Reply")!.value }
}

it("keeps an unconfirmed reply apart from newer words across windows, threads and reconnect", async () => {
  const first = await reply()
  first.run.mockImplementationOnce(() => new Promise(() => {}))
  await first.type("Reply", "Which train?")
  await first.press("Send")
  const original = first.run.mock.calls[0][0]
  expect(original).toMatchObject({ type: "thread.say", thread: "one", text: "Which train?", key: expect.any(String) })
  await first.type("Reply", "And the fare?")

  await first.visit("two")
  expect(first.text()).toBe("")
  await first.type("Reply", "Different trip")
  await first.visit("one")
  expect(first.text()).toBe("And the fare?")
  expect(first.button("Send")!.disabled).toBe(true)

  const again = await reply(true)
  expect(again.text()).toBe("And the fare?")
  expect(again.button("Try again")!.disabled).toBe(true)
  await again.connected()
  expect(again.run).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain("Which train?")
  expect(again.text()).toBe("And the fare?")
  expect(again.button("Send")!.disabled).toBe(true)
  await act(async () => { again.field("Reply")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  expect(again.run).not.toHaveBeenCalled()
  await again.press("Try again")
  expect(again.run.mock.calls).toEqual([[original]])
  expect(again.text()).toBe("And the fare?")
  expect(again.button("Try again")).toBeUndefined()
  await again.press("Send")
  expect(again.run.mock.calls[1][0]).toMatchObject({ text: "And the fare?", key: expect.any(String) })
  expect(again.run.mock.calls[1][0]).not.toMatchObject({ key: (original as { key: string }).key })
  const later = await reply()
  expect(later.text()).toBe("")
  await later.visit("two")
  expect(later.text()).toBe("Different trip")
  expect(later.button("Discard copy")).toBeUndefined()
})

it("leaves only the next draft when confirmation arrives in another chat", async () => {
  const page = await reply()
  let confirm!: () => void
  page.run.mockImplementationOnce(() => new Promise((resolve) => { confirm = () => resolve({}) }))
  await page.type("Reply", "Which train?")
  await page.press("Send")
  await page.type("Reply", "And the fare?")
  await page.visit("two")
  await act(async () => confirm())
  expect(page.text()).toBe("")
  await page.visit("one")
  expect(page.text()).toBe("And the fare?")
  expect(page.button("Discard copy")).toBeUndefined()
  expect(page.button("Send")!.disabled).toBe(false)
})

it("can discard just the unconfirmed copy after a timeout, leaving his newer draft", async () => {
  const page = await reply()
  let fail!: (error: Error) => void
  page.run.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
  await page.type("Reply", "Which train?")
  await page.press("Send")
  await page.type("Reply", "And the fare?")
  await act(async () => fail(new Error("No answer")))
  expect(page.text()).toBe("And the fare?")
  await page.press("Discard copy")
  expect(page.run).toHaveBeenCalledTimes(1)
  const next = await reply()
  expect(next.text()).toBe("And the fare?")
  expect(next.button("Discard copy")).toBeUndefined()
})

it("keeps an unanswered reply's key through a local hold but releases it after a refusal", async () => {
  const page = await reply()
  page.run.mockRejectedValueOnce(new Error("No answer"))
  await page.type("Reply", "Which train?")
  await page.press("Send")
  expect(page.text()).toBe("Which train?")
  const next = await reply()
  expect(next.button("Discard copy")).toBeTruthy()
  next.run.mockRejectedValueOnce(Object.assign(new Error("Offline"), { code: "unsent" }))
  await next.press("Send")
  next.run.mockRejectedValueOnce(Object.assign(new Error("No"), { code: "refused" }))
  await next.press("Send")
  expect(next.run.mock.calls).toEqual([page.run.mock.calls[0], page.run.mock.calls[0]])
  expect(next.text()).toBe("Which train?")
  expect(next.button("Discard copy")).toBeUndefined()
  await next.press("Send")
  expect(next.run.mock.calls[2][0]).not.toEqual(page.run.mock.calls[0][0])
  expect(next.text()).toBe("")
})

async function connectedReply() {
  const page = await reply()
  let receive!: (message: Inbound) => void
  const frames: { id: string; key: string; command: { text: string } }[] = []
  const deliver = (id: string, code?: string) => receive((code
    ? { type: "error", id, error: "Try later", code }
    : { type: "core", id, revision: 1, changes: [], events: [] }) as unknown as Inbound)
  const reads: string[] = []
  const owners: (string | null | undefined)[] = []
  page.push({ type: "features", types: [CORE] })
  const source = new CoreSource({
    workHome: () => page.client.words.key,
    subscribe: (listener) => { receive = listener; return () => {} },
    send: (message, owner) => {
      const frame = message as unknown as { type: string } & typeof frames[number]
      if (frame.type === "core.change") {
        owners.push(owner)
        frames.push(frame)
      } else if (frame.type === "core.get") {
        reads.push(frame.id)
        queueMicrotask(() => deliver(frame.id))
      }
    },
  }, page.client)
  const stop = source.start()
  expect(reads).toHaveLength(0)
  const online = () => act(async () => { page.push({ type: "connection", state: "online" }) })
  const disconnect = () => act(async () => { page.push({ type: "connection", state: "offline" }) })
  const reconnect = async () => {
    const count = reads.length, sent = frames.length
    await online()
    expect(reads).toHaveLength(count)
    expect(frames).toHaveLength(sent)
    await act(async () => { page.push({ type: "features", types: [CORE] }) })
    expect(reads.length).toBeGreaterThan(count)
  }
  await online()
  expect(reads.length).toBeGreaterThan(0)
  const close = shut
  shut = () => { stop(); close() }
  page.run.mockImplementation(source.run)
  await page.type("Reply", "Which train?")
  vi.useFakeTimers()
  const press = (button: string) => act(async () => { page.button(button)!.click() })
  await press("Send")
  expect(frames).toHaveLength(1)
  expect(owners).toEqual(["home-a"])
  await page.type("Reply", "And the fare?")
  const timeout = () => act(async () => { await vi.advanceTimersByTimeAsync(20_001) })
  const answer = (index: number, code?: string) => act(async () => { deliver(frames[index].id, code) })
  return { ...page, frames, owners, deliver, answer, press, timeout, disconnect, reconnect }
}

it.each(["limit", "refused", "invalid"])("a retry rejected before lookup (%s) is not a refusal of the first press", async (code) => {
  const page = await connectedReply()
  await page.timeout()
  await page.press("Try again")
  await page.answer(1, code)
  expect(page.text()).toBe("And the fare?")
  expect(document.body.textContent).toContain("didn’t confirm")
  expect(page.button("Send")!.disabled).toBe(true)
  await page.press("Try again")
  expect(page.frames.map((frame) => [frame.key, frame.command.text])).toEqual(Array(3).fill([page.frames[0].key, "Which train?"]))
  await page.answer(2)
  expect(page.text()).toBe("And the fare?")
  expect(page.button("Send")!.disabled).toBe(false)
})

it("settles only the matching timed-out press while another chat is open", async () => {
  const page = await connectedReply()
  await page.timeout()
  await act(async () => page.deliver("unrelated"))
  expect(page.button("Try again")).toBeTruthy()
  await page.visit("two")
  await page.type("Reply", "Different trip")
  await page.answer(0)
  expect(page.text()).toBe("Different trip")
  await page.visit("one")
  expect(page.text()).toBe("And the fare?")
  expect(page.button("Try again")).toBeUndefined()
  expect(page.button("Send")!.disabled).toBe(false)
  expect(page.frames).toHaveLength(1)
})

it.each([false, true])("keeps a refused first reply separate from the next draft (late: %s)", async (late) => {
  const page = await connectedReply()
  if (late) await page.timeout()
  await page.answer(0, "refused")
  expect(page.text()).toBe("And the fare?")
  expect(document.body.textContent).toContain("wasn’t sent")
  expect(page.frames).toHaveLength(1)
  await page.press("Try again")
  expect(page.frames[1].key).not.toBe(page.frames[0].key)
  expect(page.frames[1].command.text).toBe("Which train?")
  await page.answer(1)
  expect(page.text()).toBe("And the fare?")
})

it("does not let a stale profile resolve the current draft", async () => {
  const page = await connectedReply()
  await page.timeout()
  page.client.state = { ...page.client.state, homeGeneration: page.client.state.homeGeneration + 1 }
  await page.answer(0)
  expect(page.button("Try again")).toBeTruthy()
  expect(page.text()).toBe("And the fare?")
})

it("accepts the original success even while a retry is waiting, without reinstating it on timeout", async () => {
  const page = await connectedReply()
  await page.timeout()
  await page.press("Try again")
  await page.answer(0)
  expect(page.button("Send")!.disabled).toBe(false)
  await page.timeout()
  expect(page.text()).toBe("And the fare?")
  expect(page.button("Discard copy")).toBeUndefined()
  expect(page.button("Send")!.disabled).toBe(false)
})

it("does not apply a late success to a replacement with identical words", async () => {
  const page = await connectedReply()
  await page.timeout()
  await page.press("Discard copy")
  await page.type("Reply", "Which train?")
  await page.press("Send")
  await page.timeout()
  await page.answer(0)
  expect(page.text()).toBe("Which train?")
  expect(page.button("Discard copy")).toBeTruthy()
  await page.answer(1)
  expect(page.text()).toBe("")
})

it("editing the next draft does not extend a prior reply beyond its own lifetime", async () => {
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    const page = await reply()
    page.run.mockImplementationOnce(() => new Promise(() => {}))
    await page.type("Reply", "Which train?")
    await page.press("Send")
    await page.type("Reply", "And the fare?")
    const next = await reply()
    clock.mockReturnValue(now + 60 * 86_400_000)
    await next.type("Reply", "And the weekend fare?")
    expect(next.button("Try again")).toBeTruthy()
    clock.mockReturnValue(now + 101 * 86_400_000)
    const later = await reply()
    expect(later.text()).toBe("And the weekend fare?")
    expect(later.button("Try again")).toBeUndefined()
    expect(later.button("Send")!.disabled).toBe(false)
    await later.press("Send")
    expect(later.run.mock.calls).toEqual([[expect.objectContaining({ text: "And the weekend fare?" })]])
  } finally { clock.mockRestore() }
})

it("anchors an undated saved reply to its original entry before retrying it", async () => {
  const start = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    const sent = { type: "thread.say", thread: "one", text: "Which train?", key: "old-press" }
    localStorage.setItem(WORDS_KEY, JSON.stringify({ key: "home-a", places: { "ask:thread:one": { at: start, value: { text: sent.text, sent } } } }))
    clock.mockReturnValue(start + 60 * 86_400_000)
    const page = await reply()
    let fail!: (error: Error) => void
    page.run.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    await page.press("Send")
    expect(page.run.mock.calls[0][0]).toEqual({ ...sent, at: start })
    await page.type("Reply", "And the fare?")
    await act(async () => fail(new Error("No answer")))
    expect(page.button("Try again")).toBeTruthy()
    clock.mockReturnValue(start + 101 * 86_400_000)
    const later = await reply()
    expect(later.button("Try again")).toBeUndefined()
    expect(later.text()).toBe("And the fare?")
    await later.press("Send")
    expect(later.run.mock.calls).toEqual([[expect.objectContaining({ text: "And the fare?" })]])
  } finally { clock.mockRestore() }
})

it("expires just the earlier reply in an open window, including after visiting another chat", async () => {
  const start = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    const first = await reply()
    first.run.mockImplementationOnce(() => new Promise(() => {}))
    await first.type("Reply", "Which train?")
    await first.press("Send")
    await first.type("Reply", "And the fare?")
    clock.mockReturnValue(start + 89 * 86_400_000)
    const page = await reply()
    expect(page.button("Try again")).toBeTruthy()
    await page.visit("two")
    clock.mockReturnValue(start + 91 * 86_400_000)
    await page.visit("one")
    expect(page.text()).toBe("And the fare?")
    expect(page.button("Try again")).toBeUndefined()
    await page.type("Reply", "And the weekend fare?")
    expect(page.button("Send")!.disabled).toBe(false)
    await page.press("Send")
    expect(page.run.mock.calls).toEqual([[expect.objectContaining({ text: "And the weekend fare?" })]])
  } finally { clock.mockRestore() }
})

it("prunes expired copies without renewing either draft when another box writes", () => {
  vi.useFakeTimers()
  const start = Date.now()
  const words = new Words("home-a")
  const sent = { type: "thread.say", thread: "one", text: "Which train?", key: "old-press", at: start }
  words.set("ask:thread:one", { text: sent.text, sent })
  vi.setSystemTime(start + 60 * 86_400_000)
  words.set("ask:thread:two", { text: "And the fare?", earlier: { ...sent, thread: "two" } })
  vi.setSystemTime(start + WORDS_MAX_AGE_MS)
  words.set("ask:home", { text: "Other draft" })
  expect(localStorage.getItem(WORDS_KEY)).not.toContain("old-press")
  expect(new Words("home-a").get("ask:thread:two")).toEqual({ text: "And the fare?" })
  vi.setSystemTime(start + 60 * 86_400_000 + WORDS_MAX_AGE_MS)
  expect(new Words("home-a").get("ask:thread:two")).toBeUndefined()
})

it("unlocks the next draft when the earlier reply expires on screen", async () => {
  vi.useFakeTimers()
  const earlier = { type: "thread.say", thread: "one", text: "Which train?", key: "old-press", at: Date.now() - 90 * 86_400_000 + 1_000 }
  new Words("home-a").set("ask:thread:one", { text: "And the fare?", earlier })
  const page = await reply()
  expect(page.button("Try again")).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(1_001) })
  expect(page.button("Try again")).toBeUndefined()
  expect(page.button("Send")!.disabled).toBe(false)
  expect(page.text()).toBe("And the fare?")
  expect(page.run).not.toHaveBeenCalled()
})

it("settles the first refusal even after a retry was held on this device", async () => {
  const page = await connectedReply()
  await page.timeout()
  await page.disconnect()
  await page.press("Try again")
  expect(page.run).toHaveBeenCalledTimes(2)
  expect(page.frames).toHaveLength(1)
  expect(document.body.textContent).toContain("didn’t confirm")
  await page.answer(0, "refused")
  expect(document.body.textContent).toContain("wasn’t sent")
  expect(page.text()).toBe("And the fare?")
  expect(page.client.words.get<{ earlier?: { key?: string } }>("ask:thread:one")?.earlier?.key).toBeUndefined()
  expect(page.frames).toHaveLength(1)
})

it("does not treat a late refusal as definitive after an actual redispatch", async () => {
  const page = await connectedReply()
  await page.timeout()
  await page.press("Try again")
  expect(page.frames[1].key).toBe(page.frames[0].key)
  await page.answer(0, "refused")
  await page.timeout()
  expect(page.text()).toBe("And the fare?")
  expect(document.body.textContent).toContain("didn’t confirm")
  await page.press("Try again")
  expect(page.frames[2].key).toBe(page.frames[0].key)
  await page.answer(1)
  expect(page.button("Send")!.disabled).toBe(false)
})

it("does not replay an expired reply after a long sleep", async () => {
  const page = await connectedReply()
  await page.disconnect()
  vi.setSystemTime(Date.now() + WORDS_MAX_AGE_MS + 1)
  await page.reconnect()
  expect(page.frames).toHaveLength(1)
  expect(page.text()).toBe("And the fare?")
  expect(page.button("Discard copy")).toBeUndefined()
})

it("does not replay or settle the previous home's message after a direct key change", async () => {
  const page = await connectedReply()
  await page.disconnect()
  await act(async () => {
    page.client.words.keep("home-b")
    page.client.words.set("ask:thread:one", { text: "A different trip" })
  })
  await page.reconnect()
  await page.answer(0)
  expect(page.frames).toHaveLength(1)
  expect(page.text()).toBe("A different trip")
  expect(page.button("Discard copy")).toBeUndefined()
})

it("drops the old press on a native profile switch while disconnected", async () => {
  const page = await connectedReply()
  const previous = page.client.words
  await page.disconnect()
  page.push({ type: "home.key", key: "home-b" })
  expect(page.client.words).not.toBe(previous)
  expect(page.client.words.key).toBe("home-b")
  expect(previous.get("ask:thread:one")).toBeUndefined()
  await act(async () => { page.client.words.set("ask:thread:one", { text: "Other plans" }) })
  await page.reconnect()
  await page.answer(0)
  expect(page.owners).toEqual(["home-a"])
  expect(page.client.words.get("ask:thread:one")).toEqual({ text: "Other plans" })
  expect(new Words("home-b").get("ask:thread:one")).toEqual({ text: "Other plans" })
})

it("keeps the original key on a reconnect replay and on a subsequent manual retry", async () => {
  const page = await connectedReply()
  await page.disconnect()
  await page.reconnect()
  expect(page.frames).toHaveLength(2)
  expect(page.frames[1]).toEqual(page.frames[0])
  expect(page.owners).toEqual(["home-a", "home-a"])
  await page.answer(1, "refused")
  expect(document.body.textContent).toContain("didn’t confirm")
  await page.press("Try again")
  expect(page.frames[2].key).toBe(page.frames[0].key)
  await page.answer(2)
  expect(page.text()).toBe("And the fare?")
})

const mail: FeedItem = { id: "gmail:a", connection_key: "work", app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Contract", at: Date.now(), reply_expected: true }

it("brings back an unsent Home reply when the window opens again", async () => {
  const first = await open(() => null)
  first.push({ type: "feed", items: [mail] } as Inbound)
  act(() => first.client.setReplyDraft("gmail:a", "Fine, go ahead"))
  const next = await open(() => null)
  expect(next.client.state.replyEdits).toEqual({ "gmail:a": "Fine, go ahead" })
})

const bots = (route: Route) => <Bots route={route} container={null} />
const newBot = (route: Route) => route.go({ area: "bots", page: "new" })
const words = "Watch flight prices to Vancouver every morning"

it("keeps New bot's words on Close", async () => {
  const page = await open(bots, newBot)
  await page.type("What should it do?", words)
  await page.press("Close")
  await page.go({ area: "bots", page: "new" })
  expect(page.field("What should it do?")!.value).toBe(words)
})

it("keeps New bot's words when it couldn't be made and the window closes", async () => {
  const source = new MockWork("live")
  source.run = () => Promise.reject(new Error("Couldn’t reach Remy"))
  const page = await open(bots, newBot, source)
  await page.type("What should it do?", words)
  await page.press([...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Create"))!.textContent!)
  expect(page.field("What should it do?")!.value).toBe(words)
  const next = await open(bots, newBot)
  expect(next.field("What should it do?")!.value).toBe(words)
})

it("starts New bot over once its words are gone", async () => {
  const page = await open(bots, newBot)
  await page.type("What should it do?", words)
  await page.type("Name", "Flighty")
  await page.type("What should it do?", "")
  await page.type("What should it do?", "Summarise my inbox every evening")
  expect(page.field("Name")!.value).not.toBe("Flighty")
})

const code = (page?: string) => (route: Route) => route.go({ area: "code", ...(page && { page }) } as Parameters<Route["go"]>[0])
const issues = (route: Route) => <Issues route={route} container={null} />
it("keeps an unsent issue in the project he typed it in, until he sends it or presses Escape", async () => {
  const [one, two] = new MockWork("live").read().projects
  projectChoice.set(one.id)
  await (await open(issues, code("issues"))).press("New issue")
  const first = await open(issues, code("issues"))
  await first.press("New issue")
  await first.type("New issue", "Fix login")
  projectChoice.set(two.id)
  expect((await open(issues, code("issues"))).field("New issue")?.value ?? "").toBe("")
  projectChoice.set(one.id)
  await open(issues, code("issues"))
  const box = document.querySelector<HTMLInputElement>('input[aria-label="New issue"]')!
  expect(box.value).toBe("Fix login")
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
  expect(document.querySelector('input[aria-label="New issue"]')).toBeNull()
  await open(issues, code("issues"))
  expect(document.querySelector('input[aria-label="New issue"]')).toBeNull()
})

it("keeps a reminder he hadn't saved, apart from the to-do's due date", async () => {
  const source = new MockWork("empty")
  const { id } = await source.run({ type: "issue.create", title: "Call mom", patch: { assignee: "me" } }) as { id: string }
  const todos = (route: Route) => <Issues route={route} container={null} todos />
  const card = (route: Route) => route.go({ area: "home", page: "todos", id })
  const page = await open(todos, card, source)
  await page.press("Remind me")
  await page.type("Reminder date", "2100-03-09")
  await page.type("Reminder time", "17:00")
  const next = await open(todos, card, source)
  expect([next.field("Reminder date")!.value, next.field("Reminder time")!.value, next.field("Due date")]).toEqual(["2100-03-09", "17:00", null])
  expect(source.read().issues.find((i) => i.id === id)!.remind_at).toBeUndefined()
  await next.press("Save")
  expect(source.read().issues.find((i) => i.id === id)!.remind_at).toBe(new Date(2100, 2, 9, 17).getTime())
  const last = await open(todos, card, source)
  expect(last.field("Reminder date")).toBeNull()
})

it("keeps a new project's name until he cancels it", async () => {
  const show = (route: Route) => <Create route={route} />
  const make = async () => {
    await act(async () => { [...document.querySelectorAll("button")].find((b) => b.querySelector(".lucide-folder"))!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=option]")].find((one) => one.textContent?.startsWith("New project"))!.click() })
  }
  const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')
  const page = await open(show, code())
  await make()
  await page.type("Project name", "Garden")
  const next = await open(show, code())
  if (!box()) await make()
  expect(box()!.value).toBe("Garden")
  await next.press("Cancel")
  await open(show, code())
  if (!box()) await make()
  expect(box()!.value).toBe("")
})

it("brings back what was in the Chat box, and keeps nothing once it's sent or emptied", async () => {
  const first = await open(() => null)
  act(() => first.client.setComposerDraft("Book a table"))
  const next = await open(() => null)
  expect(next.client.state.composerDraft).toBe("Book a table")
  expect(next.sent.some((message) => message.type === "request")).toBe(false)
  act(() => next.client.setComposerDraft(""))
  expect((await open(() => null)).client.state.composerDraft).toBe("")
})

it("shows nothing he typed to another home, or after he signs out", async () => {
  const first = await open(() => null)
  act(() => first.client.setComposerDraft("Private"))
  window.remyHomeKey = "home-b"
  expect((await open(() => null)).client.state.composerDraft).toBe("")
  window.remyHomeKey = "home-a"
  const again = await open(() => null)
  act(() => again.client.setComposerDraft("Private"))
  again.push({ type: "snapshot.clear" } as Inbound)
  expect(again.client.state.composerDraft).toBe("")
  expect((await open(() => null)).client.state.composerDraft).toBe("")
})

it("keeps what he typed while his sign-in was checked, once the Mac says whose home it is", async () => {
  window.remyHomeKey = null
  const first = await open(() => null)
  act(() => first.client.setComposerDraft("Book a table"))
  expect(localStorage.length).toBe(0)
  first.push({ type: "home.key", key: "home-a" })
  expect(first.client.state.composerDraft).toBe("Book a table")
  window.remyHomeKey = "home-a"
  expect((await open(() => null)).client.state.composerDraft).toBe("Book a table")
})

const fact: Fact = { id: "f1", text: "Likes tea", kind: "preference", source: "learned", at: Date.now() } as Fact
it("shows an unsaved memory edit again, his to save or put back", async () => {
  const facts = { type: "memory", facts: [fact], learning: true } as Inbound
  const first = await open(() => <Memory />)
  first.push(facts)
  await first.press("Edit “Likes tea”")
  await first.type("Edit fact", "Likes green tea")
  const next = await open(() => <Memory />)
  next.push(facts)
  expect(document.body.textContent).toContain("Likes green tea")
  expect(document.body.textContent).toContain("Not saved yet")
  expect(next.sent.some((message) => message.type === "memory.update")).toBe(false)
  await next.press("Undo")
  expect(document.body.textContent).not.toContain("green tea")
  const last = await open(() => <Memory />)
  last.push(facts)
  expect(document.body.textContent).not.toContain("Not saved yet")
  await last.press("Edit “Likes tea”")
  await last.type("Edit fact", "Likes green tea")
  const saved = await open(() => <Memory />)
  saved.push({ ...facts, facts: [{ ...fact, text: "Likes green tea" }] } as Inbound)
  expect(document.body.textContent).not.toContain("Not saved yet")
})

it("keeps an answer to a caller's question", async () => {
  const call: PhoneCall = { id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", state: "live", at: Date.now(), answered_at: Date.now(), questions: [{ id: "q1", text: "Is 7:30 OK?", expires_at: Date.now() + 60_000 }] }
  const phone: Phone = { number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 0, calls: [call], requests: [] }
  const show = async () => {
    const page = await open(() => <PhoneCards />)
    page.push({ type: "features", types: ["phone.v1"] } as Inbound)
    page.push({ type: "connection", state: "online" })
    const asked = page.sent.filter((message) => message.type === "phone.get").at(-1) as { id: string }
    page.push({ type: "phone", id: asked.id, phone } as Inbound)
    return page
  }
  await (await show()).type("Answer: Is 7:30 OK?", "Yes, bo")
  const next = await show()
  expect(next.field("Answer: Is 7:30 OK?")!.value).toBe("Yes, bo")
  expect(next.sent.some((message) => message.type === "phone.call.reply")).toBe(false)
})

const tea = { id: "tea", title: "Tea", start: new Date(2026, 11, 16, 10), end: new Date(2026, 11, 16, 11), color: "blue" as const, calendarId: "remy" }
function Details({ change, event = tea, draft }: { change?: (event: object) => void; event?: typeof tea; draft?: boolean }) {
  const { words } = useClient()
  return (
    <HomeEventDetails.Provider value={{ requestDelete: () => {}, offline: () => false, guests: () => undefined, words }}>
      <CalendarProvider defaultEvents={[event]} createEvent={() => null}><EventDetailPanel event={event} onEventChange={change} onTitlePreview={draft ? change : undefined} /></CalendarProvider>
    </HomeEventDetails.Provider>
  )
}

it("keeps an event's place he hadn't finished, and saves it only when he says so", async () => {
  const change = vi.fn()
  await (await open(() => <Details change={change} />)).type("Location", "12 Oak St")
  const next = await open(() => <Details change={change} />)
  expect(change).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain("12 Oak St")
  await next.press("Save")
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "tea", location: "12 Oak St" }))
  await open(() => <Details change={change} />)
  expect(document.body.textContent).not.toContain("Not saved yet")
})

it("keeps an event's place typed as the connection drops, until it can be saved", async () => {
  const first = await open(() => <Details change={vi.fn()} />)
  await first.type("Location", "12 Oak St")
  await open(() => <Details />)
  expect(document.body.textContent).toContain("12 Oak St")
  expect(document.body.textContent).toContain("Not saved yet")
  expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Save")).toBe(false)
  const change = vi.fn()
  const next = await open(() => <Details change={change} />)
  await next.press("Save")
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ location: "12 Oak St" }))
})

it("keeps an event's description he hadn't finished, on that event only", async () => {
  const change = vi.fn()
  const first = await open(() => <Details change={change} />)
  await act(async () => { first.field("Description")!.click() })
  await first.type("Description", "Bring biscuits")
  await open(() => <Details change={change} event={{ ...tea, id: "coffee" }} />)
  expect(document.body.textContent).not.toContain("Bring biscuits")
  const next = await open(() => <Details change={change} />)
  expect(document.body.textContent).toContain("Bring biscuits")
  await next.press("Undo")
  expect(document.body.textContent).not.toContain("Bring biscuits")
  expect(change).not.toHaveBeenCalled()
})

it("hands every keystroke of a new event's place to its draft", async () => {
  const change = vi.fn()
  const page = await open(() => <Details change={change} draft />)
  await page.type("Location", "12 Oak")
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ location: "12 Oak" }))
  await open(() => <Details change={change} />)
  expect(document.body.textContent).not.toContain("Not saved yet")
})

it("says when a drawn event is typed into, and when it's stored", async () => {
  const edits: (string | undefined)[] = [], api = {} as { calendar: ReturnType<typeof useCalendar> }
  function Probe() { api.calendar = useCalendar(); return null }
  await open(() => <CalendarProvider defaultEvents={[]} createEvent={(range) => ({ ...tea, id: "drawn", title: "", ...range })} onDraftEdit={(event) => { edits.push(event?.title) }}><Probe /></CalendarProvider>)
  act(() => { api.calendar.startEventDraft({ start: tea.start, end: tea.end }) })
  expect(edits).toEqual([])
  act(() => api.calendar.updateEventDraft({ ...api.calendar.eventDraft!, title: "Dentist" }))
  act(() => { api.calendar.updateEvent({ ...api.calendar.eventDraft!, title: "Dentist" }) })
  expect(edits).toEqual(["Dentist", undefined])
})

it("keeps a new event until he cancels it", async () => {
  const page = () => open(() => <CalendarProvider defaultEvents={[]} createEvent={() => null}><QuickEvent><NewEventButton /></QuickEvent></CalendarProvider>)
  const first = await page()
  await first.press("New event")
  await first.type("Event title and time", "Dentist Friday at 3")
  const next = await page()
  expect(next.field("Event title and time")).toBeNull()
  await next.press("New event")
  expect(next.field("Event title and time")!.value).toBe("Dentist Friday at 3")
  await next.press("Cancel")
  await next.press("New event")
  expect(next.field("Event title and time")!.value).toBe("")
})

it("keeps what he wants to find a time for until he asks for it", async () => {
  const page = async () => {
    const opened = await open(() => <CalendarRail />)
    opened.push({ type: "connection", state: "online" })
    await opened.press("Find a time")
    return { ...opened, box: () => document.querySelector<HTMLInputElement>('[placeholder^="30 min"]')! }
  }
  const first = await page()
  first.box().setAttribute("aria-label", "Find")
  await first.type("Find", "an hour with Dana")
  const next = await page()
  expect(next.box().value).toBe("an hour with Dana")
  expect(next.sent.some((message) => message.type === "request")).toBe(false)
  await next.press("Find")
  expect(next.box().value).toBe("")
  expect((await page()).box().value).toBe("")
})

it("keeps his changes to a message Remy suggested", async () => {
  const offer = { id: "deck", kind: "offer", title: "Send the deck", at: 1, offer: { label: "Send", request: "Send the deck" }, draft: { app: "slack", to: [{ name: "Sam" }], text: "Here it is" } }
  const page = async () => {
    const opened = await open(() => <DetailHost container={document.body} go={() => {}} />)
    opened.push({ type: "suggestions", suggestions: [offer] } as Inbound)
    act(() => openDetail({ kind: "suggestion", id: "deck" }))
    return opened
  }
  await (await page()).type("Message", "Here it is, Sam")
  const next = await page()
  expect(next.field("Message")!.value).toBe("Here it is, Sam")
  expect(next.sent.some((message) => message.type === "suggestion.act")).toBe(false)
  await next.type("Message", "")
  expect((await page()).field("Message")!.value).toBe("")
})

it("keeps his changes to a fact from a note while he picks the same words", async () => {
  const note: Note = { id: "n1", version: 1, title: "Trip", body: "Dana likes tea", links: [], createdAt: 1, editedAt: 1, pinned: false, trashed: false }
  const page = async (to: number) => {
    const book = new Notebook("s", async () => ({ notes: [note] }) as never)
    await book.load()
    const opened = await open(() => <NoteDocument note={note} book={book} openNote={() => {}} localGraph={() => {}} reviewFacts={() => {}} />)
    opened.push({ type: "features", types: ["memory.remember"] } as Inbound)
    opened.push({ type: "connection", state: "online" })
    act(() => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-content")!)!.dispatch({ selection: { anchor: 0, head: to } }))
    await opened.press("Remember this")
    return opened
  }
  await (await page(14)).type("Fact preview", "Dana likes green tea")
  const next = await page(14)
  expect(next.field("Fact preview")!.value).toBe("Dana likes green tea")
  expect(next.sent.some((message) => message.type === "memory.remember")).toBe(false)
  expect((await page(4)).field("Fact preview")!.value).toBe("Dana")
  await (await page(14)).press("Cancel")
  expect((await page(14)).field("Fact preview")!.value).toBe("Dana likes tea")
})

it("keeps a phone setting he hadn't saved", async () => {
  const phone: Phone = { number: "+14155550100", owner_name: "Sam", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 0, calls: [], requests: [] }
  const page = async () => {
    const opened = await open(() => <PhoneSettings />)
    opened.push({ type: "features", types: ["phone.v1"] } as Inbound)
    opened.push({ type: "connection", state: "online" })
    opened.push({ type: "phone", id: (opened.sent.filter((message) => message.type === "phone.get").at(-1) as { id: string }).id, phone } as Inbound)
    await opened.press("Name Remy gives: change")
    return opened
  }
  await (await page()).type("Name Remy gives", "Sam R")
  const next = await page()
  expect(next.field("Name Remy gives")!.value).toBe("Sam R")
  expect(next.sent.some((message) => message.type === "phone.set")).toBe(false)
})

it("keeps a message to a coding task, also while it's on its way", async () => {
  let answer = (_: unknown) => {}
  const mac = { harness: true, folders: [store], threads: [{ ...task, id: "cart" }], codex: "ready", claude: "unavailable", modes: ["ask"], revision: 1 }
  const page = async () => {
    const code = new LocalCode(((request: { command?: { type: string } }) => request.command?.type === "message" ? new Promise((done) => { answer = done }) : Promise.resolve(mac)) as never)
    const opened = await open(() => null)
    code.bindHome(opened.client)
    await act(() => code.send({ type: "refresh" }))
    const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
    await act(async () => root.render(<Composer client={code} threadId="cart" />))
    const { type } = opened
    return { ...opened, type, away: () => { act(() => root.unmount()); el.remove() } }
  }
  const first = await page()
  await first.type("Message", "Use blue")
  first.away()
  const next = await page()
  expect(next.field("Message")!.value).toBe("Use blue")
  await act(async () => { next.button("Send")!.click() })
  expect(next.field("Message")!.value).toBe("")
  next.away()
  const again = await page()
  expect(again.field("Message")!.value).toBe("Use blue")
  await act(async () => { again.button("Send")!.click() })
  await act(async () => { answer({ ...mac, revision: 2 }) })
  again.away()
  expect((await page()).field("Message")!.value).toBe("")
})

it("shows a coding task's unsent words once the Mac says whose home it is", async () => {
  const unsent = async () => { const page = await open(() => null), code = new LocalCode((() => new Promise(() => {})) as never); code.bindHome(page.client); return { page, code } }
  const first = await unsent()
  first.code.kept.save!({ cart: "Use blue" })
  window.remyHomeKey = null
  const { page, code } = await unsent()
  const restore = vi.fn()
  code.kept.view = { restore, signingIn: () => {}, unsent: () => {}, sent: () => {} }
  code.kept.drafts = { basket: "Use red" }
  page.push({ type: "home.key", key: "home-a" })
  expect(restore).toHaveBeenCalledExactlyOnceWith("cart", "Use blue")
  expect(code.kept.drafts).toEqual({ cart: "Use blue", basket: "Use red" })
})

it("drops the words of an email he said yes to before the window closed, but not of one that was turned down", async () => {
  const email = (id: string): Request => ({ id, agent: "juno", kind: "send", title: "Reply to " + id, yes: "Send", at: 0, facts: [{ label: "Message", value: "Hello" }], mail: { edit: "Message" } })
  const window = (requests: Request[], words = new Words("home-a")) => {
    const fails: ((error: Error) => void)[] = [], work: Work = { ...emptyWork, requests }
    const source: WorkSource = { read: () => work, subscribe: () => () => {}, run: () => new Promise((_, fail) => fails.push(fail)), entries: () => undefined, open: () => () => {}, workspace: async () => ({}) }
    let kept = words
    return { store: new WorkStore(source, () => {}, undefined, () => kept), fails, signOut: () => { kept = forgetWords(kept) } }
  }
  const first = window([email("mike"), email("ana")])
  for (const id of ["mike", "ana"]) first.store.edit(email(id), "Hi " + id)
  void first.store.run({ type: "request.answer", request: "mike", yes: true, text: "Hi mike" })
  const refused = first.store.run({ type: "request.answer", request: "ana", yes: true, text: "Hi ana" })
  expect(window([]).store.read().requests).toEqual([])
  expect(window([email("mike")]).store.read().requests).toMatchObject([{ id: "mike", edited: "Hi mike" }])
  first.fails[1](Object.assign(new Error("No"), { code: "refused" }))
  await refused
  expect(window([]).store.read().requests).toMatchObject([{ id: "ana", edited: "Hi ana" }])

  const out = window([email("mike")])
  const late = out.store.run({ type: "request.answer", request: "mike", yes: true, text: "Hi mike" })
  out.signOut()
  out.fails[0](Object.assign(new Error("No"), { code: "refused" }))
  await late
  expect(window([]).store.read().requests).toEqual([])
  expect(localStorage.length).toBe(0)
})

it("keeps a message waiting for Codex while the window closes, and drops one that went after he left Code", async () => {
  const mac = { folders: [{ id: "store", name: "Store", path: "/work/store", mode: "ask", branch: "main" }], threads: [{ id: "cart", folderId: "store", title: "Cart", branch: "fix/cart", status: "completed", steps: [] }], codex: "starting", claude: "unavailable", modes: ["ask"], revision: 1 }
  let answer = (_: unknown) => {}, state: object = mac
  const page = async () => {
    const code = new LocalCode(((request: { command?: { type: string } }) => request.command?.type === "send" ? new Promise((done) => { answer = done }) : Promise.resolve(state)) as never)
    const opened = await open(() => null)
    code.bindHome(opened.client)
    await act(() => code.send({ type: "refresh" }))
    const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
    await act(async () => root.render(<CodeWorkspace client={code} />))
    return { ...opened, code, away: () => { act(() => root.unmount()); el.remove() } }
  }
  const send = (page: { button: (name: string) => HTMLButtonElement | undefined }) => act(async () => { page.button("Send")!.click() })
  const first = await page()
  await first.type("Task", "Use blue")
  await send(first)
  first.away()
  // Code opened again in the same window, with the message still waiting.
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  await act(async () => root.render(<CodeWorkspace client={first.code} />))
  expect(new Words("home-a").all("code:")).toEqual([["thread:cart", "Use blue"]])
  act(() => root.unmount())
  el.remove()
  state = { ...mac, codex: "ready", revision: 2 }
  const next = await page()
  expect(next.field("Task")!.value).toBe("Use blue")
  await send(next)
  next.away()
  await act(async () => { answer({ ...mac, codex: "ready", revision: 3 }) })
  const last = await page()
  expect(last.field("Task")!.value).toBe("")
  last.away()
})

/** People, with the contacts he saved handed to it as the window does. */
function Contacts({ route, source }: { route: Route; source: MockWork }) {
  const work = useWork(), client = useClient()
  client.contacts.keep(work.contacts, source.photo)
  return <People route={route} container={document.body} />
}
const people = (start: { page: string; id?: string }, source = new MockWork("live"), run?: typeof source.run) => {
  if (run) source.run = run
  return open((route) => <Contacts route={route} source={source} />, (route) => route.go({ area: "contacts", ...start } as Parameters<Route["go"]>[0]), source)
}
const waiting = () => new Words("home-a").all("contact:")

it("keeps a new contact, its picture too, until he saves or cancels it", async () => {
  const page = await people(newContact)
  await page.type("Name", "Nadia Osei")
  await page.type("Company", "Harbour Books")
  await page.type("Email", "nadia@")
  await page.type("Company", "")
  const file = document.querySelector<HTMLInputElement>("input[type=file]")!
  Object.defineProperty(file, "files", { value: [new File(["x"], "nadia.png", { type: "image/png" })], configurable: true })
  await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })) })
  await page.settle()
  const next = await people(newContact)
  expect(["Name", "Company", "Email"].map((name) => next.field(name)!.value)).toEqual(["Nadia Osei", "", "nadia@"])
  expect(next.button("Change picture")).toBeDefined()
  await next.type("Email", "nadia@example.com")
  await next.press("Save")
  await next.settle()
  expect(next.source.read().contacts!.filter((c) => c.name === "Nadia Osei")).toMatchObject([{ emails: [{ value: "nadia@example.com" }], photo: expect.any(Number) }])
  expect(waiting()).toEqual([])
  const again = await people(newContact)
  expect(again.field("Name")!.value).toBe("")
  await again.type("Name", "Sam Reyes")
  await again.press("Cancel")
  expect(waiting()).toEqual([])
})

it("keeps what he changed about someone he saved, on that contact only", async () => {
  const [one, other] = new MockWork("live").read().contacts!
  const page = await people({ page: "edit", id: one.id })
  await page.type("Name", "Someone Else")
  await page.type("Job title", "")
  expect((await people({ page: "edit", id: other.id })).field("Name")!.value).toBe(other.name)
  const next = await people({ page: "edit", id: one.id })
  expect([next.field("Name")!.value, next.field("Job title")!.value]).toEqual(["Someone Else", ""])
  await next.press("Save")
  await next.settle()
  expect(next.source.read().contacts!.find((c) => c.id === one.id)!.name).toBe("Someone Else")
  expect(waiting()).toEqual([])
})

it("keeps what he adds to someone he knows only from mail, apart from a new contact", async () => {
  const add = { ...newContact, id: "email:sam@example.com" }
  await (await people(add)).type("Name", "Sam Reyes")
  expect((await people(newContact)).field("Name")!.value).toBe("")
  expect((await people(add)).field("Name")!.value).toBe("Sam Reyes")
})

it("adds a contact once, and calls a change saved, when the window closed before the answer", async () => {
  const pressed: unknown[] = []
  const lost: MockWork["run"] = (command) => { pressed.push(command); return new Promise(() => {}) }
  const page = await people(newContact, undefined, lost)
  await page.type("Name", "Nadia Osei")
  await page.press("Save")
  const next = await people(newContact, undefined, lost)
  expect(pressed).toHaveLength(1)
  expect(next.field("Name")!.value).toBe("Nadia Osei")
  await next.press("Save")
  expect(pressed[1]).toEqual(pressed[0])
  shut()
  localStorage.clear()

  const [one] = new MockWork("live").read().contacts!, source = new MockWork("live"), run = source.run
  const edit = await people({ page: "edit", id: one.id }, source, (command) => { void run(command); return new Promise(() => {}) })
  await edit.type("Name", "Someone Else")
  await edit.press("Save")
  await edit.settle()
  const later = await people({ page: "edit", id: one.id }, source, run)
  expect(later.field("Name")!.value).toBe("Someone Else")
  expect(waiting()).toEqual([])
})
