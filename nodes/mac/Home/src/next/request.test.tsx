// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Request } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { RequestCard } from "./request"
import { useRequestRows } from "./request-row"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

async function show(page: (route: Route) => React.ReactNode) {
  const source = new MockWork("live"), route = new Route()
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{page(route)}</WorkProvider></RemyProvider></TooltipProvider>))
  const press = (name: string) => act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!.click())
  return { el, source, route, press }
}
const asked = () => new MockWork("live").read().requests.find((r) => r.id === "r-words")!

it("opens the conversation without sending the answers he has picked so far", async () => {
  const request: Request = { ...asked(), questions: [{ id: "days", text: "Which days?", options: ["Monday", "Tuesday"], several: true }] }
  const { source, route, press } = await show((route) => <RequestCard request={request} route={route} />)
  const run = vi.spyOn(source, "run")
  await press("Monday")
  await press("Open")
  expect(route.read()).toMatchObject({ page: "chat", id: request.thread })
  expect(run).not.toHaveBeenCalled()
})

it("shows a list he opens as it is, and makes room for a first card that arrives while it is open", async () => {
  function List({ route }: { route: Route }) {
    const [open, setOpen] = useState(false), [requests, setRequests] = useState([asked()])
    const cards = useRequestRows(requests, route)
    return <><button onClick={() => setOpen(!open)}>List</button><button onClick={() => setRequests(requests.length ? [] : [asked()])}>Ask</button>{open && <section>{cards}</section>}</>
  }
  const { el, press } = await show((route) => <List route={route} />)
  const shown = () => { const card = el.querySelector("article"); return card && Number(card.parentElement!.parentElement!.style.opacity) }
  await press("List")
  expect(shown()).toBe(1)
  await press("List")
  await press("List")
  expect(shown()).toBe(1)
  await press("Ask")
  await act(async () => { await new Promise((done) => setTimeout(done, 600)) })
  expect(shown()).toBeNull()
  await press("Ask")
  expect(shown()).toBeLessThan(1)
})

it("puts a card that asks again where the one before it was, never both", async () => {
  function List({ route }: { route: Route }) {
    const [requests, setRequests] = useState<Request[]>([{ ...asked(), id: "first" }])
    const cards = useRequestRows(requests, route)
    return <><button onClick={() => setRequests([{ ...asked(), id: "second", replaces: "first" }])}>Again</button><button onClick={() => setRequests([{ ...asked(), id: "third", replaces: "second" }])}>Once more</button>{cards}</>
  }
  const { el, press } = await show((route) => <List route={route} />)
  const row = el.querySelector("article")!.parentElement!.parentElement!
  for (const name of ["Again", "Once more"]) {
    await press(name)
    expect(el.querySelectorAll("article")).toHaveLength(1)
    expect(el.querySelector("article")!.parentElement!.parentElement).toBe(row)
    expect(Number(row.style.opacity)).toBe(1)
  }
})

it("keeps the card he has open when it asks again, and a press meant for the one before doesn't answer the new one", async () => {
  const mail = new MockWork("live").read().requests.find((r) => r.id === "r-mike")!
  function List({ route }: { route: Route }) {
    const [requests, setRequests] = useState<Request[]>([{ ...mail, id: "first", edited: "See you then.", closed: "Mike wrote after you were asked, so nothing was sent" }])
    const cards = useRequestRows(requests, route)
    return <><button onClick={() => setRequests([{ ...mail, id: "second", replaces: "first", before: "Mike wrote after you were asked, so nothing was sent" }])}>Again</button>{cards}</>
  }
  const { el, press } = await show((route) => <List route={route} />)
  await act(async () => el.querySelector<HTMLElement>("[data-press-row]")!.click())
  const card = () => document.querySelector("[role=dialog][data-state=open]")
  const button = (name: string) => [...card()!.querySelectorAll("button")].find((b) => b.textContent === name)
  expect(button("Dismiss")).toBeDefined()
  expect(button("Send")).toBeUndefined()
  await press("Again")
  expect(card()?.querySelector("textarea")).toBeTruthy()
  expect(button("Send")!.closest("[inert]")).not.toBeNull()
  await act(async () => { await new Promise((done) => setTimeout(done, 700)) })
  expect(button("Send")!.closest("[inert]")).toBeNull()
})
