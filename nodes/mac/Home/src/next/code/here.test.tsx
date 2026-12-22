// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { mountCode, task, type Mounted } from "@/views/code/harness-mount"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "../route"
import { ThreadView } from "../thread"
import { CodeHere } from "./here"

delete (Element.prototype as Partial<Element>).animate
let view: Mounted | undefined
afterEach(() => view?.unmount())

const until = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check() }, 5000)

async function open(id: string, core?: string) {
  const source = new MockWork("live"), store = new WorkStore(source), route = new Route()
  const remy = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const subscribed = vi.fn()
  await act(async () => {
    view = mountCode((client) => {
      const watched = { ...client, subscribe: (fn: () => void) => { subscribed(); return client.subscribe(fn) } }
      return <TooltipProvider><RemyProvider client={remy}><WorkProvider store={store}><CodeHere value={watched}><ThreadView id={id} route={route} /></CodeHere></WorkProvider></RemyProvider></TooltipProvider>
    }, { threads: [{ ...task, core }] })
  })
  const tabs = () => [...document.querySelectorAll("[role=tab]")].map((t) => t.textContent)
  return { ...view!, subscribed, tabs }
}

it("shows work that runs on this Mac with the Mac's own parts, and commits there", async () => {
  const { tabs, click, asked, text } = await open("reconnect", "reconnect")
  await until(() => expect(document.querySelector("[role=group][aria-label=Results]")).toBeTruthy())
  if (!tabs().length) await click("Commit")
  expect(tabs()).toEqual(["Changes", "Tests", "Terminal", "Pull request"])
  await until(() => expect(text()).toContain("cart.test.ts"))
  await click("Commit 3 files")
  await until(() => expect(asked()).toMatchObject([{ type: "commit", threadId: "cart" }]))
})

it("shows what the Brain passes on once the task is gone from this Mac", async () => {
  const { tabs, push, click, find } = await open("reconnect", "reconnect")
  await until(() => expect(find("Tests")).toBeTruthy())
  await click("Tests")
  await act(async () => push({ threads: [] }))
  expect(document.querySelector("[role=group][aria-label=Results]")).toBeNull()
  expect(tabs()).toEqual(["Changes", "Terminal", "Pull request"])
  expect(document.querySelector("[role=tab][aria-selected=true]")?.textContent).toBe("Changes")
})

it("leaves the Mac's Code alone for a chat, and for work on another device", async () => {
  const chat = await open("kitchen", "kitchen")
  expect(chat.subscribed).not.toHaveBeenCalled()
  expect(document.querySelector("[role=group][aria-label=Results]")).toBeNull()
  chat.unmount()
  await open("reconnect")
  expect(document.querySelector("[aria-label='Changes']")).toBeTruthy()
  expect(document.querySelector("[role=group][aria-label=Results]")).toBeNull()
})
