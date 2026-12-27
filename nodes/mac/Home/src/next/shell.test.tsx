// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import { EditorView } from "@codemirror/view"
import { Notebook, type Note, type NotesRequest, type NotesReply } from "@/bridge/notes"
import { viewRoom } from "@/lib/room"
import { RemyClient } from "@/bridge/client"
import { FRAME_KEY } from "@/bridge/snapshot"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { toast } from "sonner"
import { latestChat } from "./dock"
import { newContact } from "./contact-edit"
import { addDevice, newChat, Route, threadPlace, type Area } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ ask, decisions, working }: Record<string, React.ReactNode>) => <>{ask}{decisions}{working}</> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => null }))

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); vi.useRealTimers() })

async function open({ native = false } = {}) {
  vi.useFakeTimers()
  const source = new MockWork("live"), route = new Route(), errors: string[] = []
  const send = vi.fn()
  const client = new RemyClient({ send, subscribe: () => () => {} })
  vi.spyOn(client, "stopRun").mockResolvedValue(true as never)
  const store = new WorkStore(source, (message) => errors.push(message))
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><NextShell native={native} route={route} /></WorkProvider></RemyProvider></TooltipProvider>))
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const button = (name: string | RegExp, within: ParentNode = el) => {
    const found = [...within.querySelectorAll("button")].find((b) => { const n = b.getAttribute("aria-label") ?? b.textContent ?? ""; return typeof name === "string" ? n === name : name.test(n) })
    if (!found) throw new Error("no button " + name)
    return found
  }
  const press = async (key: string) => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true })) }) }
  return { el, client, source, route, errors, send, pass, button, press }
}
/** An answered card can't be reached any more from that moment, and is gone once its row has closed. */
async function leaves(card: () => Element | null, pass: (ms: number) => Promise<void>) {
  expect(card()?.closest("[inert]")).toBeTruthy()
  await pass(600)
  expect(card()).toBeNull()
}
const mike = 'article[aria-label="Send to Mike Alvarez"]'
/** Everything about a request is in the card its row opens. */
async function openCard(el: HTMLElement, pass: (ms: number) => Promise<void>) {
  await act(async () => el.querySelector<HTMLElement>(`main ${mike} [data-press-row]`)!.click())
  await pass(600)
  return () => document.querySelector("[role=dialog] " + mike)
}
async function type(box: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

it("starts coding from Home and keeps it going while he is somewhere else", async () => {
  const { el, source, route, pass, press } = await open()
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box, "fix the flaky test in remy")
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })) })
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  await pass(500)
  const place = route.read()
  expect(place).toMatchObject({ area: "code", page: "chat" })
  expect(source.read().threads.find((t) => t.id === place.id)).toMatchObject({ project: "remy", agent: "patch", state: "running" })
  await press("4")
  expect(route.read().area).toBe("bots")
  await pass(16_000)
  expect(source.read().threads.find((t) => t.id === place.id)?.state).toBe("needs_you")
  await press("3")
  expect(route.read()).toEqual(place)
})

it.each(["Today", "New chat"])("keeps the next draft on %s when an earlier Home question starts", async (where) => {
  const { el, source, route, pass, button } = await open()
  const box = () => el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box(), "When is the workshop?")
  await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  if (where === "New chat") await act(async () => button("New chat").click())
  await type(box(), "Who is bringing the materials?")
  await pass(500)
  expect(source.read().threads.filter((t) => t.title === "When is the workshop?")).toHaveLength(1)
  expect(route.read()).toEqual(where === "New chat" ? newChat : { area: "home" })
  expect(box().value).toBe("Who is bringing the materials?")
})

it("opens only the second chat when he leaves New chat and starts another before the first arrives", async () => {
  const { el, client, source, route, pass, button } = await open()
  const start = async (text: string) => {
    await act(async () => button("New chat").click())
    const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
    await type(box, text)
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  }
  source.delay = 500
  await start("When is the workshop?")
  await act(async () => button("Today").click())
  await pass(250)
  await start("Where is the library?")
  await pass(300)
  expect(source.read().threads[0].title).toBe("When is the workshop?")
  expect(route.read()).toEqual(newChat)
  expect(client.words.get("ask:new")).toMatchObject({ going: { text: "Where is the library?" } })
  await pass(300)
  const latest = source.read().threads[0]
  expect(latest.title).toBe("Where is the library?")
  expect(route.read()).toEqual(threadPlace(latest))
})

it("keeps a mention-only draft focused when the previous question starts", async () => {
  const { el, route, pass, button } = await open()
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  const enter = () => act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await type(box, "When is the workshop?")
  await enter()
  await type(box, "@Renew")
  await enter()
  expect(box.value).toBe("")
  await pass(500)
  expect(route.read()).toEqual({ area: "home" })
  expect(button("Remove Renew car registration")).toBeDefined()
  expect(document.activeElement).toBe(box)
  await type(box, "What is the deadline?")
  expect(box.value).toBe("What is the deadline?")
})

it("doesn't leave Devices when a question from New chat starts", async () => {
  const { el, route, pass, press } = await open()
  await press("n")
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box, "When is the workshop?")
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await press("8")
  await pass(500)
  expect(route.read()).toEqual({ area: "devices" })
})

