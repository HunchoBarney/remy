// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { toast } from "sonner"
import { Route } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ ask, decisions, working }: Record<string, React.ReactNode>) => <>{ask}{decisions}{working}</> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => null }))

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers() })

async function open() {
  vi.useFakeTimers()
  const source = new MockWork("live"), route = new Route(), errors: string[] = []
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  vi.spyOn(client, "stopRun").mockResolvedValue(true as never)
  const store = new WorkStore(source, (message) => errors.push(message))
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><NextShell native={false} route={route} /></WorkProvider></RemyProvider></TooltipProvider>))
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const button = (name: string | RegExp, within: ParentNode = el) => {
    const found = [...within.querySelectorAll("button")].find((b) => { const n = b.getAttribute("aria-label") ?? b.textContent ?? ""; return typeof name === "string" ? n === name : name.test(n) })
    if (!found) throw new Error("no button " + name)
    return found
  }
  const press = async (key: string) => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true })) }) }
  return { el, source, route, errors, pass, button, press }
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

it("shows who an email goes to and what it answers, and sends the words on the card once", async () => {
  const { el, source, pass, button } = await open()
  const card = () => el.querySelector('main article[aria-label="Send to Mike Alvarez"]')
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
  expect(card()).toBeNull()
  await pass(300)
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: "r-mike", yes: true, text: "Yes, January 5.\n" }]])
})

it("keeps the words he changed when the email was answered elsewhere, with no way to send them there", async () => {
  const { el, source, pass, button } = await open()
  const card = () => el.querySelector('main article[aria-label="Send to Mike Alvarez"]')
  await type(card()!.querySelector("textarea")!, "Yes, January 5.")
  const count = () => Number(/^(\d+) to answer$/.exec(button(/ to answer$/).getAttribute("aria-label")!)![1])
  const before = count()
  void source.run({ type: "request.answer", request: "r-mike", yes: false })
  await pass(300)
  expect(card()!.textContent).toContain("Yes, January 5.")
  expect(card()!.querySelector("textarea")).toBeNull()
  expect(count()).toBe(before - 1)
  expect(() => button("Send", card()!)).toThrow()
  await act(async () => button("Dismiss", card()!).click())
  expect(card()).toBeNull()
})

it("answers a request from Home and stops everything with one key", async () => {
  const { el, source, pass, button, press } = await open()
  const card = el.querySelector('main article[aria-label="Send to Mike Alvarez"]')!
  await act(async () => button("Send", card).click())
  expect(el.querySelector('main article[aria-label="Send to Mike Alvarez"]')).toBeNull()
  await pass(300)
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
