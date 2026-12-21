// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

const attempts = vi.hoisted(() => ({ contacts: 0, devices: 0, calendar: 0 }))
vi.mock("@/views/contacts", () => {
  if (attempts.contacts++ === 0) throw new Error("Failed to fetch dynamically imported module")
  return { ContactsView: () => <p>Contacts loaded</p> }
})
vi.mock("@/views/devices", () => {
  if (attempts.devices++ === 0) throw new Error("Failed to fetch dynamically imported module")
  return { DevicesView: () => <p>Devices loaded</p> }
})
vi.mock("@/views/calendar", async (original) => {
  if (attempts.calendar++ === 0) throw new Error("Failed to fetch dynamically imported module")
  return original()
})
vi.mock("@/views/tasks", () => {
  throw new Error("Failed to fetch dynamically imported module")
})
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.restoreAllMocks()
})

function mount() {
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const nav = (label: string) => [...el.querySelectorAll<HTMLButtonElement>("nav button")].find((b) => b.textContent?.includes(label))!
  return { el, nav }
}

it("keeps the shell and sidebar when a view's chunk fails to load, and Retry loads it again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const { el, nav } = mount()
  await act(async () => nav("Contacts").click())
  await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load this view"))
  expect(nav("Home")).toBeTruthy()
  expect(nav("Contacts").getAttribute("aria-current")).toBe("page")

  const heading = el.querySelector<HTMLElement>("main h1")!
  expect(heading.hasAttribute("tabindex")).toBe(false)
  const retry = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Retry"))!
  retry.focus()
  await act(async () => retry.click())
  await vi.waitFor(() => expect(el.textContent).toContain("Contacts loaded"))
  expect(el.querySelector("[role=alert]")).toBeNull()
  expect(attempts.contacts).toBe(2)
  expect(document.activeElement).toBe(heading)
  act(() => heading.blur())
  expect(heading.hasAttribute("tabindex")).toBe(false)
})

it("tries a view that failed to load once more when it is opened again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const { el, nav } = mount()
  await act(async () => nav("Devices").click())
  await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load this view"))
  await act(async () => nav("Home").click())
  await act(async () => nav("Devices").click())
  await vi.waitFor(() => expect(el.textContent).toContain("Devices loaded"))
  expect(el.querySelector("[role=alert]")).toBeNull()
  expect(attempts.devices).toBe(2)
})

it("hands focus to Calendar's grid after Retry, so its view keys work straight away and after a click on the title", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const { el, nav } = mount()
  await act(async () => nav("Calendar").click())
  await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load this view"))
  const retry = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Retry"))!
  retry.focus()
  await act(async () => retry.click())
  const grid = await vi.waitFor(() => {
    const found = el.querySelector<HTMLElement>("[data-remy-calendar]")
    expect(found).not.toBeNull()
    return found!
  }, { timeout: 15000 })
  expect(document.activeElement).toBe(grid)
  const heading = el.querySelector<HTMLElement>("main h1")!
  expect(heading.hasAttribute("tabindex")).toBe(false)
  const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })) })
  expect(grid.querySelectorAll("[data-date]")).toHaveLength(0)
  await press("m")
  await vi.waitFor(() => expect(grid.querySelectorAll("[data-date]").length).toBeGreaterThan(27))
  await press("w")
  await vi.waitFor(() => expect(grid.querySelectorAll("[data-date]")).toHaveLength(0))
})

it("doesn't leave the idle preload's failed import unhandled", async () => {
  const unhandled: unknown[] = []
  const collect = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", collect)
  unmounts.push(() => process.off("unhandledRejection", collect))
  vi.stubGlobal("requestIdleCallback", (run: () => void) => { run(); return 1 })
  vi.stubGlobal("cancelIdleCallback", () => {})
  mount()
  unmounts.push(() => vi.unstubAllGlobals())
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(unhandled).toEqual([])
})