it("goes on with his latest chat from Ask Remy, and adds no second box where one is in front of him", async () => {
  const { el, source, route, pass, button, press } = await open()
  const latest = latestChat(source.read())!
  const panel = () => el.querySelector<HTMLElement>('aside[aria-label="Remy"]')
  const reply = () => el.querySelector<HTMLTextAreaElement>('main [data-shell="home"] textarea[aria-label="Reply"]')!
  await type(el.querySelector<HTMLTextAreaElement>("main textarea")!, "move it to Friday")
  await act(async () => button(/Ask Remy$/).click())
  await pass(500)
  expect(route.read()).toEqual(threadPlace(latest))
  expect(panel()).toBeNull()
  expect(reply().value).toBe("move it to Friday")
  expect(document.activeElement).toBe(reply())

  await act(async () => reply().blur())
  await press("j")
  expect(panel()).toBeNull()
  expect(document.activeElement).toBe(reply())

  await act(async () => route.go({ area: "calendar" }))
  await press("j")
  await pass(500)
  const beside = () => panel()!.querySelector<HTMLTextAreaElement>("textarea")!
  expect(beside().value).toBe("move it to Friday")
  await type(beside(), "move it to Monday")
  await act(async () => route.go(threadPlace(latest)))
  expect(panel()).toBeNull()
  expect(reply().value).toBe("move it to Monday")

  await act(async () => route.go({ area: "calendar" }))
  expect(beside().value).toBe("move it to Monday")
  await act(async () => button("New chat", panel()!).click())
  expect(beside().value).toBe("")
  expect(beside().getAttribute("aria-label")).toBe("Ask Remy")
}, 30_000)

it("gives the cursor back after search, or to what he picked in it", async () => {
  const { el, route, pass, press } = await open()
  const search = async (row?: string) => {
    await press("k")
    await pass(300)
    expect(document.activeElement).toBe(document.querySelector("[cmdk-input]"))
    if (row) await act(async () => document.querySelector<HTMLElement>(`[cmdk-item][data-value="${row}"]`)!.click())
    else await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
    await pass(500)
    expect(document.querySelector("[cmdk-input]")).toBeNull()
  }
  const page = el.querySelector("main")
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  box.focus()
  await search()
  expect(document.activeElement).toBe(box)
  await search("Toggle appearance dark light")
  expect(document.activeElement).toBe(box)

  await search("go Bots")
  expect(route.read().area).toBe("bots")
  expect(document.activeElement).toBe(page)
  await search("Ask Remy about this")
  const beside = el.querySelector<HTMLTextAreaElement>('aside[aria-label="Remy"] textarea')!
  expect(document.activeElement).toBe(beside)
  beside.blur()
  await search("Ask Remy about this")
  expect(document.activeElement).toBe(beside)
  await search("Issues list")
  expect(route.read().area).toBe("code")
  expect(document.activeElement).toBe(page)
  await search("New chat task")
  expect(route.read()).toMatchObject({ area: "home", page: "new" })
  expect(document.activeElement).toBe(el.querySelector('[data-shell="home"] textarea'))
}, 30_000)

it("leaves words typed in the panel in front of him when his chats arrive after them", async () => {
  const { el, source, pass, press, route } = await open()
  const all = source.read().threads
  await act(async () => { route.go({ area: "calendar" }); source["set"]({ threads: [] }) })
  await press("j")
  await pass(500)
  const beside = () => el.querySelector<HTMLTextAreaElement>('aside[aria-label="Remy"] textarea')!
  await type(beside(), "am I free on Friday?")
  await act(async () => source["set"]({ threads: all }))
  expect(beside().value).toBe("am I free on Friday?")
  expect(beside().getAttribute("aria-label")).toBe("Ask Remy")
}, 30_000)

it("leaves Home's words where they are when the chat still holds a reply nothing answered", async () => {
  const { el, source, pass, press, route } = await open()
  const chat = latestChat(source.read())!
  const box = () => el.querySelector<HTMLTextAreaElement>("main textarea:not([hidden])")!
  const enter = async () => { await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) }); await pass(500) }
  await act(async () => route.go(threadPlace(chat)))
  await pass(500)
  source.failing = true
  await type(box(), "move it to Friday")
  await enter()
  await act(async () => route.go({ area: "home" }))
  await pass(500)
  const home = () => el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask Remy"]')!
  await type(home(), "and book the room")
  await press("j")
  await pass(500)
  expect(route.read()).toEqual(threadPlace(chat))
  expect([...el.querySelectorAll("textarea")].map((t) => t.value)).toContain("move it to Friday")
  await act(async () => route.go({ area: "home" }))
  await pass(500)
  expect(home().value).toBe("and book the room")
}, 30_000)

it("drops a chat from the panel once it is a bot's", async () => {
  const { el, source, pass, press, route } = await open()
  await act(async () => route.go({ area: "calendar" }))
  await press("j")
  await pass(500)
  const first = latestChat(source.read())!
  await act(async () => source["set"]({ threads: source.read().threads.map((t) => (t.id === first.id ? { ...t, agent: "scout" } : t)) }))
  const next = latestChat(source.read())
  expect(next?.id).not.toBe(first.id)
  const panel = el.querySelector('aside[aria-label="Remy"]')!
  expect(panel.textContent).not.toContain(first.title)
}, 30_000)

it("brings back the words of a new chat when the panel is opened again", async () => {
  const { el, pass, press, button, route } = await open()
  await act(async () => route.go({ area: "calendar" }))
  await press("j")
  await pass(500)
  const beside = () => el.querySelector<HTMLTextAreaElement>('aside[aria-label="Remy"] textarea')!
  await act(async () => { button("New chat", el.querySelector('aside[aria-label="Remy"]')!).click() })
  await type(beside(), "am I free on Friday?")
  await press("j")
  await pass(500)
  await press("j")
  await pass(500)
  expect(beside().value).toBe("am I free on Friday?")
}, 30_000)

/** The app before his chats have arrived, and what it sends once they do. */
async function opening() {
  const app = await open()
  const { threads } = app.source.read()
  const run = vi.spyOn(app.source, "run")
  await act(async () => app.source["set"]({ loading: true, threads: [] }))
  const ready = async () => { await act(async () => app.source["set"]({ loading: false, threads })); await app.pass(500) }
  const enter = async (box: HTMLTextAreaElement) => { await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) }) }
  const sent = () => run.mock.calls.map(([command]) => command)
  return { ...app, ready, enter, sent }
}

