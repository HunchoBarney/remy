// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bots } from "./bots"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = "" })

async function open(id: string) {
  const source = new MockWork("live"), route = new Route()
  route.go({ area: "bots", id })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Bots route={route} container={null} /></WorkProvider></RemyProvider></TooltipProvider>))
  const click = (at: Element | null | undefined) => act(async () => { at!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  const limits = () => el.querySelector('section[aria-label="Limits"]')
  return {
    source, limits,
    pick: async (now: string, next: string) => {
      await click([...limits()!.querySelectorAll("button")].find((b) => b.textContent === now))
      const choices = [...document.querySelectorAll("[cmdk-item]")]
      await click(choices.find((c) => c.textContent === next))
      await act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
      return choices.map((c) => c.textContent)
    },
  }
}

it("lets him see and lift what holds a bot back", async () => {
  const { source, limits, pick } = await open("atlas")
  const atlas = () => source.read().agents.find((a) => a.id === "atlas")!
  expect(limits()?.textContent).toBe("LimitsAsk before it runsScheduled runsChangesAllowedTo-dos and eventsTitles and times")
  await pick("Titles and times", "Everything")
  expect(atlas().sees).toBe("all")
  await pick("Scheduled runs", "Every run")
  expect(atlas().asks).toBe("always")
})

it("offers a bot only the limits that fit it, and Remy none", async () => {
  const scout = await open("scout")
  expect(scout.limits()?.textContent).toBe("LimitsAsk before it runsNeverChangesAllowed")
  expect(await scout.pick("Never", "Every run")).toEqual(["Every run", "Never"])
  act(() => root?.unmount())
  expect((await open("remy")).limits()).toBeNull()
})
