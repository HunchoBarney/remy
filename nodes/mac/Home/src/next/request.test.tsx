// @vitest-environment happy-dom
import { act, Activity, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Request } from "@/work/model"
import { useWork, WorkProvider, WorkStore } from "@/work/store"
import { RequestCard } from "./request"
import { RequestRow, useRequestRows } from "./request-row"
import { Route, usePlace } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

async function show(page: (route: Route) => React.ReactNode, source = new MockWork("live")) {
  const store = new WorkStore(source), route = new Route()
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}>{page(route)}</WorkProvider></RemyProvider></TooltipProvider>))
  const press = (name: string) => act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!.click())
  return { el, source, store, route, press }
}
const asked = () => new MockWork("live").read().requests.find((r) => r.id === "r-words")!

async function approvals() {
  const source = new MockWork("live"), base = source.read()
  const mail = base.requests.find((r) => r.id === "r-mike")!
  const read = vi.spyOn(source, "read").mockReturnValue({ ...base, requests: [mail] })
  const run = vi.spyOn(source, "run").mockReturnValue(new Promise<never>(() => {}))
  let notify: () => void
  source.subscribe = (listener) => { notify = listener; return () => {} }
  const push = (...requests: Request[]) => { read.mockReturnValue({ ...base, requests }); notify() }
  function Both({ route }: { route: Route }) {
    const [request] = useWork().requests
    const home = usePlace(route).area === "home"
    return <Activity mode={home ? "visible" : "hidden"}>
      {request && <><RequestRow request={request} route={route} /><RequestCard request={request} route={route} /></>}
    </Activity>
  }
  const { el, store, route } = await show((route) => <Both route={route} />, source)
  const sends = () => [...el.querySelectorAll("button")].filter((b) => b.textContent === "Send")
  const declines = () => [...el.querySelectorAll("button")].filter((b) => b.textContent === "Not now")
  return { mail, store, route, push, run, sends, declines, el }
}

const activate = () => { document.activeElement?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })) }

it.each([0, 1])("does not let keyboard focus approve changed words in view %i", async (view) => {
  const { mail, store, push, run, sends } = await approvals()
  const button = sends()[view]
  button.focus()
  await act(async () => push({ ...mail }))
  expect(document.activeElement).toBe(button)
  const text = "À demain, 李."
  await act(async () => store.edit(mail, text))
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
  sends()[view].focus()
  await act(async () => activate())
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: mail.id, yes: true, text }]])
})

it("drops focus when a new request takes the open card's place", async () => {
  const { mail, push, run, sends } = await approvals()
  sends()[1].focus()
  await act(async () => push({ ...mail, id: "next", replaces: mail.id }))
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
})

it("checks the latest request even before the open card redraws", async () => {
  const { mail, push, run, sends } = await approvals()
  const card = sends()[1]
  await act(async () => {
    push({ ...mail, facts: [...mail.facts!, { label: "Attachment", value: "报价.pdf" }] })
    card.click()
  })
  expect(run).not.toHaveBeenCalled()
})

it.each(["account", "recipient"])("requires a fresh yes after a change of %s", async (field) => {
  const { mail, push, run, sends } = await approvals()
  const [row, card] = sends()
  row.focus()
  const next = field === "account"
    ? { ...mail, mail: { ...mail.mail, about: { ...mail.mail!.about!, account: "other" } } }
    : { ...mail, facts: mail.facts!.map((f) => f.label === "To" ? { ...f, value: "new-address@example.test" } : f) }
  await act(async () => { push(next); card.click() })
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
  sends()[0].focus()
  await act(async () => activate())
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: mail.id, yes: true }]])
})

it("doesn't carry a yes to a replacement on Back", async () => {
  const { mail, route, push, run, sends } = await approvals()
  sends()[1].focus()
  await act(async () => route.enter("bots"))
  await act(async () => push({ ...mail, id: "next", replaces: mail.id }))
  await act(async () => route.step(-1))
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
  sends()[1].focus()
  await act(async () => activate())
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: "next", yes: true }]])
})

it("keeps focus in the message while the decision buttons update", async () => {
  const { mail, store, el } = await approvals()
  const editor = el.querySelector("textarea")!
  editor.focus()
  await act(async () => store.edit(mail, "See you tomorrow."))
  expect(document.activeElement).toBe(editor)
  expect(editor.value).toBe("See you tomorrow.")
})

it.each([0, 1])("keeps Not now focused only while the words stay the same in view %i", async (view) => {
  const { mail, store, push, run, declines } = await approvals()
  const button = declines()[view]
  button.focus()
  await act(async () => push({ ...mail }))
  expect(document.activeElement).toBe(button)
  await act(async () => store.edit(mail, "See you tomorrow."))
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
  declines()[view].focus()
  await act(async () => activate())
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: mail.id, yes: false }]])
})

it.each([0, 1])("keeps Not now on the reviewed request in view %i", async (view) => {
  const { mail, push, run, declines, sends } = await approvals()
  const old = declines()[view]
  old.focus()
  await act(async () => { push({ ...mail, id: "next", replaces: mail.id }); old.click() })
  await act(async () => activate())
  expect(run).not.toHaveBeenCalled()
  const yes = sends()[1 - view]
  await act(async () => { declines()[view].click(); yes.click() })
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: "next", yes: false }]])
})

it("takes only one yes when the row and card are pressed before either redraws", async () => {
  const { mail, run, sends } = await approvals()
  const [row, card] = sends()
  await act(async () => { row.click(); card.click() })
  expect(run.mock.calls).toEqual([[{ type: "request.answer", request: mail.id, yes: true }]])
})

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