it("keeps Ask Remy pressed from Home while opening on Home's box, and sends the early Enter once", async () => {
  const { el, route, button, ready, enter, sent } = await opening()
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box, "what is due this week")
  await enter(box)
  await act(async () => button(/Ask Remy$/).click())
  expect(route.read()).toEqual({ area: "home" })
  expect(el.querySelector('aside[aria-label="Remy"]')).toBeNull()
  expect(document.activeElement).toBe(box)
  expect(sent()).toEqual([])
  await ready()
  expect(sent()).toEqual([expect.objectContaining({ type: "thread.start", text: "what is due this week" })])
}, 30_000)

it("keeps a pending Home question out of a cached chat while syncing", async () => {
  const { el, route, source, button, pass } = await open()
  const run = vi.spyOn(source, "run")
  expect(latestChat(source.read())).toBeDefined()
  await act(async () => source["set"]({ syncing: true }))
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box, "what is due this week")
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await act(async () => button(/Ask Remy$/).click())
  expect(route.read()).toEqual({ area: "home" })
  expect(document.activeElement).toBe(box)
  expect(run).not.toHaveBeenCalled()
  await act(async () => source["set"]({ syncing: false }))
  await pass(500)
  expect(run.mock.calls.map(([command]) => command)).toEqual([expect.objectContaining({ type: "thread.start", text: "what is due this week" })])
})

it("waits for him to send an early Enter once he has left its box", async () => {
  const { el, pass, press, ready, enter, sent } = await opening()
  const home = () => el.querySelector<HTMLTextAreaElement>('main textarea[aria-label="Ask Remy"]')!
  await type(home(), "what is due this week")
  await enter(home())
  await press("3")
  await pass(500)
  await ready()
  await press("1")
  await pass(500)
  expect(home().value).toBe("what is due this week")
  expect(sent()).toEqual([])
  await enter(home())
  expect(sent()).toEqual([expect.objectContaining({ type: "thread.start", text: "what is due this week" })])
}, 30_000)

it("doesn't send an early Enter from a panel he closed", async () => {
  const { el, route, pass, press, ready, enter, sent } = await opening()
  const beside = () => el.querySelector<HTMLTextAreaElement>('aside[aria-label="Remy"] textarea')!
  await act(async () => route.go({ area: "calendar" }))
  await press("j")
  await pass(500)
  await type(beside(), "am I free on Friday?")
  await enter(beside())
  await press("j")
  await pass(500)
  await ready()
  await press("j")
  await pass(500)
  expect(beside().value).toBe("am I free on Friday?")
  expect(sent()).toEqual([])
}, 30_000)

it("keeps his words when sending fails", async () => {
  const { el, source, route, errors, pass } = await open()
  source.failing = true
  const box = el.querySelector<HTMLTextAreaElement>("main textarea")!
  await type(box, "what is due this week")
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  await pass(500)
  expect(errors).toEqual(["Remy didn’t answer. Try again."])
  expect(box.value).toBe("what is due this week")
  expect(route.read()).toEqual({ area: "home" })

  const run = vi.spyOn(source, "run")
  const enter = async () => { await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) }); await pass(500) }
  await enter()
  await enter()
  await type(box, "what is due next week")
  await enter()
  const keys = run.mock.calls.map(([command]) => (command as { key?: string }).key)
  expect(keys[0]).toBeTruthy()
  expect(keys[1]).toBe(keys[0])
  expect(keys[2]).not.toBe(keys[0])
})

it("leaves the search box open on words he typed while a question was still going", async () => {
  const { source, route, press } = await open()
  const started: ((value: { id: string }) => void)[] = []
  const run = vi.spyOn(source, "run").mockImplementation(() => new Promise((done) => { started.push(done as never) }))
  const box = () => document.querySelector<HTMLInputElement>("[cmdk-input]")
  const write = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box()!, text)
    box()!.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const ask = () => act(async () => { [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((o) => o.textContent!.startsWith("Ask Remy “"))!.click() })
  await press("k")
  await write("what is due this week")
  await ask()
  await write("what is due next week")
  await act(async () => started[0]({ id: "first" }))
  expect(box()?.value).toBe("what is due next week")
  expect(route.read()).toEqual({ area: "home" })
  await ask()
  expect(run).toHaveBeenCalledTimes(2)
  await act(async () => started[1]({ id: "second" }))
  expect(box()).toBeNull()
  expect(route.read()).toMatchObject({ page: "chat", id: "second" })
})

