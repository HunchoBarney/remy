// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Chat } from "./chat"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

let unmount = () => {}
afterEach(() => unmount())

function open(asked = true) {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Chat /></RemyProvider></TooltipProvider>))
  unmount = () => { act(() => root.unmount()); client.dispose(); el.remove() }
  const push = (message: object) => act(() => receive(message as Inbound))
  if (asked) push({ type: "turn", turn: { id: "1", conversation: "c", at: 1, who: "you", via: "typed", text: "Plan tomorrow" } })
  return { el, client, sent, push, list: () => el.querySelector("ol")!, working: () => [...el.querySelectorAll('[aria-label="Remy is working"]')] }
}
const run = { type: "run", id: "r1", title: "Plan tomorrow", app: "", device: "Mac", state: "running" }

it("shows what Remy is doing under the question at once, with the steps before it and a Stop for that work", () => {
  const { sent, push, working } = open()
  push(run)
  expect(working()[0].textContent).toBe("Thinking Stop")
  push({ ...run, step: "googlecalendar events list" })
  push({ ...run, step: "googlecalendar events list", started_at: 2 })
  push({ ...run, step: "gmail fetch emails" })
  expect([...working()[0].querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Checking Google Calendar", "Checking Gmail"])
  act(() => working()[0].querySelector("button")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "stop", run: "r1" })
  push({ ...run, state: "done" })
  expect(working()).toEqual([])
})

it("names each piece of work when there are several, oldest first", () => {
  const { push, working } = open()
  push(run)
  push({ ...run, id: "r2", title: "Book a table" })
  expect(working().map((row) => row.querySelector("p")!.textContent)).toEqual(["Plan tomorrow", "Book a table"])
})

it("shows an answer's list as a list, and what Remy used in plain words, each once", () => {
  const { push, list } = open()
  push({ type: "turn", turn: { id: "2", conversation: "c", at: 2, who: "remy", text: "Two things:\n\n- Lunch\n- Update", actions: ["done", "done"].map((how) => ({ summary: "Google Calendar GOOGLECALENDAR_EVENTS_LIST: " + how })) } })
  expect([...list().querySelectorAll("ul li")].map((li) => li.textContent)).toEqual(["Lunch", "Update"])
  expect(list().textContent!.match(/Checked Google Calendar/g)).toHaveLength(1)
  expect(list().textContent).not.toMatch(/GOOGLECALENDAR/)
  push({ type: "turn", turn: { id: "3", conversation: "c", at: 3, who: "remy", text: "Due Friday", markdown: "Due **Friday**" } })
  expect(list().querySelector("strong")!.textContent).toBe("Friday")
})

it("shows an answer as it is written, then only the answer", () => {
  const { push, list, working } = open()
  push({ type: "reply.partial", id: "gone", text: "Late" })
  push(run)
  push({ type: "reply.partial", id: "r1", text: "Let me look" })
  push({ ...run, step: "gmail fetch emails" })
  push({ type: "reply.partial", id: "r1", text: "Two things:\n\n- **Lunch**\n- Upda" })
  push({ ...run, step: "gmail fetch emails" })
  expect(working()[0].textContent).toMatch(/^Checking Gmail.*Upda.*Writing/)
  expect([...working()[0].querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Lunch", "Upda"])
  expect(list().textContent).not.toMatch(/Let me look|Late/)
  push({ type: "turn", turn: { id: "2", conversation: "c", at: 2, who: "remy", text: "Two things:\n\n- Lunch\n- Update", markdown: "Two things:\n\n- **Lunch**\n- Update" } })
  expect(list().textContent!.match(/Two things/g)).toHaveLength(1)
  push({ ...run, state: "done" })
  expect(working()).toEqual([])
})

it("shows the first question ever being worked on, before any message is saved", () => {
  const { el, client, sent, push, working } = open(false)
  act(() => client.loadHistory())
  push({ type: "history", id: (sent.at(-1) as { id: string }).id, turns: [], more: false })
  expect(el.textContent).toMatch(/No messages yet/)
  push({ ...run, step: "googlecalendar events list" })
  expect(working()[0].textContent).toMatch(/^Plan tomorrow.*Checking Google Calendar.*Stop$/)
  expect(el.textContent).not.toMatch(/No messages yet|Start of your history/)
})

it("connects the app an answer needed, then goes on with the question by itself", () => {
  const { client, el, sent, push } = open()
  const button = () => [...el.querySelectorAll("button")].find((b) => /Google Calendar|Go on/.test(b.textContent!))
  const apps = (...list: object[]) => push({ type: "apps", id: (sent.filter((m) => m.type === "apps.list").at(-1) as { id: string }).id, apps: list })
  push({ type: "connection", state: "online" })
  apps()
  const answer = (id: string) => ({ type: "turn", turn: { id, conversation: "c", at: 2, who: "remy", text: "I couldn't look.", actions: [{ summary: "Google Calendar GOOGLECALENDAR_EVENTS_LIST: failed (No connected account found)" }] } })
  push(answer("2"))
  expect(button()!.textContent).toBe("Connect Google Calendar")
  act(() => button()!.click())
  const asked = sent.filter((m) => m.type === "apps.connect").at(-1) as { id: string }
  expect(asked).toMatchObject({ slug: "googlecalendar" })
  push({ type: "apps.connect", id: asked.id, slug: "googlecalendar", name: "Google Calendar", url: "https://connect.example/1" })
  expect(button()!.disabled).toBe(true)
  const requests = () => sent.filter((m) => m.type === "request")
  expect(requests()).toEqual([])
  act(() => client.loadApps())
  apps({ slug: "googlecalendar", name: "Google Calendar", status: "connected" })
  expect(requests()).toMatchObject([{ text: "I connected Google Calendar. Go on with what I asked: “Plan tomorrow”" }])
  act(() => client.loadApps())
  apps({ slug: "googlecalendar", name: "Google Calendar", status: "connected" })
  expect(requests()).toHaveLength(1)
  expect(button()).toBeUndefined()
})

it("never goes on in another home with what he connected for this one", () => {
  const { client, el, sent, push } = open()
  const apps = (...list: object[]) => push({ type: "apps", id: (sent.filter((m) => m.type === "apps.list").at(-1) as { id: string }).id, apps: list })
  const answer = { type: "turn", turn: { id: "30", conversation: "c", at: 30, who: "remy", text: "Slack isn’t connected. Connect it in Settings." } }
  push({ type: "connection", state: "online" })
  apps()
  push(answer)
  act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === "Connect Slack")!.click())
  const home = client.state.homeGeneration
  push({ type: "connection", state: "offline" })
  push({ type: "snapshot.clear" })
  push({ type: "connection", state: "online" })
  expect(client.state.homeGeneration).toBeGreaterThan(home)
  apps({ slug: "slack", name: "Slack", status: "connected" })
  push(answer)
  expect(sent.filter((m) => m.type === "request")).toEqual([])
  expect(el.textContent).not.toMatch(/Go on with this/)
})

it("offers to go on when he connected the app somewhere else, and nothing for one that works", () => {
  const { client, el, sent, push } = open()
  const labels = () => [...el.querySelectorAll("button")].map((b) => b.textContent).filter((text) => /Slack|Go on/.test(text!))
  const apps = (...list: object[]) => push({ type: "apps", id: (sent.filter((m) => m.type === "apps.list").at(-1) as { id: string }).id, apps: list })
  push({ type: "connection", state: "online" })
  apps()
  const answer = (id: string) => ({ type: "turn", turn: { id, conversation: "c", at: Number(id), who: "remy", text: "Slack isn’t connected. Connect it in Settings." } })
  push(answer("20"))
  expect(labels()).toEqual(["Connect Slack"])
  act(() => client.loadApps())
  apps({ slug: "slack", name: "Slack", status: "connected" })
  expect(labels()).toEqual(["Go on with this"])
  push(answer("21"))
  expect(labels()).toEqual([])
})

it("asks a question a restart cut off again with one press, each its own, and only while Remy can be reached", () => {
  const { el, sent, push } = open()
  const buttons = () => [...el.querySelectorAll("button")].filter((b) => b.textContent === "Ask again")
  push({ type: "turn", turn: { id: "2", conversation: "c", at: 2, who: "you", via: "typed", text: "Book a table" } })
  push({ type: "turn", turn: { id: "3", conversation: "c", at: 3, who: "remy", text: "I restarted before I could answer “Plan tomorrow”.", again: "1" } })
  push({ type: "turn", turn: { id: "4", conversation: "c", at: 4, who: "remy", text: "I restarted before I could answer “Book a table”.", again: "2" } })
  push({ type: "turn", turn: { id: "5", conversation: "c", at: 5, who: "remy", text: "I restarted before I could answer “yes”." } })
  push({ type: "connection", state: "offline" })
  expect(buttons().map((b) => b.disabled)).toEqual([true, true])
  push({ type: "connection", state: "online" })
  act(() => buttons()[0].click())
  act(() => buttons()[0].click())
  expect(sent.filter((m) => m.type === "request")).toMatchObject([{ text: "Plan tomorrow", via: "typed", receipt: true }])
  expect(buttons().map((b) => b.disabled)).toEqual([true, false])
  push({ type: "turn", turn: { id: "6", conversation: "c", at: 6, who: "you", via: "typed", text: "Plan tomorrow" } })
  expect(buttons()).toHaveLength(1)
  act(() => buttons()[0].click())
  expect(sent.filter((m) => m.type === "request").at(-1)).toMatchObject({ text: "Book a table" })
})
