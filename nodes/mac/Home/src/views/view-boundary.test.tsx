// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

const attempts = vi.hoisted(() => ({ contacts: 0 }))
vi.mock("@/views/contacts", () => {
  if (attempts.contacts++ === 0) throw new Error("Failed to fetch dynamically imported module")
  return { ContactsView: () => <p>Contacts loaded</p> }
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

it("keeps the shell and sidebar when a view's chunk fails to load, and Retry loads it again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const nav = (label: string) => [...el.querySelectorAll<HTMLButtonElement>("nav button")].find((b) => b.textContent?.includes(label))!
  await act(async () => nav("Contacts").click())
  await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load this view"))
  expect(nav("Home")).toBeTruthy()
  expect(nav("Contacts").getAttribute("aria-current")).toBe("page")

  const retry = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Retry"))!
  await act(async () => retry.click())
  await vi.waitFor(() => expect(el.textContent).toContain("Contacts loaded"))
  expect(el.querySelector("[role=alert]")).toBeNull()
  expect(attempts.contacts).toBe(2)
})