it("runs the row that search shows as chosen, and keeps asking Remy one press away", async () => {
  const { source, route, pass, press } = await open()
  const run = vi.spyOn(source, "run")
  const box = () => document.querySelector<HTMLInputElement>("[cmdk-input]")!
  const rows = () => [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].map((o) => o.textContent!.trim())
  const chosen = () => document.querySelector("[cmdk-item][data-selected=true]")?.textContent?.trim()
  const search = async (text: string) => {
    if (!box()) await press("k")
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), text)
      box().dispatchEvent(new Event("input", { bubbles: true }))
    })
    await pass(400)
  }
  const enter = async (more: KeyboardEventInit = {}) => { await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...more })) }); await pass(500) }

  await search("new contact")
  expect(chosen()).toMatch(/^New contact/)
  expect(rows().at(-1)).toMatch(/^Ask Remy “new contact”/)
  await enter()
  expect(run).not.toHaveBeenCalled()
  expect(route.read()).toMatchObject({ area: "contacts" })
  expect(box()).toBeNull()

  // A command comes before what was found, and what was found before asking.
  for (const [text, first] of [["issues", /^Issues/], ["set", /^Settings/], ["eset", /^Sunday reset/], ["worktrees", /^Accept worktrees/], ["remind me to call mum", /^Ask Remy “/]] as const) {
    await search(text)
    expect(chosen(), text).toMatch(first)
    expect(rows().at(text === "remind me to call mum" ? 0 : -1), text).toMatch(/^Ask Remy “/)
  }
  for (const text of ["new contact?", "what are my issues", "what's on my calendar", "how do I stop everything", "is my mail connected", "can you stop everything"]) {
    await search(text)
    expect(chosen(), text).toMatch(/^Ask Remy “/)
  }
  // It stops all his work without asking, so it takes the whole word.
  await search("stop")
  expect(chosen()).toMatch(/^Stop everything/)
  for (const text of ["sto", "everything"]) { await search(text); expect(rows().filter((row) => row.startsWith("Stop everything⌘")), text).toEqual([]) }
  // Names and commands that only start like a question.
  for (const text of ["will", "do"]) { await search(text); expect(chosen(), text).not.toMatch(/^Ask Remy “/) }

  await search("new contact")
  await enter({ metaKey: true })
  expect(run.mock.calls.map(([c]) => c)).toEqual([{ type: "thread.start", text: "new contact", agent: "remy" }])
  expect(route.read()).toMatchObject({ area: "home", page: "chat" })
})

it("asks once when he presses again while the search box is on its way out", async () => {
  const { source, press } = await open()
  const styles = window.getComputedStyle.bind(window)
  // The box fades out, so it is still there for a moment after it closes.
  const fading = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = styles(el, pseudo)
    return el.hasAttribute("data-state") ? new Proxy(style, { get: (of, key) => key === "animationName" ? el.getAttribute("data-state") : Reflect.get(of, key, of) }) : style
  })
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "first" } as never)
  const row = () => [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((o) => o.textContent!.startsWith("Ask Remy “"))!
  await press("k")
  await act(async () => {
    const box = document.querySelector<HTMLInputElement>("[cmdk-input]")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "plan my week")
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => row().click())
  expect(row().textContent).toContain("plan my week")
  await act(async () => row().click())
  expect(run).toHaveBeenCalledOnce()
  fading.mockRestore()
})

it("shows who an email goes to and what it answers, and sends the words on the card once", async () => {
  const { el, source, pass, button } = await open()
  const row = () => el.querySelector("main " + mike)
  expect(row()!.textContent).toContain("Kitchen quote, final numbers? · to mike@alvarezkitchens.example")
  expect(row()!.textContent).toMatch(/Thanks Mike\. \$4,180 works .* January 5\?/)
  const card = await openCard(el, pass)
  const box = () => card()!.querySelector<HTMLTextAreaElement>("textarea")!
  expect(card()!.textContent).toContain("Mike Alvarez mike@alvarezkitchens.example")
  const left: string[] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { left.push(this.href) })
  await act(async () => button("Kitchen quote, final numbers?", card()!).click())
  click.mockRestore()
  expect(left).toEqual([expect.stringMatching(/^https:\/\/mail\.google\.com\/.*#all\/kitchen$/)])
  expect(box().value).toMatch(/^Thanks Mike\. \$4,180 works/)
  await type(box(), "  ")
  expect(button("Send", card()!).disabled).toBe(true)
  await type(box(), "Yes, January 5.\n")
  const run = vi.spyOn(source, "run")
  const send = button("Send", card()!)
  // The second click of a double-click, on the card that moved up under the pointer when the first was answered.
  for (const name of ["Send", "Not now"]) await act(async () => void button(name, card()!).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })))
  expect(run).not.toHaveBeenCalled()
  await act(async () => send.click())
  await act(async () => send.click())
  await leaves(row, pass)
  expect(card()).toBeNull()
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: "r-mike", yes: true, text: "Yes, January 5.\n" }]])
})

it("keeps the words he changed when the email was answered elsewhere, with no way to send them there", async () => {
  const { el, source, pass, button } = await open()
  const row = () => el.querySelector("main " + mike)
  const card = await openCard(el, pass)
  await type(card()!.querySelector("textarea")!, "Yes, January 5.")
  const count = () => Number(el.querySelector('nav[aria-label=Areas] button[aria-label="Home"]')!.textContent!.match(/\d+/)![0])
  const before = count()
  void source.run({ type: "request.answer", request: "r-mike", yes: false })
  await pass(300)
  expect(card()!.textContent).toContain("Yes, January 5.")
  expect(card()!.querySelector("textarea")).toBeNull()
  expect(count()).toBe(before - 1)
  expect(() => button("Send", card()!)).toThrow()
  expect(row()!.textContent).toContain("Yes, January 5.")
  await act(async () => button("Dismiss", card()!).click())
  await leaves(row, pass)
  expect(card()).toBeNull()
})

it("answers a request from Home and stops everything with one key", async () => {
  const { el, source, pass, button, press } = await open()
  const card = () => el.querySelector('main article[aria-label="Send to Mike Alvarez"]')
  await act(async () => button("Send", card()!).click())
  await leaves(card, pass)
  expect(source.read().requests.some((r) => r.id === "r-mike")).toBe(false)
  await press(".")
  await pass(300)
  expect(source.read().threads.filter((t) => t.state === "running" || t.state === "queued")).toEqual([])
})

it("says which conversation didn't stop when he stops just one", async () => {
  const { source, route, button } = await open()
  const error = vi.spyOn(toast, "error").mockReturnValue(1)
  vi.spyOn(source, "run").mockResolvedValue({ unconfirmed: ["reconnect"] })
  await act(async () => route.go({ area: "home", page: "chat", id: "ship" }))
  await act(async () => button("Stop").click())
  const title = source.read().threads.find((t) => t.id === "reconnect")!.title
  expect(error).toHaveBeenCalledWith(`Couldn’t confirm ${title} stopped.`)
})

it("shows Remy's face on Ask Remy and nowhere else, beside a chat or not", async () => {
  const { el, source, route, pass, press } = await open()
  const faces = () => [...document.querySelectorAll('svg path[fill="#E85262"]')].map((p) => p.closest("button")?.textContent?.trim())
  const chat = latestChat(source.read())!
  for (const place of [{ area: "home" }, { area: "home", page: "did" }, { area: "home", page: "new" }, threadPlace(chat), { area: "bots" }, { area: "bots", id: "remy" }, { area: "settings" }] as const) {
    await act(async () => route.go(place))
    await pass(300)
    expect(faces(), JSON.stringify(place)).toEqual(["Ask Remy"])
  }
  await act(async () => route.go({ area: "bots" }))
  await press("j")
  await pass(500)
  expect(el.querySelector('aside[aria-label="Remy"]')).not.toBeNull()
  expect(faces()).toEqual(["Ask Remy"])
}, 30_000)

it("lets a press on the open area's name through to the bar that moves the window", async () => {
  const { el, send } = await open({ native: true })
  const bar = el.querySelector("header")!
  expect(bar.querySelector("h1")!.closest(".pointer-events-none")).not.toBeNull()
  expect(bar.querySelectorAll(".pointer-events-none button")).toHaveLength(0)
  const moves = () => send.mock.calls.filter(([m]) => m.type === "window.drag").length
  await act(async () => { bar.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 })) })
  expect(moves()).toBe(0)
  await act(async () => { bar.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })) })
  expect(moves()).toBe(1)
})

it("keeps the bar and areas for the next opening with nothing that counts, names or reports anything, and only from Home", async () => {
  window.remyHomeKey = "home-a"
  window.webkit = { messageHandlers: { remy: { postMessage: () => {} } } }
  const app = document.head.appendChild(Object.assign(document.createElement("script"), { type: "module" }))
  app.setAttribute("src", "data:text/javascript,1")
  try {
    const { el, source, route, pass, press } = await open({ native: true })
    await pass(1100)
    const saved = () => JSON.parse(localStorage.getItem(FRAME_KEY) ?? "null")
    expect(saved()).toMatchObject({ key: "home-a", app: app.src })
    const frame = document.createElement("div")
    frame.innerHTML = saved().html
    expect(el.querySelector("header")!.textContent).toMatch(/working/)
    expect([...frame.querySelectorAll("nav button")].map((b) => b.getAttribute("aria-label"))).toEqual([...el.querySelectorAll("nav[aria-label=Areas] button")].map((b) => b.getAttribute("aria-label")))
    expect(frame.querySelector("header")!.textContent).toBe(" Search ⌘K Ask Remy")
    expect(frame.querySelector("nav")!.textContent).not.toMatch(/\d/)
    expect(frame.querySelector("main, aside, article, h1, [aria-description]")).toBeNull()
    for (const thread of source.read().threads) expect(saved().html).not.toContain(thread.title)
    expect((frame.firstElementChild as HTMLElement).hasAttribute("inert")).toBe(true)
    localStorage.removeItem(FRAME_KEY)
    await press("2")
    expect(route.read().area).not.toBe("home")
    await pass(1100)
    expect(saved()).toBeNull()
  } finally { app.remove(); delete window.remyHomeKey; delete window.webkit }
})

async function noteShell(native: boolean, reset?: "restore" | "discard") {
  const { el, client, route, pass, button } = await open({ native })
  const body = Array.from({ length: 80 }, (_, i) => `Stop ${i}: plan the walk`).join("\n")
  const a = { id: "a", version: reset ? 2 : 1, title: "Walking tour", body, links: [], createdAt: 1, editedAt: 1, pinned: false, trashed: false }
  const b = { ...a, id: "b", title: "Funicular", body: "Last ride at six", pinned: true }
  const saves: Note[] = []
  let release!: () => void
  const pending = new Promise<void>(done => { release = done })
  let fail = reset === "discard"
  const postMessage = async ({ request }: { request: NotesRequest }): Promise<NotesReply> => {
    if (request.op === "list") return { notes: [a, b] }
    if (request.op === "history") return { notes: [{ ...a, version: 1, body: "Earlier walk" }] }
    if (request.op !== "save") throw new Error(request.op)
    if (fail) { fail = false; return { error: "unavailable" } }
    saves.push(request.note)
    await pending
    return { note: { ...request.note, version: request.note.version + 1 } }
  }
  const selection = (e: Event) => e.stopImmediatePropagation()
  window.addEventListener("selectionchange", selection, true)
  window.webkit = { messageHandlers: { remy: { postMessage() {} }, remyNotes: { postMessage } } }
  const view = () => EditorView.findFromDOM(el.querySelector<HTMLElement>(".cm-content")!)!
  const title = () => el.querySelector<HTMLInputElement>('[aria-label="Note title"]')!
  const memory = () => [...el.querySelectorAll<HTMLElement>("[role=tab]")].find(t => t.textContent.startsWith("Memory"))!
  const search = () => el.querySelector<HTMLInputElement>('[aria-label="Search notes"]')!
  const status = () => el.querySelector("article [role=status]")?.textContent
  const key = async (key: string, ctrl = false) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: key !== "Enter" && !ctrl, ctrlKey: ctrl, bubbles: true, cancelable: true }))
  })
  onTestFinished(() => {
    release()
    window.removeEventListener("selectionchange", selection, true)
    delete window.webkit
    delete window.remyFlushNotes
  })
  await act(async () => {
    (client as unknown as { set: (state: object) => void }).set({ settings: { notes_session: "test", hotkey: "", apps: [] } })
    route.go({ area: "notes" })
  })
  await act(async () => { await vi.dynamicImportSettled() })
  await pass(500)
  const chooseA = () => act(async () => button(/^Walking tour/).click())
  await chooseA()
  const finish = async () => {
    await act(async () => {
      release()
      expect(await window.remyFlushNotes?.()).toBe(true)
    })
    expect(status()).toBe("Saved")
  }
  const fill = (input: HTMLInputElement, value: string) => act(async () => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const pick = async (note: Note, opened?: () => void) => {
    await key("k")
    await pass(300)
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
    expect(document.activeElement).toBe(input)
    opened?.()
    await fill(input, note.title)
    await pass(400)
    await key("Enter")
    expect(title().value).toBe(note.title)
    if (note === b) expect(view().state.doc.toString()).toBe(b.body)
  }
  return { a, b, body, saves, finish, route, pass, button, view, title, status, key, chooseA, pick, fill, search, memory }
}

it.each([false, true])("returns from search to a scrolled note before its Mac save finishes (native: %s)", async native => {
  const { a, b, body, saves, finish, route, view, title, status, key, chooseA, pick } = await noteShell(native)
  const at = body.indexOf("plan the walk", body.indexOf("Stop 33:"))
  const first = body.slice(0, at) + "é" + body.slice(at)
  act(() => {
    view().focus()
    view().dispatch({ changes: { from: at, insert: "é" }, selection: { anchor: at + 1 } })
    title().parentElement!.scrollTop = 640
  })
  const pickB = () => pick(b, () => expect(saves).toMatchObject([{ id: a.id, body: first, version: 1 }]))
  await pickB()
  if (native) {
    act(() => {
      title().focus()
      title().setSelectionRange(1, 5)
    })
    await key("1")
    expect(route.read().area).toBe("home")
    await key("7")
    expect(title().value).toBe(b.title)
    expect(document.activeElement).toBe(title())
    await chooseA()
    act(() => {
      view().focus()
      view().dispatch({ selection: { anchor: 80 } })
      title().parentElement!.scrollTop = 120
    })
    await key("[")
    expect(route.read().area).toBe("home")
    await key("[")
    expect(title().value).toBe(b.title)
    expect(document.activeElement).toBe(title())
    expect([title().selectionStart, title().selectionEnd]).toEqual([1, 5])
    await key("]")
    expect(route.read().area).toBe("home")
    await key("]")
    expect(title().value).toBe(a.title)
    expect(document.activeElement).toBe(view().contentDOM)
    expect(view().state.selection.main.head).toBe(80)
    expect(title().parentElement!.scrollTop).toBe(120)
    await key("[")
    await key("[")
  }
  await key("[")
  expect(title().value).toBe(a.title)
  expect(view().state.doc.toString()).toBe(first)
  expect(status()).toBe("Saving…")
  expect(title().parentElement!.scrollTop).toBe(640)
  expect(document.activeElement).toBe(view().contentDOM)
  expect(view().state.selection.main.head).toBe(at + 1)
  act(() => view().dispatch(view().state.replaceSelection("!")))
  const second = first.slice(0, at + 1) + "!" + first.slice(at + 1)
  await key("]", !native)
  expect(title().value).toBe(b.title)
  if (native) {
    await chooseA()
    act(() => {
      view().focus()
      view().dispatch({ selection: { anchor: at + 2 } })
      view().dispatch(view().state.replaceSelection("?"))
    })
    expect(route.read().id).toBe(b.id)
    expect(status()).toBe("Saving…")
    await pickB()
  }
  const latest = native ? second.slice(0, at + 2) + "?" + second.slice(at + 2) : second
  await key("[")
  expect(view().state.doc.toString()).toBe(latest)
  expect(document.activeElement).toBe(view().contentDOM)
  expect(view().state.selection.main.head).toBe(at + (native ? 3 : 2))
  await finish()
  expect(saves).toMatchObject([{ id: a.id, body: first, version: 1 }, { id: a.id, body: latest, version: 2 }])
  const caret = view().state.selection.main.head
  act(() => view().dispatch(view().state.replaceSelection(".")))
  await act(async () => route.go({ area: "home" }))
  await key("[")
  expect(view().state.doc.toString()).toBe(latest.slice(0, caret) + "." + latest.slice(caret))
  expect(document.activeElement).toBe(view().contentDOM)
})

it.each([false, true])("keeps focus and Forward when re-picking the open note (targeted: %s)", async targeted => {
  const { a, b, key, pick, view, route, title, fill, search } = await noteShell(true)
  if (targeted) { await key("1"); await pick(a) }
  await pick(b)
  await key("[")
  const entry = route.read()
  expect(entry.id).toBe(targeted ? a.id : undefined)
  act(() => {
    view().focus()
    view().dispatch({ selection: { anchor: 73 } })
  })
  await pick(a)
  expect(route.read()).toBe(entry)
  expect(document.activeElement).toBe(view().contentDOM)
  expect(view().state.selection.main.head).toBe(73)
  await key("]")
  expect(title().value).toBe(b.title)
  await fill(search(), "Funicular")
  await pick(b)
  expect(search().value).toBe("")
  await key("[")
  expect(search().value).toBe("Funicular")
})

it.each([610, 609])("re-picks the pinned fallback according to the live Notes width (%i)", async width => {
  const { a, b, key, pick, view, route, title, button } = await noteShell(true)
  const shell = title().closest<HTMLElement>('[data-shell="notes"]')!
  const resize = (value: number) => {
    Object.defineProperty(shell, "clientWidth", { value, configurable: true })
    viewRoom(shell)?.()
  }
  const listOnlyOnNarrow = () => title().closest("article")!.parentElement!.classList.contains("group-not-data-[room~=610]/view:hidden")
  resize(610)
  await pick(b)
  await pick(a)
  await key("[")
  const entry = route.read()
  expect(entry.id).toBe(b.id)
  await act(async () => button("Trash").click())
  await act(async () => button("All notes").click())
  expect(title().value).toBe(b.title)
  expect(listOnlyOnNarrow()).toBe(true)
  resize(width)
  if (width === 610) {
    act(() => {
      view().focus()
      view().dispatch({ selection: { anchor: 7 } })
    })
    await pick(b)
    expect(route.read()).toBe(entry)
    expect(document.activeElement).toBe(view().contentDOM)
    expect(view().state.selection.main.head).toBe(7)
    await key("]")
    expect(title().value).toBe(a.title)
  } else {
    await pick(b)
    expect(route.read()).not.toBe(entry)
    expect(listOnlyOnNarrow()).toBe(false)
    await key("[")
    expect(route.read()).toBe(entry)
    expect(listOnlyOnNarrow()).toBe(true)
  }
})

it("keeps the local Memory tab on Back even when the entry opened a note", async () => {
  const { b, key, pick, route, title, memory } = await noteShell(true)
  await pick(b)
  await act(async () => { memory().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })) })
  await act(async () => { await vi.dynamicImportSettled() })
  expect(memory().getAttribute("aria-selected")).toBe("true")
  await key("1")
  await key("7")
  expect(memory().getAttribute("aria-selected")).toBe("true")
  await key("[")
  expect(route.read().area).toBe("home")
  await key("[")
  expect(route.read().id).toBe(b.id)
  expect(memory().getAttribute("aria-selected")).toBe("true")
  expect(title()).toBeNull()
  await pick(b)
})

it.each(["Walking", "missing"])("restores the local Search notes filter after another visit (%s)", async later => {
  const { a, chooseA, key, route, title, fill, search } = await noteShell(true)
  await fill(search(), "Walking")
  await chooseA()
  expect(route.read().id).toBeUndefined()
  await key("1")
  await key("7")
  expect(search().value).toBe("Walking")
  if (later !== "Walking") await fill(search(), later)
  await key("[")
  expect(route.read().area).toBe("home")
  await key("[")
  expect(title().value).toBe(a.title)
  expect(search().value).toBe("Walking")
  await key("]")
  await key("]")
  expect(search().value).toBe(later)
  if (later === "missing") expect(title()).toBeNull()
})

it("returns to Memory after resuming it and opening a note from search", async () => {
  const { b, route, pass, button, key, pick, title, memory } = await noteShell(true)
  const settle = async () => { await act(async () => { await vi.dynamicImportSettled() }); await pass(500) }
  await act(async () => route.go({ area: "settings" }))
  await settle()
  await act(async () => button("Privacy").click())
  await settle()
  await act(async () => button("Open Memory").click())
  await settle()
  expect(memory().getAttribute("aria-selected")).toBe("true")
  await key("1")
  expect(route.read().area).toBe("home")
  await key("7")
  expect(route.read().area).toBe("notes")
  expect(memory().getAttribute("aria-selected")).toBe("true")
  await pick(b)
  await key("[")
  expect(memory().getAttribute("aria-selected")).toBe("true")
  expect(title()).toBeNull()
})

it.each(["restore", "discard"] as const)("resumes the replacement editor after %s while the Mac is saving", async reset => {
  const { a, b, button, pass, view, key, status, pick, saves, finish } = await noteShell(true, reset)
  const original = view()
  if (reset === "restore") {
    act(() => button("Note options").focus())
    await key("Enter")
    await pass(300)
    const history = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "Version history")
    await act(async () => history!.click())
    await pass(300)
    await act(async () => button("Restore version 1", document).click())
  } else {
    act(() => original.dispatch(original.state.replaceSelection("wrong")))
    await pass(500)
    expect(status()).toBe("Not saved")
    await act(async () => button("Discard edits").click())
    await pass(300)
    await act(async () => button("Discard", document).click())
  }
  await pass(300)
  const body = reset === "restore" ? "Earlier walk" : a.body
  expect(view()).not.toBe(original)
  expect(view().state.doc.toString()).toBe(body)
  act(() => {
    view().focus()
    view().dispatch({ changes: { from: 4, insert: "!" }, selection: { anchor: 5 } })
  })
  await pick(b)
  await key("[")
  const latest = body.slice(0, 4) + "!" + body.slice(4)
  expect(view().state.doc.toString()).toBe(latest)
  expect(document.activeElement).toBe(view().contentDOM)
  expect(view().state.selection.main.head).toBe(5)
  expect(status()).toBe("Saving…")
  await finish()
  expect(saves.at(-1)).toMatchObject({ id: a.id, body: latest, version: reset === "restore" ? 3 : 2 })
})

it("clamps the old caret on Back when a later visit shortened the note", async () => {
  const { a, b, body, view, pick, key, status, saves, finish } = await noteShell(true)
  act(() => {
    view().focus()
    view().dispatch({ changes: { from: body.length, insert: "!" }, selection: { anchor: body.length + 1 } })
  })
  await pick(b)
  await pick(a)
  expect(view().state.doc.toString()).toBe(body + "!")
  const shorter = body.slice(0, -4)
  act(() => {
    view().focus()
    view().dispatch({ changes: { from: shorter.length, to: body.length + 1 }, selection: { anchor: 2 } })
  })
  await key("[")
  expect(view().state.doc.toString()).toBe(b.body)
  expect(document.activeElement).not.toBe(view().contentDOM)
  await key("[")
  expect(view().state.doc.toString()).toBe(shorter)
  expect(view().state.selection.main.head).toBe(shorter.length)
  expect(document.activeElement).toBe(view().contentDOM)
  expect(status()).toBe("Saving…")
  await finish()
  expect(saves).toMatchObject([{ id: a.id, body: body + "!", version: 1 }, { id: a.id, body: shorter, version: 2 }])
})

it("opens what Remy remembers from Settings, not his notes, each time he asks", async () => {
  const { el, client, route, pass, button } = await open()
  await act(async () => (client as unknown as { set: (state: object) => void }).set({ settings: { hotkey: "", apps: [] } }))
  const tab = () => [...el.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.getAttribute("aria-selected") === "true" && /^(Notes|Memory)/.test(t.textContent!))?.textContent
  const settle = async () => { await act(async () => { await vi.dynamicImportSettled() }); await pass(500) }
  for (const time of ["first", "second"]) {
    await act(async () => route.go({ area: "settings" }))
    await settle()
    await act(async () => button("Privacy").click())
    await settle()
    await act(async () => button("Open Memory").click())
    await settle()
    expect(route.read().area).toBe("notes")
    expect(tab(), time).toMatch(/^Memory/)
    await act(async () => { [...el.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent!.startsWith("Notes"))!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })) })
    expect(tab(), time).toMatch(/^Notes/)
    await act(async () => route.go({ area: "home" }))
    await settle()
    await act(async () => button("Notes").click())
    await settle()
    expect(tab(), time).toMatch(/^Notes/)
  }
})

it("puts one New button first in each area's left column, and ⌘N does the same, but not in Create", async () => {
  const { client, el, route, pass, press } = await open()
  await act(async () => (client as unknown as { set: (state: object) => void }).set({ connection: "online", features: ["devices.link"] }))
  const areas: [Area, string, () => void][] = [
    ["home", "New chat", () => expect(route.read()).toEqual(newChat)],
    ["bots", "New bot", () => expect(route.read()).toMatchObject({ area: "bots", page: "new" })],
    ["contacts", "New contact", () => expect(route.read()).toEqual(newContact)],
    ["calendar", "New event", () => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("New event")],
    ["devices", "Add a device", () => expect(route.read()).toEqual(addDevice)],
  ]
  const shut = async () => {
    await act(async () => { document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
    await act(async () => route.go({ area: "home", page: "did" }))
    await pass(500)
  }
  for (const [area, label, made] of areas) {
    const button = () => [...el.querySelectorAll("button")].find((b) => b.textContent === label)
    const enter = async () => {
      await act(async () => route.go({ area }))
      await pass(500)
      await act(async () => { await vi.dynamicImportSettled() })
      await pass(500)
    }
    await enter()
    expect(button()?.title, area).toBe(`${label} (⌘N)`)
    expect(button()!.parentElement!.querySelector("button"), area + " has it first").toBe(button())
    await act(async () => button()!.click())
    await pass(500)
    made()
    await shut()
    await enter()
    await press("n")
    await pass(500)
    made()
    await shut()
  }
  await act(async () => route.go({ area: "code" }))
  await pass(500)
  const shown = [...el.querySelectorAll("button")].filter((b) => { for (let at: HTMLElement | null = b; at; at = at.parentElement) if (at.style.display === "none") return false; return true })
  expect(shown.length).toBeGreaterThan(5)
  expect(shown.filter((b) => b.title.endsWith("(⌘N)")).map((b) => b.textContent)).toEqual([])
}, 30_000)

it("starts a note from Notes and from Memory, and not one he asked for before leaving", async () => {
  const loading = vi.spyOn(Notebook.prototype, "load").mockResolvedValue()
  const { el, route, pass, press } = await open()
  const settle = async () => { await pass(500); await act(async () => { await vi.dynamicImportSettled() }); await pass(500) }
  const untitled = () => [...el.querySelectorAll("button")].filter((b) => b.textContent!.startsWith("Untitled")).length
  await act(async () => route.go({ area: "notes" }))
  await settle()
  await press("n")
  await act(async () => route.go({ area: "home" }))
  loading.mockRestore()
  await act(async () => route.go({ area: "notes" }))
  await settle()
  expect(el.querySelector('[aria-label="Search notes"]')).not.toBeNull()
  expect(untitled()).toBe(0)

  await act(async () => { [...el.querySelectorAll<HTMLElement>("[role=tab]")].find((t) => t.textContent!.startsWith("Memory"))!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })) })
  await settle()
  await act(async () => el.querySelector<HTMLElement>('[aria-label="New note"]')!.click())
  await settle()
  expect(el.querySelector('[aria-label="Search notes"]')).not.toBeNull()
  expect(untitled()).toBe(1)
})

it("opens the chat that finds him a time, and keeps his words when it doesn't start", async () => {
  const { client, source, route, pass, button, send } = await open()
  await act(async () => (client as unknown as { set: (state: object) => void }).set({ connection: "online" }))
  await act(async () => route.go({ area: "calendar" }))
  await pass(500)
  await act(async () => { await vi.dynamicImportSettled() })
  await pass(500)
  const box = () => document.querySelector<HTMLInputElement>('[placeholder^="30 min"]')
  const find = async () => { await act(async () => button("Find", document).click()); await pass(500) }
  await act(async () => button(/^ ?Find a time$/).click())
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box()!, "30 min with Priya")
    box()!.dispatchEvent(new Event("input", { bubbles: true }))
  })
  source.failing = true
  await find()
  expect(route.read()).toEqual({ area: "calendar" })
  expect(box()?.value).toBe("30 min with Priya")

  source.failing = false
  await find()
  expect(route.read()).toMatchObject({ area: "home", page: "chat" })
  expect(source.read().threads.find((t) => t.id === route.read().id)?.title).toBe("Find a time for 30 min with Priya")
  expect(send.mock.calls.filter(([message]) => message.type === "request")).toEqual([])
  expect(document.querySelector("[data-slot=popover-content][data-state=open]")).toBeNull()
})
